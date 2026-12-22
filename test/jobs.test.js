import test from "node:test";
import assert from "node:assert/strict";
import { createJobStore } from "../src/lib/jobs.js";

test("a job is claimed by exactly one poller", () => {
  const store = createJobStore();
  const job = store.add({ action: "ssh_exec", connectionId: "c1", payload: { command: "ls" }, needsConfirm: false });

  const first = store.poll("win-a", []);
  assert.equal(first.requests.length, 1);
  assert.equal(first.requests[0].id, job.id);
  assert.equal(first.requests[0].action, "ssh_exec");
  assert.equal(first.requests[0].payload.command, "ls");

  const second = store.poll("win-b", []);
  assert.equal(second.requests.length, 0);

  const again = store.poll("win-a", []);
  assert.equal(again.requests.length, 0);
});

test("completing a job resolves its promise", async () => {
  const store = createJobStore();
  const job = store.add({ action: "ssh_exec", connectionId: "c1", payload: { command: "ls" }, needsConfirm: false });
  store.poll("win-a", []);
  assert.equal(store.complete(job.id, { ok: true, exitCode: 0 }), true);
  assert.deepEqual(await job.promise, { ok: true, exitCode: 0 });
});

test("cancelling a job rejects its promise and reports it to the runner", async () => {
  const store = createJobStore();
  const job = store.add({ action: "ssh_exec", connectionId: "c1", payload: { command: "sleep 99" }, needsConfirm: false });
  store.poll("win-a", []);
  assert.equal(store.cancel(job.id, "aborted"), true);
  await assert.rejects(job.promise, /aborted/);
  const poll = store.poll("win-a", [job.id]);
  assert.deepEqual(poll.cancelled, [job.id]);
  const poll2 = store.poll("win-a", [job.id]);
  assert.deepEqual(poll2.cancelled, []);
});

test("completing after cancel is ignored", () => {
  const store = createJobStore();
  const job = store.add({ action: "ssh_exec", connectionId: "c1", payload: {}, needsConfirm: false });
  store.poll("win-a", []);
  store.cancel(job.id, "aborted");
  assert.equal(store.complete(job.id, { ok: true }), false);
});

test("poll only offers jobs whose connection the poller has connected", () => {
  const store = createJobStore();
  const a = store.add({ action: "ssh_exec", connectionId: "c1", payload: {}, needsConfirm: false });
  const b = store.add({ action: "ssh_exec", connectionId: "c2", payload: {}, needsConfirm: false });
  const res = store.poll("win-a", [], ["c2"]);
  assert.deepEqual(res.requests.map((r) => r.id), [b.id]);
  assert.equal(store.has(a.id), true);
  const res2 = store.poll("win-b", [], ["c1"]);
  assert.deepEqual(res2.requests.map((r) => r.id), [a.id]);
});

test("invalid payloads are rejected from the queue", () => {
  const store = createJobStore();
  assert.throws(() => store.add({ action: "nope", connectionId: "c1", payload: {}, needsConfirm: false }), /action/i);
});
