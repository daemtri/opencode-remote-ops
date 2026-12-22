import test from "node:test";
import assert from "node:assert/strict";
import {
  parseMysqlBatch,
  parsePsqlCsv,
  truncateText,
  formatDbResult,
  formatExecResult,
} from "../src/lib/parse.js";

test("parseMysqlBatch reads the header and rows", () => {
  const out = parseMysqlBatch("id\tname\n1\talice\n2\tbob\n");
  assert.deepEqual(out.columns, ["id", "name"]);
  assert.deepEqual(out.rows, [
    ["1", "alice"],
    ["2", "bob"],
  ]);
});

test("parseMysqlBatch handles empty output and empty fields", () => {
  assert.deepEqual(parseMysqlBatch(""), { columns: [], rows: [] });
  const out = parseMysqlBatch("a\tb\tc\n1\t\t3\n");
  assert.deepEqual(out.columns, ["a", "b", "c"]);
  assert.deepEqual(out.rows, [["1", "", "3"]]);
});

test("parsePsqlCsv handles quotes, commas and newlines", () => {
  const raw = 'id,name,note\n1,"alice, smith","say ""hi"""\n2,bob,"line1\nline2"\n';
  const out = parsePsqlCsv(raw);
  assert.deepEqual(out.columns, ["id", "name", "note"]);
  assert.deepEqual(out.rows, [
    ["1", "alice, smith", 'say "hi"'],
    ["2", "bob", "line1\nline2"],
  ]);
});

test("parsePsqlCsv handles empty output", () => {
  assert.deepEqual(parsePsqlCsv(""), { columns: [], rows: [] });
});

test("truncateText caps text and marks truncation", () => {
  const short = truncateText("hello", 10);
  assert.deepEqual(short, { text: "hello", truncated: false });
  const long = truncateText("abcdefghijklmnopqrstuvwxyz", 10);
  assert.equal(long.truncated, true);
  assert.ok(long.text.length <= 10 + 64);
  assert.ok(long.text.startsWith("abcdefghij"));
  assert.match(long.text, /truncated/i);
});

test("formatDbResult renders columns, rows and truncation markers", () => {
  const res = formatDbResult({
    sql: "SELECT * FROM users",
    columns: ["id", "name"],
    rows: [
      ["1", "alice"],
      ["2", "bob"],
      ["3", "carol"],
    ],
    maxRows: 2,
    maxChars: 10000,
  });
  assert.equal(res.truncated, true);
  assert.equal(res.rowCount, 2);
  assert.match(res.text, /SELECT \* FROM users/);
  assert.match(res.text, /id \| name/);
  assert.match(res.text, /1 \| alice/);
  assert.match(res.text, /2 \| bob/);
  assert.doesNotMatch(res.text, /carol/);
  assert.match(res.text, /truncated/i);
});

test("formatDbResult never exceeds maxChars", () => {
  const rows = Array.from({ length: 50 }, (_, i) => [String(i), "x".repeat(100)]);
  const res = formatDbResult({
    sql: "SELECT * FROM bigtable",
    columns: ["id", "payload"],
    rows,
    maxRows: 200,
    maxChars: 300,
  });
  assert.equal(res.truncated, true);
  assert.ok(res.text.length <= 300);
});

test("formatExecResult includes exit code, stdout and stderr", () => {
  const res = formatExecResult({
    exitCode: 1,
    stdout: "ok line",
    stderr: "boom",
    durationMs: 42,
  });
  assert.match(res.text, /exitCode: 1/);
  assert.match(res.text, /durationMs: 42/);
  assert.match(res.text, /ok line/);
  assert.match(res.text, /boom/);
});

test("formatExecResult reports timeouts and cancellation", () => {
  const timedOut = formatExecResult({ timedOut: true, stdout: "", stderr: "", durationMs: 5 });
  assert.match(timedOut.text, /timed out/i);
  const cancelled = formatExecResult({ cancelled: true, stdout: "", stderr: "", durationMs: 5 });
  assert.match(cancelled.text, /cancelled/i);
});
