// Audit history helpers (pure, no host APIs).

const { redactSecrets } = require("./redact.js");

const AUDIT_LIMIT = 500;
const OUTPUT_SUMMARY_MAX_CHARS = 2000;

function pushAudit(list, entry, limit = AUDIT_LIMIT) {
  const base = Array.isArray(list) ? list : [];
  const max = Math.max(1, Number(limit) || AUDIT_LIMIT);
  const next = base.concat([entry]);
  return next.length > max ? next.slice(next.length - max) : next;
}

function makeOutputSummary(text, maxChars = OUTPUT_SUMMARY_MAX_CHARS) {
  const redacted = redactSecrets(text);
  if (!redacted) return "";
  const limit = Math.max(1, Number(maxChars) || OUTPUT_SUMMARY_MAX_CHARS);
  if (redacted.length <= limit) return redacted;
  if (limit === 1) return "…";
  return redacted.slice(0, limit - 1) + "…";
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function buildAuditExport(entries, nowMs = Date.now()) {
  const list = Array.isArray(entries) ? entries : [];
  const date = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const exportedAt = Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
  return (
    JSON.stringify(
      {
        format: "remote-ops.audit.v1",
        exportedAt,
        count: list.length,
        entries: list,
      },
      null,
      2
    ) + "\n"
  );
}

function auditExportFileName(nowMs = Date.now()) {
  const date = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const d = Number.isNaN(date.getTime()) ? new Date() : date;
  return (
    "remote-ops-audit-" +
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

module.exports = {
  AUDIT_LIMIT,
  OUTPUT_SUMMARY_MAX_CHARS,
  pushAudit,
  makeOutputSummary,
  buildAuditExport,
  auditExportFileName,
};
