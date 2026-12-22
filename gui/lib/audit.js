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

module.exports = {
  AUDIT_LIMIT,
  OUTPUT_SUMMARY_MAX_CHARS,
  pushAudit,
  makeOutputSummary,
};
