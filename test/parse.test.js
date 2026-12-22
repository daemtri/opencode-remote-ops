import test from "node:test";
import assert from "node:assert/strict";
import { truncateText, formatDbResult, formatExecResult, formatRedisResult } from "../src/lib/parse.js";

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

test("formatRedisResult renders command, result and truncation", () => {
  const out = formatRedisResult({ args: ["GET", "user:1"], resultText: '"alice"' });
  assert.equal(out.text, 'command: GET user:1\nresult: "alice"');
  assert.equal(out.truncated, false);
  const spaced = formatRedisResult({ args: ["SET", "k", "hello world"], resultText: '"OK"' });
  assert.equal(spaced.text, 'command: SET k "hello world"\nresult: "OK"');
  const nil = formatRedisResult({ args: ["GET", "k"], resultText: "(nil)" });
  assert.equal(nil.text.includes("(nil)"), true);
  const truncated = formatRedisResult({ args: ["GET", "k"], resultText: '"x"', truncated: true });
  assert.match(truncated.text, /truncated/i);
  assert.equal(truncated.truncated, true);
  const capped = formatRedisResult({ args: ["GET", "k"], resultText: "x".repeat(500), maxChars: 80 });
  assert.equal(capped.truncated, true);
  assert.ok(capped.text.length <= 80);
});
