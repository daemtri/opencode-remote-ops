import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const toml = fs.readFileSync(path.join(root, "gui", "plugin.toml"), "utf8");

function field(name) {
  const match = new RegExp(`^${name}\\s*=\\s*"([^"]*)"`, "m").exec(toml);
  return match ? match[1] : "";
}

function stringArray(name) {
  const match = new RegExp(`^${name}\\s*=\\s*\\[([^\\]]*)\\]`, "m").exec(toml);
  if (!match) return [];
  return [...match[1].matchAll(/"([^"]*)"/g)].map((m) => m[1]);
}

test("plugin.toml declares a valid GUI manifest for remote-ops", () => {
  assert.equal(field("id"), "remote-ops");
  assert.match(field("id"), /^[a-z][a-z0-9-]{0,63}$/);
  assert.equal(field("name"), "Remote Ops");
  assert.match(field("version"), /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/);
  assert.match(field("contract"), /^\d+\.\d+$/);
  assert.equal(field("app"), "app.js");
  assert.equal(field("entry"), "init.js");
  assert.equal(field("license"), "MIT");
  assert.ok(field("description").length > 0);
});

test("plugin.toml requests only known capabilities and declares its stores", () => {
  const allowed = new Set([
    "process",
    "network",
    "workspace-write",
    "terminal",
    "server-write",
    "servers",
    "secrets",
    "embeds",
    "windows",
    "microphone",
    "clipboard-read",
    "power",
    "server-rpc",
    "shaders",
  ]);
  const caps = stringArray("capabilities");
  assert.deepEqual(caps.sort(), ["secrets", "server-rpc", "workspace-write"]);
  assert.ok(caps.every((cap) => allowed.has(cap)));
  const stores = [...toml.matchAll(/\[\[stores\]\]\s*\nname\s*=\s*"([^"]+)"\s*\nscope\s*=\s*"([^"]+)"/g)].map(
    (m) => `${m[1]}:${m[2]}`
  );
  assert.deepEqual(stores, ["connections:global", "audit:global", "settings:global", "approvals:global"]);
});
