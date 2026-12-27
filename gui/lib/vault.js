// Pure GUI helpers for account export/import (no host APIs).

const commands = require("./commands.js");
const secretsLib = require("./secrets.js");

const ACCOUNTS_FORMAT = "remote-ops.accounts";
const ACCOUNTS_VERSION = 1;
const MAX_VAULT_CONNECTIONS = 500;
const MAX_VAULT_SECRET_CHARS = 65536;
const MAX_VAULT_PAYLOAD_BYTES = 4 * 1024 * 1024;
const MIN_VAULT_PASSPHRASE_CHARS = 8;
const MAX_VAULT_PASSPHRASE_CHARS = 1024;
const VAULT_KINDS = ["ssh", "mysql", "postgres", "redis", "s3"];
const DB_KINDS = ["mysql", "postgres", "redis"];
const SECRET_FORM_FIELDS = [
  "sshKey",
  "sshPassphrase",
  "sshPassword",
  "dbPassword",
  "s3SecretAccessKey",
  "s3SessionToken",
];

function pad2(value) {
  return String(value).padStart(2, "0");
}

function vaultExportFileName(nowMs = Date.now()) {
  const date = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const d = Number.isNaN(date.getTime()) ? new Date() : date;
  return (
    "remote-ops-accounts-" +
    d.getUTCFullYear() +
    pad2(d.getUTCMonth() + 1) +
    pad2(d.getUTCDate()) +
    "-" +
    pad2(d.getUTCHours()) +
    pad2(d.getUTCMinutes()) +
    pad2(d.getUTCSeconds()) +
    ".json"
  );
}

function isValidVaultPassphrase(passphrase) {
  return (
    typeof passphrase === "string" &&
    passphrase.length >= MIN_VAULT_PASSPHRASE_CHARS &&
    passphrase.length <= MAX_VAULT_PASSPHRASE_CHARS
  );
}

function isDbKind(kind) {
  return DB_KINDS.includes(kind);
}

function isBlockedTunnelConnection(conn, sshIds) {
  if (!conn || !isDbKind(conn.kind)) return false;
  const tunnelId = String(conn.sshTunnel || "").trim();
  return Boolean(tunnelId) && !sshIds.has(tunnelId);
}

function resolveExportSelection(connections, selectedIds) {
  const conns = (Array.isArray(connections) ? connections : []).filter(
    (conn) => conn && typeof conn === "object"
  );
  const sshIds = new Set(
    conns.filter((conn) => conn.kind === "ssh").map((conn) => String(conn.id))
  );
  const blockedIds = [];
  for (const conn of conns) {
    if (isBlockedTunnelConnection(conn, sshIds)) blockedIds.push(String(conn.id));
  }
  const wanted = new Set();
  if (Array.isArray(selectedIds)) {
    for (const id of selectedIds) {
      if (typeof id === "string" && id) wanted.add(id);
    }
  }
  const selected = new Set();
  for (const conn of conns) {
    const id = String(conn.id);
    if (wanted.has(id) && !blockedIds.includes(id)) selected.add(id);
  }
  const locked = new Set();
  for (const conn of conns) {
    const id = String(conn.id);
    if (!selected.has(id) || !isDbKind(conn.kind)) continue;
    const tunnelId = String(conn.sshTunnel || "").trim();
    if (tunnelId && sshIds.has(tunnelId)) {
      selected.add(tunnelId);
      locked.add(tunnelId);
    }
  }
  return {
    selectedIds: conns
      .filter((conn) => selected.has(String(conn.id)))
      .map((conn) => String(conn.id)),
    lockedIds: conns
      .filter((conn) => locked.has(String(conn.id)) && selected.has(String(conn.id)))
      .map((conn) => String(conn.id)),
    blockedIds,
  };
}

