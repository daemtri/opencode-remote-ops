import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStatementSplitter,
  classifySqlStatement,
  iterateSqlFileText,
  scanSqlFile,
  SqlFileError,
} from "../src/lib/sql-file.js";

test("MySQL splitter handles quotes, comments, executable comments and DELIMITER", () => {
  const splitter = createStatementSplitter("mysql");
  const out = [];
  out.push(...splitter.push("-- lead\nSELECT 'a;b', \"c\\\"d\", `e;f` FROM t;\n"));
  out.push(...splitter.push("/*!40101 SET NAMES utf8mb4 */;\n# hash\nDELIMITER $$\n"));
  out.push(...splitter.push("CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND$$\n"));
  out.push(...splitter.push("DELIMITER ;\nSELECT 2"));
  out.push(...splitter.end());
  assert.deepEqual(out.map((s) => s.text), [
    "SELECT 'a;b', \"c\\\"d\", `e;f` FROM t",
    "/*!40101 SET NAMES utf8mb4 */",
    "CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND",
    "SELECT 2",
  ]);
  assert.deepEqual(out.map((s) => s.line), [2, 3, 6, 11]);
  assert.equal(classifySqlStatement(out[1].text), "other");
  assert.equal(classifySqlStatement("insert into t values (1)"), "insert");
  assert.equal(classifySqlStatement("WITH x AS (SELECT 1) SELECT * FROM x"), "select");
  assert.equal(classifySqlStatement("REPLACE INTO t VALUES (1)"), "insert");
});

test("PostgreSQL splitter handles nested comments, E-strings, dollar quotes and rejects COPY/meta", () => {
  const splitter = createStatementSplitter("postgres");
  const a = splitter.push("/* outer /* inner */ */\nE'a\\'b'::text;\n");
  const b = splitter.push("CREATE FUNCTION f() RETURNS int AS $fn$ SELECT 1; $fn$ LANGUAGE sql;\n");
  const c = splitter.push("/* only comment */\n-- tail\n");
  const d = splitter.end();
  assert.deepEqual([...a, ...b, ...c, ...d].map((s) => s.text), [
    "E'a\\'b'::text",
    "CREATE FUNCTION f() RETURNS int AS $fn$ SELECT 1; $fn$ LANGUAGE sql",
  ]);
  assert.throws(() => createStatementSplitter("postgres").push("COPY public.t (a) FROM stdin;\n"), (e) => e instanceof SqlFileError && e.code === "UNSUPPORTED_COPY" && e.line === 1);
  assert.throws(() => createStatementSplitter("postgres").push("\\connect db\nSELECT 1;"), (e) => e instanceof SqlFileError && e.code === "UNSUPPORTED_META" && e.line === 1);
  assert.throws(() => createStatementSplitter("oracle"), TypeError);
});

test("splitter is invariant across arbitrary chunk boundaries and enforces statement size", () => {
  const sql = "CREATE TABLE t (id INT);\r\nINSERT INTO t VALUES ('a;b''c');\r\nSELECT 2;\r\n";
  const whole = createStatementSplitter("mysql").push(sql);
  const splitter = createStatementSplitter("mysql");
  const parts = [];
  for (let i = 0; i < sql.length; i += 3) parts.push(...splitter.push(sql.slice(i, i + 3)));
  parts.push(...splitter.end());
  assert.deepEqual(parts, whole);
  assert.throws(
    () => createStatementSplitter("mysql", { maxStatementChars: 5 }).push("SELECT 123456;"),
    (e) => e instanceof SqlFileError && e.code === "STATEMENT_TOO_LARGE" && e.line === 1
  );
});

test("PostgreSQL COPY detection respects identifier boundaries and unterminated dollar quotes", () => {
  assert.throws(
    () => createStatementSplitter("postgres").push("COPY foo$bar$baz (a) FROM stdin;\n"),
    (e) => e instanceof SqlFileError && e.code === "UNSUPPORTED_COPY" && e.line === 1
  );
  const unterminatedDollar = createStatementSplitter("postgres");
  unterminatedDollar.push("COPY t $x$ (a) FROM stdin;\n");
  assert.throws(
    () => unterminatedDollar.end(),
    (e) => e instanceof SqlFileError && e.code === "UNSUPPORTED_COPY" && e.line === 1
  );
  assert.deepEqual(
    createStatementSplitter("postgres").push("COPY (SELECT $q$FROM stdin$q$) TO STDOUT;\n"),
    [{ text: "COPY (SELECT $q$FROM stdin$q$) TO STDOUT", line: 1 }]
  );
});

