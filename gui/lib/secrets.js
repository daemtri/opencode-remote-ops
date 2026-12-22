// Secret chunking for the GUI half. The OS keychain caps each value at 2560
// bytes, so long secrets are split on UTF-8 code point boundaries under 2000
// bytes per chunk and stored under numbered keys.

const SECRET_CHUNK_SIZE = 2000;
const SECRET_KEY_RE = /^[A-Za-z0-9._][A-Za-z0-9._-]{0,127}$/;

function codePointByteSize(cp) {
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

function utf8ByteLength(text) {
  let total = 0;
  for (const ch of String(text ?? "")) {
    total += codePointByteSize(ch.codePointAt(0));
  }
  return total;
}

function chunkSecret(value, maxBytes = SECRET_CHUNK_SIZE) {
  const text = String(value ?? "");
  const limit = Math.max(1, Number(maxBytes) || SECRET_CHUNK_SIZE);
  if (!text) return [""];
  const chunks = [];
  let current = "";
  let bytes = 0;
  for (const ch of text) {
    const size = codePointByteSize(ch.codePointAt(0));
    if (current && bytes + size > limit) {
      chunks.push(current);
      current = "";
      bytes = 0;
    }
    current += ch;
    bytes += size;
  }
  if (current) chunks.push(current);
  return chunks;
}

function joinSecret(chunks) {
  return Array.isArray(chunks) ? chunks.join("") : "";
}

function chunkKey(baseKey, index) {
  const base = String(baseKey ?? "");
  const i = Number(index) || 0;
  return i <= 0 ? base : `${base}.${i}`;
}

function isValidSecretKey(key) {
  return SECRET_KEY_RE.test(String(key ?? ""));
}

module.exports = {
  SECRET_CHUNK_SIZE,
  utf8ByteLength,
  chunkSecret,
  joinSecret,
  chunkKey,
  isValidSecretKey,
};