function buildExportPayload(connections, secretsById, nowMs = Date.now()) {
  const list = (Array.isArray(connections) ? connections : []).filter(
    (conn) => conn && typeof conn === "object"
  );
  if (list.length > MAX_VAULT_CONNECTIONS) {
    return { ok: false, code: "TOO_MANY", limit: MAX_VAULT_CONNECTIONS };
  }
  const source =
    secretsById && typeof secretsById === "object" && !Array.isArray(secretsById)
      ? secretsById
      : {};
  const entries = [];
  const tooLongNames = [];
  for (const conn of list) {
    const meta = commands.sanitizeConnection(conn);
    delete meta.sshKeyChunks;
    const raw = source[meta.id];
    const secretsSource =
      raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    const read = (name) =>
      typeof secretsSource[name] === "string" ? secretsSource[name] : "";
    const secrets = {};
    if (meta.kind === "ssh") {
      if (meta.auth === "password") {
        const password = read("sshPassword");
        if (password) secrets.sshPassword = password;
      } else {
        const key = read("sshKey");
        if (key) secrets.sshKey = key;
        const passphrase = read("sshPassphrase");
        if (passphrase) secrets.sshPassphrase = passphrase;
      }
    } else if (meta.kind === "s3") {
      const secret = read("s3SecretAccessKey");
      if (secret) secrets.s3SecretAccessKey = secret;
      const token = read("s3SessionToken");
      if (token) secrets.s3SessionToken = token;
    } else if (isDbKind(meta.kind)) {
      const password = read("dbPassword");
      if (password) secrets.dbPassword = password;
    }
    let tooLong = false;
    for (const name of SECRET_FORM_FIELDS) {
      if (typeof secrets[name] === "string" && secrets[name].length > MAX_VAULT_SECRET_CHARS) {
        tooLong = true;
      }
    }
    if (tooLong) tooLongNames.push(meta.name || meta.id || "");
    entries.push({ ...meta, secrets });
  }
  if (tooLongNames.length) {
    return {
      ok: false,
      code: "SECRET_TOO_LONG",
      limit: MAX_VAULT_SECRET_CHARS,
      names: tooLongNames,
    };
  }
  const date = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const safeDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const payload = {
    format: ACCOUNTS_FORMAT,
    version: ACCOUNTS_VERSION,
    exportedAt: safeDate.toISOString(),
    connections: entries,
  };
  const payloadJson = JSON.stringify(payload);
  if (secretsLib.utf8ByteLength(payloadJson) > MAX_VAULT_PAYLOAD_BYTES) {
    return { ok: false, code: "TOO_LARGE" };
  }
  return { ok: true, payload, payloadJson };
}

function buildFormPayload(raw) {
  const meta = commands.sanitizeConnection(raw);
  delete meta.sshKeyChunks;
  const form = {
    ...meta,
    sshKey: "",
    sshPassphrase: "",
    sshPassword: "",
    dbPassword: "",
    s3SecretAccessKey: "",
    s3SessionToken: "",
  };
  const secretsRaw =
    raw.secrets && typeof raw.secrets === "object" && !Array.isArray(raw.secrets)
      ? raw.secrets
      : {};
  const read = (name) =>
    typeof secretsRaw[name] === "string" ? secretsRaw[name] : "";
  if (form.kind === "ssh") {
    if (form.auth === "password") {
      form.sshPassword = read("sshPassword");
    } else {
      form.sshKey = read("sshKey");
      form.sshPassphrase = read("sshPassphrase");
    }
  } else if (form.kind === "s3") {
    form.s3SecretAccessKey = read("s3SecretAccessKey");
    form.s3SessionToken = read("s3SessionToken");
  } else if (isDbKind(form.kind)) {
    form.dbPassword = read("dbPassword");
    form.sshTunnel = String(form.sshTunnel || "").trim();
  }
  return form;
}

function hasAnySecret(form) {
  return SECRET_FORM_FIELDS.some(
    (name) => typeof form[name] === "string" && form[name].length > 0
  );
}

