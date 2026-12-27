import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { promisify } from "node:util";
import {
  VAULT_ENVELOPE_FORMAT,
  VAULT_ENVELOPE_VERSION,
  MAX_VAULT_SECRET_CHARS,
  MAX_VAULT_PAYLOAD_BYTES,
  MAX_VAULT_FILE_BYTES,
  MIN_VAULT_PASSPHRASE_CHARS,
  MAX_VAULT_PASSPHRASE_CHARS,
  VaultError,
  isValidVaultPassphrase,
  sealVaultPayload,
  openVaultText,
} from "../src/lib/vault-crypto.js";

const scryptAsync = promisify(crypto.scrypt);

async function assertVaultCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof VaultError, "expected VaultError");
    assert.equal(error.code, code);
    return true;
  });
}

async function buildOversizedEnvelope(plain, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = await scryptAsync(passphrase, salt, 32, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
  const header = JSON.stringify({
    format: VAULT_ENVELOPE_FORMAT,
    version: 1,
    kdf: {
      algorithm: "scrypt",
      N: 32768,
      r: 8,
      p: 1,
      salt: salt.toString("base64"),
    },
    cipher: {
      algorithm: "aes-256-gcm",
      iv: iv.toString("base64"),
    },
  });
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(header, "utf8"));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    format: VAULT_ENVELOPE_FORMAT,
    version: 1,
    kdf: {
      algorithm: "scrypt",
      N: 32768,
      r: 8,
      p: 1,
      salt: salt.toString("base64"),
    },
    cipher: {
      algorithm: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      data: data.toString("base64"),
    },
  });
}

test("vault passphrase validation and exported limits match the contract", () => {
  assert.equal(VAULT_ENVELOPE_FORMAT, "remote-ops.accounts.encrypted");
  assert.equal(VAULT_ENVELOPE_VERSION, 1);
  assert.equal(MAX_VAULT_SECRET_CHARS, 65536);
  assert.equal(MAX_VAULT_PAYLOAD_BYTES, 4194304);
  assert.equal(MAX_VAULT_FILE_BYTES, 8388608);
  assert.equal(MIN_VAULT_PASSPHRASE_CHARS, 8);
  assert.equal(MAX_VAULT_PASSPHRASE_CHARS, 1024);
  assert.equal(isValidVaultPassphrase("12345678"), true);
  assert.equal(isValidVaultPassphrase("x".repeat(1024)), true);
  assert.equal(isValidVaultPassphrase("1234567"), false);
  assert.equal(isValidVaultPassphrase("x".repeat(1025)), false);
  assert.equal(isValidVaultPassphrase("        "), true);
  assert.equal(isValidVaultPassphrase(""), false);
  assert.equal(isValidVaultPassphrase(null), false);
  assert.equal(isValidVaultPassphrase(12345678), false);
});

test("sealVaultPayload round-trips UTF-8 payloads with the v1 envelope", async () => {
  const payload = JSON.stringify({
    format: "remote-ops.accounts",
    version: 1,
    connections: [
      {
        name: "生产",
        secrets: {
          sshKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n",
        },
      },
    ],
  });
  const passphrase = "pässwörd-密码";
  const envelopeText = await sealVaultPayload(payload, passphrase);
  assert.ok(envelopeText.endsWith("\n"));
  const envelope = JSON.parse(envelopeText);
  assert.equal(envelope.format, VAULT_ENVELOPE_FORMAT);
  assert.equal(envelope.version, 1);
  assert.deepEqual(
    { algorithm: envelope.kdf.algorithm, N: envelope.kdf.N, r: envelope.kdf.r, p: envelope.kdf.p },
    { algorithm: "scrypt", N: 32768, r: 8, p: 1 }
  );
  assert.equal(Buffer.from(envelope.kdf.salt, "base64").length, 16);
  assert.equal(envelope.cipher.algorithm, "aes-256-gcm");
  assert.equal(Buffer.from(envelope.cipher.iv, "base64").length, 12);
  assert.equal(Buffer.from(envelope.cipher.tag, "base64").length, 16);
  assert.ok(Buffer.from(envelope.cipher.data, "base64").length > 0);
  assert.equal(await openVaultText(envelopeText, passphrase), payload);
});

test("sealVaultPayload uses fresh salt, IV and ciphertext for every export", async () => {
  const payload = '{"format":"remote-ops.accounts","version":1,"connections":[]}';
  const passphrase = "backup-pass-1";
  const first = JSON.parse(await sealVaultPayload(payload, passphrase));
  const second = JSON.parse(await sealVaultPayload(payload, passphrase));
  assert.notEqual(first.kdf.salt, second.kdf.salt);
  assert.notEqual(first.cipher.iv, second.cipher.iv);
  assert.notEqual(first.cipher.data, second.cipher.data);
});

