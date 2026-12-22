import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { installClientPackage, psQuote } = require("../gui/lib/client-install.js");
const { sha256Hex } = require("../gui/lib/sha256.js");
const clients = require("../gui/lib/clients.js");

function keyOf(rel, opts) {
  return (opts && opts.temp ? "temp:" : "data:") + rel;
}

function makeFakeApp(options = {}) {
  const app = {
    files: new Map(),
    writes: [],
    deletes: [],
    writeFail: options.writeFail || null,
    reads: [],
    TempDir() {
      return "C:/temp/plugin";
    },
    PluginDataDir() {
      return "C:/data/plugin";
    },
    async WriteDataFileAsync(rel, content, opts) {
      app.writes.push({ rel, content, opts: opts ? { ...opts } : null });
      if (app.writeFail) {
        const failure = app.writeFail(rel, content, opts);
        if (failure) return failure;
      }
      app.files.set(keyOf(rel, opts), content);
      return { ok: true };
    },
    async ReadDataBytesAsync(rel, opts) {
      app.reads.push({ rel, opts: opts ? { ...opts } : null, kind: "bytes" });
      const value = app.files.get(keyOf(rel, opts));
      if (value === undefined || value === null) return null;
      if (value instanceof Uint8Array) return value;
      if (typeof value === "string") return new TextEncoder().encode(value);
      return value;
    },
    async ReadDataFileAsync(rel, opts) {
      app.reads.push({ rel, opts: opts ? { ...opts } : null, kind: "text" });
      const value = app.files.get(keyOf(rel, opts));
      return value === undefined ? null : value;
    },
    async DeleteDataFileAsync(rel, opts) {
      app.deletes.push({ rel, temp: !!(opts && opts.temp) });
      return app.files.delete(keyOf(rel, opts));
    },
  };
  return app;
}

function makeFakeHttp(bytesOrResponse) {
  const calls = [];
  return {
    calls,
    Http: {
      async FetchAsync(req) {
        calls.push(req);
        if (typeof bytesOrResponse === "function") return bytesOrResponse(req);
        return bytesOrResponse;
      },
    },
  };
}

function makeFakeProcess(onRun) {
  const calls = [];
  return {
    calls,
    Process: {
      async RunAsync(spec) {
        calls.push(spec);
        if (onRun) return onRun(spec, calls.length);
        return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false };
      },
    },
  };
}

function testManifest(bytes) {
  return {
    url: "https://example.test/p.zip",
    sha256: sha256Hex(bytes),
    installRoot: "clients/mysql/test",
    files: [
      { archivePath: "tools/a.bin", dest: "a.bin" },
      { archivePath: "tools/LICENSE.txt", dest: "LICENSE.txt", text: true },
    ],
  };
}

function seedExtracted(app) {
  app.files.set("temp:tools/a.bin", Uint8Array.from([9, 8]));
  app.files.set("temp:tools/LICENSE.txt", "LICENSE-TEXT");
}

