import test from "node:test";
import assert from "node:assert/strict";
import {
  buildRedisUrl,
  buildRedisClientOptions,
  normalizeRedisValue,
  redactRedisError,
  createRedisDriver,
} from "../src/lib/redis-driver.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeClient(spec = {}) {
  const client = {
    closed: false,
    closeCount: 0,
    lastCommand: "",
    lastArgs: null,
    send(command, args) {
      client.lastCommand = command;
      client.lastArgs = args;
      if (spec.hang) return (client._deferred = deferred()).promise;
      if (spec.error) return Promise.reject(spec.error);
      return Promise.resolve(spec.value === undefined ? null : spec.value);
    },
    close() {
      client.closed = true;
      client.closeCount += 1;
    },
  };
  return client;
}

const VALID_INPUT = {
  requestId: "r1",
  host: "redis.local",
  port: 6379,
  username: "",
  password: "",
  database: "0",
  args: ["GET", "key"],
  timeoutSec: 5,
};

test("buildRedisUrl encodes optional credentials, IPv6 and database index", () => {
  assert.equal(
    buildRedisUrl({
      host: "redis.local",
      port: 6379,
      username: "u@x",
      password: "p@ss:w/rd?#%",
      database: "2",
    }),
    "redis://u%40x:p%40ss%3Aw%2Frd%3F%23%25@redis.local:6379/2"
  );
  assert.equal(
    buildRedisUrl({ host: "::1", port: 6379, username: "", password: "pw", database: "0" }),
    "redis://:pw@[::1]:6379/0"
  );
  assert.equal(
    buildRedisUrl({ host: "[::1]", port: 6379, username: "acl", password: "", database: "3" }),
    "redis://acl@[::1]:6379/3"
  );
  assert.equal(
    buildRedisUrl({ host: "redis.local", port: 6379, username: "", password: "", database: "0" }),
    "redis://redis.local:6379/0"
  );
  assert.throws(() => buildRedisUrl({ host: "", port: 6379, username: "", password: "", database: "0" }));
  assert.throws(() => buildRedisUrl({ host: "h", port: 0, username: "", password: "", database: "0" }));
  assert.throws(() => buildRedisUrl({ host: "h", port: 6379, username: "", password: "", database: "70000" }));
  assert.throws(() => buildRedisUrl({ host: "h", port: 6379, username: "", password: "", database: "x" }));
});

test("buildRedisClientOptions disables reconnect, offline queue and auto pipelining", () => {
  assert.deepEqual(buildRedisClientOptions(5), {
    connectionTimeout: 5000,
    autoReconnect: false,
    enableOfflineQueue: false,
    enableAutoPipelining: false,
  });
});

test("normalizeRedisValue converts values to JSON-safe structures", () => {
  assert.equal(normalizeRedisValue(null), null);
  assert.equal(normalizeRedisValue(undefined), null);
  assert.equal(normalizeRedisValue(10n), "10");
  assert.equal(normalizeRedisValue(new Uint8Array([1, 2, 255])), "0x0102ff");
  const bigBytes = new Uint8Array(66).fill(0xab);
  const hex = normalizeRedisValue(bigBytes);
  assert.ok(hex.startsWith("0x"));
  assert.ok(hex.endsWith("…"));
  assert.equal(hex.length, 2 + 64 * 2 + 1);
  assert.equal(normalizeRedisValue(new Date("2026-01-02T03:04:05.000Z")), "2026-01-02T03:04:05.000Z");
  assert.deepEqual(normalizeRedisValue([10n, new Uint8Array([1, 2, 255]), new Map([["a", 1]])]), [
    "10",
    "0x0102ff",
    { a: 1 },
  ]);
  assert.equal(normalizeRedisValue(new TextEncoder().encode("alice")), "alice");
  assert.deepEqual(normalizeRedisValue({ d: new Date("2026-01-02T03:04:05.000Z"), s: new Set([1, 2]) }), {
    d: "2026-01-02T03:04:05.000Z",
    s: [1, 2],
  });
  const circular = {};
  circular.self = circular;
  assert.doesNotThrow(() => JSON.stringify(normalizeRedisValue(circular)));
});

