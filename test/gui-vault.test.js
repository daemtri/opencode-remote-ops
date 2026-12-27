import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { catalogs } from "../test-support/i18n.js";

const require = createRequire(import.meta.url);
const messages = require("../gui/lib/messages.js");
const vault = require("../gui/lib/vault.js");

function format(template, args) {
  const text = String(template);
  if (!args) return text;
  return text.replace(/\{\{(\w+)\}\}/g, (_, name) => {
    const value = args[name];
    return value === undefined || value === null ? "" : String(value);
  });
}

function makeT() {
  return (key, args) => format(catalogs.en[key] ?? key, args);
}

const t = makeT();
messages.setTranslator(t);

const SHORT_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n";
const BASE = { tags: [], approvalScope: "inherit", readOnly: false };

function sshConn(id, name, extra = {}) {
  return {
    id,
    name,
    kind: "ssh",
    host: "10.0.0.5",
    port: 22,
    username: "deploy",
    auth: "key",
    ...BASE,
    ...extra,
  };
}

function mysqlConn(id, name, extra = {}) {
  return {
    id,
    name,
    kind: "mysql",
    dbHost: "db.local",
    dbPort: 3306,
    dbName: "app",
    dbUser: "app",
    sshTunnel: "",
    ...BASE,
    ...extra,
  };
}

function s3Conn(id, name, extra = {}) {
  return {
    id,
    name,
    kind: "s3",
    s3Endpoint: "",
    s3Region: "us-east-1",
    s3Bucket: "bucket",
    s3AccessKeyId: "AKIA123",
    s3VirtualHostedStyle: false,
    ...BASE,
    ...extra,
  };
}

function sshEntry(id, name, extra = {}) {
  return {
    id,
    name,
    kind: "ssh",
    host: "10.0.0.5",
    port: 22,
    username: "deploy",
    auth: "key",
    ...BASE,
    secrets: { sshKey: SHORT_KEY },
    ...extra,
  };
}

function mysqlEntry(id, name, extra = {}) {
  return {
    id,
    name,
    kind: "mysql",
    dbHost: "db.local",
    dbPort: 3306,
    dbName: "app",
    dbUser: "app",
    sshTunnel: "",
    ...BASE,
    secrets: { dbPassword: "pw" },
    ...extra,
  };
}

function mysqlTunnelEntry(id, name, tunnelId, extra = {}) {
  return mysqlEntry(id, name, { sshTunnel: tunnelId, ...extra });
}

function s3Entry(id, name, extra = {}) {
  return {
    id,
    name,
    kind: "s3",
    s3Endpoint: "",
    s3Region: "us-east-1",
    s3Bucket: "bucket",
    s3AccessKeyId: "AKIA123",
    s3VirtualHostedStyle: false,
    ...BASE,
    secrets: { s3SecretAccessKey: "s3-secret" },
    ...extra,
  };
}

function payloadOf(connections) {
  return {
    format: "remote-ops.accounts",
    version: 1,
    exportedAt: "2026-12-27T00:00:00.000Z",
    connections,
  };
}

test("vault export helpers expose constants and a UTC file name", () => {
  assert.equal(vault.ACCOUNTS_FORMAT, "remote-ops.accounts");
  assert.equal(vault.ACCOUNTS_VERSION, 1);
  assert.equal(vault.MAX_VAULT_CONNECTIONS, 500);
  assert.equal(vault.MAX_VAULT_SECRET_CHARS, 65536);
  assert.equal(vault.MAX_VAULT_PAYLOAD_BYTES, 4194304);
  assert.equal(vault.vaultExportFileName(Date.UTC(2026, 11, 27, 8, 5, 9)), "remote-ops-accounts-20261227-080509.json");
  assert.equal(vault.isValidVaultPassphrase("12345678"), true);
  assert.equal(vault.isValidVaultPassphrase("1234567"), false);
  assert.equal(vault.isValidVaultPassphrase("x".repeat(1024)), true);
  assert.equal(vault.isValidVaultPassphrase("x".repeat(1025)), false);
  assert.equal(vault.isValidVaultPassphrase(12345678), false);
});