test("installClientPackage downloads, verifies, extracts and writes files", async () => {
  const bytes = Uint8Array.from([1, 2, 3, 4]);
  const manifest = testManifest(bytes);
  const app = makeFakeApp();
  const http = makeFakeHttp({ ok: true, status: 200, bytes });
  const proc = makeFakeProcess((spec) => {
    seedExtracted(app);
    return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false };
  });
  const phases = [];
  const result = await installClientPackage({
    manifest,
    platform: "windows",
    Http: http.Http,
    App: app,
    Process: proc.Process,
    onPhase: (phase) => phases.push(phase),
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(phases, ["downloading", "verifying", "extracting", "installing"]);
  assert.deepEqual(http.calls, [{ url: manifest.url, responseType: "bytes", timeout: 120 }]);
  assert.equal(proc.calls.length, 1);
  assert.equal(proc.calls[0].program, "tar.exe");
  assert.deepEqual(proc.calls[0].args, [
    "-xf",
    "C:/temp/plugin/" + clients.TEMP_ARCHIVE_REL,
    "-C",
    "C:/temp/plugin/" + clients.TEMP_EXTRACT_REL,
  ]);
  assert.equal(proc.calls[0].timeout, 60);
  assert.deepEqual(app.files.get("data:clients/mysql/test/a.bin"), Uint8Array.from([9, 8]));
  assert.equal(app.files.get("data:clients/mysql/test/LICENSE.txt"), "LICENSE-TEXT");
  assert.equal(app.files.has("temp:" + clients.TEMP_ARCHIVE_REL), false);
  assert.equal(app.files.has("temp:tools/a.bin"), false);
  assert.equal(app.files.has("temp:tools/LICENSE.txt"), false);
  assert.equal(app.files.has("temp:" + clients.TEMP_EXTRACT_REL + "/.keep"), false);
  assert.ok(app.writes.some((w) => w.rel === clients.TEMP_ARCHIVE_REL && w.opts && w.opts.temp === true));
  assert.ok(app.deletes.some((d) => d.rel === clients.TEMP_ARCHIVE_REL && d.temp === true));
  assert.ok(app.deletes.some((d) => d.rel === "tools/a.bin" && d.temp === true));
});

test("installClientPackage reports download, checksum, extraction and missing-member failures", async () => {
  const bytes = Uint8Array.from([5, 6, 7]);
  const manifest = testManifest(bytes);

  {
    const app = makeFakeApp();
    const http = makeFakeHttp({ ok: false, status: 502, error: "bad gateway" });
    const proc = makeFakeProcess();
    const phases = [];
    const result = await installClientPackage({
      manifest,
      platform: "windows",
      Http: http.Http,
      App: app,
      Process: proc.Process,
      onPhase: (phase) => phases.push(phase),
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /下载/);
    assert.deepEqual(phases, ["downloading"]);
    assert.equal(proc.calls.length, 0);
    assert.equal(app.files.has("data:clients/mysql/test/a.bin"), false);
  }

  {
    const app = makeFakeApp();
    const http = makeFakeHttp({ ok: true, status: 200, bytes: Uint8Array.from([5, 6, 8]) });
    const proc = makeFakeProcess();
    const phases = [];
    const result = await installClientPackage({
      manifest,
      platform: "windows",
      Http: http.Http,
      App: app,
      Process: proc.Process,
      onPhase: (phase) => phases.push(phase),
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /SHA-256/);
    assert.deepEqual(phases, ["downloading", "verifying"]);
    assert.equal(proc.calls.length, 0);
    assert.equal(app.files.has("data:clients/mysql/test/a.bin"), false);
  }

  {
    const app = makeFakeApp();
    const http = makeFakeHttp({ ok: true, status: 200, bytes });
    const proc = makeFakeProcess(() => ({ ok: false, code: 1, stdout: "", stderr: "bad tar", timedOut: false }));
    const result = await installClientPackage({
      manifest,
      platform: "windows",
      Http: http.Http,
      App: app,
      Process: proc.Process,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /解压/);
    assert.equal(proc.calls.length, 2);
    assert.equal(proc.calls[1].program, "powershell.exe");
    assert.equal(app.files.has("data:clients/mysql/test/a.bin"), false);
    assert.equal(app.files.has("temp:" + clients.TEMP_ARCHIVE_REL), false);
  }

  {
    const app = makeFakeApp();
    const http = makeFakeHttp({ ok: true, status: 200, bytes });
    const proc = makeFakeProcess(() => ({ ok: true, code: 0, stdout: "", stderr: "", timedOut: false }));
    const result = await installClientPackage({
      manifest,
      platform: "windows",
      Http: http.Http,
      App: app,
      Process: proc.Process,
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /不完整/);
    assert.equal(app.files.has("data:clients/mysql/test/a.bin"), false);
  }
});

test("installClientPackage falls back to PowerShell extraction on Windows", async () => {
  const bytes = Uint8Array.from([11, 12]);
  const manifest = testManifest(bytes);
  const app = makeFakeApp();
  const http = makeFakeHttp({ ok: true, status: 200, bytes });
  const proc = makeFakeProcess((spec, count) => {
    if (count === 1) return { ok: false, code: 1, stdout: "", stderr: "tar failed", timedOut: false };
    seedExtracted(app);
    return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false };
  });
  const result = await installClientPackage({
    manifest,
    platform: "windows",
    Http: http.Http,
    App: app,
    Process: proc.Process,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(proc.calls.length, 2);
  assert.equal(proc.calls[1].program, "powershell.exe");
  assert.deepEqual(proc.calls[1].args.slice(0, 2), ["-NoProfile", "-Command"]);
  assert.match(proc.calls[1].args[2], /Expand-Archive/);
  assert.match(
    proc.calls[1].args[2],
    /Expand-Archive -LiteralPath 'C:\/temp\/plugin\/client-install\/mysql\.nupkg' -DestinationPath 'C:\/temp\/plugin\/client-install\/extract' -Force/
  );
  assert.equal(psQuote("a'b"), "'a''b'");
});

test("installClientPackage rolls back final files when a write fails", async () => {
  const bytes = Uint8Array.from([21, 22]);
  const manifest = testManifest(bytes);
  const app = makeFakeApp({
    writeFail(rel) {
      return rel === "clients/mysql/test/LICENSE.txt" ? { ok: false, error: "quota exceeded" } : null;
    },
  });
  const http = makeFakeHttp({ ok: true, status: 200, bytes });
  const proc = makeFakeProcess(() => {
    seedExtracted(app);
    return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false };
  });
  const result = await installClientPackage({
    manifest,
    platform: "windows",
    Http: http.Http,
    App: app,
    Process: proc.Process,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /quota exceeded|写入/);
  assert.equal(app.files.has("data:clients/mysql/test/a.bin"), false);
  assert.ok(app.deletes.some((d) => d.rel === "clients/mysql/test/a.bin" && d.temp === false));
});