function buildImportPreview(payload, existingConnections, t) {
  const tr = typeof t === "function" ? t : (key) => key;
  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload) ||
    payload.format !== ACCOUNTS_FORMAT ||
    payload.version !== ACCOUNTS_VERSION ||
    !Array.isArray(payload.connections) ||
    payload.connections.length > MAX_VAULT_CONNECTIONS
  ) {
    return { ok: false };
  }
  const existing = (Array.isArray(existingConnections) ? existingConnections : []).filter(
    (conn) => conn && typeof conn === "object"
  );
  const existingSshIds = new Set(
    existing
      .filter((conn) => conn.kind === "ssh" && typeof conn.id === "string")
      .map((conn) => String(conn.id))
  );
  const listSeparator = tr("common.listSeparator");
  const seenIds = new Set();
  const fileSeen = [];
  const records = [];

  for (let index = 0; index < payload.connections.length; index++) {
    const raw = payload.connections[index];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      records.push({
        index,
        placeholder: true,
        reasons: [tr("vault.invalidEntry")],
        name: "",
        kind: "",
        exportedId: "",
        tunnelExportId: "",
        form: null,
        hasSecrets: false,
      });
      continue;
    }
    const reasons = [];
    const form = buildFormPayload(raw);
    const name = String(raw.name ?? "").trim();
    const kind = form.kind;
    const tunnelExportId = isDbKind(kind) ? form.sshTunnel : "";
    const hasSecrets = hasAnySecret(form);

    const rawId = typeof raw.id === "string" ? raw.id.trim() : "";
    const idValid =
      rawId.length > 0 && rawId.length <= 128 && !/[\x00-\x1f\x7f]/.test(rawId);
    let exportedId = "";
    if (!idValid) {
      reasons.push(tr("vault.invalidId"));
    } else {
      exportedId = rawId;
      if (seenIds.has(rawId)) reasons.push(tr("vault.duplicateId"));
      else seenIds.add(rawId);
    }

    if (VAULT_KINDS.includes(kind) && name) {
      if (commands.findDuplicateConnectionName(fileSeen, { kind, name })) {
        reasons.push(tr("vault.duplicateName"));
      }
      fileSeen.push({ kind, name });
    }

    if (
      SECRET_FORM_FIELDS.some(
        (field) =>
          typeof form[field] === "string" && form[field].length > MAX_VAULT_SECRET_CHARS
      )
    ) {
      reasons.push(tr("vault.secretTooLong", { max: MAX_VAULT_SECRET_CHARS }));
    }

    const validation = commands.validateConnectionInput(form, null);
    if (validation && Array.isArray(validation.errors)) {
      for (const error of validation.errors) reasons.push(error);
    }

    records.push({
      index,
      placeholder: false,
      reasons,
      name,
      kind,
      exportedId,
      tunnelExportId,
      form,
      hasSecrets,
    });
  }

  const validSshIds = new Set();
  for (const record of records) {
    if (record.placeholder || record.reasons.length > 0) continue;
    if (record.kind === "ssh" && record.exportedId) {
      validSshIds.add(record.exportedId);
    }
  }

  const entries = [];
  const candidates = [];
  let addable = 0;
  let conflictCount = 0;
  let invalidCount = 0;
  for (const record of records) {
    const { index } = record;
    if (record.placeholder) {
      const invalidReason = record.reasons.join(listSeparator);
      entries.push({
        index,
        name: "",
        kind: "",
        target: "",
        hasSecrets: false,
        conflict: false,
        invalidReason,
      });
      candidates.push({
        index,
        exportedId: "",
        name: "",
        kind: "",
        valid: false,
        invalidReason,
        formPayload: null,
        tunnelExportId: "",
      });
      invalidCount += 1;
      continue;
    }
    if (
      record.reasons.length === 0 &&
      isDbKind(record.kind) &&
      record.tunnelExportId &&
      !validSshIds.has(record.tunnelExportId) &&
      !existingSshIds.has(record.tunnelExportId)
    ) {
      record.reasons.push(tr("errors.tunnelMissing"));
    }
    const invalidReason = record.reasons.join(listSeparator);
    const valid = invalidReason === "";
    let conflict = false;
    let existingName = "";
    if (valid) {
      const duplicate = commands.findDuplicateConnectionName(existing, {
        kind: record.kind,
        name: record.form.name,
      });
      if (duplicate) {
        conflict = true;
        existingName = String(duplicate.name || duplicate.id);
      }
    }
    const entry = {
      index,
      name: record.name,
      kind: record.kind,
      target: VAULT_KINDS.includes(record.kind)
        ? commands.connectionTarget(record.form)
        : "",
      hasSecrets: record.hasSecrets,
      conflict,
    };
    if (conflict && existingName) entry.existingName = existingName;
    if (invalidReason) entry.invalidReason = invalidReason;
    entries.push(entry);
    candidates.push({
      index,
      exportedId: record.exportedId,
      name: record.name,
      kind: record.kind,
      valid,
      invalidReason,
      formPayload: valid ? record.form : null,
      tunnelExportId: record.tunnelExportId,
    });
    if (!valid) invalidCount += 1;
    else if (conflict) conflictCount += 1;
    else addable += 1;
  }

  return {
    ok: true,
    entries,
    counts: {
      total: entries.length,
      addable,
      conflict: conflictCount,
      invalid: invalidCount,
    },
    candidates,
  };
}