test("resolveExportSelection locks SSH tunnel dependencies and filters blocked or unknown ids", () => {
  const connections = [
    sshConn("c1", "bastion"),
    mysqlConn("c2", "app-db", { sshTunnel: "c1" }),
    { ...mysqlConn("c3", "cache"), kind: "redis", dbPort: 6379, dbName: "0", dbUser: "", sshTunnel: "" },
    s3Conn("c4", "bucket"),
    mysqlConn("c5", "broken", { sshTunnel: "missing" }),
  ];
  const all = vault.resolveExportSelection(
    connections,
    connections.map((c) => c.id)
  );
  assert.deepEqual(all.selectedIds, ["c1", "c2", "c3", "c4"]);
  assert.deepEqual(all.lockedIds, ["c1"]);
  assert.deepEqual(all.blockedIds, ["c5"]);

  const onlyTunneled = vault.resolveExportSelection(connections, ["c2"]);
  assert.deepEqual(onlyTunneled.selectedIds, ["c1", "c2"]);
  assert.deepEqual(onlyTunneled.lockedIds, ["c1"]);
  assert.deepEqual(onlyTunneled.blockedIds, ["c5"]);

  const onlySsh = vault.resolveExportSelection(connections, ["c1"]);
  assert.deepEqual(onlySsh.selectedIds, ["c1"]);
  assert.deepEqual(onlySsh.lockedIds, []);

  const filtered = vault.resolveExportSelection(connections, ["c5", "x", "c2", "c2"]);
  assert.deepEqual(filtered.selectedIds, ["c1", "c2"]);
  assert.deepEqual(filtered.lockedIds, ["c1"]);
  assert.deepEqual(filtered.blockedIds, ["c5"]);

  const blockedOnly = vault.resolveExportSelection(connections, ["c5"]);
  assert.deepEqual(blockedOnly.selectedIds, []);
  assert.deepEqual(blockedOnly.blockedIds, ["c5"]);
});

test("buildExportPayload serializes sanitized metadata and filters secrets per kind", () => {
  const connections = [
    sshConn("s1", "key-ssh", { sshKeyChunks: 3 }),
    sshConn("s2", "pw-ssh", { auth: "password", sshKeyChunks: 0 }),
    mysqlConn("m1", "mysql-db"),
    { ...mysqlConn("p1", "pg-db"), kind: "postgres", dbPort: 5432 },
    { ...mysqlConn("r1", "redis-empty"), kind: "redis", dbPort: 6379, dbName: "0", dbUser: "" },
    s3Conn("b1", "bucket"),
  ];
  const secretsById = {
    s1: { sshKey: SHORT_KEY, sshPassphrase: "key-pass", sshPassword: "ignored" },
    s2: { sshPassword: "ssh-pw", sshKey: SHORT_KEY, sshPassphrase: "ignored" },
    m1: { dbPassword: "mysql-pw", s3SecretAccessKey: "ignored" },
    p1: { dbPassword: "pg-pw" },
    r1: { dbPassword: "" },
    b1: { s3SecretAccessKey: "s3-secret", s3SessionToken: "s3-token" },
  };
  const now = Date.UTC(2026, 11, 27, 8, 0, 0);
  const result = vault.buildExportPayload(connections, secretsById, now);
  assert.equal(result.ok, true);
  assert.equal(result.payload.format, "remote-ops.accounts");
  assert.equal(result.payload.version, 1);
  assert.equal(result.payload.exportedAt, new Date(now).toISOString());
  assert.equal(result.payloadJson, JSON.stringify(result.payload));
  assert.equal(result.payload.connections.length, 6);
  for (const entry of result.payload.connections) {
    assert.equal("sshKeyChunks" in entry, false);
  }
  const byId = new Map(result.payload.connections.map((entry) => [entry.id, entry]));
  assert.deepEqual(byId.get("s1").secrets, { sshKey: SHORT_KEY, sshPassphrase: "key-pass" });
  assert.deepEqual(byId.get("s2").secrets, { sshPassword: "ssh-pw" });
  assert.deepEqual(byId.get("m1").secrets, { dbPassword: "mysql-pw" });
  assert.deepEqual(byId.get("p1").secrets, { dbPassword: "pg-pw" });
  assert.deepEqual(byId.get("r1").secrets, {});
  assert.deepEqual(byId.get("b1").secrets, {
    s3SecretAccessKey: "s3-secret",
    s3SessionToken: "s3-token",
  });
  assert.deepEqual(byId.get("s1").tags, []);
  assert.equal(byId.get("s1").approvalScope, "inherit");
  assert.equal(byId.get("s1").name, "key-ssh");
});

