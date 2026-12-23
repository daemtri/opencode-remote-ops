import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import ssh2 from "ssh2";
import {
  createSshDriver,
  knownHostsToken,
  redactSshError,
  verifyHostKey,
} from "../src/lib/ssh-driver.js";

const HOST_KEY = Buffer.concat([
  Buffer.from([0, 0, 0, 11]),
  Buffer.from("ssh-ed25519"),
  Buffer.from("test-key-data"),
]);

function makeClientClass(behavior = {}) {
  return class FakeClient extends EventEmitter {
    constructor() {
      super();
      this.config = null;
      this.ended = false;
      this.destroyed = false;
      this.execCommand = null;
      this.sftpCalls = [];
      this.forwardOutCalls = [];
    }

    connect(config) {
      this.config = config;
      setImmediate(() => {
        const verified =
          typeof config.hostVerifier === "function" ? config.hostVerifier(HOST_KEY) : true;
        if (behavior.throwConnect) {
          this.emit("error", new Error("connect failed"));
          return;
        }
        if (!verified) {
          this.emit("error", new Error("Host denied (verification failed)"));
          return;
        }
        this.emit("ready");
      });
    }

    end() {
      this.ended = true;
      this.emit("close");
    }

    destroy() {
      this.destroyed = true;
      this.emit("close");
    }

    exec(command, callback) {
      this.execCommand = command;
      if (behavior.execError) {
        callback(new Error(behavior.execError));
        return;
      }
      if (behavior.execPending) return;
      const stream = new EventEmitter();
      callback(null, stream);
      setImmediate(() => {
        stream.emit("data", Buffer.from("hello\n"));
        stream.emit("stderr", Buffer.from("warn\n"));
        stream.emit("close", behavior.exitCode ?? 0, null);
      });
    }

    sftp(callback) {
      if (behavior.sftpError) {
        callback(new Error(behavior.sftpError));
        return;
      }
      const finishTransfer = (optsOrCb, maybeCb, done) => {
        const options = typeof optsOrCb === "function" ? {} : optsOrCb || {};
        const cb = typeof optsOrCb === "function" ? optsOrCb : maybeCb;
        if (behavior.transferPending) {
          behavior.transferPending.step = (transferred, total) => {
            if (typeof options.step === "function") options.step(transferred, 0, total);
          };
          behavior.transferPending.done = (error) => cb(error || null);
          return;
        }
        if (typeof options.step === "function") options.step(512, 0, 1024);
        setImmediate(() => cb(behavior.transferError ? new Error(behavior.transferError) : null));
      };
      const sftp = {
        fastPut: (localPath, remotePath, optsOrCb, maybeCb) => {
          this.sftpCalls.push(["put", localPath, remotePath]);
          finishTransfer(optsOrCb, maybeCb);
        },
        fastGet: (remotePath, localPath, optsOrCb, maybeCb) => {
          this.sftpCalls.push(["get", remotePath, localPath]);
          finishTransfer(optsOrCb, maybeCb);
        },
      };
      callback(null, sftp);
    }

    forwardOut(srcIP, srcPort, dstIP, dstPort, callback) {
      this.forwardOutCalls.push([srcIP, srcPort, dstIP, dstPort]);
      callback(null, new EventEmitter());
    }
  };
}

function makeServerFactory(port = 41000) {
  return (listener) => {
    const server = new EventEmitter();
    server.closed = false;
    server.listen = (_p, _h, cb) => {
      setImmediate(cb);
    };
    server.address = () => ({ port });
    server.close = () => {
      server.closed = true;
    };
    server.listener = listener;
    return server;
  };
}

const baseInput = {
  requestId: "r1",
  host: "10.0.0.5",
  port: 22,
  username: "deploy",
  password: "secret",
  privateKey: "",
  passphrase: "",
  knownHosts: "",
  timeoutSec: 5,
};