test("openVaultText rejects a wrong passphrase with a generic VaultError", async () => {
  const payload = JSON.stringify({ secret: "top-secret-value" });
  const envelope = await sealVaultPayload(payload, "correct-pass-1");
  await assert.rejects(openVaultText(envelope, "wrong-pass-1"), (error) => {
    assert.ok(error instanceof VaultError);
    assert.equal(error.code, "BAD_PASSPHRASE");
    const text = JSON.stringify({ message: error.message, stack: error.stack });
    assert.equal(text.includes("wrong-pass-1"), false);
    assert.equal(text.includes("correct-pass-1"), false);
    assert.equal(text.includes("top-secret-value"), false);
    return true;
  });
});

test("openVaultText rejects tampered envelope fields with the right codes", async () => {
  const payload = '{"format":"remote-ops.accounts","version":1,"connections":[]}';
  const passphrase = "tamper-pass-1";
  const originalText = await sealVaultPayload(payload, passphrase);
  const original = JSON.parse(originalText);

  function mutated(mutator) {
    const copy = JSON.parse(originalText);
    mutator(copy);
    return JSON.stringify(copy);
  }

  const flip = (base64) => {
    const buf = Buffer.from(base64, "base64");
    buf[0] ^= 1;
    return buf.toString("base64");
  };

  const authCases = [
    mutated((env) => {
      env.cipher.data = flip(env.cipher.data);
    }),
    mutated((env) => {
      env.cipher.tag = flip(env.cipher.tag);
    }),
    mutated((env) => {
      env.kdf.salt = flip(env.kdf.salt);
    }),
    mutated((env) => {
      env.cipher.iv = flip(env.cipher.iv);
    }),
  ];
  for (const text of authCases) {
    await assertVaultCode(openVaultText(text, passphrase), "BAD_PASSPHRASE");
  }

  const formatCases = [
    mutated((env) => {
      env.format = "remote-ops.accounts";
    }),
    mutated((env) => {
      env.version = 2;
    }),
    mutated((env) => {
      env.kdf.N = 16384;
    }),
    mutated((env) => {
      env.kdf.r = 9;
    }),
    mutated((env) => {
      env.kdf.p = 2;
    }),
    mutated((env) => {
      env.kdf.algorithm = "pbkdf2";
    }),
    mutated((env) => {
      env.cipher.algorithm = "aes-256-cbc";
    }),
    mutated((env) => {
      env.cipher.data = "!!!!";
    }),
    mutated((env) => {
      env.kdf.salt = Buffer.alloc(15, 1).toString("base64");
    }),
    mutated((env) => {
      env.cipher.iv = Buffer.alloc(11, 1).toString("base64");
    }),
    mutated((env) => {
      env.cipher.tag = Buffer.alloc(15, 1).toString("base64");
    }),
    mutated((env) => {
      env.cipher.data = "";
    }),
    "not json",
    "[]",
  ];
  for (const text of formatCases) {
    await assertVaultCode(openVaultText(text, passphrase), "BAD_FORMAT");
  }
  assert.equal(JSON.parse(originalText).format, original.format);
});

test("seal and open enforce payload and passphrase limits", async () => {
  await assertVaultCode(sealVaultPayload(123, "backup-pass-1"), "BAD_INPUT");
  await assertVaultCode(sealVaultPayload("{}", "short"), "BAD_INPUT");
  await assertVaultCode(sealVaultPayload("{}", "x".repeat(1025)), "BAD_INPUT");
  await assertVaultCode(
    sealVaultPayload("a".repeat(MAX_VAULT_PAYLOAD_BYTES + 1), "backup-pass-1"),
    "TOO_LARGE"
  );
  await assertVaultCode(
    sealVaultPayload("你".repeat(Math.ceil(MAX_VAULT_PAYLOAD_BYTES / 3) + 1), "backup-pass-1"),
    "TOO_LARGE"
  );

  const envelope = await sealVaultPayload("{}", "backup-pass-1");
  await assertVaultCode(openVaultText(123, "backup-pass-1"), "BAD_INPUT");
  await assertVaultCode(openVaultText(envelope, "short"), "BAD_INPUT");

  const oversized = await buildOversizedEnvelope(
    Buffer.alloc(MAX_VAULT_PAYLOAD_BYTES + 1, 0x61),
    "backup-pass-1"
  );
  await assertVaultCode(openVaultText(oversized, "backup-pass-1"), "TOO_LARGE");
});
