import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { sha256Hex } = require("../gui/lib/sha256.js");
const clients = require("../gui/lib/clients.js");

test("sha256Hex matches Node crypto for text and bytes", () => {
  const samples = ["", "abc", "信汇", "😀", "a".repeat(200)];
  for (const text of samples) {
    const expected = crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
    assert.equal(sha256Hex(text), expected, JSON.stringify(text));
  }
  const bytes = Uint8Array.from([0, 1, 255, 128, 64]);
  const expectedBytes = crypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex");
  assert.equal(sha256Hex(bytes), expectedBytes);
  assert.equal(sha256Hex(Array.from(bytes)), expectedBytes);
  assert.match(sha256Hex("abc"), /^[0-9a-f]{64}$/);
});

test("sha256Hex accepts cross-realm typed arrays and array buffers", () => {
  const vm = require("node:vm");
  const foreignBytes = vm.runInNewContext("new Uint8Array([0, 1, 255, 128, 64])");
  assert.equal(foreignBytes instanceof Uint8Array, false);
  const expected = crypto.createHash("sha256").update(Buffer.from([0, 1, 255, 128, 64])).digest("hex");
  assert.equal(sha256Hex(foreignBytes), expected);
  const foreignBuffer = vm.runInNewContext("new Uint8Array([9, 8, 7]).buffer");
  assert.equal(foreignBuffer instanceof ArrayBuffer, false);
  assert.equal(
    sha256Hex(foreignBuffer),
    crypto.createHash("sha256").update(Buffer.from([9, 8, 7])).digest("hex")
  );
});

test("MySQL manifest pins the official-derived client package", () => {
  const manifest = clients.getManifest("mysql");
  assert.equal(manifest, clients.MYSQL_MANIFEST);
  assert.equal(manifest.tool, "mysql");
  assert.equal(manifest.version, "8.0.26");
  assert.equal(manifest.platform, "windows");
  assert.equal(manifest.url, "https://community.chocolatey.org/api/v2/package/mysql-cli/8.0.26");
  assert.match(manifest.url, /^https:\/\//);
  assert.equal(manifest.sha256, "2f9b0af7e7e60e5c2c3ad6ca920692b42a92cfadd9a26140a1fcb9ab3c95f077");
  assert.match(manifest.sha256, /^[0-9a-f]{64}$/);
  assert.equal(manifest.archiveBytes, 3312437);
  assert.equal(manifest.license, "GPLv2");
  assert.match(manifest.sourceLabel, /Chocolatey mysql-cli 8\.0\.26/);
  assert.equal(manifest.installRoot, "clients/mysql/8.0.26");
  assert.equal(manifest.program, "mysql.exe");
  assert.deepEqual(
    manifest.files.map((f) => f.archivePath),
    [
      "tools/mysql.exe",
      "tools/libcrypto-1_1-x64.dll",
      "tools/libssl-1_1-x64.dll",
      "tools/LICENSE.txt",
    ]
  );
  assert.equal(manifest.files[3].text, true);
  assert.equal(clients.getManifest("postgres"), null);
  assert.equal(clients.TEMP_ARCHIVE_REL, "client-install/mysql.nupkg");
  assert.equal(clients.TEMP_EXTRACT_REL, "client-install/extract");
});

test("install support and managed paths are Windows MySQL only", () => {
  assert.equal(clients.supportsInstall("mysql", "windows"), true);
  assert.equal(clients.supportsInstall("postgres", "windows"), false);
  assert.equal(clients.supportsInstall("mysql", "linux"), false);
  assert.equal(clients.supportsInstall("mysql", "macos"), false);

  assert.equal(
    clients.managedProgramPath("/data/plugin/", "mysql", "windows"),
    "/data/plugin/clients/mysql/8.0.26/mysql.exe"
  );
  assert.equal(
    clients.managedProgramPath("C:\\data\\plugin\\", "mysql", "windows"),
    "C:\\data\\plugin/clients/mysql/8.0.26/mysql.exe"
  );
  assert.equal(clients.managedProgramPath("/data/plugin", "mysql", "linux"), "");
  assert.equal(clients.managedProgramPath("/data/plugin", "postgres", "windows"), "");
  assert.equal(clients.managedLicenseRel("mysql"), "clients/mysql/8.0.26/LICENSE.txt");
  assert.equal(clients.managedLicenseRel("postgres"), "");
  const rels = clients.managedFileRels("mysql");
  assert.equal(rels.length, 4);
  assert.ok(rels.includes("clients/mysql/8.0.26/LICENSE.txt"));
  assert.ok(rels.includes("clients/mysql/8.0.26/mysql.exe"));
  assert.deepEqual(clients.managedFileRels("postgres"), []);
});
