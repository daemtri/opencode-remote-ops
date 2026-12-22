import test from "node:test";
import assert from "node:assert/strict";
import secrets from "../gui/lib/secrets.js";

const { SECRET_CHUNK_SIZE, chunkSecret, joinSecret, chunkKey, utf8ByteLength, isValidSecretKey } = secrets;

test("gui short secret stays in one chunk", () => {
  assert.deepEqual(chunkSecret("abc"), ["abc"]);
  assert.equal(joinSecret(["abc"]), "abc");
});

test("gui ascii secret longer than chunk size splits and rejoins", () => {
  const text = "k".repeat(SECRET_CHUNK_SIZE * 2 + 17);
  const chunks = chunkSecret(text);
  assert.equal(chunks.length, 3);
  assert.equal(joinSecret(chunks), text);
  assert.ok(chunks.every((chunk) => utf8ByteLength(chunk) <= SECRET_CHUNK_SIZE));
});

test("gui chunking keeps multi-byte characters whole within the byte budget", () => {
  const text = "密钥".repeat(600);
  const chunks = chunkSecret(text);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(utf8ByteLength(chunk) <= SECRET_CHUNK_SIZE);
  }
  assert.equal(joinSecret(chunks), text);
});

test("gui chunking handles surrogate pairs", () => {
  const text = "🔐".repeat(1000);
  const chunks = chunkSecret(text);
  for (const chunk of chunks) {
    assert.ok(utf8ByteLength(chunk) <= SECRET_CHUNK_SIZE);
    assert.equal(chunk, [...chunk].join(""));
  }
  assert.equal(joinSecret(chunks), text);
});

test("gui empty secret round-trips", () => {
  assert.deepEqual(chunkSecret(""), [""]);
  assert.equal(joinSecret([]), "");
  assert.equal(joinSecret(null), "");
});

test("gui chunk keys number extra chunks only", () => {
  assert.equal(chunkKey("conn.c1.sshKey", 0), "conn.c1.sshKey");
  assert.equal(chunkKey("conn.c1.sshKey", 1), "conn.c1.sshKey.1");
  assert.equal(chunkKey("conn.c1.sshKey", 2), "conn.c1.sshKey.2");
});

test("gui secret keys follow the host key charset and length limit", () => {
  assert.equal(isValidSecretKey("conn.c-abc123.sshKey.1"), true);
  assert.equal(isValidSecretKey("conn/bad"), false);
  assert.equal(isValidSecretKey("has space"), false);
  assert.equal(isValidSecretKey("-leading-dash"), false);
  assert.equal(isValidSecretKey(""), false);
  assert.equal(isValidSecretKey("a".repeat(129)), false);
});
