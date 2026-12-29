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

test("redis_command is a supported connection-bound action", () => {
  const store = createJobStore();
  const job = store.add({
    action: "redis_command",
    connectionId: "r1",
    payload: { args: ["GET", "k"], timeoutSec: 5 },
    needsConfirm: false,
  });
  const res = store.poll("win-a", [], ["r1"]);
  assert.equal(res.requests.length, 1);
  assert.equal(res.requests[0].id, job.id);
  assert.equal(res.requests[0].action, "redis_command");
  assert.deepEqual(res.requests[0].payload.args, ["GET", "k"]);
});

test("db_schema and list_connections are supported actions", () => {
  const store = createJobStore();
  const schema = store.add({ action: "db_schema", connectionId: "c1", payload: { table: "users" }, needsConfirm: false });
  const list = store.add({ action: "list_connections", connectionId: "", payload: {}, needsConfirm: false });
  const res = store.poll("win-a", [], ["c1"]);
  assert.deepEqual(res.requests.map((r) => r.id).sort(), [schema.id, list.id].sort());
  assert.equal(res.requests.find((r) => r.id === schema.id).action, "db_schema");
  assert.equal(res.requests.find((r) => r.id === list.id).action, "list_connections");
});

test("list_connections is claimable even when no connection is connected", () => {
  const store = createJobStore();
  const list = store.add({ action: "list_connections", connectionId: "", payload: {}, needsConfirm: false });
  const res = store.poll("win-a", [], []);
  assert.deepEqual(res.requests.map((r) => r.id), [list.id]);
});

test("add_connection is a supported global action claimable without connections", () => {
  const store = createJobStore();
  const job = store.add({ action: "add_connection", connectionId: "", payload: { kind: "ssh" }, needsConfirm: false });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5000;
    const res = store.poll("win-a", [], []);
    assert.deepEqual(res.requests.map((r) => r.id), [job.id]);
    assert.equal(res.requests[0].action, "add_connection");
    assert.equal(res.requests[0].connectionId, "");
  } finally {
    Date.now = realNow;
  }
});

test("update_connection is a supported global action claimable without connections", () => {
  const store = createJobStore();
  const job = store.add({ action: "update_connection", connectionId: "c-1", payload: { kind: "sql" }, needsConfirm: false });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5000;
    const res = store.poll("win-a", [], []);
    assert.deepEqual(res.requests.map((r) => r.id), [job.id]);
    assert.equal(res.requests[0].action, "update_connection");
    assert.equal(res.requests[0].connectionId, "c-1");
  } finally {
    Date.now = realNow;
  }
});

test("a job for an unconnected connection fails after the grace period", async () => {
  const store = createJobStore();
  const job = store.add({ action: "ssh_exec", connectionId: "c1", payload: {}, needsConfirm: false });
  const immediate = store.poll("win-a", [], []);
  assert.deepEqual(immediate.requests, []);
  assert.equal(store.has(job.id), true);

  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5000;
    const later = store.poll("win-a", [], []);
    assert.deepEqual(later.requests, []);
    await assert.rejects(job.promise, /右侧面板/);
    assert.equal(store.has(job.id), false);
  } finally {
    Date.now = realNow;
  }
});

test("list_connections is not expired by the unconnected grace period", () => {
  const store = createJobStore();
  const list = store.add({ action: "list_connections", connectionId: "", payload: {}, needsConfirm: false });
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + 5000;
    const res = store.poll("win-a", [], []);
    assert.deepEqual(res.requests.map((r) => r.id), [list.id]);
  } finally {
    Date.now = realNow;
  }
});

test("job ids do not collide across independent stores in the same millisecond", () => {
  const a = createJobStore();
  const b = createJobStore();
  const realNow = Date.now;
  try {
    Date.now = () => 1790000000000;
    const jobA = a.add({ action: "ssh_exec", connectionId: "c1", payload: {}, needsConfirm: false });
    const jobB = b.add({ action: "ssh_exec", connectionId: "c1", payload: {}, needsConfirm: false });
    assert.notEqual(jobA.id, jobB.id);
  } finally {
    Date.now = realNow;
  }
});