test("normalizeRedisValue preserves __proto__ keys", () => {
  const map = new Map([["__proto__", "value"]]);
  const normalizedMap = normalizeRedisValue(map);
  assert.equal(Object.prototype.hasOwnProperty.call(normalizedMap, "__proto__"), true);
  assert.equal(JSON.stringify(normalizedMap), '{"__proto__":"value"}');

  const source = {};
  Object.defineProperty(source, "__proto__", {
    value: "own",
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const normalized = normalizeRedisValue(source);
  assert.equal(Object.prototype.hasOwnProperty.call(normalized, "__proto__"), true);
  assert.equal(normalized["__proto__"], "own");
});

test("runCommand executes a Redis command, returns JSON result text and closes the client", async () => {
  const fake = makeFakeClient({ value: "ok" });
  let captured = null;
  const driver = createRedisDriver({
    clientFactory(url, timeoutSec) {
      captured = { url, timeoutSec };
      return fake;
    },
  });
  const result = await driver.runCommand(VALID_INPUT);
  assert.deepEqual(captured, {
    url: "redis://redis.local:6379/0",
    timeoutSec: 5,
  });
  assert.deepEqual(result, {
    resultText: '"ok"',
    error: "",
    cancelled: false,
    timedOut: false,
  });
  assert.equal(fake.lastCommand, "GET");
  assert.deepEqual(fake.lastArgs, ["key"]);
  assert.equal(fake.closed, true);
  assert.equal(fake.closeCount, 1);
  assert.equal(driver.cancelCommand("r1"), false);
});

test("runCommand formats null, arrays and objects and bounds large results", async () => {
  const nilDriver = createRedisDriver({ clientFactory: () => makeFakeClient({ value: null }) });
  const nilResult = await nilDriver.runCommand(VALID_INPUT);
  assert.equal(nilResult.resultText, "(nil)");

  const arrayDriver = createRedisDriver({
    clientFactory: () => makeFakeClient({ value: [1, "two", true] }),
  });
  const arrayResult = await arrayDriver.runCommand(VALID_INPUT);
  assert.deepEqual(JSON.parse(arrayResult.resultText), [1, "two", true]);

  const huge = "x".repeat(300000);
  const hugeDriver = createRedisDriver({ clientFactory: () => makeFakeClient({ value: huge }) });
  const hugeResult = await hugeDriver.runCommand(VALID_INPUT);
  assert.equal(hugeResult.truncated, true);
  assert.ok(hugeResult.resultText.length <= 256 * 1024 + 1);
  assert.ok(hugeResult.resultText.endsWith("…"));
});

test("runCommand rejects invalid input and duplicate request ids without creating clients", async () => {
  let calls = 0;
  const driver = createRedisDriver({
    clientFactory() {
      calls += 1;
      return makeFakeClient({ value: "ok" });
    },
  });
  const invalids = [
    { ...VALID_INPUT, requestId: "" },
    { ...VALID_INPUT, host: " " },
    { ...VALID_INPUT, port: 0 },
    { ...VALID_INPUT, database: "70000" },
    { ...VALID_INPUT, args: [] },
    { ...VALID_INPUT, args: ["   "] },
  ];
  for (const input of invalids) {
    const result = await driver.runCommand(input);
    assert.match(result.error, /参数无效/);
    assert.equal(result.resultText, "");
    assert.equal(result.cancelled, false);
    assert.equal(result.timedOut, false);
  }
  assert.equal(calls, 0);

  const fake = makeFakeClient({ hang: true });
  const hanging = createRedisDriver({ clientFactory: () => fake });
  const first = hanging.runCommand({ ...VALID_INPUT, requestId: "dup" });
  const duplicate = await hanging.runCommand({ ...VALID_INPUT, requestId: "dup" });
  assert.match(duplicate.error, /正在执行中/);
  assert.equal(hanging.cancelCommand("dup"), true);
  await first;
});

test("runCommand redacts passwords from errors and closes the client", async () => {
  const fake = makeFakeClient({
    error: new Error("auth failed redis://u:secret-pw@redis.local:6379/0 password=secret-pw"),
  });
  const driver = createRedisDriver({ clientFactory: () => fake });
  const result = await driver.runCommand({ ...VALID_INPUT, password: "secret-pw" });
  assert.match(result.error, /\[REDACTED\]/);
  assert.match(result.error, /auth failed/);
  assert.ok(!result.error.includes("secret-pw"));
  assert.equal(result.cancelled, false);
  assert.equal(result.timedOut, false);
  assert.equal(fake.closed, true);
});

test("redactRedisError removes password-only and percent-encoded URL credentials", () => {
  const onlyPassword = redactRedisError("failed redis://:p%40ss@redis.local:6379/0", "p@ss");
  assert.ok(!onlyPassword.includes("p%40ss"));
  assert.ok(!onlyPassword.includes("p@ss"));
  assert.match(onlyPassword, /redis:\/\/\[REDACTED\]@redis\.local/);

  const withUser = redactRedisError("failed redis://acl:p%40ss@redis.local:6379/0 password=p@ss", "p@ss");
  assert.ok(!withUser.includes("p%40ss"));
  assert.ok(!withUser.includes("p@ss"));
  assert.match(withUser, /redis:\/\/\[REDACTED\]@redis\.local/);
  assert.match(withUser, /password=\[REDACTED\]/);
});

test("runCommand uses getBuffer for GET to preserve binary values", async () => {
  let sent = 0;
  let closed = false;
  const client = {
    async connect() {},
    async getBuffer(key) {
      assert.equal(key, "binary:key");
      return new Uint8Array([0, 1, 255, 254]);
    },
    async send() {
      sent += 1;
      return "corrupted";
    },
    close() {
      closed = true;
    },
  };
  const driver = createRedisDriver({ clientFactory: () => client });
  const result = await driver.runCommand({ ...VALID_INPUT, args: ["GET", "binary:key"] });
  assert.equal(result.error, "");
  assert.equal(result.resultText, '"0x0001fffe"');
  assert.equal(sent, 0);
  assert.equal(closed, true);

  const textClient = {
    async connect() {},
    async getBuffer() {
      return new TextEncoder().encode("alice");
    },
    async send() {
      throw new Error("should not call send");
    },
    close() {},
  };
  const textDriver = createRedisDriver({ clientFactory: () => textClient });
  const textResult = await textDriver.runCommand({ ...VALID_INPUT, args: ["GET", "text:key"] });
  assert.equal(textResult.resultText, '"alice"');
});

test("runCommand closes client on synchronous connect failure and does not send after cancel during connect", async () => {
  let closeCount = 0;
  const syncFailClient = {
    connect() {
      throw new Error("connect boom");
    },
    send() {
      throw new Error("should not call send");
    },
    close() {
      closeCount += 1;
    },
  };
  const syncDriver = createRedisDriver({ clientFactory: () => syncFailClient });
  const syncResult = await syncDriver.runCommand({ ...VALID_INPUT, requestId: "sync-fail" });
  assert.match(syncResult.error, /connect boom/);
  assert.equal(closeCount, 1);

  let resolveConnect;
  let sent = false;
  let closed = false;
  const slowClient = {
    connect() {
      return new Promise((resolve) => {
        resolveConnect = resolve;
      });
    },
    send() {
      sent = true;
      return "late";
    },
    close() {
      closed = true;
    },
  };
  const slowDriver = createRedisDriver({ clientFactory: () => slowClient });
  const pending = slowDriver.runCommand({ ...VALID_INPUT, requestId: "cancel-connect" });
  assert.equal(slowDriver.cancelCommand("cancel-connect"), true);
  resolveConnect();
  await new Promise((resolve) => setImmediate(resolve));
  const result = await pending;
  assert.equal(result.cancelled, true);
  assert.equal(sent, false);
  assert.equal(closed, true);
});

test("runCommand times out, cancels and returns empty results when closed", async () => {
  const timeoutFake = makeFakeClient({ hang: true });
  const timeoutDriver = createRedisDriver({
    clientFactory: () => timeoutFake,
    timeoutMs: 20,
  });
  const timedOut = await timeoutDriver.runCommand({ ...VALID_INPUT, requestId: "timeout" });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.cancelled, false);
  assert.equal(timedOut.error, "");
  assert.equal(timedOut.resultText, "");
  assert.equal(timeoutFake.closed, true);
  assert.equal(timeoutDriver.cancelCommand("timeout"), false);
  timeoutFake._deferred.resolve("late");
  await new Promise((resolve) => setImmediate(resolve));

  const fakes = [];
  const driver = createRedisDriver({
    clientFactory() {
      const fake = makeFakeClient({ hang: true });
      fakes.push(fake);
      return fake;
    },
  });
  const p1 = driver.runCommand({ ...VALID_INPUT, requestId: "r1" });
  const p2 = driver.runCommand({ ...VALID_INPUT, requestId: "r2" });
  assert.equal(driver.cancelCommand("r1"), true);
  const r1 = await p1;
  assert.equal(r1.cancelled, true);
  assert.equal(r1.timedOut, false);
  assert.equal(r1.resultText, "");
  assert.equal(fakes[0].closed, true);
  assert.equal(driver.cancelCommand("r1"), false);
  assert.equal(driver.cancelAll(), 1);
  const r2 = await p2;
  assert.equal(r2.cancelled, true);
  assert.equal(fakes[1].closed, true);
  assert.equal(driver.cancelAll(), 0);
});

test("runCommand connects the client before sending when connect is available", async () => {
  const events = [];
  const client = {
    closed: false,
    connected: false,
    async connect() {
      events.push("connect");
      this.connected = true;
    },
    async send(command, args) {
      events.push("send:" + command + ":" + args.join(","));
      if (!this.connected) throw new Error("Connection is closed and offline queue is disabled");
      return "PONG";
    },
    close() {
      this.closed = true;
      events.push("close");
    },
  };
  const driver = createRedisDriver({ clientFactory: () => client });
  const result = await driver.runCommand({ ...VALID_INPUT, args: ["PING"] });
  assert.equal(result.error, "");
  assert.equal(result.resultText, '"PONG"');
  assert.deepEqual(events, ["connect", "send:PING:", "close"]);
  assert.equal(client.closed, true);
});

test("default factory errors when Bun.RedisClient is unavailable", async () => {
  const prevBun = globalThis.Bun;
  delete globalThis.Bun;
  try {
    const driver = createRedisDriver();
    const result = await driver.runCommand(VALID_INPUT);
    assert.match(result.error, /Bun\.RedisClient|内置 Redis 驱动不可用/);
    assert.equal(result.resultText, "");
    assert.equal(result.cancelled, false);
    assert.equal(result.timedOut, false);
  } finally {
    if (prevBun !== undefined) globalThis.Bun = prevBun;
  }
});

test("default factory passes redis URL and client options to Bun.RedisClient", async () => {
  const prevBun = globalThis.Bun;
  let captured = null;
  class FakeRedisClient {
    constructor(url, options) {
      captured = { url, options };
    }
    send(command, args) {
      captured.command = command;
      captured.args = args;
      return Promise.resolve("PONG");
    }
    close() {
      captured.closed = true;
    }
  }
  globalThis.Bun = { RedisClient: FakeRedisClient, version: "1.4.5" };
  try {
    const driver = createRedisDriver();
    const result = await driver.runCommand({
      ...VALID_INPUT,
      username: "acl",
      password: "pw",
      database: "4",
      args: ["PING"],
    });
    assert.equal(result.error, "");
    assert.equal(result.resultText, '"PONG"');
    assert.equal(captured.url, "redis://acl:pw@redis.local:6379/4");
    assert.deepEqual(captured.options, {
      connectionTimeout: 5000,
      autoReconnect: false,
      enableOfflineQueue: false,
      enableAutoPipelining: false,
    });
    assert.equal(captured.command, "PING");
    assert.deepEqual(captured.args, []);
    assert.equal(captured.closed, true);
  } finally {
    if (prevBun === undefined) delete globalThis.Bun;
    else globalThis.Bun = prevBun;
  }
});
