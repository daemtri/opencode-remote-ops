import test from "node:test";
import assert from "node:assert/strict";
import audit from "../gui/lib/audit.js";

const { pushAudit, makeOutputSummary, buildAuditExport, auditExportFileName } = audit;

test("pushAudit appends without mutating and keeps the newest entries", () => {
  const original = [{ id: "a" }, { id: "b" }];
  const next = pushAudit(original, { id: "c" }, 3);
  assert.deepEqual(original.map((e) => e.id), ["a", "b"]);
  assert.deepEqual(next.map((e) => e.id), ["a", "b", "c"]);

  const capped = pushAudit(next, { id: "d" }, 3);
  assert.deepEqual(capped.map((e) => e.id), ["b", "c", "d"]);
});

test("pushAudit defaults to keeping 500 entries", () => {
  let list = [];
  for (let i = 0; i < 501; i++) list = pushAudit(list, { id: i });
  assert.equal(list.length, 500);
  assert.equal(list[0].id, 1);
  assert.equal(list[499].id, 500);
});

test("pushAudit tolerates missing or invalid lists and limits", () => {
  assert.deepEqual(pushAudit(null, { id: "a" }).map((e) => e.id), ["a"]);
  assert.deepEqual(pushAudit([1, 2], 3, 1), [3]);
});

test("makeOutputSummary redacts secrets and caps length", () => {
  const summary = makeOutputSummary("PGPASSWORD=topsecret\n" + "x".repeat(100), 40);
  assert.ok(!summary.includes("topsecret"));
  assert.ok(summary.includes("[REDACTED]"));
  assert.ok(summary.length <= 40);
  assert.ok(summary.endsWith("…"));
  assert.equal(makeOutputSummary(null), "");
});

test("buildAuditExport wraps entries in a versioned JSON document", () => {
  const entries = [{ id: "a", ts: 1, status: "ok" }, { id: "b", ts: 2, status: "error" }];
  const now = Date.UTC(2026, 11, 25, 15, 30, 45);
  const text = buildAuditExport(entries, now);
  assert.ok(text.endsWith("\n"));
  const parsed = JSON.parse(text);
  assert.equal(parsed.format, "remote-ops.audit.v1");
  assert.equal(parsed.exportedAt, "2026-12-25T15:30:45.000Z");
  assert.equal(parsed.count, 2);
  assert.deepEqual(parsed.entries, entries);
  assert.equal(JSON.parse(buildAuditExport(null, now)).count, 0);
  assert.equal(auditExportFileName(now), "remote-ops-audit-20261225-153045.json");
});
