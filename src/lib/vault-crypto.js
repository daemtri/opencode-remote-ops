// Passphrase-encrypted account export envelope (scrypt + AES-256-GCM).
// Pure Node module: no storage, no logging, no ambient I/O.

import crypto from "node:crypto";
import { promisify } from "node:util";

export const VAULT_ENVELOPE_FORMAT = "remote-ops.accounts.encrypted";
export const VAULT_ENVELOPE_VERSION = 1;
export const MAX_VAULT_SECRET_CHARS = 65536;
export const MAX_VAULT_PAYLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_VAULT_FILE_BYTES = 8 * 1024 * 1024;
export const MIN_VAULT_PASSPHRASE_CHARS = 8;
export const MAX_VAULT_PASSPHRASE_CHARS = 1024;

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LEN = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const scryptAsync = promisify(crypto.scrypt);

export class VaultError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "VaultError";
    this.code = code;
  }
}

function fail(code, message) {
  throw new VaultError(code, message);
}

export function isValidVaultPassphrase(value) {
  return (
    typeof value === "string" &&
    value.length >= MIN_VAULT_PASSPHRASE_CHARS &&
    value.length <= MAX_VAULT_PASSPHRASE_CHARS
  );
}

function deriveKey(passphrase, salt) {
  return scryptAsync(Buffer.from(passphrase, "utf8"), salt, SCRYPT_KEY_LEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
}

function buildAad({ format, version, kdf, cipher }) {
  return JSON.stringify({
    format,
    version,
    kdf: {
      algorithm: kdf.algorithm,
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      salt: kdf.salt,
    },
    cipher: {
      algorithm: cipher.algorithm,
      iv: cipher.iv,
    },
  });
}

function decodeStrictBase64(value, expectedBytes) {
  if (typeof value !== "string") return null;
  if (!value || value.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  let buf;
  try {
    buf = Buffer.from(value, "base64");
  } catch {
    return null;
  }
  if (buf.toString("base64") !== value) return null;
  if (expectedBytes !== undefined) {
    if (buf.length !== expectedBytes) return null;
  } else if (buf.length === 0) {
    return null;
  }
  return buf;
}

function parseEnvelope(envelopeText) {
  let raw;
  try {
    raw = JSON.parse(envelopeText);
  } catch {
    fail("BAD_FORMAT", "vault envelope is not valid JSON");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail("BAD_FORMAT", "vault envelope is not an object");
  }
  if (raw.format !== VAULT_ENVELOPE_FORMAT || raw.version !== VAULT_ENVELOPE_VERSION) {
    fail("BAD_FORMAT", "unsupported vault envelope format or version");
  }
  const kdf = raw.kdf;
  if (!kdf || typeof kdf !== "object" || Array.isArray(kdf)) {
    fail("BAD_FORMAT", "vault envelope kdf is invalid");
  }
  if (
    kdf.algorithm !== "scrypt" ||
    kdf.N !== SCRYPT_N ||
    kdf.r !== SCRYPT_R ||
    kdf.p !== SCRYPT_P
  ) {
    fail("BAD_FORMAT", "unsupported vault kdf parameters");
  }
  const cipher = raw.cipher;
  if (!cipher || typeof cipher !== "object" || Array.isArray(cipher)) {
    fail("BAD_FORMAT", "vault envelope cipher is invalid");
  }
  if (cipher.algorithm !== "aes-256-gcm") {
    fail("BAD_FORMAT", "unsupported vault cipher");
  }
  const salt = decodeStrictBase64(kdf.salt, SALT_BYTES);
  const iv = decodeStrictBase64(cipher.iv, IV_BYTES);
  const tag = decodeStrictBase64(cipher.tag, TAG_BYTES);
  const data = decodeStrictBase64(cipher.data);
  if (!salt || !iv || !tag || !data) {
    fail("BAD_FORMAT", "vault envelope encoding is invalid");
  }
  return {
    format: raw.format,
    version: raw.version,
    kdf: { algorithm: kdf.algorithm, N: kdf.N, r: kdf.r, p: kdf.p, salt: kdf.salt },
    cipher: { algorithm: cipher.algorithm, iv: cipher.iv },
    salt,
    iv,
    tag,
    data,
  };
}

export async function sealVaultPayload(payloadJson, passphrase) {
  if (typeof payloadJson !== "string") {
    fail("BAD_INPUT", "vault payload must be a string");
  }
  if (!isValidVaultPassphrase(passphrase)) {
    fail("BAD_INPUT", "vault passphrase is invalid");
  }
  const plain = Buffer.from(payloadJson, "utf8");
  if (plain.length > MAX_VAULT_PAYLOAD_BYTES) {
    fail("TOO_LARGE", "vault payload exceeds size limit");
  }
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = await deriveKey(passphrase, salt);
  const saltB64 = salt.toString("base64");
  const ivB64 = iv.toString("base64");
  const kdf = { algorithm: "scrypt", N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, salt: saltB64 };
  const cipherHeader = { algorithm: "aes-256-gcm", iv: ivB64 };
  const aad = buildAad({
    format: VAULT_ENVELOPE_FORMAT,
    version: VAULT_ENVELOPE_VERSION,
    kdf,
    cipher: cipherHeader,
  });
  let data;
  let tag;
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(aad, "utf8"));
    data = Buffer.concat([cipher.update(plain), cipher.final()]);
    tag = cipher.getAuthTag();
  } catch {
    fail("BAD_INPUT", "vault encryption failed");
  }
  const envelope = {
    format: VAULT_ENVELOPE_FORMAT,
    version: VAULT_ENVELOPE_VERSION,
    kdf,
    cipher: {
      algorithm: "aes-256-gcm",
      iv: ivB64,
      tag: tag.toString("base64"),
      data: data.toString("base64"),
    },
  };
  return JSON.stringify(envelope, null, 2) + "\n";
}

export async function openVaultText(envelopeText, passphrase) {
  if (typeof envelopeText !== "string") {
    fail("BAD_INPUT", "vault envelope must be a string");
  }
  if (!isValidVaultPassphrase(passphrase)) {
    fail("BAD_INPUT", "vault passphrase is invalid");
  }
  const parsed = parseEnvelope(envelopeText);
  const key = await deriveKey(passphrase, parsed.salt);
  const aad = buildAad({
    format: parsed.format,
    version: parsed.version,
    kdf: parsed.kdf,
    cipher: parsed.cipher,
  });
  let plain;
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, parsed.iv);
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(parsed.tag);
    plain = Buffer.concat([decipher.update(parsed.data), decipher.final()]);
  } catch {
    fail("BAD_PASSPHRASE", "vault passphrase or data is invalid");
  }
  if (plain.length > MAX_VAULT_PAYLOAD_BYTES) {
    fail("TOO_LARGE", "vault payload exceeds size limit");
  }
  return plain.toString("utf8");
}
