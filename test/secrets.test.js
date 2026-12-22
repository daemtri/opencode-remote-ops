import test from "node:test";
import assert from "node:assert/strict";
import { chunkSecret, joinSecret, SECRET_CHUNK_SIZE } from "../src/lib/secrets.js";

test("short secret stays in one chunk", () => {
  assert.deepEqual(chunkSecret("hunter2"), ["hunter2"]);
});

test("long secret is split and rejoined losslessly", () => {
  const value = "A".repeat(SECRET_CHUNK_SIZE * 2 + 17);
  const chunks = chunkSecret(value);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].length, SECRET_CHUNK_SIZE);
  assert.equal(chunks[1].length, SECRET_CHUNK_SIZE);
  assert.equal(chunks[2].length, 17);
  assert.equal(joinSecret(chunks), value);
});

test("joinSecret tolerates empty and single chunk lists", () => {
  assert.equal(joinSecret([]), "");
  assert.equal(joinSecret(["abc"]), "abc");
});