test("cancelling a job that was never claimed does not leave a stale cancellation", () => {
  const store = createJobStore();
  const job = store.add({ action: "ssh_exec", connectionId: "c1", payload: {}, needsConfirm: false });
  store.cancel(job.id, "aborted");
  const res = store.poll("win-a", [job.id]);
  assert.deepEqual(res.cancelled, []);
});

test("all six S3 actions are connection-bound jobs polled by connection id", () => {
  const store = createJobStore();
  const actions = ["s3_list", "s3_stat", "s3_read", "s3_write", "s3_delete", "s3_presign"];
  const jobs = actions.map((action) =>
    store.add({
      action,
      connectionId: "s3c",
      payload: { key: "k", timeoutSec: 5 },
      needsConfirm: action === "s3_write" || action === "s3_delete",
    })
  );
  const other = store.poll("win-a", [], ["other"]);
  assert.deepEqual(other.requests, []);

  const res = store.poll("win-a", [], ["s3c"]);
  assert.deepEqual(res.requests.map((r) => r.action).sort(), actions.slice().sort());
  for (const job of jobs) {
    const req = res.requests.find((r) => r.id === job.id);
    assert.ok(req, job.action);
    assert.equal(req.connectionId, "s3c");
    assert.equal(req.needsConfirm, job.action === "s3_write" || job.action === "s3_delete");
  }
});

test("S3 write and delete jobs preserve needsConfirm while read actions stay read-only", () => {
  const store = createJobStore();
  for (const action of ["s3_list", "s3_stat", "s3_read", "s3_presign"]) {
    const job = store.add({ action, connectionId: "s3c", payload: { key: "k" }, needsConfirm: false });
    assert.equal(job.needsConfirm, false, action);
  }
  for (const action of ["s3_write", "s3_delete"]) {
    const job = store.add({ action, connectionId: "s3c", payload: { key: "k" }, needsConfirm: true });
    assert.equal(job.needsConfirm, true, action);
  }
});

test("db_export and db_import are supported actions", async () => {
  const store = createJobStore();
  const exported = store.add({
    action: "db_export",
    connectionId: "c1",
    payload: { localPath: "/tmp/x.sql", tables: [], includeSchema: true, includeData: true, timeoutSec: 600 },
    needsConfirm: true,
    meta: { readOnly: true, reason: "sql export" },
  });
  const imported = store.add({
    action: "db_import",
    connectionId: "c1",
    payload: { localPath: "/tmp/x.sql", timeoutSec: 600 },
    needsConfirm: true,
    meta: { readOnly: false, forceManual: true, reason: "sql import" },
  });
  const res = store.poll("win-a", [], ["c1"]);
  assert.deepEqual(res.requests.map((r) => r.id).sort(), [exported.id, imported.id].sort());
  assert.equal(res.requests.find((r) => r.id === exported.id).action, "db_export");
  assert.equal(res.requests.find((r) => r.id === imported.id).action, "db_import");
  assert.equal(store.complete(exported.id, { ok: true }), true);
  assert.equal(store.complete(imported.id, { ok: true }), true);
  assert.deepEqual(await exported.promise, { ok: true });
  assert.deepEqual(await imported.promise, { ok: true });
});

test("SSH transfer actions are connection-bound jobs and preserve confirmation and meta", () => {
  const store = createJobStore();
  for (const action of ["ssh_upload", "ssh_download"]) {
    const job = store.add({
      action,
      connectionId: "c1",
      payload: { localPath: "a.txt", remotePath: "/srv/a.txt", timeoutSec: 300 },
      needsConfirm: true,
      meta: { readOnly: action === "ssh_download" },
    });
    assert.equal(job.needsConfirm, true, action);
    assert.equal(job.meta.readOnly, action === "ssh_download", action);
  }
  const res = store.poll("win-a", [], ["c1"]);
  assert.deepEqual(res.requests.map((r) => r.action).sort(), ["ssh_download", "ssh_upload"]);
});