function planImportApply(preview, existingConnections, policy, makeId) {
  if (
    !preview ||
    preview.ok !== true ||
    !Array.isArray(preview.entries) ||
    !Array.isArray(preview.candidates)
  ) {
    return { ok: false };
  }
  const existing = (Array.isArray(existingConnections) ? existingConnections : []).filter(
    (conn) => conn && typeof conn === "object"
  );
  const overwrite = policy === "overwrite";
  const failures = [];
  const pending = [];
  const mapping = new Map();
  const used = new Set(existing.map((conn) => String(conn.id)));
  const existingSshIds = new Set(
    existing
      .filter((conn) => conn.kind === "ssh")
      .map((conn) => String(conn.id))
  );

  for (const candidate of preview.candidates) {
    const entry = preview.entries[candidate.index] || {};
    if (!candidate.valid) {
      failures.push({
        index: candidate.index,
        name: candidate.name || entry.name || "",
        kind: candidate.kind || entry.kind || "",
        reason: candidate.invalidReason || entry.invalidReason || "",
      });
      continue;
    }
    const duplicate = commands.findDuplicateConnectionName(existing, {
      kind: candidate.kind,
      name: candidate.formPayload.name,
    });
    let action;
    let targetId;
    let existingId = "";
    if (duplicate) {
      targetId = String(duplicate.id);
      existingId = targetId;
      action = overwrite ? "overwrite" : "skip";
    } else {
      const allocated = String((typeof makeId === "function" ? makeId(used) : "") || "");
      if (!allocated || used.has(allocated)) {
        throw new Error("import id allocation failed");
      }
      used.add(allocated);
      targetId = allocated;
      action = "add";
    }
    mapping.set(candidate.exportedId, {
      targetId,
      exportedId: candidate.exportedId,
      kind: candidate.kind,
    });
    pending.push({ candidate, action, targetId, existingId });
  }

  const ordered = pending
    .filter((item) => item.candidate.kind === "ssh")
    .concat(pending.filter((item) => item.candidate.kind !== "ssh"));

  const actions = [];
  for (const item of ordered) {
    const { candidate } = item;
    const base = {
      index: candidate.index,
      exportedId: candidate.exportedId,
      name: candidate.name,
      kind: candidate.kind,
    };
    if (item.action === "skip") {
      actions.push({
        ...base,
        action: "skip",
        targetId: item.targetId,
        existingId: item.existingId,
        tunnelTargetExportId: "",
      });
      continue;
    }
    const payload = { ...candidate.formPayload };
    let tunnelTargetExportId = "";
    if (isDbKind(candidate.kind) && candidate.tunnelExportId) {
      const mapped = mapping.get(candidate.tunnelExportId);
      if (mapped) {
        payload.sshTunnel = mapped.targetId;
        tunnelTargetExportId = mapped.exportedId;
      } else if (existingSshIds.has(candidate.tunnelExportId)) {
        payload.sshTunnel = candidate.tunnelExportId;
      } else {
        actions.push({ ...base, action: "fail", reasonCode: "tunnelMissing" });
        continue;
      }
    }
    actions.push({
      ...base,
      action: item.action,
      targetId: item.targetId,
      existingId: item.existingId,
      payload,
      tunnelTargetExportId,
    });
  }

  return { ok: true, actions, failures };
}

module.exports = {
  ACCOUNTS_FORMAT,
  ACCOUNTS_VERSION,
  MAX_VAULT_CONNECTIONS,
  MAX_VAULT_SECRET_CHARS,
  MAX_VAULT_PAYLOAD_BYTES,
  MIN_VAULT_PASSPHRASE_CHARS,
  MAX_VAULT_PASSPHRASE_CHARS,
  vaultExportFileName,
  isValidVaultPassphrase,
  resolveExportSelection,
  buildExportPayload,
  buildImportPreview,
  planImportApply,
};
