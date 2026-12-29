import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDbDriver } from "../src/lib/db-driver.js";
import { scanSqlFile } from "../src/lib/sql-file.js";

async function makeTempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-db-import-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeHangingQuery() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  promise.cancelCount = 0;
  promise.cancel = () => {
    promise.cancelCount += 1;
  };
  promise.resolve = resolve;
  return promise;
}

function makeFakeClient(handler = () => ({})) {
  const fake = {
    executed: [],
    closed: 0,
    closeArgs: [],
    close(...args) {
      fake.closed += 1;
      fake.closeArgs.push(args);
    },
    unsafe(sql) {
      fake.executed.push(sql);
      const outcome = typeof handler === "function" ? handler(sql, fake.executed.length - 1) : handler;
      if (outcome && typeof outcome.then === "function") return outcome;
      return Promise.resolve(outcome);
    },
  };
  return fake;
}

const BASE_INPUT = {
  requestId: "i1",
  kind: "mysql",
  host: "h",
  port: 3306,
  username: "u",
  password: "pw",
  database: "app",
  timeoutSec: 30,
};

test("runImport executes statements in order and sums affected rows", async (t) => {
  const dir = await makeTempDir(t);
  const file = join(dir, "ok.sql");
  await writeFile(file, "CREATE TABLE t (id INT);\nINSERT INTO t VALUES (1),(2);\nUPDATE t SET id = 3;\n", "utf8");
  const affected = [0, 2, 1];
  let i = 0;
  const fake = makeFakeClient((sql) => ({ affectedRows: affected[i++], error: "" }));
  const res = await createDbDriver({ sqlFactory: () => fake }).runImport({
    requestId: "i1", kind: "mysql", host: "h", port: 3306, username: "u", password: "pw",
    database: "app", localPath: file, timeoutSec: 30,
  });
  assert.deepEqual(res, {
    ok: true, localPath: file, bytes: Buffer.byteLength(await readFile(file)), statements: 3,
    executed: 3, failedStatement: 0, failedLine: 0, affectedRows: 3, error: "", cancelled: false, timedOut: false,
  });
  assert.deepEqual(fake.executed, [
    "CREATE TABLE t (id INT)",
    "INSERT INTO t VALUES (1),(2)",
    "UPDATE t SET id = 3",
  ]);
  assert.equal(fake.closed, 1);
});

test("runImport handles DELIMITER and dollar quotes as single statements", async (t) => {
  const dir = await makeTempDir(t);
  const mysqlFile = join(dir, "procedure.sql");
  await writeFile(
    mysqlFile,
    [
      "DELIMITER $$",
      "CREATE PROCEDURE p()",
      "BEGIN",
      "  SELECT 1;",
      "END$$",
      "DELIMITER ;",
      "INSERT INTO t VALUES (1);",
      "",
    ].join("\n"),
    "utf8"
  );
  const mysqlFake = makeFakeClient(() => ({ affectedRows: 1 }));
  const mysqlRes = await createDbDriver({ sqlFactory: () => mysqlFake }).runImport({
    ...BASE_INPUT,
    requestId: "m1",
    localPath: mysqlFile,
  });
  assert.equal(mysqlRes.ok, true);
  assert.equal(mysqlRes.statements, 2);
  assert.equal(mysqlRes.executed, 2);
  assert.equal(mysqlRes.affectedRows, 2);
  assert.deepEqual(mysqlFake.executed, [
    "CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND",
    "INSERT INTO t VALUES (1)",
  ]);
  for (const sql of mysqlFake.executed) assert.ok(!/DELIMITER/i.test(sql));
  assert.equal(mysqlFake.closed, 1);

  const pgFile = join(dir, "function.sql");
  await writeFile(
    pgFile,
    [
      "CREATE FUNCTION f() RETURNS int AS $fn$",
      "BEGIN",
      "  RETURN 1;",
      "END;",
      "$fn$ LANGUAGE plpgsql;",
      "SELECT f();",
      "",
    ].join("\n"),
    "utf8"
  );
  const pgFake = makeFakeClient(() => ({ rowCount: 2 }));
  const pgRes = await createDbDriver({ sqlFactory: () => pgFake }).runImport({
    ...BASE_INPUT,
    requestId: "p1",
    kind: "postgres",
    port: 5432,
    localPath: pgFile,
  });
  assert.equal(pgRes.ok, true);
  assert.equal(pgRes.statements, 2);
  assert.equal(pgRes.executed, 2);
  assert.equal(pgRes.affectedRows, 4);
  assert.deepEqual(pgFake.executed, [
    "CREATE FUNCTION f() RETURNS int AS $fn$\nBEGIN\n  RETURN 1;\nEND;\n$fn$ LANGUAGE plpgsql",
    "SELECT f()",
  ]);
  assert.equal(pgFake.closed, 1);
});

