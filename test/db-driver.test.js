import test from "node:test";
import assert from "node:assert/strict";
import {
  detectBuiltin,
  buildSqlUrl,
  buildSqlClientOptions,
  normalizeCell,
  normalizeResult,
  redactError,
  createDbDriver,
} from "../src/lib/db-driver.js";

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
  const q = {
    cancelCount: 0,
    cancel() {
      this.cancelCount += 1;
    },
  };
  if (spec.hang) {
    const d = deferred();
    Object.assign(q, {
      then(onF, onR) {
        return d.promise.then(onF, onR);
      },
      catch(onR) {
        return d.promise.catch(onR);
      },
      resolve: d.resolve,
      reject: d.reject,
    });
    q._deferred = d;
  } else if (spec.error) {
    const d = deferred();
    Object.assign(q, {
      then(onF, onR) {
        return d.promise.then(onF, onR);
      },
      catch(onR) {
        return d.promise.catch(onR);
      },
    });
    setImmediate(() => d.reject(spec.error));
  } else {
    const p = Promise.resolve(spec.rows === undefined ? [] : spec.rows);
    Object.assign(q, {
      then(onF, onR) {
        return p.then(onF, onR);
      },
      catch(onR) {
        return p.catch(onR);
      },
    });
  }
  const client = {
    closed: false,
    closeCount: 0,
    closeArgs: [],
    sql: "",
    close(...args) {
      client.closed = true;
      client.closeCount += 1;
      client.closeArgs.push(args);
    },
    unsafe(sql) {
      client.sql = sql;
      return q;
    },
  };
  return { client, query: q };
}

const VALID_INPUT = {
  requestId: "r1",
  kind: "mysql",
  host: "h",
  port: 3306,
  username: "u",
  password: "pw",
  database: "d",
  sql: "SELECT 1",
  timeoutSec: 5,
};

test("detectBuiltin reports Bun.SQL and Bun.RedisClient availability", () => {
  assert.deepEqual(detectBuiltin({}), {
    builtin: false,
    mysql: false,
    postgres: false,
    redis: false,
    s3: false,
    runtime: "node",
    version: "",
  });
  assert.deepEqual(detectBuiltin({ Bun: { SQL: function () {}, RedisClient: function () {}, version: "1.4.5" } }), {
    builtin: true,
    mysql: true,
    postgres: true,
    redis: true,
    s3: false,
    runtime: "bun",
    version: "1.4.5",
  });
  assert.equal(detectBuiltin({ Bun: { SQL: function () {}, version: "1.4.5" } }).redis, false);
  assert.deepEqual(detectBuiltin({ Bun: { version: "1.4.5" } }), {
    builtin: false,
    mysql: false,
    postgres: false,
    redis: false,
    s3: false,
    runtime: "bun",
    version: "1.4.5",
  });
  assert.equal(detectBuiltin({ Bun: { RedisClient: function () {}, version: "1.4.5" } }).redis, true);
});

test("detectBuiltin reports Bun.S3Client availability", () => {
  assert.equal(detectBuiltin({}).s3, false);
  assert.equal(
    detectBuiltin({
      Bun: { SQL: function () {}, RedisClient: function () {}, S3Client: function () {}, version: "1.4.5" },
    }).s3,
    true
  );
  assert.equal(detectBuiltin({ Bun: { version: "1.4.5" } }).s3, false);
  assert.equal(detectBuiltin({ Bun: { S3Client: function () {}, version: "1.4.5" } }).s3, true);
});

test("buildSqlUrl encodes credentials and IPv6 hosts", () => {
  const url = buildSqlUrl({
    kind: "mysql",
    host: "db.local",
    port: 3306,
    username: "u@x",
    password: "p@ss:w/rd?#%",
    database: "my db",
  });
  assert.equal(
    url,
    "mysql://u%40x:p%40ss%3Aw%2Frd%3F%23%25@db.local:3306/my%20db"
  );
  assert.equal(
    buildSqlUrl({
      kind: "postgres",
      host: "::1",
      port: 5432,
      username: "u",
      password: "",
      database: "d",
    }),
    "postgres://u:@[::1]:5432/d"
  );
  assert.equal(
    buildSqlUrl({
      kind: "mysql",
      host: "[::1]",
      port: 3306,
      username: "u",
      password: "",
      database: "d",
    }),
    "mysql://u:@[::1]:3306/d"
  );
  assert.throws(() => buildSqlUrl({ kind: "oracle", host: "h", port: 1, username: "u", password: "", database: "d" }));
  assert.throws(() => buildSqlUrl({ kind: "mysql", host: "h", port: 0, username: "u", password: "", database: "d" }));
  assert.throws(() => buildSqlUrl({ kind: "mysql", host: "", port: 3306, username: "u", password: "", database: "d" }));
  assert.throws(() => buildSqlUrl({ kind: "mysql", host: "h", port: 3306, username: "", password: "", database: "d" }));
  assert.throws(() => buildSqlUrl({ kind: "mysql", host: "h", port: 3306, username: "u", password: "", database: " " }));
});

