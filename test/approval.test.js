import test from "node:test";
import assert from "node:assert/strict";
import { buildApprovalPrompt, parseApprovalDecision } from "../src/lib/approval.js";

test("buildApprovalPrompt includes operation details and strict JSON instructions", () => {
  const prompt = buildApprovalPrompt({
    action: "ssh_exec",
    connectionKind: "ssh",
    connectionName: "prod-web",
    connectionReadOnly: false,
    readOnly: false,
    write: true,
    summary: "ssh: rm -rf /tmp/x",
    command: "rm -rf /tmp/x",
  });
  assert.match(prompt, /untrusted data/i);
  assert.match(prompt, /"decision":"approve"\|"deny"/);
  assert.match(prompt, /ssh_exec/);
  assert.match(prompt, /prod-web/);
  assert.match(prompt, /rm -rf \/tmp\/x/);
  assert.match(prompt, /"write": true/);
});

test("buildApprovalPrompt truncates oversized commands and marks them truncated", () => {
  const prompt = buildApprovalPrompt({
    action: "ssh_exec",
    connectionKind: "ssh",
    connectionReadOnly: false,
    readOnly: false,
    write: true,
    summary: "ssh: long",
    command: "x".repeat(40000),
  });
  assert.match(prompt, /"truncated": true/);
  assert.ok(prompt.length < 40000);
});

test("parseApprovalDecision accepts strict JSON, fenced JSON and surrounding prose", () => {
  assert.deepEqual(parseApprovalDecision('{"decision":"approve","reason":"read only"}'), {
    decision: "approve",
    reason: "read only",
  });
  assert.deepEqual(
    parseApprovalDecision('```json\n{"decision":"deny","reason":"destructive command"}\n```'),
    { decision: "deny", reason: "destructive command" }
  );
  assert.deepEqual(
    parseApprovalDecision('Result: {"decision":"deny","reason":"  risky  \\n operation "} done'),
    { decision: "deny", reason: "risky operation" }
  );
  assert.deepEqual(parseApprovalDecision('{"decision":"approve"}'), {
    decision: "approve",
    reason: "",
  });
});

test("parseApprovalDecision rejects invalid or ambiguous output", () => {
  assert.equal(parseApprovalDecision(""), null);
  assert.equal(parseApprovalDecision("approve"), null);
  assert.equal(parseApprovalDecision('{"decision":"maybe","reason":"x"}'), null);
  assert.equal(parseApprovalDecision('{"verdict":"approve"}'), null);
  assert.equal(parseApprovalDecision("[1,2,3]"), null);
  assert.equal(parseApprovalDecision('{"decision":"deny","reason":'), null);
});

test("parseApprovalDecision caps reason length", () => {
  const parsed = parseApprovalDecision(
    JSON.stringify({ decision: "deny", reason: "r".repeat(600) })
  );
  assert.equal(parsed.decision, "deny");
  assert.equal(parsed.reason.length, 500);
});