test("runImport stops on first error with index/line and redacts password", async (t) => {
  const dir = await makeTempDir(t);
  const file = join(dir, "fail.sql");
  await writeFile(file, "SELECT 1;\n\nSELECT 2;\n\nSELECT 3;\nSELECT 4;\n", "utf8");
  const fake = makeFakeClient((sql) => {
    if (sql === "SELECT 3") throw new Error("denied for pw-secret");
    return { affectedRows: 1 };
  });
  const driver = createDbDriver({ sqlFactory: () => fake });
  const res = await driver.runImport({
    ...BASE_INPUT,
    requestId: "e1",
    password: "pw-secret",
    localPath: file,
  });
  assert.equal(res.ok, false);
  assert.equal(res.localPath, file);
  assert.equal(res.bytes, Buffer.byteLength(await readFile(file)));
  assert.equal(res.statements, 3);
  assert.equal(res.executed, 2);
  assert.equal(res.failedStatement, 3);
  assert.equal(res.failedLine, 5);
  assert.equal(res.affectedRows, 2);
  assert.match(res.error, /\[REDACTED\]/);
  assert.ok(!res.error.includes("pw-secret"));
  assert.ok(!res.error.includes("SELECT"));
  assert.equal(res.cancelled, false);
  assert.equal(res.timedOut, false);
  assert.deepEqual(fake.executed, ["SELECT 1", "SELECT 2", "SELECT 3"]);
  assert.equal(fake.closed, 1);
});

test("runImport supports cancel, timeout, cancelAll, duplicate requestId and file errors", async (t) => {
  const dir = await makeTempDir(t);

  // cancel + duplicate requestId + late result ignored
  const hangFile = join(dir, "hang.sql");
  await writeFile(hangFile, "SELECT 1;\nSELECT 2;\nSELECT 3;\n", "utf8");
  let signalSecond = null;
  const secondStarted = new Promise((resolve) => {
    signalSecond = resolve;
  });
  let hangQuery = null;
  const fake = makeFakeClient((sql) => {
    if (sql === "SELECT 2") {
      hangQuery = makeHangingQuery();
      queueMicrotask(() => signalSecond());
      return hangQuery;
    }
    return { affectedRows: 1 };
  });
  const driver = createDbDriver({ sqlFactory: () => fake });
  const input = { ...BASE_INPUT, requestId: "c1", localPath: hangFile };
  const pending = driver.runImport(input);
  await secondStarted;
  const dup = await driver.runImport({ ...input });
  assert.equal(dup.ok, false);
  assert.equal(dup.localPath, hangFile);
  assert.equal(dup.error, "requestId 正在执行中");
  assert.equal(driver.cancelQuery("c1"), true);
  const cancelled = await pending;
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.timedOut, false);
  assert.equal(cancelled.error, "");
  assert.equal(cancelled.statements, 2);
  assert.equal(cancelled.executed, 1);
  assert.equal(cancelled.failedStatement, 0);
  assert.equal(cancelled.failedLine, 0);
  assert.equal(cancelled.affectedRows, 1);
  assert.deepEqual(fake.executed, ["SELECT 1", "SELECT 2"]);
  assert.equal(fake.closed, 1);
  assert.deepEqual(fake.closeArgs, [[{ timeout: 0 }]]);
  assert.equal(hangQuery.cancelCount, 1);
  assert.equal(driver.cancelQuery("c1"), false);
  hangQuery.resolve({ affectedRows: 99 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(fake.executed.length, 2);
  assert.equal(cancelled.executed, 1);

  // timeout
  const timeoutFake = makeFakeClient(() => makeHangingQuery());
  const timeoutDriver = createDbDriver({ sqlFactory: () => timeoutFake, timeoutMs: 50 });
  const timeoutRes = await timeoutDriver.runImport({ ...BASE_INPUT, requestId: "t1", localPath: hangFile });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.timedOut, true);
  assert.equal(timeoutRes.cancelled, false);
  assert.equal(timeoutRes.error, "");
  assert.equal(timeoutRes.executed, 0);
  assert.equal(timeoutRes.statements, 1);
  assert.equal(timeoutFake.closed, 1);
  assert.deepEqual(timeoutFake.closeArgs, [[{ timeout: 0 }]]);

  // cancelAll cancels active import
  const cancelAllFile = join(dir, "cancel-all.sql");
  await writeFile(cancelAllFile, "SELECT 1;\nSELECT 2;\n", "utf8");
  let signalAll = null;
  const allSecondStarted = new Promise((resolve) => {
    signalAll = resolve;
  });
  const cancelAllFake = makeFakeClient((sql) => {
    if (sql === "SELECT 2") {
      queueMicrotask(() => signalAll());
      return makeHangingQuery();
    }
    return { affectedRows: 0 };
  });
  const cancelAllDriver = createDbDriver({ sqlFactory: () => cancelAllFake });
  const cancelAllPending = cancelAllDriver.runImport({
    ...BASE_INPUT,
    requestId: "a1",
    localPath: cancelAllFile,
  });
  await allSecondStarted;
  assert.equal(cancelAllDriver.cancelAll(), 1);
  assert.equal(cancelAllDriver.cancelAll(), 0);
  const cancelAllRes = await cancelAllPending;
  assert.equal(cancelAllRes.ok, false);
  assert.equal(cancelAllRes.cancelled, true);
  assert.equal(cancelAllRes.executed, 1);
  assert.equal(cancelAllRes.statements, 2);
  assert.equal(cancelAllFake.closed, 1);

  // file errors
  const factoryCalls = [];
  const fileDriver = createDbDriver({
    sqlFactory: () => {
      factoryCalls.push(1);
      return makeFakeClient();
    },
  });

  const missingRes = await fileDriver.runImport({
    ...BASE_INPUT,
    requestId: "f1",
    localPath: join(dir, "missing.sql"),
  });
  assert.equal(missingRes.ok, false);
  assert.match(missingRes.error, /读取 SQL 文件失败/);
  assert.equal(missingRes.statements, 0);
  assert.equal(missingRes.executed, 0);
  assert.equal(missingRes.bytes, 0);

  const badFile = join(dir, "bad-utf8.sql");
  await writeFile(badFile, Buffer.concat([Buffer.from("SELECT 1;\n", "utf8"), Buffer.from([0xff])]));
  const badRes = await fileDriver.runImport({ ...BASE_INPUT, requestId: "f2", localPath: badFile });
  assert.equal(badRes.ok, false);
  assert.match(badRes.error, /UTF-8/);
  assert.equal(badRes.statements, 0);
  assert.equal(badRes.executed, 0);

  const emptyFile = join(dir, "empty.sql");
  await writeFile(emptyFile, "", "utf8");
  const emptyRes = await fileDriver.runImport({ ...BASE_INPUT, requestId: "f3", localPath: emptyFile });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.error, "SQL 文件不包含可执行语句");
  assert.equal(emptyRes.statements, 0);
  assert.equal(emptyRes.executed, 0);

  const copyFile = join(dir, "copy.sql");
  await writeFile(copyFile, "COPY public.t (id) FROM stdin;\n1\tsecret_row\n\\.\n", "utf8");
  const copyRes = await fileDriver.runImport({
    ...BASE_INPUT,
    requestId: "f4",
    kind: "postgres",
    port: 5432,
    localPath: copyFile,
  });
  assert.equal(copyRes.ok, false);
  assert.match(copyRes.error, /COPY \.\.\. FROM stdin/);
  assert.match(copyRes.error, /第 1 行/);
  assert.ok(!copyRes.error.includes("secret_row"));
  assert.equal(copyRes.statements, 0);
  assert.equal(copyRes.executed, 0);
  assert.equal(factoryCalls.length, 0);
});

