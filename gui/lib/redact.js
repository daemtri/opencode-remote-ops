// Removes common credential shapes from text before it is written to the
// audit store or shown as an output summary.

const REDACTED = "[REDACTED]";

const PATTERNS = [
  // Complete PEM private key blocks.
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    to: REDACTED,
  },
  // Unterminated PEM private key blocks (for example truncated output).
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g,
    to: REDACTED,
  },
  // Credentials embedded in URLs: scheme://user:password@host or scheme://:password@host
  {
    re: /([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]*):([^\s@/]+)@/gi,
    to: `$1$2:${REDACTED}@`,
  },
  // Username-only URL userinfo: scheme://user@host
  {
    re: /([a-z][a-z0-9+.-]*:\/\/)([^\s:/@"'<>]+)@/gi,
    to: `$1${REDACTED}@`,
  },
  // AWS/S3 presigned URL query signature parameters, keeping the key and separator.
  {
    re: /([?&](?:X-Amz-Credential|X-Amz-Signature|X-Amz-Security-Token)=)(?!\[REDACTED\])[^&\s"'<>#]+/gi,
    to: `$1${REDACTED}`,
  },
  // Redis AUTH/AUTH2 command arguments: AUTH [user] <password>.
  {
    re: /\b(AUTH2?\s+(?:(?!\[REDACTED\])[^\s"']+\s+)?)(?!\[REDACTED\])("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
    to: `$1${REDACTED}`,
  },
  // Redis password clauses: CONFIG SET requirepass/masterauth <secret>.
  {
    re: /\b(requirepass|masterauth)(\s*[:=]\s*|\s+)(?!\[REDACTED\])("[^"\n]*"|'[^'\n]*'|[^\s,;}\]]+)/gi,
    to: `$1$2${REDACTED}`,
  },
  // Redis ACL password arguments: ACL SETUSER <user> ><secret>.
  {
    re: /\b(ACL\s+SETUSER\b[^\n]*?)(>\S+)/gi,
    to: `$1>${REDACTED}`,
  },
  // Authorization: Bearer/Basic/Token/Digest <secret>
  {
    re: /\b(Authorization\s*[:=]\s*(?:Bearer|Basic|Token|Digest)\s+)(?!\[REDACTED\])[^\s"',;]+/gi,
    to: `$1${REDACTED}`,
  },
  // Bare bearer tokens.
  {
    re: /\b(Bearer\s+)(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{6,}/gi,
    to: `$1${REDACTED}`,
  },
  // Password flags: --password=x, --password x, --passphrase "x".
  {
    re: /(--?(?:password|passwd|passphrase|secret|token|api[-_]?key)(?:=|\s+))(?!(?:\[REDACTED\]|"\[REDACTED\]"|'\[REDACTED\]'))("[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi,
    to: `$1${REDACTED}`,
  },
  // SQL password clauses.
  {
    re: /(\bIDENTIFIED\s+BY\s+)(?:PASSWORD\s+)?(?!\[REDACTED\])(('[^'\n]*')|("[^"\n]*")|([^\s;]+))/gi,
    to: `$1${REDACTED}`,
  },
  // key=value / key: value assignments, including JSON keys.
  {
    re: /((?:["']?)(?:[A-Za-z0-9_.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|secret[_-]?access[_-]?key|session[_-]?token)|mysql_pwd|pgpassword)(?:["']?)\s*[:=]\s*)(?!(?:\[REDACTED\]|"\[REDACTED\]"|'\[REDACTED\]'))("[^"\n]*"|'[^'\n]*'|[^\s,;}\]]+)/gi,
    to: `$1${REDACTED}`,
  },
];

function redactSecrets(text) {
  let out = String(text ?? "");
  if (!out) return "";
  for (const { re, to } of PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, to);
  }
  return out;
}

module.exports = { redactSecrets, REDACTED };