test("normalizeResult normalizes rows, cells and affected rows", () => {
  assert.deepEqual(normalizeResult([{ id: 1, name: "alice", note: null }]), {
    columns: ["id", "name", "note"],
    rows: [["1", "alice", null]],
    affectedRows: 0,
  });
  assert.deepEqual(normalizeResult([]), { columns: [], rows: [], affectedRows: 0 });
  assert.deepEqual(normalizeResult({ rows: [{ a: 1 }], columns: ["a"], affectedRows: 2 }), {
    columns: ["a"],
    rows: [["1"]],
    affectedRows: 2,
  });
  assert.deepEqual(normalizeResult({ affectedRows: 3 }), {
    columns: [],
    rows: [],
    affectedRows: 3,
  });
  assert.deepEqual(normalizeResult([[1, "a"]]), {
    columns: [],
    rows: [["1", "a"]],
    affectedRows: 0,
  });
  assert.equal(normalizeCell(10n), "10");
  assert.equal(normalizeCell(new Date("2026-01-02T03:04:05.000Z")), "2026-01-02T03:04:05.000Z");
  assert.equal(normalizeCell(true), "true");
  assert.equal(normalizeCell(null), null);
  assert.equal(normalizeCell(undefined), null);
  assert.equal(normalizeCell("text"), "text");
  assert.equal(normalizeCell(new Uint8Array([1, 2, 255])), "0x0102ff");
  assert.equal(normalizeCell({ a: 1 }), '{"a":1}');

  const bigBytes = new Uint8Array(66).fill(0xab);
  const hex = normalizeCell(bigBytes);
  assert.ok(hex.startsWith("0x"));
  assert.ok(hex.endsWith("…"));
  assert.equal(hex.length, 2 + 64 * 2 + 1);
});

test("runQuery returns normalized rows and closes the client", async () => {
  const fake = makeFakeClient({ rows: [{ id: 1, name: "alice" }] });
  let factoryCalls = 0;
  const driver = createDbDriver({
    sqlFactory(url) {
      factoryCalls += 1;
      assert.equal(url, "mysql://u:pw@h:3306/d");
      return fake.client;
    },
  });
  const result = await driver.runQuery(VALID_INPUT);
  assert.deepEqual(result, {
    columns: ["id", "name"],
    rows: [["1", "alice"]],
    affectedRows: 0,
    error: "",
    cancelled: false,
    timedOut: false,
  });
  assert.equal(fake.client.sql, "SELECT 1");
  assert.equal(fake.client.closed, true);
  assert.deepEqual(fake.client.closeArgs, [[]]);
  assert.equal(driver.cancelQuery("r1"), false);

  const invalid1 = await driver.runQuery({ ...VALID_INPUT, requestId: "r2", sql: "   " });
  assert.match(invalid1.error, /参数无效|不能为空/);
  assert.deepEqual(invalid1.rows, []);
  const invalid2 = await driver.runQuery({ ...VALID_INPUT, requestId: "r3", timeoutSec: 0 });
  assert.match(invalid2.error, /参数无效|timeoutSec/);
  const invalid3 = await driver.runQuery({ ...VALID_INPUT, requestId: "r4", maxRows: 0 });
  assert.match(invalid3.error, /maxRows/);
  const invalid4 = await driver.runQuery({ ...VALID_INPUT, requestId: "r5", maxRows: 201 });
  assert.match(invalid4.error, /maxRows/);
  assert.equal(factoryCalls, 1);
});