test("runImport validates input and returns the full result shape on errors", async () => {
  const driver = createDbDriver({
    sqlFactory: () => {
      throw new Error("should not connect");
    },
  });
  const expectedKeys = [
    "affectedRows",
    "bytes",
    "cancelled",
    "error",
    "executed",
    "failedLine",
    "failedStatement",
    "localPath",
    "ok",
    "statements",
    "timedOut",
  ];
  const cases = [
    [{ ...BASE_INPUT, requestId: " " }, /requestId/],
    [{ ...BASE_INPUT, requestId: "v2", localPath: "  " }, /localPath/],
    [{ ...BASE_INPUT, requestId: "v3", localPath: "/tmp/x.sql", timeoutSec: 0 }, /timeoutSec/],
    [{ ...BASE_INPUT, requestId: "v4", localPath: "/tmp/x.sql", kind: "oracle" }, /不支持的数据库类型/],
    [{ ...BASE_INPUT, requestId: "v5", localPath: "/tmp/x.sql", port: 0 }, /端口/],
    [{ ...BASE_INPUT, requestId: "v6", localPath: "/tmp/x.sql", host: " " }, /主机/],
  ];
  for (const [input, pattern] of cases) {
    const res = await driver.runImport(input);
    assert.equal(res.ok, false);
    assert.match(res.error, /参数无效/);
    assert.match(res.error, pattern);
    assert.deepEqual(Object.keys(res).sort(), expectedKeys);
    assert.equal(res.statements, 0);
    assert.equal(res.executed, 0);
    assert.equal(res.cancelled, false);
    assert.equal(res.timedOut, false);
  }
});

