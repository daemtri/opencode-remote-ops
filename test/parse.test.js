import test from "node:test";
import assert from "node:assert/strict";
import {
  truncateText,
  formatDbResult,
  formatExecResult,
  formatRedisResult,
  formatS3Result,
} from "../src/lib/parse.js";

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

test("formatS3Result renders list, stat, read, write, delete and presign results", () => {
  const listOut = formatS3Result({
    action: "list",
    result: {
      objects: [{ key: "a.txt", size: 3, lastModified: "2026-01-02T03:04:05.000Z", etag: '"e"' }],
      isTruncated: true,
      nextStartAfter: "a.txt",
    },
  });
  assert.equal(listOut.truncated, true);
  assert.match(listOut.text, /objects: 1/);
  assert.match(listOut.text, /a\.txt \| 3 \| 2026-01-02T03:04:05\.000Z \| "e"/);
  assert.match(listOut.text, /truncated: true/);
  assert.match(listOut.text, /nextStartAfter: a\.txt/);

  const statOut = formatS3Result({
    action: "stat",
    result: {
      key: "k",
      size: 42,
      type: "file",
      etag: '"e"',
      lastModified: "2026-01-02T03:04:05.000Z",
    },
  });
  assert.equal(statOut.truncated, false);
  assert.match(statOut.text, /key: k/);
  assert.match(statOut.text, /size: 42/);
  assert.match(statOut.text, /type: file/);
  assert.match(statOut.text, /etag: "e"/);
  assert.match(statOut.text, /lastModified: 2026-01-02T03:04:05\.000Z/);

  const readOut = formatS3Result({
    action: "read",
    result: { key: "k", offset: 0, bytesRead: 3, binary: false, text: "abc", truncated: false },
  });
  assert.equal(readOut.truncated, false);
  assert.match(readOut.text, /key: k/);
  assert.match(readOut.text, /offset: 0/);
  assert.match(readOut.text, /bytes: 3/);
  assert.match(readOut.text, /binary: false/);
  assert.match(readOut.text, /truncated: false/);
  assert.match(readOut.text, /abc/);

  const binaryOut = formatS3Result({
    action: "read",
    result: { key: "bin", offset: 0, bytesRead: 4, binary: true, hex: "0x0001fffe", truncated: true },
  });
  assert.equal(binaryOut.truncated, true);
  assert.match(binaryOut.text, /binary: true/);
  assert.match(binaryOut.text, /truncated: true/);
  assert.match(binaryOut.text, /hex: 0x0001fffe/);

  const writeOut = formatS3Result({
    action: "write",
    result: { key: "k", bytesWritten: 5, contentType: "text/plain" },
  });
  assert.match(writeOut.text, /key: k/);
  assert.match(writeOut.text, /bytesWritten: 5/);
  assert.match(writeOut.text, /contentType: text\/plain/);

  const deleteOut = formatS3Result({ action: "delete", result: { key: "gone", deleted: true } });
  assert.match(deleteOut.text, /deleted: gone/);

  const presignOut = formatS3Result({
    action: "presign",
    result: { key: "k", method: "GET", url: "https://signed", expiresIn: 3600 },
  });
  assert.match(presignOut.text, /method: GET/);
  assert.match(presignOut.text, /expiresIn: 3600/);
  assert.match(presignOut.text, /url: https:\/\/signed/);
});

test("formatS3Result caps output at maxChars and merges truncation flags", () => {
  const capped = formatS3Result({
    action: "read",
    result: {
      key: "k",
      offset: 0,
      bytesRead: 500,
      binary: false,
      text: "x".repeat(500),
      truncated: false,
    },
    maxChars: 80,
  });
  assert.equal(capped.truncated, true);
  assert.ok(capped.text.length <= 80);

  const merged = formatS3Result({
    action: "write",
    result: { key: "k", bytesWritten: 1 },
    truncated: true,
  });
  assert.equal(merged.truncated, true);
  assert.match(merged.text, /truncated/);

  const emptyList = formatS3Result({ action: "list", result: { objects: [], isTruncated: false } });
  assert.equal(emptyList.truncated, false);
  assert.match(emptyList.text, /objects: 0/);
});