test("buildExportPayload enforces connection, secret and payload limits", () => {
  const tooMany = Array.from({ length: 501 }, (_, i) =>
    s3Conn("c" + i, "n" + i)
  );
  assert.deepEqual(vault.buildExportPayload(tooMany, {}, Date.now()), {
    ok: false,
    code: "TOO_MANY",
    limit: 500,
  });

  const longSecret = "x".repeat(65537);
  const secretResult = vault.buildExportPayload(
    [mysqlConn("m1", "bad")],
    { m1: { dbPassword: longSecret } },
    Date.now()
  );
  assert.deepEqual(secretResult, {
    ok: false,
    code: "SECRET_TOO_LONG",
    limit: 65536,
    names: ["bad"],
  });

  const manyBig = Array.from({ length: 22 }, (_, i) => mysqlConn("m" + i, "big-" + i));
  const manySecrets = {};
  for (const conn of manyBig) manySecrets[conn.id] = { dbPassword: "密".repeat(65536) };
  assert.deepEqual(vault.buildExportPayload(manyBig, manySecrets, Date.now()), {
    ok: false,
    code: "TOO_LARGE",
  });
});

test("buildImportPreview validates entries, flags duplicates, resolves tunnels and detects conflicts", () => {
  const ssh = sshEntry("s1", "bastion");
  const db = mysqlTunnelEntry("d1", "app-db", "s1");
  const preview = vault.buildImportPreview(payloadOf([ssh, db]), [], t);
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.counts, { total: 2, addable: 2, conflict: 0, invalid: 0 });
  const safeText = JSON.stringify(preview.entries);
  assert.equal(safeText.includes(SHORT_KEY), false);
  assert.equal(safeText.includes("dbPassword"), false);
  assert.equal(safeText.includes("s1") || safeText.includes("d1"), false);
  for (const entry of preview.entries) {
    assert.ok(Object.keys(entry).every((key) =>
      ["index", "name", "kind", "target", "hasSecrets", "conflict", "existingName", "invalidReason"].includes(key)
    ));
  }
  assert.equal(preview.entries[0].target, "deploy@10.0.0.5:22");
  assert.equal(preview.entries[1].target, "app@db.local:3306/app");
  assert.equal(preview.entries[0].hasSecrets, true);
  assert.equal(preview.candidates[0].valid, true);
  assert.equal("formPayload" in preview.candidates[0], true);

  const conflict = vault.buildImportPreview(
    payloadOf([ssh, db]),
    [{ id: "e-db", name: " APP-DB ", kind: "mysql" }],
    t
  );
  assert.equal(conflict.entries[1].conflict, true);
  assert.equal(conflict.entries[1].existingName, " APP-DB ");
  assert.deepEqual(conflict.counts, { total: 2, addable: 1, conflict: 1, invalid: 0 });
  assert.equal("existingId" in conflict.entries[1], false);

  const redis = {
    ...mysqlEntry("r1", "cache", { secrets: {} }),
    kind: "redis",
    dbPort: 6379,
    dbName: "0",
    dbUser: "",
  };
  const redisPreview = vault.buildImportPreview(payloadOf([redis]), [], t);
  assert.deepEqual(redisPreview.counts, { total: 1, addable: 1, conflict: 0, invalid: 0 });
  assert.equal(redisPreview.entries[0].hasSecrets, false);
  assert.equal(redisPreview.entries[0].target, "db.local:6379/0");

  const missing = vault.buildImportPreview(
    payloadOf([
      mysqlEntry("m1", "no-pw", { secrets: {} }),
      sshEntry("s2", "no-key", { secrets: {} }),
      s3Entry("b1", "no-secret", { secrets: {} }),
    ]),
    [],
    t
  );
  assert.deepEqual(missing.counts, { total: 3, addable: 0, conflict: 0, invalid: 3 });
  assert.equal(missing.entries[0].invalidReason, catalogs.en["validation.dbPassword.required"]);
  assert.ok(missing.entries[1].invalidReason.length > 0);
  assert.ok(missing.entries[2].invalidReason.length > 0);

  const invalidIds = vault.buildImportPreview(
    payloadOf([
      sshEntry("", "empty-id"),
      sshEntry("a".repeat(129), "long-id"),
      sshEntry("bad\u0001id", "control-id"),
    ]),
    [],
    t
  );
  for (const entry of invalidIds.entries) {
    assert.ok(entry.invalidReason.includes(t("vault.invalidId")));
    assert.equal(entry.conflict, false);
  }

  const duplicateId = vault.buildImportPreview(
    payloadOf([sshEntry("same", "first"), sshEntry("same", "second")]),
    [],
    t
  );
  assert.equal(duplicateId.entries[0].invalidReason, undefined);
  assert.ok(duplicateId.entries[1].invalidReason.includes(t("vault.duplicateId")));

  const duplicateName = vault.buildImportPreview(
    payloadOf([
      mysqlEntry("m1", "Dup", { secrets: {} }),
      mysqlEntry("m2", " dup "),
    ]),
    [],
    t
  );
  assert.ok(duplicateName.entries[0].invalidReason.length > 0);
  assert.ok(duplicateName.entries[1].invalidReason.includes(t("vault.duplicateName")));

  const badTunnelSource = vault.buildImportPreview(
    payloadOf([
      sshEntry("s1", "bad-key", { secrets: {} }),
      mysqlTunnelEntry("d1", "dep", "s1"),
    ]),
    [],
    t
  );
  assert.ok(badTunnelSource.entries[0].invalidReason.length > 0);
  assert.ok(badTunnelSource.entries[1].invalidReason.includes(catalogs.en["errors.tunnelMissing"]));

  const unknownTunnel = vault.buildImportPreview(
    payloadOf([mysqlTunnelEntry("d1", "dep", "missing")]),
    [],
    t
  );
  assert.ok(unknownTunnel.entries[0].invalidReason.includes(catalogs.en["errors.tunnelMissing"]));

  const localTunnel = vault.buildImportPreview(
    payloadOf([mysqlTunnelEntry("d1", "dep", "e-ssh")]),
    [{ id: "e-ssh", kind: "ssh", name: "local-ssh" }],
    t
  );
  assert.equal(localTunnel.counts.invalid, 0);
  assert.equal(localTunnel.entries[0].conflict, false);

  const hugeSecret = vault.buildImportPreview(
    payloadOf([s3Entry("b1", "huge", { secrets: { s3SecretAccessKey: "x".repeat(65537) } })]),
    [],
    t
  );
  assert.ok(hugeSecret.entries[0].invalidReason.includes(t("vault.secretTooLong", { max: 65536 })));

  for (const bad of [
    null,
    "x",
    {},
    { format: "wrong", version: 1, connections: [] },
    { format: "remote-ops.accounts", version: 2, connections: [] },
    { format: "remote-ops.accounts", version: 1, connections: "nope" },
    { format: "remote-ops.accounts", version: 1, connections: Array.from({ length: 501 }, () => ({})) },
  ]) {
    assert.deepEqual(vault.buildImportPreview(bad, [], t), { ok: false });
  }
});