test("runImport re-validates the file at execution time after preflight", async (t) => {
  const dir = await makeTempDir(t);
  const file = join(dir, "revalidate.sql");
  await writeFile(file, "SELECT 1;\n", "utf8");
  const scan = await scanSqlFile(file, "mysql");
  assert.equal(scan.ok, true);
  await rm(file);
  const removed = await createDbDriver({ sqlFactory: () => makeFakeClient() }).runImport({
    ...BASE_INPUT,
    requestId: "rv1",
    localPath: file,
  });
  assert.equal(removed.ok, false);
  assert.match(removed.error, /读取 SQL 文件失败/);

  await writeFile(file, Buffer.from([0x53, 0x45, 0x4c, 0x45, 0x43, 0x54, 0x20, 0xc3, 0x28]));
  const invalid = await createDbDriver({ sqlFactory: () => makeFakeClient() }).runImport({
    ...BASE_INPUT,
    requestId: "rv2",
    localPath: file,
  });
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /UTF-8/);
  assert.equal(invalid.statements, 0);
});

test("runImport streams BOM, CRLF and multi-byte UTF-8 across chunk boundaries", async (t) => {
  const dir = await makeTempDir(t);
  const file = join(dir, "boundary.sql");
  // BOM (3 bytes) + "SELECT '" (8 bytes) + 65524 ASCII bytes puts the first
  // byte of "中" at offset 65535, straddling the 64 KiB read chunk boundary.
  const prefix = "SELECT '" + "a".repeat(65524);
  const text = `\uFEFF${prefix}中';\r\nSELECT 2`;
  const raw = Buffer.from(text, "utf8");
  await writeFile(file, raw);
  const fake = makeFakeClient(() => ({ affectedRows: 1 }));
  const res = await createDbDriver({ sqlFactory: () => fake }).runImport({
    ...BASE_INPUT,
    requestId: "b1",
    localPath: file,
  });
  assert.equal(res.ok, true);
  assert.equal(res.bytes, raw.byteLength);
  assert.equal(res.statements, 2);
  assert.equal(res.executed, 2);
  assert.equal(res.affectedRows, 2);
  assert.deepEqual(fake.executed, [`${prefix}中'`, "SELECT 2"]);
  assert.equal(fake.closed, 1);
});

test("runImport truncates long database errors and never appends SQL text", async (t) => {
  const dir = await makeTempDir(t);
  const file = join(dir, "long-error.sql");
  await writeFile(file, "SELECT 'secret_sql_text';\n", "utf8");
  const fake = makeFakeClient(() => Promise.reject(new Error(`pw-secret denied ${"x".repeat(2000)}`)));
  const res = await createDbDriver({ sqlFactory: () => fake }).runImport({
    ...BASE_INPUT,
    requestId: "l1",
    password: "pw-secret",
    localPath: file,
  });
  assert.equal(res.ok, false);
  assert.equal(res.error.length, 1000);
  assert.match(res.error, /\[REDACTED\]/);
  assert.ok(!res.error.includes("pw-secret"));
  assert.ok(!res.error.includes("secret_sql_text"));
  assert.equal(res.statements, 1);
  assert.equal(res.executed, 0);
  assert.equal(res.failedStatement, 1);
  assert.equal(res.failedLine, 1);
  assert.equal(res.affectedRows, 0);
  assert.equal(res.cancelled, false);
  assert.equal(res.timedOut, false);
  assert.equal(fake.closed, 1);
});

test("runImport reports PostgreSQL meta commands and shares active table with runQuery", async (t) => {
  const dir = await makeTempDir(t);
  const metaFile = join(dir, "meta.sql");
  await writeFile(metaFile, "\\connect other_db\nSELECT 1;\n", "utf8");
  const metaRes = await createDbDriver({ sqlFactory: () => makeFakeClient() }).runImport({
    ...BASE_INPUT,
    requestId: "pg1",
    kind: "postgres",
    port: 5432,
    localPath: metaFile,
  });
  assert.equal(metaRes.ok, false);
  assert.match(metaRes.error, /不支持 psql 元命令/);
  assert.match(metaRes.error, /第 1 行/);
  assert.ok(!metaRes.error.includes("other_db"));
  assert.equal(metaRes.statements, 0);

  const sqlFile = join(dir, "shared.sql");
  await writeFile(sqlFile, "SELECT 1;\n", "utf8");
  const fake = makeFakeClient(() => makeHangingQuery());
  const driver = createDbDriver({ sqlFactory: () => fake });
  const queryPending = driver.runQuery({
    ...BASE_INPUT,
    requestId: "shared",
    sql: "SELECT 1",
  });
  const importRes = await driver.runImport({
    ...BASE_INPUT,
    requestId: "shared",
    localPath: sqlFile,
  });
  assert.equal(importRes.ok, false);
  assert.equal(importRes.error, "requestId 正在执行中");
  assert.equal(driver.cancelAll(), 1);
  const queryRes = await queryPending;
  assert.equal(queryRes.cancelled, true);
  assert.equal(driver.cancelAll(), 0);
});