test("PostgreSQL meta commands are rejected at line start even inside an open statement", () => {
  assert.throws(
    () => createStatementSplitter("postgres").push("SELECT 1\n\\g\n"),
    (e) => e instanceof SqlFileError && e.code === "UNSUPPORTED_META" && e.line === 2
  );
  assert.deepEqual(createStatementSplitter("postgres").push("SELECT '\\connect';\n"), [
    { text: "SELECT '\\connect'", line: 1 },
  ]);
});

test("scanSqlFile summarizes counts, destructive flags and BOM/CRLF files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-sql-"));
  try {
    const file = join(dir, "dump.sql");
    const text = "\uFEFFCREATE TABLE t (id INT);\r\nINSERT INTO t VALUES (1),(2);\r\n-- c\r\nSELECT * FROM t;";
    await writeFile(file, text, "utf8");
    const scanned = await scanSqlFile(file, "mysql");
    assert.deepEqual(scanned, {
      ok: true,
      bytes: Buffer.byteLength(text, "utf8"),
      statements: 3,
      counts: { create: 1, alter: 0, drop: 0, truncate: 0, delete: 0, update: 0, insert: 1, select: 1, other: 0 },
      destructive: false,
    });
    const destructive = join(dir, "d.sql");
    await writeFile(destructive, "DROP TABLE t;\nDELETE FROM t;\n", "utf8");
    const d = await scanSqlFile(destructive, "mysql");
    assert.equal(d.destructive, true);
    assert.equal(d.counts.drop, 1);
    assert.equal(d.counts.delete, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scanSqlFile reports fixed error codes without leaking SQL text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-sql-"));
  try {
    const missing = await scanSqlFile(join(dir, "nope.sql"), "mysql");
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "READ_FAILED");
    assert.equal(missing.error, "读取 SQL 文件失败：文件不存在或不是常规文件");
    const empty = join(dir, "empty.sql");
    await writeFile(empty, "-- only comment\n\n", "utf8");
    const emptyRes = await scanSqlFile(empty, "mysql");
    assert.equal(emptyRes.code, "EMPTY_FILE");
    assert.equal(emptyRes.error, "SQL 文件不包含可执行语句");
    const bad = join(dir, "bad.sql");
    await writeFile(bad, Buffer.from([0x53, 0x45, 0x4c, 0x45, 0x43, 0x54, 0x20, 0xc3, 0x28]));
    const badRes = await scanSqlFile(bad, "mysql");
    assert.equal(badRes.code, "INVALID_ENCODING");
    assert.equal(badRes.error, "SQL 文件必须是合法的 UTF-8 文本且不能包含 NUL 字符");
    const nul = join(dir, "nul.sql");
    await writeFile(nul, Buffer.from("SELECT 1;\u0000", "utf8"));
    const nulRes = await scanSqlFile(nul, "mysql");
    assert.equal(nulRes.code, "INVALID_ENCODING");
    assert.equal(nulRes.error, "SQL 文件必须是合法的 UTF-8 文本且不能包含 NUL 字符");
    const copy = join(dir, "copy.sql");
    await writeFile(copy, "COPY public.t (a) FROM stdin;\nsecret_data_row\n\\.\n", "utf8");
    const copied = await scanSqlFile(copy, "postgres");
    assert.equal(copied.ok, false);
    assert.equal(copied.code, "UNSUPPORTED_COPY");
    assert.equal(copied.error, "不支持 PostgreSQL COPY ... FROM stdin 数据块，请使用 INSERT 格式导出（如 pg_dump --inserts）（第 1 行）");
    assert.ok(!copied.error.includes("secret_data_row"));
    assert.ok(!copied.error.includes("COPY public.t"));
    const bigPath = join(dir, "big.sql");
    await writeFile(bigPath, "SELECT 1;\n" + "x".repeat(20), "utf8");
    const big = await scanSqlFile(bigPath, "mysql", { maxBytes: 10 });
    assert.equal(big.code, "FILE_TOO_LARGE");
    assert.equal(big.error, "SQL 文件超过大小上限（1 GiB）");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("iterateSqlFileText streams strict UTF-8 chunks across boundaries and rejects bad files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-sql-"));
  try {
    const boundary = join(dir, "boundary.sql");
    // BOM (3 bytes) + 65532 ASCII bytes puts the 3-byte "中" across the 64 KiB chunk boundary.
    const filler = "x".repeat(65532);
    const text = "\uFEFF" + filler + "中\r\nSELECT 'é';\n";
    await writeFile(boundary, text, "utf8");
    const collect = async (path, options) => {
      const chunks = [];
      for await (const chunk of iterateSqlFileText(path, options)) chunks.push(chunk);
      return chunks;
    };
    const chunks = await collect(boundary);
    assert.ok(chunks.length >= 2);
    assert.equal(chunks.join(""), text.slice(1));
    for (const chunk of chunks) assert.ok(!chunk.startsWith("\uFEFF"));
    const scanned = await scanSqlFile(boundary, "mysql");
    assert.equal(scanned.ok, true);
    assert.equal(scanned.bytes, Buffer.byteLength(text, "utf8"));
    assert.equal(scanned.statements, 1);
    assert.equal(scanned.counts.other, 1);

    await assert.rejects(collect(join(dir, "missing.sql")), (e) => e instanceof SqlFileError && e.code === "READ_FAILED" && e.message === "读取 SQL 文件失败：文件不存在或不是常规文件");
    const sub = join(dir, "sub");
    await mkdir(sub);
    await assert.rejects(collect(sub), (e) => e instanceof SqlFileError && e.code === "READ_FAILED");

    const bad = join(dir, "bad.sql");
    await writeFile(bad, Buffer.from([0x53, 0xc3, 0x28]));
    await assert.rejects(collect(bad), (e) => e instanceof SqlFileError && e.code === "INVALID_ENCODING");

    const nul = join(dir, "nul.sql");
    await writeFile(nul, "SELECT 1;\u0000", "utf8");
    await assert.rejects(collect(nul), (e) => e instanceof SqlFileError && e.code === "INVALID_ENCODING");

    const big = join(dir, "big.sql");
    await writeFile(big, "SELECT 1;", "utf8");
    await assert.rejects(collect(big, { maxBytes: 3 }), (e) => e instanceof SqlFileError && e.code === "FILE_TOO_LARGE");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scanSqlFile handles bad input, meta commands, statement limits and unterminated tail", async () => {
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-sql-"));
  try {
    assert.deepEqual(await scanSqlFile("x.sql", "oracle"), { ok: false, code: "BAD_INPUT", error: "SQL 文件参数无效" });
    assert.equal((await scanSqlFile(123, "mysql")).code, "BAD_INPUT");

    const meta = join(dir, "meta.sql");
    await writeFile(meta, "SELECT 1;\n\\connect secret_db\n", "utf8");
    const metaRes = await scanSqlFile(meta, "postgres");
    assert.equal(metaRes.ok, false);
    assert.equal(metaRes.code, "UNSUPPORTED_META");
    assert.equal(metaRes.error, "不支持 psql 元命令（第 2 行）");
    assert.ok(!metaRes.error.includes("secret_db"));

    const large = join(dir, "large.sql");
    await writeFile(large, "SELECT 1234567890;", "utf8");
    const largeRes = await scanSqlFile(large, "mysql", { maxStatementChars: 5 });
    assert.equal(largeRes.code, "STATEMENT_TOO_LARGE");
    assert.equal(largeRes.error, "SQL 语句超过单条大小上限（64M 字符）（第 1 行）");
    assert.ok(!largeRes.error.includes("1234567890"));

    const tail = join(dir, "tail.sql");
    await writeFile(tail, "/*!40101 SET NAMES utf8mb4 */;\nWITH x AS (SELECT 1) SELECT * FROM x", "utf8");
    const tailRes = await scanSqlFile(tail, "mysql");
    assert.equal(tailRes.ok, true);
    assert.equal(tailRes.statements, 2);
    assert.equal(tailRes.counts.other, 1);
    assert.equal(tailRes.counts.select, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