test("buildImportPreview marks non-object entries as invalid", () => {
  const preview = vault.buildImportPreview(payloadOf([null, "x"]), [], t);
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.counts, { total: 2, addable: 0, conflict: 0, invalid: 2 });
  assert.equal(preview.entries[0].invalidReason, t("vault.invalidEntry"));
  assert.equal(preview.entries[1].invalidReason, t("vault.invalidEntry"));
});

test("planImportApply plans skip, overwrite and tunnel remapping from fresh conflicts", () => {
  const existing = [
    { id: "e1", kind: "mysql", name: "app-db" },
    { id: "e-ssh", kind: "ssh", name: "local-ssh" },
    { id: "e-s3", kind: "s3", name: "bucket" },
  ];
  const payload = payloadOf([
    sshEntry("s1", "edge"),
    mysqlTunnelEntry("d1", "edge-db", "s1"),
    mysqlTunnelEntry("d2", "app-db", "s1"),
    mysqlTunnelEntry("d3", "local-db", "e-ssh"),
    s3Entry("s3c", "bucket"),
    mysqlEntry("bad1", "bad-db", { secrets: {} }),
  ]);
  const preview = vault.buildImportPreview(payload, existing, t);
  assert.deepEqual(preview.counts, { total: 6, addable: 3, conflict: 2, invalid: 1 });

  let counter = 0;
  const makeId = (used) => {
    assert.ok(used.has("e1"));
    assert.ok(used.has("e-ssh"));
    assert.ok(used.has("e-s3"));
    counter += 1;
    return "new-" + counter;
  };

  const skipped = vault.planImportApply(preview, existing, "skip", makeId);
  assert.equal(skipped.ok, true);
  assert.equal(skipped.failures.length, 1);
  assert.equal(skipped.failures[0].index, 5);
  assert.equal(skipped.failures[0].name, "bad-db");
  assert.equal(skipped.failures[0].reason, preview.entries[5].invalidReason);
  assert.deepEqual(
    skipped.actions.map((action) => [action.index, action.action, action.kind]),
    [
      [0, "add", "ssh"],
      [1, "add", "mysql"],
      [2, "skip", "mysql"],
      [3, "add", "mysql"],
      [4, "skip", "s3"],
    ]
  );
  const s1 = skipped.actions[0];
  assert.equal(s1.targetId, "new-1");
  assert.equal(s1.exportedId, "s1");
  const d1 = skipped.actions[1];
  assert.equal(d1.targetId, "new-2");
  assert.equal(d1.payload.sshTunnel, "new-1");
  assert.equal(d1.tunnelTargetExportId, "s1");
  const d2 = skipped.actions[2];
  assert.equal(d2.targetId, "e1");
  assert.equal(d2.existingId, "e1");
  assert.equal(d2.tunnelTargetExportId, "");
  const d3 = skipped.actions[3];
  assert.equal(d3.targetId, "new-3");
  assert.equal(d3.payload.sshTunnel, "e-ssh");
  assert.equal(d3.tunnelTargetExportId, "");
  const s3Action = skipped.actions[4];
  assert.equal(s3Action.targetId, "e-s3");
  assert.equal(s3Action.existingId, "e-s3");

  counter = 0;
  const overwritten = vault.planImportApply(preview, existing, "overwrite", makeId);
  assert.equal(overwritten.ok, true);
  assert.deepEqual(
    overwritten.actions.map((action) => [action.index, action.action]),
    [
      [0, "add"],
      [1, "add"],
      [2, "overwrite"],
      [3, "add"],
      [4, "overwrite"],
    ]
  );
  const od2 = overwritten.actions[2];
  assert.equal(od2.targetId, "e1");
  assert.equal(od2.existingId, "e1");
  assert.equal(od2.payload.name, "app-db");
  assert.equal(od2.payload.dbPassword, "pw");
  assert.equal(od2.payload.sshTunnel, "new-1");
  assert.equal(od2.tunnelTargetExportId, "s1");
  const os3 = overwritten.actions[4];
  assert.equal(os3.targetId, "e-s3");
  assert.equal(os3.payload.s3SecretAccessKey, "s3-secret");

  const previewNoConflict = vault.buildImportPreview(payloadOf([mysqlEntry("m1", "fresh")]), [], t);
  const laterConflict = vault.planImportApply(
    previewNoConflict,
    [{ id: "e-fresh", kind: "mysql", name: "fresh" }],
    "overwrite",
    makeId
  );
  assert.equal(laterConflict.actions[0].action, "overwrite");
  assert.equal(laterConflict.actions[0].targetId, "e-fresh");

  const oneNew = vault.buildImportPreview(payloadOf([sshEntry("s1", "single")]), [], t);
  assert.throws(
    () => vault.planImportApply(oneNew, existing, "skip", () => "e1"),
    /import id allocation failed/
  );
  assert.throws(
    () => vault.planImportApply(oneNew, existing, "skip", () => ""),
    /import id allocation failed/
  );
  assert.deepEqual(vault.planImportApply({ ok: false }, existing, "skip", makeId), { ok: false });
});
