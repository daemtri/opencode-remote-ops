import test from "node:test";
import assert from "node:assert/strict";
import { createStatementSplitter, classifySqlStatement, SqlFileError } from "../src/lib/sql-file.js";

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
