// Secret chunking helpers. The OS keychain caps each value at 2560 bytes, so a
// long private key is stored in several numbered entries and re-joined later.

export const SECRET_CHUNK_SIZE = 2000;

export function chunkSecret(value, size = SECRET_CHUNK_SIZE) {
  const text = String(value ?? "");
  if (text.length <= size) return [text];
  const chunks = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}

export function joinSecret(chunks) {
  return Array.isArray(chunks) ? chunks.join("") : "";
}