test("host key verification supports accept-new, matching hosts and hashed known_hosts", () => {
  assert.equal(knownHostsToken("10.0.0.5", 22), "10.0.0.5");
  assert.equal(knownHostsToken("10.0.0.5", 2222), "[10.0.0.5]:2222");
  assert.equal(knownHostsToken("2001:db8::1", 22), "[2001:db8::1]");

  const added = verifyHostKey("", "10.0.0.5", 22, HOST_KEY);
  assert.equal(added.ok, true);
  assert.equal(added.newLine, `10.0.0.5 ssh-ed25519 ${HOST_KEY.toString("base64")}`);
  const matched = verifyHostKey(`${added.newLine}\n`, "10.0.0.5", 22, HOST_KEY);
  assert.equal(matched.ok, true);
  assert.equal(matched.newLine, undefined);

  const otherKey = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from("other-key-data"),
  ]);
  const mismatch = verifyHostKey(`${added.newLine}\n`, "10.0.0.5", 22, otherKey);
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /key mismatch/);

  // Hashed known_hosts entry for host:port.
  const token = "[10.0.0.5]:2222";
  const salt = Buffer.from("saltsalt");
  const hash = crypto.createHmac("sha1", salt).update(token).digest("base64");
  const hashed = `|1|${salt.toString("base64")}|${hash} ${added.newLine.split(" ")[1]} ${added.newLine.split(" ")[2]}`;
  assert.equal(verifyHostKey(`${hashed}\n`, "10.0.0.5", 2222, HOST_KEY).ok, true);

  const multiType = `10.0.0.5 ssh-rsa AAAA\n${added.newLine}\n`;
  assert.equal(verifyHostKey(multiType, "10.0.0.5", 22, HOST_KEY).ok, true);
});

test("SSH driver probe verifies host key and returns a known_hosts line for new hosts", async () => {
  const Client = makeClientClass();
  const driver = createSshDriver({ Client, createServer: makeServerFactory() });
  const result = await driver.probe(baseInput);
  assert.equal(result.ok, true);
  assert.equal(result.error, "");
  assert.equal(result.hostKeyLine, `10.0.0.5 ssh-ed25519 ${HOST_KEY.toString("base64")}`);

  const rejected = await driver.probe({
    ...baseInput,
    requestId: "r2",
    knownHosts: "10.0.0.5 ssh-ed25519 AAAA",
  });
  assert.equal(rejected.ok, false);
  assert.match(rejected.error, /Host key verification failed/);

  const bad = await driver.probe({ ...baseInput, requestId: "r3", host: "bad host" });
  assert.equal(bad.ok, false);
});