test("runQuery uses the default factory error when Bun.SQL is unavailable", async () => {
  const driver = createDbDriver();
  const result = await driver.runQuery({ ...VALID_INPUT, requestId: "no-bun" });
  assert.match(result.error, /Bun\.SQL|内置数据库驱动不可用/);
  assert.equal(result.cancelled, false);
  assert.equal(result.timedOut, false);
});

test("runQuery times out and ignores late settlement", async () => {
  const fake = makeFakeClient({ hang: true });
  const driver = createDbDriver({ sqlFactory: () => fake.client, timeoutMs: 20 });
  const result = await driver.runQuery({ ...VALID_INPUT, requestId: "r1", timeoutSec: 1 });
  assert.equal(result.timedOut, true);
  assert.equal(result.cancelled, false);
  assert.equal(result.error, "");
  assert.deepEqual(result.rows, []);
  assert.ok(fake.query.cancelCount >= 1);
  assert.equal(fake.client.closed, true);
  assert.deepEqual(fake.client.closeArgs, [[{ timeout: 0 }]]);
  assert.equal(driver.cancelQuery("r1"), false);
  fake.query.resolve([{ late: 1 }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(result.rows, []);
});

test("cancelQuery and cancelAll cancel active queries", async () => {
  const fakes = [];
  const driver = createDbDriver({
    sqlFactory() {
      const fake = makeFakeClient({ hang: true });
      fakes.push(fake);
      return fake.client;
    },
  });
  const p1 = driver.runQuery({ ...VALID_INPUT, requestId: "r1" });
  const p2 = driver.runQuery({ ...VALID_INPUT, requestId: "r2" });
  const dup = await driver.runQuery({ ...VALID_INPUT, requestId: "r1" });
  assert.match(dup.error, /正在执行中/);
  assert.equal(fakes.length, 2);
  assert.equal(driver.cancelQuery("r1"), true);
  const r1 = await p1;
  assert.equal(r1.cancelled, true);
  assert.equal(r1.timedOut, false);
  assert.deepEqual(fakes[0].client.closeArgs, [[{ timeout: 0 }]]);
  assert.equal(driver.cancelQuery("r1"), false);
  assert.equal(driver.cancelAll(), 1);
  const r2 = await p2;
  assert.equal(r2.cancelled, true);
  assert.deepEqual(fakes[1].client.closeArgs, [[{ timeout: 0 }]]);
  assert.equal(driver.cancelAll(), 0);
});

test("normalizeResult reads Bun array metadata for columns and affected rows", () => {
  const empty = [];
  empty.columns = [{ name: "id" }, { name: "name" }];
  empty.affectedRows = 0;
  assert.deepEqual(normalizeResult(empty), {
    columns: ["id", "name"],
    rows: [],
    affectedRows: 0,
  });

  const inserted = [];
  inserted.affectedRows = 2;
  inserted.columns = null;
  assert.deepEqual(normalizeResult(inserted), {
    columns: [],
    rows: [],
    affectedRows: 2,
  });

  const rows = [{ id: 1, name: "a" }];
  rows.columns = [{ name: "name" }, { name: "id" }];
  rows.affectedRows = 0;
  assert.deepEqual(normalizeResult(rows), {
    columns: ["name", "id"],
    rows: [["a", "1"]],
    affectedRows: 0,
  });
});

test("buildSqlClientOptions overrides env database and enables key retrieval only on loopback", () => {
  const loop = buildSqlClientOptions(
    "mysql://u:p@127.0.0.1:3306/urldb",
    { kind: "mysql", host: "127.0.0.1", port: 3306, username: "u", password: "p", database: "urldb" },
    7
  );
  assert.equal(loop.url, "mysql://u:p@127.0.0.1:3306/urldb");
  assert.equal(loop.adapter, "mysql");
  assert.equal(loop.hostname, "127.0.0.1");
  assert.equal(loop.port, 3306);
  assert.equal(loop.username, "u");
  assert.equal(loop.password, "p");
  assert.equal(loop.database, "urldb");
  assert.equal(loop.max, 1);
  assert.equal(loop.connectionTimeout, 7);
  assert.equal(loop.allowPublicKeyRetrieval, true);

  const v6 = buildSqlClientOptions(
    "mysql://u:p@[::1]:3306/db",
    { kind: "mysql", host: "[::1]", port: 3306, username: "u", password: "p", database: "db" },
    5
  );
  assert.equal(v6.hostname, "::1");
  assert.equal(v6.allowPublicKeyRetrieval, true);

  const remote = buildSqlClientOptions(
    "mysql://u:p@db.example.com:3306/db",
    { kind: "mysql", host: "db.example.com", port: 3306, username: "u", password: "p", database: "db" },
    5
  );
  assert.equal(remote.allowPublicKeyRetrieval, undefined);
  assert.equal(remote.database, "db");

  const pg = buildSqlClientOptions(
    "postgres://u:p@localhost:5432/db",
    { kind: "postgres", host: "localhost", port: 5432, username: "u", password: "p", database: "db" },
    5
  );
  assert.equal(pg.adapter, "postgres");
  assert.equal(pg.allowPublicKeyRetrieval, undefined);
});

test("default factory passes explicit connection fields and ignores MYSQL_DATABASE", async () => {
  const prevBun = globalThis.Bun;
  const prevEnv = process.env.MYSQL_DATABASE;
  let captured = null;
  class FakeSQL {
    constructor(options) {
      captured = options;
    }
    unsafe() {
      return Promise.resolve([{ ok: 1 }]);
    }
    close() {
      return Promise.resolve();
    }
  }
  globalThis.Bun = { SQL: FakeSQL, version: "1.4.5" };
  process.env.MYSQL_DATABASE = "envdb";
  try {
    const driver = createDbDriver();
    const result = await driver.runQuery({ ...VALID_INPUT, database: "urldb", timeoutSec: 5 });
    assert.equal(result.error, "");
    assert.ok(captured);
    assert.equal(captured.database, "urldb");
    assert.equal(captured.hostname, "h");
    assert.equal(captured.port, 3306);
    assert.equal(captured.username, "u");
    assert.equal(captured.password, "pw");
    assert.equal(captured.connectionTimeout, 5);
    assert.equal(captured.allowPublicKeyRetrieval, undefined);
  } finally {
    if (prevBun === undefined) delete globalThis.Bun;
    else globalThis.Bun = prevBun;
    if (prevEnv === undefined) delete process.env.MYSQL_DATABASE;
    else process.env.MYSQL_DATABASE = prevEnv;
  }
});

test("runQuery bounds rows and characters before returning", async () => {
  const rows = [];
  for (let i = 0; i < 30; i++) rows.push({ id: i, txt: "x".repeat(100000) });
  const fake = makeFakeClient({ rows });
  const driver = createDbDriver({ sqlFactory: () => fake.client });
  const result = await driver.runQuery({ ...VALID_INPUT, maxRows: 5 });
  assert.equal(result.error, "");
  assert.ok(result.rows.length <= 6);
  const total = result.rows.reduce(
    (sum, row) => sum + row.reduce((n, cell) => n + String(cell ?? "").length, 0),
    0
  );
  assert.ok(total <= 256 * 1024 + 1000, "total cells bounded: " + total);
  for (const row of result.rows) {
    for (const cell of row) {
      assert.ok(cell === null || String(cell).length <= 64 * 1024 + 1);
    }
  }

  const smallRows = Array.from({ length: 20 }, (_, i) => ({ id: i }));
  const fake2 = makeFakeClient({ rows: smallRows });
  const driver2 = createDbDriver({ sqlFactory: () => fake2.client });
  const result2 = await driver2.runQuery({ ...VALID_INPUT, maxRows: 5 });
  assert.equal(result2.rows.length, 6);
  assert.equal(result2.truncated, true);
});

test("runQuery redacts the password from errors", async () => {
  const fake = makeFakeClient({
    error: new Error("Access denied for mysql://u:p@ss@db.local/db password=p@ss"),
  });
  const driver = createDbDriver({ sqlFactory: () => fake.client });
  const result = await driver.runQuery({ ...VALID_INPUT, requestId: "r1", password: "p@ss" });
  assert.match(result.error, /\[REDACTED\]/);
  assert.match(result.error, /Access denied/);
  assert.ok(!result.error.includes("p@ss"));
  assert.equal(result.cancelled, false);
  assert.equal(result.timedOut, false);
  assert.equal(fake.client.closed, true);
});

test("redactError removes raw and URL-embedded passwords", () => {
  const text = redactError("connect mysql://u:secret@host:3306/db failed; password=secret", "secret");
  assert.ok(!text.includes("secret"));
  assert.match(text, /mysql:\/\/u:\[REDACTED\]@host/);
  assert.match(text, /password=\[REDACTED\]/);
});