test("SSH driver exec captures stdout/stderr/exitCode and supports cancellation", async () => {
  const Client = makeClientClass({ exitCode: 3 });
  const driver = createSshDriver({ Client });
  const result = await driver.exec({ ...baseInput, command: "ls -la" });
  assert.equal(result.stdout, "hello\n");
  assert.equal(result.stderr, "warn\n");
  assert.equal(result.exitCode, 3);
  assert.equal(result.error, "");

  const PendingClient = makeClientClass({ execPending: true });
  const pendingDriver = createSshDriver({ Client: PendingClient });
  const pending = pendingDriver.exec({ ...baseInput, requestId: "cancel-me", command: "sleep 99" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(pendingDriver.cancelAction("cancel-me"), true);
  const cancelled = await pending;
  assert.equal(cancelled.cancelled, true);
  assert.equal(pendingDriver.cancelAction("missing"), false);
});

test("SSH driver transfer uses SFTP for upload and download", async () => {
  const Client = makeClientClass();
  const driver = createSshDriver({ Client });
  const upload = await driver.transfer({
    ...baseInput,
    requestId: "u1",
    direction: "upload",
    localPath: "/tmp/a b.txt",
    remotePath: "/srv/a b.txt",
  });
  assert.equal(upload.error, "");
  const download = await driver.transfer({
    ...baseInput,
    requestId: "d1",
    direction: "download",
    localPath: "/tmp/local.txt",
    remotePath: "/srv/remote.txt",
  });
  assert.equal(download.error, "");

  const FailingClient = makeClientClass({ transferError: "no such file" });
  const failing = createSshDriver({ Client: FailingClient });
  const failed = await failing.transfer({
    ...baseInput,
    requestId: "d2",
    direction: "download",
    localPath: "/tmp/x",
    remotePath: "/srv/missing",
  });
  assert.match(failed.error, /no such file/);
});

test("SSH driver transfer reports SFTP progress while active and clears it afterward", async () => {
  const pending = {};
  const Client = makeClientClass({ transferPending: pending });
  const driver = createSshDriver({ Client });
  const promise = driver.transfer({
    ...baseInput,
    requestId: "progress-1",
    direction: "upload",
    localPath: "/tmp/a",
    remotePath: "/srv/a",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(driver.transferProgress("progress-1"), {
    ok: true,
    transferred: 0,
    total: 0,
  });
  pending.step(512, 1024);
  assert.deepEqual(driver.transferProgress("progress-1"), {
    ok: true,
    transferred: 512,
    total: 1024,
  });
  pending.done(null);
  const result = await promise;
  assert.equal(result.error, "");
  assert.deepEqual(driver.transferProgress("progress-1"), {
    ok: false,
    transferred: 0,
    total: 0,
  });
});

test("SSH driver tunnel opens a local forwarding port and stops cleanly", async () => {
  const Client = makeClientClass();
  const driver = createSshDriver({ Client, createServer: makeServerFactory(41000) });
  const started = await driver.tunnelStart({
    ...baseInput,
    requestId: "tun",
    targetHost: "db.internal",
    targetPort: 3306,
  });
  assert.equal(started.ok, true);
  assert.equal(started.port, 41000);
  assert.ok(started.tunnelId);
  assert.equal(driver.tunnelStatus(started.tunnelId).status, "open");
  assert.equal(driver.tunnelStop(started.tunnelId), true);
  assert.equal(driver.tunnelStatus(started.tunnelId).status, "closed");
  assert.equal(driver.tunnelStop("missing"), false);
});

test("SSH driver connects to a real ssh2 server for probe and exec", async () => {
  const { privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const server = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    client.on("authentication", (ctx) => {
      if (
        ctx.method === "password" &&
        ctx.username === "deploy" &&
        ctx.password === "secret"
      ) {
        ctx.accept();
      } else {
        ctx.reject();
      }
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, rejectExec, info) => {
          if (info.command !== "echo real") {
            rejectExec();
            return;
          }
          const stream = acceptExec();
          stream.write("real-ok\n");
          stream.exit(0);
          stream.end();
        });
      });
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    const port = server.address().port;
    const driver = createSshDriver();
    const probe = await driver.probe({ ...baseInput, host: "127.0.0.1", port });
    assert.equal(probe.ok, true, probe.error);
    assert.match(probe.hostKeyLine, /^\[127\.0\.0\.1\]:\d+ ssh-/);
    const knownHosts = `${probe.hostKeyLine}\n`;
    const result = await driver.exec({
      ...baseInput,
      host: "127.0.0.1",
      port,
      knownHosts,
      command: "echo real",
    });
    assert.equal(result.error, "");
    assert.equal(result.stdout, "real-ok\n");
    assert.equal(result.exitCode, 0);
    assert.equal(result.hostKeyLine, "");
    const denied = await driver.exec({
      ...baseInput,
      host: "127.0.0.1",
      port,
      password: "wrong-password",
      knownHosts,
      command: "echo real",
    });
    assert.ok(denied.error);
    assert.equal(denied.error.includes("wrong-password"), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("SSH error redaction strips password, key and passphrase", () => {
  const text = redactSshError("failed password=secret key=KEYDATA phrase=PHRASE", {
    password: "secret",
    privateKey: "KEYDATA",
    passphrase: "PHRASE",
  });
  assert.equal(text, "failed password=[REDACTED] key=[REDACTED] phrase=[REDACTED]");
});
