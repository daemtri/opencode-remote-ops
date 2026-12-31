import test from "node:test";
import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { catalogs, createI18nMock } from "../test-support/i18n.js";
import { openVaultText, sealVaultPayload } from "../src/lib/vault-crypto.js";

const require = createRequire(import.meta.url);

function loadApp() {
  const original = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "@opencode/plugin") {
      return { defineApp: (setup) => setup, defineWindow: (setup) => setup };
    }
    return original.apply(this, arguments);
  };
  try {
    return require("../gui/app.js");
  } finally {
    Module._load = original;
  }
}

const setupApp = loadApp();

function clone(value) {
  if (value === undefined) return undefined;
  return JSON.parse(JSON.stringify(value));
}

function createSignal() {
  const listeners = [];
  return {
    Connect(cb) {
      listeners.push(cb);
      return {
        Connected: true,
        Disconnect() {
          const index = listeners.indexOf(cb);
          if (index >= 0) listeners.splice(index, 1);
        },
      };
    },
    Once(cb) {
      const connection = this.Connect((...args) => {
        connection.Disconnect();
        cb(...args);
      });
      return connection;
    },
    Wait() {
      return new Promise((resolve) => {
        this.Once((...args) => resolve(args.length <= 1 ? args[0] : args));
      });
    },
    Fire(...args) {
      for (const cb of listeners.slice()) {
        try {
          cb(...args);
        } catch (e) {
          // ignore listener errors in tests
        }
      }
    },
  };
}

function createHost(options = {}) {
  const host = {
    latest: null,
    secretCalls: [],
    secrets: new Map(),
    secretsAvailable: options.secretsAvailable !== false,
    secretsSetFail: false,
    beforeSecretSet: null,
    dataFiles: new Map(),
    dataWrites: [],
    dataDeletes: [],
    stores: {},
    downloadsWrites: [],
    saveDownloadHandler: null,
    toasts: [],
    processes: [],
    tunnels: [],
    listeners: [],
    storeValues: {},
    rpc: {
      incoming: [],
      cancelSet: new Set(),
      finishCalls: [],
      pollCalls: [],
      calls: [],
      dbCancelCalls: [],
      dbRunHandler: null,
      dbCancelHandler: null,
      dbExportRunHandler: null,
      dbImportRunHandler: null,
      dbImportScanHandler: null,
      redisCancelCalls: [],
      redisRunHandler: null,
      redisCancelHandler: null,
      s3CancelCalls: [],
      s3RunHandler: null,
      s3CancelHandler: null,
      sshProbeHandler: null,
      sshExecHandler: null,
      sshTransferHandler: null,
      sshCancelHandler: null,
      sshTunnelStartHandler: null,
      sshTunnelStopHandler: null,
      sshTunnelStatusHandler: null,
      approveHandler: null,
      permissionHandler: null,
      permissionCalls: [],
      permissionSessionCheckHandler: null,
      permissionSessionRememberHandler: null,
      permissionSessionCheckCalls: [],
      permissionSessionRememberCalls: [],
      vaultSealHandler: null,
      vaultOpenHandler: null,
    },
    tunnelSeq: 0,
    driverStatusResponse: options.driverStatusResponse
      ? clone(options.driverStatusResponse)
      : { builtin: false, mysql: false, postgres: false, redis: false, s3: false, runtime: "node", version: "" },
    serverEndpoint: options.serverEndpoint !== undefined ? clone(options.serverEndpoint) : { sameMachine: true },
    serverEndpointThrows: options.serverEndpointThrows === true,
    logs: { warn: [], error: [] },
    timers: new Set(),
    disposed: false,
    withdrawn: false,
    spawnHandler: null,
    taskErrors: [],
    portSeq: 0,
    idSeq: 0,
  };

  const taskScale = options.taskScale !== undefined ? options.taskScale : 0.04;
  const task = {
    spawn(cb, ...args) {
      const handle = {
        cancelled: false,
        cancel() {
          handle.cancelled = true;
        },
      };
      Promise.resolve()
        .then(() => {
          if (!handle.cancelled) return cb(...args);
        })
        .catch((e) => {
          host.taskErrors.push(e);
        });
      return handle;
    },
    defer(cb, ...args) {
      return task.delay(0, cb, ...args);
    },
    delay(seconds, cb, ...args) {
      const handle = {
        timer: null,
        cancel() {
          if (handle.timer) {
            clearTimeout(handle.timer);
            host.timers.delete(handle.timer);
            handle.timer = null;
          }
        },
      };
      const ms = Math.max(1, Math.round((Number(seconds) || 0) * 1000 * taskScale));
      handle.timer = setTimeout(() => {
        host.timers.delete(handle.timer);
        handle.timer = null;
        cb(...args);
      }, ms);
      host.timers.add(handle.timer);
      return handle;
    },
    wait(seconds) {
      return new Promise((resolve) => {
        const ms = Math.max(1, Math.round((Number(seconds) || 0) * 1000 * taskScale));
        const timer = setTimeout(() => {
          host.timers.delete(timer);
          resolve(seconds || 0);
        }, ms);
        host.timers.add(timer);
      });
    },
    cancel(handle) {
      if (handle && handle.cancel) handle.cancel();
    },
  };
  host.task = task;

  function makeStoreValue(name, initial) {
    let value = clone(initial);
    let version = 0;
    const changed = createSignal();
    host.storeValues[name] = clone(initial);
    const store = {
      Get() {
        return clone(value);
      },
      Set(next) {
        value = clone(next);
        version += 1;
        host.storeValues[name] = clone(next);
        changed.Fire(clone(next));
      },
      Version() {
        return version;
      },
      Changed: changed,
    };
    host.stores[name] = store;
    return store;
  }

  function dataKey(rel, opts) {
    return (opts && opts.temp ? "temp:" : "data:") + rel;
  }

  function createFakeProcess(spec) {
    let resolveExit;
    const waitPromise = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const output = createSignal();
    const exited = createSignal();
    const handle = {
      Id: host.processes.length + 1,
      spec,
      killed: false,
      killCount: 0,
      settled: false,
      Running() {
        return !handle.settled;
      },
      Write() {
        return true;
      },
      Kill() {
        handle.killed = true;
        handle.killCount += 1;
        if (!handle.settled) {
          setImmediate(() => handle.exit({ code: undefined, timedOut: false, killed: true }));
        }
      },
      WaitAsync() {
        return waitPromise;
      },
      Output: output,
      Exited: exited,
      emitOutput(stream, text) {
        output.Fire(stream, text);
      },
      exit(exit) {
        if (handle.settled) return;
        handle.settled = true;
        resolveExit(exit || { code: 0, timedOut: false, killed: false });
        exited.Fire(exit || { code: 0, timedOut: false, killed: false });
      },
    };
    return handle;
  }

  const services = {};
  const i18n = createI18nMock(createSignal, options.locale || "zh");
  host.i18n = i18n;
  host.setLocale = (locale) => {
    i18n.setLocale(locale);
  };
  services.I18n = i18n;
  services.Store = {
    Value(name, initial) {
      return makeStoreValue(name, initial);
    },
  };
  services.Secrets = {
    Available() {
      return host.secretsAvailable;
    },
    async GetAsync(key) {
      host.secretCalls.push(["get", key]);
      return host.secrets.has(key) ? host.secrets.get(key) : null;
    },
    async SetAsync(key, value) {
      host.secretCalls.push(["set", key, value]);
      if (typeof host.beforeSecretSet === "function") {
        await host.beforeSecretSet(key, value, host);
      }
      if (!host.secretsAvailable || host.secretsSetFail) return false;
      if (host.secretsShouldFail && host.secretsShouldFail(key)) return false;
      if (Buffer.byteLength(String(value), "utf8") > 2560) return false;
      host.secrets.set(key, String(value));
      return true;
    },
    async DeleteAsync(key) {
      host.secretCalls.push(["del", key]);
      return host.secrets.delete(key);
    },
  };
  services.App = {
    Platform: options.platform || "linux",
    Locale() {
      return host.appLocale || "";
    },
    PluginDataDir() {
      return "/data/plugin";
    },
    TempDir() {
      return "/tmp/plugin";
    },
    async WriteDataFileAsync(rel, content, opts) {
      host.dataWrites.push({ rel, temp: !!(opts && opts.temp) });
      host.dataFiles.set(dataKey(rel, opts), content);
      return { ok: true };
    },
    async ReadDataFileAsync(rel, opts) {
      const key = dataKey(rel, opts);
      return host.dataFiles.has(key) ? host.dataFiles.get(key) : null;
    },
    async ReadDataBytesAsync(rel, opts) {
      const key = dataKey(rel, opts);
      if (!host.dataFiles.has(key)) return null;
      const value = host.dataFiles.get(key);
      if (typeof value === "string") return new TextEncoder().encode(value);
      return value;
    },
    async DeleteDataFileAsync(rel, opts) {
      const key = dataKey(rel, opts);
      host.dataDeletes.push({ rel, temp: !!(opts && opts.temp) });
      return host.dataFiles.delete(key);
    },
    BeforeQuit: createSignal(),
  };
  services.System = {
    Now() {
      return Date.now();
    },
    FreePort() {
      host.portSeq += 1;
      return 40000 + host.portSeq;
    },
    RandomId() {
      host.idSeq += 1;
      return "00000000-0000-4000-8000-" + String(host.idSeq).padStart(12, "0");
    },
  };
  services.Process = {
    Spawn(spec) {
      const handle = createFakeProcess(spec);
      host.processes.push(handle);
      if (spec.keepStdin) {
        host.tunnels.push(handle);
        return handle;
      }
      const argsText = Array.isArray(spec.args) ? spec.args.join(" ") : "";
      const custom = host.spawnHandler ? host.spawnHandler(spec, handle, argsText) : undefined;
      if (custom === "pending") return handle;
      if (custom && typeof custom === "object") {
        setImmediate(() => {
          if (custom.stdout) handle.emitOutput("stdout", custom.stdout);
          if (custom.stderr) handle.emitOutput("stderr", custom.stderr);
          handle.exit(custom.exit || { code: 0, timedOut: false, killed: false });
        });
        return handle;
      }
      const isSshProbe = spec.program.includes("ssh") && argsText.includes("echo remote-ops-ok");
      setImmediate(() => {
        if (isSshProbe && host.probeResult) {
          if (host.probeResult.stderr) handle.emitOutput("stderr", host.probeResult.stderr);
          if (host.probeResult.stdout) handle.emitOutput("stdout", host.probeResult.stdout);
          handle.exit(host.probeResult.exit);
          return;
        }
        if (isSshProbe) {
          handle.exit({ code: 0, timedOut: false, killed: false });
          return;
        }
        handle.emitOutput("stdout", host.sshStdout || "hello\n");
        handle.exit({ code: 0, timedOut: false, killed: false });
      });
      return handle;
    },
    async RunAsync() {
      return { ok: true, code: 0, stdout: "", stderr: "", timedOut: false };
    },
  };
  services.Askpass = {
    Listen() {
      const listener = {
        Env: { SSH_ASKPASS: "/plugin/askpass", SSH_ASKPASS_REQUIRE: "force" },
        Prompted: createSignal(),
        Cleared: createSignal(),
        closed: false,
        Close() {
          listener.closed = true;
        },
      };
      host.listeners.push(listener);
      return listener;
    },
  };
  services.Contracts = {
    Provide(id, value) {
      host.latest = value;
      return {
        Withdraw() {
          host.withdrawn = true;
        },
      };
    },
  };
  services.Server = {
    async RpcAsync(rpcId, method, input, opts) {
      if (rpcId !== "remoteops") throw new Error("unexpected rpc " + rpcId);
      if (method === "operationStart") {
        const data = input || {};
        const base = String(data.method || "");
        const allowed = [
          "sshExec",
          "sshTransfer",
          "dbRun",
          "dbExportRun",
          "dbImportRun",
          "dbImportScan",
          "redisRun",
          "s3Run",
          "permissionAssert",
        ];
        host.rpc.calls.push({ method, input: clone(input), options: clone(opts) || null });
        if (!allowed.includes(base)) {
          const output = { ok: false, error: "unsupported async operation" };
          return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
        }
        if (!host.rpc.startPromises) host.rpc.startPromises = new Map();
        const requestId = String(data.requestId || "");
        const payload = data.payload && typeof data.payload === "object" ? data.payload : {};
        const nested = services.Server.RpcAsync(
          "remoteops",
          base,
          { ...payload, requestId },
          opts
        );
        host.rpc.startPromises.set(
          requestId,
          nested.then((res) => res.json.output)
        );
        const output = { ok: true, error: "" };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "operationPoll") {
        const id = String((input && input.requestId) || "");
        const pending = host.rpc.startPromises && host.rpc.startPromises.get(id);
        if (!pending) {
          const output = { done: true, result: JSON.stringify({ error: "operation missing" }) };
          return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
        }
        const result = await pending;
        const output = { done: true, result: JSON.stringify(result) };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      host.rpc.calls.push({ method, input: clone(input), options: clone(opts) || null });
      if (method === "approveOperation") {
        const output =
          typeof host.rpc.approveHandler === "function"
            ? await host.rpc.approveHandler(input, opts, host)
            : { ok: false, error: "approval not mocked" };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "permissionAssert") {
        host.rpc.permissionCalls.push(clone(input));
        const output =
          typeof host.rpc.permissionHandler === "function"
            ? await host.rpc.permissionHandler(input, opts, host)
            : { ok: false, denied: false, error: "宿主权限弹窗不可用" };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "permissionSessionCheck") {
        host.rpc.permissionSessionCheckCalls.push(clone(input));
        const output =
          typeof host.rpc.permissionSessionCheckHandler === "function"
            ? await host.rpc.permissionSessionCheckHandler(input, opts, host)
            : { ok: false, allowed: false, error: "会话权限不可用" };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "permissionSessionRemember") {
        host.rpc.permissionSessionRememberCalls.push(clone(input));
        const output =
          typeof host.rpc.permissionSessionRememberHandler === "function"
            ? await host.rpc.permissionSessionRememberHandler(input, opts, host)
            : { ok: false, error: "会话权限不可用" };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "driverStatus") {
        const output = { ssh: true, ...clone(host.driverStatusResponse) };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "sshProbe") {
        const output =
          typeof host.rpc.sshProbeHandler === "function"
            ? await host.rpc.sshProbeHandler(input, opts, host)
            : { ok: true, error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "sshExec") {
        const output =
          typeof host.rpc.sshExecHandler === "function"
            ? await host.rpc.sshExecHandler(input, opts, host)
            : {
                stdout: "",
                stderr: "",
                exitCode: 0,
                error: "",
                cancelled: false,
                timedOut: false,
                hostKeyLine: "",
              };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "sshTransfer") {
        const output =
          typeof host.rpc.sshTransferHandler === "function"
            ? await host.rpc.sshTransferHandler(input, opts, host)
            : { error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "sshCancel") {
        const output =
          typeof host.rpc.sshCancelHandler === "function"
            ? await host.rpc.sshCancelHandler(input, opts, host)
            : { ok: true };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "sshTunnelStart") {
        const output =
          typeof host.rpc.sshTunnelStartHandler === "function"
            ? await host.rpc.sshTunnelStartHandler(input, opts, host)
            : (() => {
                host.tunnelSeq += 1;
                return {
                  ok: true,
                  tunnelId: "tunnel-" + host.tunnelSeq,
                  port: 40000 + host.tunnelSeq,
                  error: "",
                  hostKeyLine: "",
                };
              })();
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "sshTunnelStop") {
        const output =
          typeof host.rpc.sshTunnelStopHandler === "function"
            ? await host.rpc.sshTunnelStopHandler(input, opts, host)
            : { ok: true };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "sshTunnelStatus") {
        const output =
          typeof host.rpc.sshTunnelStatusHandler === "function"
            ? await host.rpc.sshTunnelStatusHandler(input, opts, host)
            : { status: "open", error: "" };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "dbRun") {
        const output =
          typeof host.rpc.dbRunHandler === "function"
            ? await host.rpc.dbRunHandler(input, opts, host)
            : {
                columns: [],
                rows: [],
                affectedRows: 0,
                error: "unexpected dbRun",
                cancelled: false,
                timedOut: false,
              };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "dbCancel") {
        host.rpc.dbCancelCalls.push({ input: clone(input), options: clone(opts) || null });
        const output =
          typeof host.rpc.dbCancelHandler === "function"
            ? await host.rpc.dbCancelHandler(input, opts, host)
            : { ok: true };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "dbExportRun") {
        const output =
          typeof host.rpc.dbExportRunHandler === "function"
            ? await host.rpc.dbExportRunHandler(input, opts, host)
            : {
                ok: false,
                localPath: "",
                bytes: 0,
                tables: 0,
                rows: 0,
                statements: 0,
                error: "unexpected dbExportRun",
                cancelled: false,
                timedOut: false,
              };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "dbImportRun") {
        const output =
          typeof host.rpc.dbImportRunHandler === "function"
            ? await host.rpc.dbImportRunHandler(input, opts, host)
            : {
                ok: false,
                localPath: "",
                bytes: 0,
                statements: 0,
                executed: 0,
                failedStatement: 0,
                failedLine: 0,
                affectedRows: 0,
                error: "unexpected dbImportRun",
                cancelled: false,
                timedOut: false,
              };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "dbImportScan") {
        const output =
          typeof host.rpc.dbImportScanHandler === "function"
            ? await host.rpc.dbImportScanHandler(input, opts, host)
            : {
                ok: false,
                bytes: 0,
                statements: 0,
                counts: {},
                destructive: false,
                code: "INTERNAL",
                error: "unexpected dbImportScan",
              };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "redisRun") {
        const output =
          typeof host.rpc.redisRunHandler === "function"
            ? await host.rpc.redisRunHandler(input, opts, host)
            : {
                resultText: "",
                error: "unexpected redisRun",
                cancelled: false,
                timedOut: false,
              };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "redisCancel") {
        host.rpc.redisCancelCalls.push({ input: clone(input), options: clone(opts) || null });
        const output =
          typeof host.rpc.redisCancelHandler === "function"
            ? await host.rpc.redisCancelHandler(input, opts, host)
            : { ok: true };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "s3Run") {
        const output =
          typeof host.rpc.s3RunHandler === "function"
            ? await host.rpc.s3RunHandler(input, opts, host)
            : {
                resultText: "",
                error: "unexpected s3Run",
                cancelled: false,
                timedOut: false,
              };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "s3Cancel") {
        host.rpc.s3CancelCalls.push({ input: clone(input), options: clone(opts) || null });
        const output =
          typeof host.rpc.s3CancelHandler === "function"
            ? await host.rpc.s3CancelHandler(input, opts, host)
            : { ok: true };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "poll") {
        host.rpc.pollCalls.push({ input: clone(input), options: clone(opts) || null });
        const dir = opts && opts.directory;
        const pollKey = dir || "<default>";
        if (host.slowPollDirs && host.slowPollDirs[pollKey]) {
          await new Promise((resolve) => setTimeout(resolve, host.slowPollDirs[pollKey]));
        }
        const requests = host.rpc.incoming.splice(0, host.rpc.incoming.length);
        const cancelled = [];
        if (Array.isArray(input && input.running)) {
          for (const id of input.running) {
            if (host.rpc.cancelSet.has(id)) {
              cancelled.push(id);
              host.rpc.cancelSet.delete(id);
            }
          }
        }
        const output = { requests, cancelled };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      if (method === "finish") {
        host.rpc.finishCalls.push({ input: clone(input), options: clone(opts) || null });
        return { ok: true, status: 200, json: { output: { ok: true } }, text: "{}" };
      }
      if (method === "vaultSeal" || method === "vaultOpen") {
        const handler = method === "vaultSeal" ? host.rpc.vaultSealHandler : host.rpc.vaultOpenHandler;
        const output =
          typeof handler === "function"
            ? await handler(input, opts, host)
            : { ok: false, code: "INTERNAL", error: "vault rpc not mocked" };
        return { ok: true, status: 200, json: { output }, text: JSON.stringify({ output }) };
      }
      throw new Error("unexpected rpc method " + method);
    },
  };
  if (!options.noServers) {
    services.Servers = {
      Endpoint() {
        if (host.serverEndpointThrows) throw new Error("endpoint unavailable");
        return host.serverEndpoint;
      },
    };
  }
  services.Console = {
    Log() {},
    Warn(...args) {
      host.logs.warn.push(args.join(" "));
    },
    Error(...args) {
      host.logs.error.push(args.join(" "));
    },
  };
  services.Workspace = {
    async SaveDownloadAsync(name, content) {
      host.downloadsWrites.push({ name, content });
      if (typeof host.saveDownloadHandler === "function") {
        return host.saveDownloadHandler(name, content, host);
      }
      return { path: "/downloads/" + name };
    },
  };
  host.workspace = services.Workspace;
  services.Toast = {
    Info(title, description) {
      host.toasts.push({ kind: "info", title, description });
    },
    Success(title, description) {
      host.toasts.push({ kind: "success", title, description });
    },
    Error(title, description) {
      host.toasts.push({ kind: "error", title, description });
    },
  };

  const disposers = createSignal();
  host.ctx = {
    id: "remote-ops",
    half: "app",
    contract: "1.22",
    options: {},
    GetService(name) {
      return services[name];
    },
    Disposing: disposers,
  };
  host.dispose = () => {
    if (host.disposed) return;
    host.disposed = true;
    disposers.Fire();
    services.App.BeforeQuit.Fire();
    for (const timer of host.timers) clearTimeout(timer);
    host.timers.clear();
  };
  return host;
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (e) {
      lastError = e;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw lastError || new Error("waitFor timeout");
}

function start(options) {
  const host = createHost(options);
  const previousTask = globalThis.task;
  globalThis.task = host.task;
  setupApp(host.ctx);
  host.restoreTask = () => {
    globalThis.task = previousTask;
  };
  return host;
}

function cleanupHost(host) {
  host.dispose();
  if (host.restoreTask) host.restoreTask();
}

function makeReq(overrides) {
  return {
    id: overrides.id,
    action: overrides.action,
    connectionId: overrides.connectionId || "",
    payload: overrides.payload || {},
    needsConfirm: overrides.needsConfirm === true,
    meta: overrides.meta || {},
  };
}

const LONG_KEY =
  "-----BEGIN OPENSSH PRIVATE KEY-----\n" + "A".repeat(4500) + "\n-----END OPENSSH PRIVATE KEY-----\n";
const SHORT_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n";

function sshPayload(host, extra = {}) {
  return {
    name: "prod",
    kind: "ssh",
    readOnly: false,
    host: "10.0.0.5",
    port: "22",
    username: "deploy",
    auth: "key",
    sshKey: SHORT_KEY,
    sshPassphrase: "",
    sshPassword: "",
    ...extra,
  };
}

test("exportAudit saves a JSON audit file to Downloads and reports success or failure", async () => {
  const host = start();
  try {
    host.stores.audit.Set([
      { id: "e1", ts: 1, status: "ok", tool: "ssh_exec", summary: "ssh: ls" },
      { id: "e2", ts: 2, status: "error", tool: "db_query", summary: "sql: SELECT 1" },
    ]);
    host.latest.request("exportAudit", {});
    await waitFor(() => host.downloadsWrites.length === 1);
    const write = host.downloadsWrites[0];
    assert.match(write.name, /^remote-ops-audit-\d{8}-\d{6}\.json$/);
    const parsed = JSON.parse(write.content);
    assert.equal(parsed.format, "remote-ops.audit.v1");
    assert.equal(parsed.count, 2);
    assert.deepEqual(parsed.entries.map((e) => e.id), ["e1", "e2"]);
    await waitFor(() => host.toasts.some((t) => t.kind === "success"));
    const successToast = host.toasts.find((t) => t.kind === "success");
    assert.equal(successToast.title, "远程操作");
    assert.match(successToast.description, /审计记录已导出/);
    assert.ok(successToast.description.includes("/downloads/" + write.name));
    assert.equal(host.latest.notice, null, "export must not publish a snapshot notice");
    host.downloadsWrites.length = 0;

    host.saveDownloadHandler = () => ({ error: "disk full" });
    const beforeFailure = host.toasts.length;
    host.latest.request("exportAudit", {});
    await waitFor(
      () =>
        host.toasts.length > beforeFailure &&
        host.toasts[host.toasts.length - 1].kind === "error"
    );
    assert.match(host.toasts[host.toasts.length - 1].description, /disk full/);
    assert.equal(host.latest.notice, null);

    host.stores.audit.Set([]);
    host.saveDownloadHandler = null;
    const beforeEmpty = host.toasts.length;
    host.latest.request("exportAudit", {});
    await waitFor(
      () =>
        host.toasts.length > beforeEmpty &&
        host.toasts[host.toasts.length - 1].kind === "error"
    );
    assert.match(host.toasts[host.toasts.length - 1].description, /没有可导出的审计记录/);
    assert.equal(host.downloadsWrites.length, 1);
    assert.equal(host.latest.notice, null);
  } finally {
    cleanupHost(host);
  }
});

test("exportAudit reports when the Workspace service is unavailable", async () => {
  const host = createHost();
  const originalGetService = host.ctx.GetService;
  host.ctx.GetService = function (name) {
    if (name === "Workspace") throw new Error("service unavailable");
    return originalGetService.call(this, name);
  };
  const previousTask = globalThis.task;
  globalThis.task = host.task;
  setupApp(host.ctx);
  host.restoreTask = () => {
    globalThis.task = previousTask;
  };
  try {
    host.stores.audit.Set([{ id: "e1", ts: 1, status: "ok" }]);
    host.latest.request("exportAudit", {});
    await waitFor(() => host.toasts.some((t) => t.kind === "error"));
    assert.match(host.toasts[host.toasts.length - 1].description, /不支持导出文件/);
    assert.equal(host.latest.notice, null);
  } finally {
    cleanupHost(host);
  }
});

test("saveConnection stores database metadata and drops legacy driver fields", async () => {
  const host = start();
  try {
    host.latest.request("saveConnection", {
      name: "db-legacy",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: "",
      driver: "cli",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const saved = host.latest.connections[0];
    assert.equal(saved.kind, "mysql");
    assert.equal(saved.dbHost, "db.local");
    assert.equal(Object.prototype.hasOwnProperty.call(saved, "driver"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(host.storeValues.connections[0], "driver"), false);
  } finally {
    cleanupHost(host);
  }
});

test("saveConnection stores normalized tags and exposes them in connection snapshots", async () => {
  const host = start();
  try {
    host.latest.request(
      "saveConnection",
      sshPayload(host, { name: "tagged", tags: [" prod ", "web"] })
    );
    await waitFor(() => host.latest.connections.length === 1);
    const saved = host.latest.connections[0];
    assert.deepEqual(saved.tags, ["prod", "web"]);
    assert.deepEqual(host.storeValues.connections[0].tags, ["prod", "web"]);

    const id = saved.id;
    host.latest.request(
      "saveConnection",
      sshPayload(host, { id, name: "tagged", tags: ["db", " web "], sshKey: "" })
    );
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === id);
      return c && Array.isArray(c.tags) && c.tags[0] === "db";
    });
    const updated = host.latest.connections.find((x) => x.id === id);
    assert.deepEqual(updated.tags, ["db", "web"]);
    assert.equal(
      Object.prototype.hasOwnProperty.call(host.storeValues.connections[0], "sshKey"),
      false
    );
  } finally {
    cleanupHost(host);
  }
});

test("driver status probe runs internally without exposing driver state in the snapshot", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    await waitFor(() => host.rpc.calls.some((c) => c.method === "driverStatus"));
    assert.equal(host.latest.drivers, undefined);
    assert.equal(host.latest.clients, undefined);
  } finally {
    cleanupHost(host);
  }
});

test("builtin database connect probes through the SSH tunnel port", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    const dbRunCalls = [];
    host.rpc.dbRunHandler = (input) => {
      dbRunCalls.push(input);
      return { columns: ["1"], rows: [["1"]], affectedRows: 0, error: "", cancelled: false, timedOut: false };
    };
    host.latest.request("saveConnection", sshPayload(host, { name: "bastion" }));
    await waitFor(() => host.latest.connections.length === 1);
    const ssh = host.latest.connections[0];
    host.latest.request("saveConnection", {
      name: "tunneled-builtin",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.internal",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: ssh.id,
    });
    await waitFor(() => host.latest.connections.length === 2);
    const db = host.latest.connections.find((c) => c.name === "tunneled-builtin");
    host.latest.request("connect", { id: db.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === db.id);
      return c && c.status === "connected";
    });
    assert.equal(dbRunCalls.length, 1);
    assert.match(dbRunCalls[0].requestId, /^probe-/);
    assert.equal(dbRunCalls[0].kind, "mysql");
    assert.equal(dbRunCalls[0].host, "127.0.0.1");
    assert.equal(dbRunCalls[0].port, 40001);
    assert.equal(dbRunCalls[0].username, "app");
    assert.equal(dbRunCalls[0].password, "pw");
    assert.equal(dbRunCalls[0].database, "app");
    assert.equal(dbRunCalls[0].sql, "SELECT 1");
    assert.equal(dbRunCalls[0].timeoutSec, 5);
    assert.equal(host.processes.length, 0);
    assert.equal(host.tunnels.length, 0);
    const sshCalls = host.rpc.calls.filter((c) => c.method === "sshProbe");
    assert.equal(sshCalls.length, 1);
    assert.equal(sshCalls[0].input.host, "10.0.0.5");
    assert.equal(sshCalls[0].input.port, 22);
    assert.equal(sshCalls[0].input.username, "deploy");
    assert.match(sshCalls[0].input.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    const tunnelCalls = host.rpc.calls.filter((c) => c.method === "sshTunnelStart");
    assert.equal(tunnelCalls.length, 1);
    assert.equal(tunnelCalls[0].input.targetHost, "db.internal");
    assert.equal(tunnelCalls[0].input.targetPort, 3306);
    assert.match(tunnelCalls[0].input.requestId, /^tunnel-/);
    assert.equal(Object.prototype.hasOwnProperty.call(host.latest.connections.find((x) => x.id === db.id), "driver"), false);

    host.latest.request("saveConnection", {
      name: "direct-builtin",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app2",
      dbUser: "app2",
      dbPassword: "pw2",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 3);
    const direct = host.latest.connections.find((c) => c.name === "direct-builtin");
    host.latest.request("connect", { id: direct.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === direct.id);
      return c && c.status === "connected";
    });
    const directCalls = dbRunCalls.filter((c) => c.database === "app2");
    assert.equal(directCalls.length, 1);
    assert.equal(directCalls[0].host, "db.local");
    assert.equal(directCalls[0].port, 3306);
  } finally {
    cleanupHost(host);
  }
});

test("database connect fails clearly when the built-in driver is unavailable", async () => {
  const host = start({ platform: "windows" });
  try {
    let expected = 0;
    for (const kind of ["mysql", "postgres"]) {
      host.latest.request("saveConnection", {
        name: "db-" + kind,
        kind,
        readOnly: false,
        dbHost: "db.local",
        dbPort: kind === "postgres" ? "5432" : "3306",
        dbName: "app",
        dbUser: "app",
        dbPassword: "pw",
        sshTunnel: "",
      });
      expected += 1;
      await waitFor(() => host.latest.connections.length === expected);
    }
    const processesBefore = host.processes.length;
    for (const conn of host.latest.connections) {
      host.latest.request("connect", { id: conn.id });
      await waitFor(() => {
        const c = host.latest.connections.find((x) => x.id === conn.id);
        return c && c.status === "error";
      });
      assert.match(host.latest.connections.find((x) => x.id === conn.id).error, /内置驱动不可用/);
    }
    assert.equal(host.rpc.calls.some((c) => c.method === "dbRun"), false);
    assert.equal(host.processes.length, processesBefore);
  } finally {
    cleanupHost(host);
  }
});

test("builtin is disabled when the server is not on the same machine", async () => {
  const host = start({
    platform: "windows",
    serverEndpoint: { sameMachine: false },
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    host.latest.request("saveConnection", {
      name: "db-remote",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    const processesBefore = host.processes.length;
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === conn.id);
      return c && c.status === "error";
    });
    assert.match(host.latest.connections.find((x) => x.id === conn.id).error, /内置驱动不可用/);
    assert.equal(host.rpc.calls.some((c) => c.method === "dbRun"), false);
    assert.equal(host.processes.length, processesBefore);
  } finally {
    cleanupHost(host);
  }
});

test("builtin database queries run via dbRun with confirmation and formatting", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    const dbRunCalls = [];
    host.rpc.dbRunHandler = (input) => {
      dbRunCalls.push(input);
      if (input.sql === "SELECT 1") {
        return { columns: ["1"], rows: [["1"]], affectedRows: 0, error: "", cancelled: false, timedOut: false };
      }
      if (input.sql.includes("information_schema.columns")) {
        return {
          columns: ["column_name"],
          rows: [["id"], ["name"]],
          affectedRows: 0,
          error: "",
          cancelled: false,
          timedOut: false,
        };
      }
      if (input.sql.includes("SELECT * FROM users")) {
        return {
          columns: ["id", "name"],
          rows: [["1", "alice"], ["2", "bob"]],
          affectedRows: 0,
          error: "",
          cancelled: false,
          timedOut: false,
        };
      }
      return { columns: [], rows: [], affectedRows: 1, error: "", cancelled: false, timedOut: false };
    };
    host.latest.request("saveConnection", {
      name: "builtin-db",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "s3cretpw",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === conn.id);
      return c && c.status === "connected";
    });

    host.rpc.incoming.push(
      makeReq({
        id: "job-q1",
        action: "db_query",
        connectionId: conn.id,
        payload: { sql: "SELECT * FROM users", maxRows: 200, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-q1"));
    const q1 = host.rpc.finishCalls.find((f) => f.input.id === "job-q1");
    assert.deepEqual(q1.input.result.columns, ["id", "name"]);
    assert.deepEqual(q1.input.result.rows, [
      ["1", "alice"],
      ["2", "bob"],
    ]);
    assert.equal(q1.input.result.exitCode, 0);
    assert.equal(q1.input.result.sql, "SELECT * FROM users");
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-q1" && op.status === "ok"));
    const op1 = host.latest.operations.find((op) => op.id === "job-q1");
    assert.equal(op1.command, "SELECT * FROM users");
    assert.match(op1.output, /id\tname/);
    assert.match(op1.output, /1\talice/);
    const audit1 = host.storeValues.audit.find((e) => e.id === "job-q1");
    assert.equal(audit1.status, "ok");
    const q1Call = dbRunCalls.find((c) => c.sql === "SELECT * FROM users");
    assert.ok(q1Call);
    assert.equal(q1Call.kind, "mysql");
    assert.equal(q1Call.host, "db.local");
    assert.equal(q1Call.port, 3306);
    assert.equal(q1Call.username, "app");
    assert.equal(q1Call.password, "s3cretpw");
    assert.equal(q1Call.database, "app");
    assert.equal(q1Call.timeoutSec, 10);
    assert.equal(q1Call.maxRows, 200);
    assert.match(q1Call.requestId, /^db-job-q1-/);
    const q1CallRecord = host.rpc.calls.find(
      (c) => c.method === "dbRun" && c.input.sql === "SELECT * FROM users"
    );
    assert.ok(q1CallRecord.options.timeout >= 10);
    assert.ok(host.rpc.calls.some((c) => c.method === "operationStart" && c.input.method === "dbRun"));
    assert.ok(!JSON.stringify(host.latest).includes("s3cretpw"));
    assert.ok(!JSON.stringify(host.storeValues).includes("s3cretpw"));

    host.rpc.incoming.push(
      makeReq({
        id: "job-schema",
        action: "db_schema",
        connectionId: conn.id,
        payload: { table: "users", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-schema"));
    const schemaFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-schema");
    assert.match(schemaFinish.input.result.sql, /information_schema\.columns/);
    assert.deepEqual(schemaFinish.input.result.columns, ["column_name"]);
    assert.deepEqual(schemaFinish.input.result.rows, [["id"], ["name"]]);

    const callsBeforeWrite = dbRunCalls.length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-w1",
        action: "db_query",
        connectionId: conn.id,
        payload: { sql: "DELETE FROM users", maxRows: 200, timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-w1"));
    assert.equal(
      host.latest.pendingConfirms.find((p) => p.jobId === "job-w1").command,
      "DELETE FROM users"
    );
    assert.equal(dbRunCalls.length, callsBeforeWrite);
    host.latest.request("confirm", { jobId: "job-w1", allow: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-w1"));
    const denied = host.rpc.finishCalls.find((f) => f.input.id === "job-w1");
    assert.equal(denied.input.result.denied, true);
    assert.equal(dbRunCalls.length, callsBeforeWrite);

    host.rpc.incoming.push(
      makeReq({
        id: "job-w2",
        action: "db_query",
        connectionId: conn.id,
        payload: { sql: "DELETE FROM users", maxRows: 200, timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-w2"));
    host.latest.request("confirm", { jobId: "job-w2", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-w2"));
    const w2 = host.rpc.finishCalls.find((f) => f.input.id === "job-w2");
    assert.equal(w2.input.result.exitCode, 0);
    assert.ok(dbRunCalls.some((c) => c.sql === "DELETE FROM users"));
  } finally {
    cleanupHost(host);
  }
});

test("builtin query timeout, cancellation and errors map to operation states", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    let queryHandler = () => ({
      columns: [],
      rows: [],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.dbRunHandler = (input) => {
      if (input.sql === "SELECT 1") {
        return { columns: ["1"], rows: [["1"]], affectedRows: 0, error: "", cancelled: false, timedOut: false };
      }
      return queryHandler(input);
    };
    host.latest.request("saveConnection", {
      name: "builtin-db",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === conn.id);
      return c && c.status === "connected";
    });

    queryHandler = () => ({
      columns: [],
      rows: [],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: true,
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-timeout",
        action: "db_query",
        connectionId: conn.id,
        payload: { sql: "SELECT SLEEP(99)", maxRows: 200, timeoutSec: 1 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-timeout"));
    const timed = host.rpc.finishCalls.find((f) => f.input.id === "job-timeout");
    assert.equal(timed.input.result.timedOut, true);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-timeout" && op.status === "timeout"));
    const timeoutAudit = host.storeValues.audit.find((e) => e.id === "job-timeout");
    assert.equal(timeoutAudit.status, "timeout");

    queryHandler = () => ({
      columns: [],
      rows: [],
      affectedRows: 0,
      error: "Access denied for user 'u'@'h'",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-error",
        action: "db_query",
        connectionId: conn.id,
        payload: { sql: "SELECT bad", maxRows: 200, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-error"));
    const failed = host.rpc.finishCalls.find((f) => f.input.id === "job-error");
    assert.match(failed.input.result.error, /Access denied/);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-error" && op.status === "error"));
    const errorAudit = host.storeValues.audit.find((e) => e.id === "job-error");
    assert.match(errorAudit.error, /Access denied/);

    let resolvePending = null;
    queryHandler = () =>
      new Promise((resolve) => {
        resolvePending = resolve;
      });
    host.rpc.incoming.push(
      makeReq({
        id: "job-cancel",
        action: "db_query",
        connectionId: conn.id,
        payload: { sql: "SELECT slow", maxRows: 200, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => typeof resolvePending === "function");
    const cancelCall = host.rpc.calls.find((c) => c.method === "dbRun" && c.input.sql === "SELECT slow");
    assert.ok(cancelCall);
    host.rpc.cancelSet.add("job-cancel");
    await waitFor(() => host.rpc.dbCancelCalls.length > 0);
    assert.equal(host.rpc.dbCancelCalls[0].input.requestId, cancelCall.input.requestId);
    resolvePending({ columns: [], rows: [], affectedRows: 0, error: "", cancelled: true, timedOut: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-cancel"));
    const cancelled = host.rpc.finishCalls.find((f) => f.input.id === "job-cancel");
    assert.equal(cancelled.input.result.cancelled, true);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-cancel" && op.status === "cancelled"));
    const cancelAudit = host.storeValues.audit.find((e) => e.id === "job-cancel");
    assert.equal(cancelAudit.status, "cancelled");
  } finally {
    cleanupHost(host);
  }
});

test("cancelOperation cancels a running operation, is idempotent and ignores invalid ids", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    let resolvePending = null;
    let queryHandler = () => ({
      columns: [],
      rows: [],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.dbRunHandler = (input) => {
      if (input.sql === "SELECT 1") {
        return { columns: ["1"], rows: [["1"]], affectedRows: 0, error: "", cancelled: false, timedOut: false };
      }
      return queryHandler(input);
    };
    host.latest.request("saveConnection", {
      name: "cancel-db",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === conn.id);
      return c && c.status === "connected";
    });

    queryHandler = () =>
      new Promise((resolve) => {
        resolvePending = resolve;
      });
    host.rpc.incoming.push(
      makeReq({
        id: "job-user-cancel",
        action: "db_query",
        connectionId: conn.id,
        payload: { sql: "SELECT slow", maxRows: 200, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => typeof resolvePending === "function");
    const runCall = host.rpc.calls.find((c) => c.method === "dbRun" && c.input.sql === "SELECT slow");
    assert.ok(runCall);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-user-cancel" && op.status === "running")
    );

    host.latest.request("cancelOperation", { id: "job-user-cancel" });
    host.latest.request("cancelOperation", { id: "job-user-cancel" });
    await waitFor(() => host.rpc.dbCancelCalls.length > 0);
    assert.equal(host.rpc.dbCancelCalls[0].input.requestId, runCall.input.requestId);
    assert.equal(host.rpc.dbCancelCalls.length, 1);

    resolvePending({ columns: [], rows: [], affectedRows: 0, error: "", cancelled: true, timedOut: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-user-cancel"));
    const finish = host.rpc.finishCalls.find((f) => f.input.id === "job-user-cancel");
    assert.equal(finish.input.result.cancelled, true);
    assert.equal(finish.input.result.error, "已手动终止");
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-user-cancel" && op.status === "cancelled")
    );
    const audit = host.storeValues.audit.find((e) => e.id === "job-user-cancel");
    assert.equal(audit.status, "cancelled");

    assert.doesNotThrow(() => host.latest.request("cancelOperation", {}));
    assert.doesNotThrow(() => host.latest.request("cancelOperation", { id: "missing-job" }));
    assert.doesNotThrow(() => host.latest.request("cancelOperation", { id: "job-user-cancel" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(host.rpc.dbCancelCalls.length, 1);
  } finally {
    cleanupHost(host);
  }
});

test("removed client-management requests are ignored", async () => {
  const host = start({ platform: "windows" });
  try {
    await waitFor(() => host.rpc.calls.some((c) => c.method === "driverStatus"));
    host.latest.request("refreshClients", {});
    host.latest.request("installClient", { tool: "mysql" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(host.latest.clients, undefined);
    assert.equal(host.latest.notice, null);
    assert.equal(host.dataWrites.some((w) => w.rel.startsWith("clients/")), false);
    assert.ok(host.logs.warn.some((line) => /unknown contract request/.test(line)));
  } finally {
    cleanupHost(host);
  }
});

test("same-machine guard fails closed when the local endpoint cannot be confirmed", async () => {
  const scenarios = [
    { name: "missing Servers service", options: { noServers: true } },
    { name: "null endpoint", options: { serverEndpoint: null } },
    { name: "missing sameMachine field", options: { serverEndpoint: {} } },
    { name: "throwing endpoint", options: { serverEndpointThrows: true } },
  ];
  for (const scenario of scenarios) {
    const host = start({
      platform: "windows",
      driverStatusResponse: { builtin: true, mysql: true, postgres: true, runtime: "bun", version: "1.4.4" },
      ...scenario.options,
    });
    try {
      await waitFor(() => host.rpc.calls.some((c) => c.method === "driverStatus"));
      assert.equal(host.latest.drivers, undefined, scenario.name);

      host.latest.request("saveConnection", {
        name: "db-" + scenario.name,
        kind: "mysql",
        readOnly: false,
        dbHost: "db.local",
        dbPort: "3306",
        dbName: "app",
        dbUser: "app",
        dbPassword: "pw",
        sshTunnel: "",
      });
      await waitFor(() => host.latest.connections.length === 1);
      const conn = host.latest.connections[0];
      const processesBefore = host.processes.length;
      host.latest.request("connect", { id: conn.id });
      await waitFor(() => {
        const c = host.latest.connections.find((x) => x.id === conn.id);
        return c && c.status === "error";
      });
      assert.match(
        host.latest.connections.find((x) => x.id === conn.id).error,
        /内置驱动不可用/,
        scenario.name
      );
      assert.equal(host.rpc.calls.some((c) => c.method === "dbRun"), false, scenario.name);
      assert.equal(host.processes.length, processesBefore, scenario.name);
    } finally {
      cleanupHost(host);
    }
  }
});

test("saveConnection rejects same-kind duplicate names while allowing other kinds and self edits", async () => {
  const host = start();
  try {
    const mysqlPayload = (extra = {}) => ({
      name: "信汇",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: "",
      ...extra,
    });
    host.latest.request("saveConnection", mysqlPayload());
    await waitFor(() => host.latest.connections.length === 1);
    const first = host.latest.connections[0];

    host.latest.request("saveConnection", mysqlPayload());
    await waitFor(() => host.latest.notice && host.latest.notice.level === "error");
    assert.match(host.latest.notice.text, /同名/);
    assert.equal(host.latest.connections.length, 1);

    host.latest.request("saveConnection", sshPayload(host, { name: "信汇" }));
    await waitFor(() => host.latest.connections.length === 2);
    const ssh = host.latest.connections.find((c) => c.kind === "ssh");
    assert.equal(ssh.name, "信汇");

    host.latest.request(
      "saveConnection",
      mysqlPayload({ id: first.id, name: "信汇", readOnly: true, dbPassword: "" })
    );
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === first.id);
      return c && c.readOnly === true;
    });

    host.latest.request("saveConnection", mysqlPayload({ name: "第二库", dbHost: "db2.local" }));
    await waitFor(() => host.latest.connections.length === 3);
    const second = host.latest.connections.find((c) => c.name === "第二库");
    host.latest.request(
      "saveConnection",
      mysqlPayload({ id: second.id, name: " 信汇 ", dbPassword: "", dbHost: "db2.local" })
    );
    await waitFor(() => host.latest.notice && host.latest.notice.level === "error");
    assert.match(host.latest.notice.text, /同名/);
    assert.equal(host.latest.connections.find((c) => c.id === second.id).name, "第二库");
    assert.equal(host.latest.connections.length, 3);
  } finally {
    cleanupHost(host);
  }
});

test("saveConnection validates, chunks secrets, edits with blank secrets and deletes secrets", async () => {
  const host = start();
  try {
    host.latest.request("saveConnection", sshPayload(host, { sshKey: LONG_KEY, sshPassphrase: "keypass" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    assert.match(conn.id, /^c-/);
    assert.equal(conn.kind, "ssh");
    assert.equal(conn.sshKeyChunks, 3);
    assert.equal(conn.connected, false);
    assert.equal(conn.sshKey, undefined);
    assert.ok(!JSON.stringify(conn).includes("PRIVATE KEY"));
    assert.ok(!JSON.stringify(host.storeValues.connections).includes("PRIVATE KEY"));
    assert.equal(host.secrets.get("conn." + conn.id + ".sshKey") + host.secrets.get("conn." + conn.id + ".sshKey.1") + host.secrets.get("conn." + conn.id + ".sshKey.2"), LONG_KEY);
    assert.equal(host.secrets.get("conn." + conn.id + ".sshPassphrase"), "keypass");
    assert.equal(host.dataFiles.get("data:known_hosts"), "");

    host.latest.request("saveConnection", {
      id: conn.id,
      name: "prod-renamed",
      kind: "ssh",
      readOnly: true,
      host: "10.0.0.5",
      port: "22",
      username: "deploy",
      auth: "key",
      sshKey: "",
      sshPassphrase: "",
    });
    await waitFor(() => host.latest.connections[0].name === "prod-renamed");
    assert.equal(host.latest.connections[0].readOnly, true);
    assert.equal(host.secrets.get("conn." + conn.id + ".sshKey.2"), LONG_KEY.slice(4000));

    host.latest.request("saveConnection", {
      name: "",
      kind: "ssh",
      host: "-bad",
      port: "0",
      username: "",
      auth: "key",
      sshKey: "",
    });
    await waitFor(() => host.latest.notice && host.latest.notice.level === "error");
    assert.match(host.latest.notice.text, /名称/);
    assert.equal(host.latest.connections.length, 1);

    host.latest.request("deleteConnection", { id: conn.id });
    await waitFor(() => host.latest.connections.length === 0);
    await waitFor(() => host.secrets.size === 0);
    assert.equal(host.latest.auditCount, 0);
  } finally {
    cleanupHost(host);
  }
});

test("a failed secret write while editing restores the previous credentials", async () => {
  const host = start();
  try {
    host.latest.request("saveConnection", sshPayload(host, { sshPassphrase: "keypass" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    const key = host.secrets.get("conn." + conn.id + ".sshKey");
    const passphrase = host.secrets.get("conn." + conn.id + ".sshPassphrase");
    assert.equal(key, SHORT_KEY);
    assert.equal(passphrase, "keypass");

    host.secretsShouldFail = (secretKey) => secretKey === "conn." + conn.id + ".sshPassword";
    host.latest.request("saveConnection", {
      id: conn.id,
      name: "prod",
      kind: "ssh",
      readOnly: false,
      host: "10.0.0.5",
      port: "22",
      username: "deploy",
      auth: "password",
      sshKey: "",
      sshPassphrase: "",
      sshPassword: "new-password",
    });
    await waitFor(() => host.latest.notice && host.latest.notice.level === "error");
    const still = host.latest.connections[0];
    assert.equal(still.auth, "key");
    assert.equal(still.sshKeyChunks, 1);
    assert.equal(host.secrets.get("conn." + conn.id + ".sshKey"), key);
    assert.equal(host.secrets.get("conn." + conn.id + ".sshPassphrase"), passphrase);
    assert.equal(host.secrets.has("conn." + conn.id + ".sshPassword"), false);
  } finally {
    cleanupHost(host);
  }
});

test("saving an edit after a concurrent deletion does not resurrect the connection", async () => {
  const host = start();
  try {
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("saveConnection", {
      ...sshPayload(host),
      id: conn.id,
      name: "edited-after-delete",
      sshKey: "",
    });
    host.latest.request("deleteConnection", { id: conn.id });
    await waitFor(() => host.latest.connections.length === 0);
    await waitFor(() => host.latest.notice && host.latest.notice.level === "error");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(host.latest.connections.length, 0);
    await waitFor(() => host.secrets.size === 0);
  } finally {
    cleanupHost(host);
  }
});

test("secrets unavailable refuses to save credential connections", async () => {
  const host = start({ secretsAvailable: false });
  try {
    assert.equal(host.latest.secretsAvailable, false);
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.notice && host.latest.notice.level === "error");
    assert.match(host.latest.notice.text, /系统凭据库不可用/);
    assert.equal(host.latest.connections.length, 0);
  } finally {
    cleanupHost(host);
  }
});

test("host permission dialog handles human approval, denial and fallback", async () => {
  const host = start();
  try {
    let sshCalls = 0;
    host.rpc.sshExecHandler = () => {
      sshCalls += 1;
      return {
        stdout: "ok\n",
        stderr: "",
        exitCode: 0,
        error: "",
        cancelled: false,
        timedOut: false,
        hostKeyLine: "",
      };
    };
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    const permissionMeta = {
      sessionID: "ses_1",
      agent: "build",
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
    };

    // Allow through the host permission dialog: no custom confirm prompt is published.
    host.rpc.permissionHandler = async () => ({ ok: true, denied: false, error: "" });
    host.rpc.incoming.push(
      makeReq({
        id: "job-host-allow",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/host-allow", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false, permission: permissionMeta },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-host-allow"));
    assert.equal(host.rpc.permissionCalls.length, 1);
    const permissionCall = host.rpc.permissionCalls[0];
    assert.equal(permissionCall.sessionID, "ses_1");
    assert.equal(permissionCall.agent, "build");
    assert.equal(permissionCall.action, "remote_ops");
    assert.deepEqual(permissionCall.resources, [conn.id + "|ssh_exec|write"]);
    assert.deepEqual(permissionCall.save, [conn.id + "|ssh_exec|write"]);
    assert.deepEqual(permissionCall.source, permissionMeta.source);
    assert.equal(permissionCall.metadata.tool, "ssh_exec");
    assert.equal(permissionCall.metadata.connectionId, conn.id);
    assert.equal(permissionCall.metadata.connectionName, conn.name);
    assert.equal(permissionCall.metadata.command, "touch /tmp/host-allow");
    assert.equal(permissionCall.metadata.write, true);
    assert.equal(permissionCall.metadata.reason, "远程操作需要人工确认");
    assert.equal(permissionCall.metadata.approvalMemoryMode, undefined);
    assert.equal(permissionCall.metadata.forceManual, false);
    assert.deepEqual(permissionCall.metadata.input, {
      operation: "touch /tmp/host-allow",
    });
    assert.equal(
      host.latest.pendingConfirms.some((p) => p.jobId === "job-host-allow"),
      false
    );
    assert.equal(sshCalls, 1);
    const allowAudit = host.storeValues.audit.find((e) => e.id === "job-host-allow");
    assert.equal(allowAudit.status, "ok");
    assert.equal(allowAudit.approvalSource, "human");
    assert.equal(allowAudit.approvalDecision, "approve");
    assert.equal(host.stores.approvals, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(host.latest, "rememberedApprovals"), false);

    // Deny through the host permission dialog: the operation never executes.
    host.rpc.permissionHandler = async () => ({
      ok: false,
      denied: true,
      error: "用户拒绝：测试拒绝",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-host-deny",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/host-deny", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false, permission: permissionMeta },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-host-deny"));
    const deniedFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-host-deny");
    assert.equal(deniedFinish.input.result.denied, true);
    assert.equal(deniedFinish.input.result.error, "用户拒绝：测试拒绝");
    assert.equal(sshCalls, 1);
    assert.equal(
      host.latest.pendingConfirms.some((p) => p.jobId === "job-host-deny"),
      false
    );
    const denyAudit = host.storeValues.audit.find((e) => e.id === "job-host-deny");
    assert.equal(denyAudit.status, "denied");
    assert.equal(denyAudit.approvalDecision, "deny");

    // Host API unavailable: fall back to the legacy custom confirmation dialog.
    host.rpc.permissionHandler = async () => ({
      ok: false,
      denied: false,
      error: "宿主权限弹窗不可用",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-host-fallback",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/host-fallback", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false, permission: permissionMeta },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((p) => p.jobId === "job-host-fallback")
    );
    assert.equal(
      host.latest.pendingConfirms.find((p) => p.jobId === "job-host-fallback").allowAlways,
      true
    );
    host.latest.request("confirm", { jobId: "job-host-fallback", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-host-fallback"));
    assert.equal(sshCalls, 2);
    const fallbackAudit = host.storeValues.audit.find((e) => e.id === "job-host-fallback");
    assert.equal(fallbackAudit.status, "ok");

    // Jobs without a session permission context keep using the legacy dialog directly.
    const callsBefore = host.rpc.permissionCalls.length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-legacy-confirm",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/legacy", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((p) => p.jobId === "job-legacy-confirm")
    );
    assert.equal(host.rpc.permissionCalls.length, callsBefore);
    host.latest.request("confirm", { jobId: "job-legacy-confirm", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-legacy-confirm"));
    assert.equal(sshCalls, 3);
  } finally {
    cleanupHost(host);
  }
});

test("always replies pass save for the host button and rely on session rules for future prompts", async () => {
  const host = start();
  try {
    host.rpc.sshExecHandler = () => ({
      stdout: "ok\n",
      stderr: "",
      exitCode: 0,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    host.rpc.sshTransferHandler = () => ({
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    const permissionMeta = {
      sessionID: "ses_1",
      agent: "build",
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
    };
    const sessionRules = new Set();
    host.rpc.permissionSessionCheckHandler = async (input) => {
      const resource = input && Array.isArray(input.resources) ? input.resources[0] : "";
      return { ok: true, allowed: sessionRules.has(resource), error: "" };
    };
    host.rpc.permissionHandler = async () => ({
      ok: true,
      denied: false,
      error: "",
      decision: "always",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-always-1",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/always-1", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false, permission: permissionMeta },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-always-1"));
    assert.equal(host.rpc.permissionCalls.length, 1);
    const firstCall = host.rpc.permissionCalls[0];
    assert.deepEqual(firstCall.save, [conn.id + "|ssh_exec|write"]);
    assert.deepEqual(firstCall.resources, [conn.id + "|ssh_exec|write"]);
    assert.equal(firstCall.metadata.approvalMemoryMode, undefined);
    assert.equal(firstCall.metadata.forceManual, false);
    assert.equal(host.stores.approvals, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(host.latest, "rememberedApprovals"), false);
    sessionRules.add(conn.id + "|ssh_exec|write");

    // Another matching job short-circuits through the session rule without prompting.
    host.rpc.permissionHandler = async () => ({
      ok: true,
      denied: false,
      error: "",
      decision: "once",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-always-2",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/always-2", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false, permission: permissionMeta },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-always-2"));
    assert.equal(host.rpc.permissionCalls.length, 1);
    const secondAudit = host.storeValues.audit.find((e) => e.id === "job-always-2");
    assert.equal(secondAudit.status, "ok");
    assert.equal(secondAudit.approvalSource, "session");
    assert.equal(secondAudit.approvalDecision, "approve");

    // Read jobs have a separate scope from write jobs.
    host.latest.request("updateSettings", { approvalScope: "all" });
    await waitFor(() => host.latest.settings.approvalScope === "all");
    host.rpc.incoming.push(
      makeReq({
        id: "job-always-read",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "ls", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true, permission: permissionMeta },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-always-read"));
    assert.equal(host.rpc.permissionCalls.length, 2);
    assert.deepEqual(host.rpc.permissionCalls[1].save, [conn.id + "|ssh_exec|read"]);
    assert.deepEqual(host.rpc.permissionCalls[1].resources, [conn.id + "|ssh_exec|read"]);

    // Different tools use their own scope keys.
    host.rpc.incoming.push(
      makeReq({
        id: "job-always-upload",
        action: "ssh_upload",
        connectionId: conn.id,
        payload: {
          localPath: "/tmp/upload.txt",
          remotePath: "/srv/upload.txt",
          timeoutSec: 10,
        },
        needsConfirm: true,
        meta: { readOnly: false, permission: permissionMeta },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-always-upload"));
    assert.equal(host.rpc.permissionCalls.length, 3);
    assert.deepEqual(host.rpc.permissionCalls[2].save, [conn.id + "|ssh_upload|write"]);
    assert.deepEqual(host.rpc.permissionCalls[2].resources, [conn.id + "|ssh_upload|write"]);
  } finally {
    cleanupHost(host);
  }
});

test("read-only connection write denial stays before approval checks", async () => {
  const host = start();
  try {
    let sshExecCalls = 0;
    host.rpc.sshExecHandler = () => {
      sshExecCalls += 1;
      return {
        stdout: "ok\n",
        stderr: "",
        exitCode: 0,
        error: "",
        cancelled: false,
        timedOut: false,
        hostKeyLine: "",
      };
    };
    host.latest.request("saveConnection", sshPayload(host, { readOnly: true }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    assert.equal(conn.readOnly, true);
    host.rpc.permissionSessionCheckHandler = async () => ({ ok: true, allowed: true, error: "" });
    host.rpc.permissionHandler = async () => ({
      ok: true,
      denied: false,
      error: "",
      decision: "always",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-readonly-write",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/readonly", timeoutSec: 10 },
        needsConfirm: true,
        meta: {
          readOnly: false,
          permission: { sessionID: "ses_1", agent: "build" },
        },
      })
    );
    await waitFor(() =>
      host.rpc.finishCalls.some((f) => f.input.id === "job-readonly-write")
    );
    const finish = host.rpc.finishCalls.find((f) => f.input.id === "job-readonly-write");
    assert.equal(finish.input.result.denied, true);
    assert.match(finish.input.result.error, /只读/);
    assert.equal(host.rpc.permissionCalls.length, 0);
    assert.equal(host.rpc.permissionSessionCheckCalls.length, 0);
    assert.equal(host.rpc.permissionSessionRememberCalls.length, 0);
    assert.equal(sshExecCalls, 0);
  } finally {
    cleanupHost(host);
  }
});

test("matching session rules short-circuit approval for AI and human approvers", async () => {
  const host = start();
  try {
    let sshExecCalls = 0;
    host.rpc.sshExecHandler = () => {
      sshExecCalls += 1;
      return {
        stdout: "ok\n",
        stderr: "",
        exitCode: 0,
        error: "",
        cancelled: false,
        timedOut: false,
        hostKeyLine: "",
      };
    };
    const approvalCalls = [];
    host.rpc.approveHandler = (input) => {
      approvalCalls.push(input);
      return { ok: true, decision: "approve", reason: "safe" };
    };
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.rpc.permissionSessionCheckHandler = async () => ({
      ok: true,
      allowed: true,
      error: "",
    });
    host.latest.request("updateSettings", {
      approvalApprover: "auto",
      approvalScope: "writes",
      approvalModel: { providerId: "openai", modelId: "gpt-4o-mini" },
    });
    await waitFor(
      () =>
        host.latest.settings.approvalApprover === "auto" &&
        !!host.latest.settings.approvalModel
    );
    const permissionMeta = { sessionID: "ses_1", agent: "build" };
    const pushJob = (id, command) =>
      host.rpc.incoming.push(
        makeReq({
          id,
          action: "ssh_exec",
          connectionId: conn.id,
          payload: { command, timeoutSec: 10 },
          needsConfirm: true,
          meta: { readOnly: false, permission: permissionMeta },
        })
      );
    const scopeKey = conn.id + "|ssh_exec|write";

    pushJob("job-session-ai", "touch /tmp/session-ai");
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-session-ai"));
    assert.equal(sshExecCalls, 1);
    assert.equal(approvalCalls.length, 0);
    assert.equal(host.rpc.permissionCalls.length, 0);
    assert.deepEqual(host.rpc.permissionSessionCheckCalls, [
      { sessionID: "ses_1", resources: [scopeKey] },
    ]);
    const auditAi = host.storeValues.audit.find((e) => e.id === "job-session-ai");
    assert.equal(auditAi.status, "ok");
    assert.equal(auditAi.approvalSource, "session");
    assert.equal(auditAi.approvalDecision, "approve");

    // A human approver is also short-circuited by a matching session rule.
    host.latest.request("updateSettings", { approvalApprover: "human" });
    await waitFor(() => host.latest.settings.approvalApprover === "human");
    pushJob("job-session-human", "touch /tmp/session-human");
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-session-human"));
    assert.equal(sshExecCalls, 2);
    assert.equal(host.rpc.permissionCalls.length, 0);
    assert.equal(host.rpc.permissionSessionCheckCalls.length, 2);
    const auditHuman = host.storeValues.audit.find((e) => e.id === "job-session-human");
    assert.equal(auditHuman.status, "ok");
    assert.equal(auditHuman.approvalSource, "session");
    assert.equal(auditHuman.approvalDecision, "approve");
  } finally {
    cleanupHost(host);
  }
});

test("session check misses, failures, missing context and malformed decisions continue normal approval", async () => {
  const host = start();
  try {
    let sshExecCalls = 0;
    host.rpc.sshExecHandler = () => {
      sshExecCalls += 1;
      return {
        stdout: "ok\n",
        stderr: "",
        exitCode: 0,
        error: "",
        cancelled: false,
        timedOut: false,
        hostKeyLine: "",
      };
    };
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("updateSettings", {
      approvalApprover: "human",
    });
    await waitFor(() => host.latest.settings.approvalApprover === "human");
    host.rpc.permissionHandler = async () => ({
      ok: true,
      denied: false,
      error: "",
      decision: "once",
    });
    host.rpc.permissionSessionCheckHandler = async () => ({
      ok: true,
      allowed: false,
      error: "",
    });
    const permissionMeta = { sessionID: "ses_1", agent: "build" };
    const pushJob = (id, meta) =>
      host.rpc.incoming.push(
        makeReq({
          id,
          action: "ssh_exec",
          connectionId: conn.id,
          payload: { command: "touch /tmp/" + id, timeoutSec: 10 },
          needsConfirm: true,
          meta: { readOnly: false, permission: permissionMeta, ...(meta || {}) },
        })
      );

    pushJob("job-session-miss");
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-session-miss"));
    assert.equal(host.rpc.permissionSessionCheckCalls.length, 1);
    assert.equal(host.rpc.permissionCalls.length, 1);
    assert.equal(sshExecCalls, 1);
    const missAudit = host.storeValues.audit.find((e) => e.id === "job-session-miss");
    assert.equal(missAudit.approvalSource, "human");

    host.rpc.permissionSessionCheckHandler = async () => {
      throw new Error("check boom");
    };
    pushJob("job-session-check-error");
    await waitFor(() =>
      host.rpc.finishCalls.some((f) => f.input.id === "job-session-check-error")
    );
    assert.equal(host.rpc.permissionSessionCheckCalls.length, 2);
    assert.equal(host.rpc.permissionCalls.length, 2);
    assert.equal(sshExecCalls, 2);
    const errorAudit = host.storeValues.audit.find((e) => e.id === "job-session-check-error");
    assert.equal(errorAudit.approvalSource, "human");

    // No session context: no check RPC, fallback dialog hides always allow.
    const checksBefore = host.rpc.permissionSessionCheckCalls.length;
    host.rpc.permissionHandler = async () => ({
      ok: false,
      denied: false,
      error: "宿主权限弹窗不可用",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-session-no-ctx",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/no-ctx", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((p) => p.jobId === "job-session-no-ctx")
    );
    const noCtxConfirm = host.latest.pendingConfirms.find(
      (p) => p.jobId === "job-session-no-ctx"
    );
    assert.equal(noCtxConfirm.allowAlways, false);
    assert.equal(host.rpc.permissionSessionCheckCalls.length, checksBefore);
    host.latest.request("confirm", { jobId: "job-session-no-ctx", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-session-no-ctx"));
    assert.equal(sshExecCalls, 3);

    // Malformed decision still approves once but never stores plugin grants.
    host.rpc.permissionHandler = async () => ({
      ok: true,
      denied: false,
      error: "",
      decision: "sometimes",
    });
    pushJob("job-host-malformed");
    await waitFor(() =>
      host.rpc.finishCalls.some((f) => f.input.id === "job-host-malformed")
    );
    assert.equal(sshExecCalls, 4);
    assert.equal(host.stores.approvals, undefined);
    const malformedAudit = host.storeValues.audit.find(
      (e) => e.id === "job-host-malformed"
    );
    assert.equal(malformedAudit.approvalSource, "human");

    // Cancelling while the session check is pending must not start execution.
    let resolveCheck = null;
    host.rpc.permissionSessionCheckHandler = () =>
      new Promise((resolve) => {
        resolveCheck = () => resolve({ ok: true, allowed: true, error: "" });
      });
    pushJob("job-session-cancel-check");
    await waitFor(() => typeof resolveCheck === "function");
    host.latest.request("cancelOperation", { id: "job-session-cancel-check" });
    resolveCheck();
    await waitFor(() =>
      host.rpc.finishCalls.some((f) => f.input.id === "job-session-cancel-check")
    );
    const cancelFinish = host.rpc.finishCalls.find(
      (f) => f.input.id === "job-session-cancel-check"
    );
    assert.equal(cancelFinish.input.result.cancelled, true);
    assert.equal(sshExecCalls, 4);
    const cancelAudit = host.storeValues.audit.find(
      (e) => e.id === "job-session-cancel-check"
    );
    assert.equal(cancelAudit.status, "cancelled");
  } finally {
    cleanupHost(host);
  }
});

test("removed approval memory settings are ignored and legacy requests are no-ops", async () => {
  const host = start();
  try {
    assert.equal(
      Object.prototype.hasOwnProperty.call(host.latest.settings, "approvalMemoryMode"),
      false
    );
    assert.equal(host.stores.approvals, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(host.latest, "rememberedApprovals"), false);

    host.latest.request("updateSettings", { approvalMemoryMode: "session" });
    host.latest.request("updateSettings", { approvalMemoryMode: "host" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      Object.prototype.hasOwnProperty.call(host.latest.settings, "approvalMemoryMode"),
      false
    );

    const revisionBefore = host.latest.revision;
    const warningsBefore = host.logs.warn.length;
    host.latest.request("revokeRememberedApproval", { key: "x|ssh_exec|write" });
    host.latest.request("clearRememberedApprovals", {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(host.latest.revision, revisionBefore);
    assert.equal(host.stores.approvals, undefined);
    assert.equal(host.logs.warn.length, warningsBefore + 2);
  } finally {
    cleanupHost(host);
  }
});

test("fallback always remembers via RPC and supports once, reject, legacy allow and cancel", async () => {
  const host = start();
  try {
    let sshExecCalls = 0;
    host.rpc.sshExecHandler = () => {
      sshExecCalls += 1;
      return {
        stdout: "ok\n",
        stderr: "",
        exitCode: 0,
        error: "",
        cancelled: false,
        timedOut: false,
        hostKeyLine: "",
      };
    };
    const saved = new Set();
    host.rpc.permissionSessionCheckHandler = async (input) => {
      const resource = input && Array.isArray(input.resources) ? input.resources[0] : "";
      return { ok: true, allowed: saved.has(resource), error: "" };
    };
    host.rpc.permissionSessionRememberHandler = async (input) => {
      saved.add(input.resource);
      return { ok: true, error: "" };
    };
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    const scopeKey = conn.id + "|ssh_exec|write";
    const permissionMeta = { sessionID: "ses_1", agent: "build" };
    host.rpc.permissionHandler = async () => ({
      ok: false,
      denied: false,
      error: "宿主权限弹窗不可用",
    });

    const pushJob = (id) =>
      host.rpc.incoming.push(
        makeReq({
          id,
          action: "ssh_exec",
          connectionId: conn.id,
          payload: { command: "touch /tmp/" + id, timeoutSec: 10 },
          needsConfirm: true,
          meta: { readOnly: false, permission: permissionMeta },
        })
      );
    const waitPending = (id) =>
      waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === id));
    const finished = (id) =>
      waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === id));

    pushJob("job-fallback-always");
    await waitPending("job-fallback-always");
    assert.equal(
      host.latest.pendingConfirms.find((p) => p.jobId === "job-fallback-always").allowAlways,
      true
    );
    assert.equal(host.rpc.permissionSessionCheckCalls.length, 1);
    assert.deepEqual(host.rpc.permissionSessionCheckCalls[0], {
      sessionID: "ses_1",
      resources: [scopeKey],
    });
    host.latest.request("confirm", { jobId: "job-fallback-always", decision: "always" });
    await finished("job-fallback-always");
    assert.equal(sshExecCalls, 1);
    assert.deepEqual(host.rpc.permissionSessionRememberCalls, [
      { sessionID: "ses_1", resource: scopeKey },
    ]);
    const alwaysAudit = host.storeValues.audit.find((e) => e.id === "job-fallback-always");
    assert.equal(alwaysAudit.status, "ok");
    assert.equal(alwaysAudit.approvalSource, "human");
    assert.equal(alwaysAudit.approvalDecision, "approve");
    assert.equal(host.stores.approvals, undefined);

    // Same scope now short-circuits via the session rule.
    const permissionCallsBefore = host.rpc.permissionCalls.length;
    pushJob("job-fallback-session-hit");
    await finished("job-fallback-session-hit");
    assert.equal(sshExecCalls, 2);
    assert.equal(host.rpc.permissionCalls.length, permissionCallsBefore);
    assert.equal(
      host.latest.pendingConfirms.some((p) => p.jobId === "job-fallback-session-hit"),
      false
    );
    const hitAudit = host.storeValues.audit.find((e) => e.id === "job-fallback-session-hit");
    assert.equal(hitAudit.status, "ok");
    assert.equal(hitAudit.approvalSource, "session");
    assert.equal(hitAudit.approvalDecision, "approve");

    saved.clear();
    pushJob("job-fallback-once");
    await waitPending("job-fallback-once");
    host.latest.request("confirm", { jobId: "job-fallback-once", decision: "once" });
    await finished("job-fallback-once");
    assert.equal(sshExecCalls, 3);
    assert.equal(host.rpc.permissionSessionRememberCalls.length, 1);

    pushJob("job-fallback-reject");
    await waitPending("job-fallback-reject");
    host.latest.request("confirm", { jobId: "job-fallback-reject", decision: "reject" });
    await finished("job-fallback-reject");
    const rejectFinish = host.rpc.finishCalls.find(
      (f) => f.input.id === "job-fallback-reject"
    );
    assert.equal(rejectFinish.input.result.denied, true);
    assert.equal(sshExecCalls, 3);
    assert.equal(host.rpc.permissionSessionRememberCalls.length, 1);

    pushJob("job-fallback-legacy");
    await waitPending("job-fallback-legacy");
    host.latest.request("confirm", { jobId: "job-fallback-legacy", allow: true });
    await finished("job-fallback-legacy");
    assert.equal(sshExecCalls, 4);
    assert.equal(host.rpc.permissionSessionRememberCalls.length, 1);

    // Cancelling while permissionSessionRemember is pending must not start the job.
    let resolveRemember = null;
    host.rpc.permissionSessionRememberHandler = (input) =>
      new Promise((resolve) => {
        resolveRemember = () => {
          saved.add(input.resource);
          resolve({ ok: true, error: "" });
        };
      });
    pushJob("job-fallback-cancel-remember");
    await waitPending("job-fallback-cancel-remember");
    const sshBeforeCancel = sshExecCalls;
    host.latest.request("confirm", {
      jobId: "job-fallback-cancel-remember",
      decision: "always",
    });
    await waitFor(() => typeof resolveRemember === "function");
    host.latest.request("cancelOperation", { id: "job-fallback-cancel-remember" });
    resolveRemember();
    await finished("job-fallback-cancel-remember");
    const cancelFinish = host.rpc.finishCalls.find(
      (f) => f.input.id === "job-fallback-cancel-remember"
    );
    assert.equal(cancelFinish.input.result.cancelled, true);
    assert.equal(sshExecCalls, sshBeforeCancel);
    const cancelAudit = host.storeValues.audit.find(
      (e) => e.id === "job-fallback-cancel-remember"
    );
    assert.equal(cancelAudit.status, "cancelled");

    // Remember failure still runs the already-approved job once.
    host.rpc.permissionSessionRememberHandler = async () => ({
      ok: false,
      error: "会话权限不可用",
    });
    saved.clear();
    pushJob("job-fallback-remember-fail");
    await waitPending("job-fallback-remember-fail");
    host.latest.request("confirm", {
      jobId: "job-fallback-remember-fail",
      decision: "always",
    });
    await finished("job-fallback-remember-fail");
    assert.equal(sshExecCalls, sshBeforeCancel + 1);
    const rememberFailAudit = host.storeValues.audit.find(
      (e) => e.id === "job-fallback-remember-fail"
    );
    assert.equal(rememberFailAudit.status, "ok");
    assert.equal(rememberFailAudit.approvalSource, "human");
  } finally {
    cleanupHost(host);
  }
});

test("duplicate confirm during pending session remember starts the job only once", async () => {
  const host = start();
  try {
    let sshExecCalls = 0;
    host.rpc.sshExecHandler = () => {
      sshExecCalls += 1;
      return {
        stdout: "ok\n",
        stderr: "",
        exitCode: 0,
        error: "",
        cancelled: false,
        timedOut: false,
        hostKeyLine: "",
      };
    };
    host.rpc.permissionHandler = async () => ({
      ok: false,
      denied: false,
      error: "宿主权限弹窗不可用",
    });
    host.rpc.permissionSessionCheckHandler = async () => ({
      ok: true,
      allowed: false,
      error: "",
    });
    let resolveRemember = null;
    host.rpc.permissionSessionRememberHandler = () =>
      new Promise((resolve) => {
        resolveRemember = () => resolve({ ok: true, error: "" });
      });
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.rpc.incoming.push(
      makeReq({
        id: "job-dup-confirm",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/dup-confirm", timeoutSec: 10 },
        needsConfirm: true,
        meta: {
          readOnly: false,
          permission: { sessionID: "ses_dup", agent: "build" },
        },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((p) => p.jobId === "job-dup-confirm")
    );
    host.latest.request("confirm", { jobId: "job-dup-confirm", decision: "always" });
    await waitFor(() => typeof resolveRemember === "function");

    // A duplicate confirm received while permissionSessionRemember is pending is ignored.
    host.latest.request("confirm", { jobId: "job-dup-confirm", decision: "once" });
    host.latest.request("confirm", { jobId: "job-dup-confirm", decision: "always" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(sshExecCalls, 0);
    assert.equal(
      host.rpc.finishCalls.some((f) => f.input.id === "job-dup-confirm"),
      false
    );

    resolveRemember();
    await waitFor(() =>
      host.rpc.finishCalls.some((f) => f.input.id === "job-dup-confirm")
    );
    assert.equal(sshExecCalls, 1);
    assert.equal(host.rpc.permissionSessionRememberCalls.length, 1);
    assert.equal(
      host.rpc.finishCalls.filter((f) => f.input.id === "job-dup-confirm").length,
      1
    );
    const audit = host.storeValues.audit.find((e) => e.id === "job-dup-confirm");
    assert.equal(audit.status, "ok");
    assert.equal(audit.approvalSource, "human");
  } finally {
    cleanupHost(host);
  }
});

test("host permission requests use the scope key as target and keep the command for the message", async () => {
  const host = start();
  try {
    host.rpc.sshExecHandler = () => ({
      stdout: "ok\n",
      stderr: "",
      exitCode: 0,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    host.rpc.permissionHandler = async () => ({ ok: true, denied: false, error: "" });
    host.latest.request("saveConnection", sshPayload(host, { name: "局域网SER" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    assert.equal(conn.name, "局域网SER");
    const permissionMeta = {
      sessionID: "ses_1",
      agent: "build",
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
    };
    host.rpc.incoming.push(
      makeReq({
        id: "job-popup-target",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "cat /etc/hostname", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false, permission: permissionMeta },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-popup-target"));
    const call = host.rpc.permissionCalls[0];
    assert.deepEqual(call.resources, [conn.id + "|ssh_exec|write"]);
    assert.deepEqual(call.save, [conn.id + "|ssh_exec|write"]);
    assert.equal(call.metadata.connectionId, conn.id);
    assert.equal(call.metadata.connectionName, "局域网SER");
    assert.equal(call.metadata.command, "cat /etc/hostname");
    assert.equal(call.metadata.approvalMemoryMode, undefined);
    assert.equal(call.metadata.forceManual, false);
    assert.deepEqual(call.metadata.input, {
      operation: "cat /etc/hostname",
    });
    assert.equal(
      Object.prototype.hasOwnProperty.call(host.latest.settings, "showPermissionDetails"),
      false
    );

    // The old setting no longer changes permission requests.
    host.latest.request("updateSettings", { showPermissionDetails: false });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      Object.prototype.hasOwnProperty.call(host.latest.settings, "showPermissionDetails"),
      false
    );
  } finally {
    cleanupHost(host);
  }
});

test("host permission details preserve long sanitized commands and summary-backed operations", async () => {
  const host = start();
  try {
    let sshCalls = 0;
    host.rpc.sshExecHandler = () => {
      sshCalls += 1;
      return {
        stdout: "ok\n",
        stderr: "",
        exitCode: 0,
        error: "",
        cancelled: false,
        timedOut: false,
        hostKeyLine: "",
      };
    };
    host.rpc.permissionHandler = async () => ({ ok: true, denied: false, error: "" });
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const sshConn = host.latest.connections[0];
    const permissionMeta = {
      sessionID: "ses_1",
      agent: "build",
      source: { type: "tool", messageID: "msg_1", id: "call_1" },
    };

    const longCommand = "echo password=hunter2; " + "x".repeat(5000);
    const safeLongCommand = "echo password=[REDACTED]; " + "x".repeat(5000);
    host.rpc.incoming.push(
      makeReq({
        id: "job-long-host-details",
        action: "ssh_exec",
        connectionId: sshConn.id,
        payload: { command: longCommand, timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false, permission: permissionMeta },
      })
    );
    await waitFor(() =>
      host.rpc.finishCalls.some((f) => f.input.id === "job-long-host-details")
    );
    const longPermissionCall = host.rpc.permissionCalls[0];
    assert.equal(longPermissionCall.metadata.input.operation, safeLongCommand);
    assert.equal(longPermissionCall.metadata.input.operation.length, safeLongCommand.length);
    assert.equal(longPermissionCall.metadata.input.operation.includes("hunter2"), false);
    assert.equal(longPermissionCall.metadata.command.length, 4000);
    assert.equal(sshCalls, 1);

    host.latest.request("saveConnection", s3Payload({ name: "objects-probe" }));
    await waitFor(() => host.latest.connections.some((c) => c.kind === "s3"));
    const s3Conn = host.latest.connections.find((c) => c.kind === "s3");
    let s3Calls = 0;
    host.rpc.s3RunHandler = () => {
      s3Calls += 1;
      return { resultText: "unexpected", truncated: false };
    };
    host.rpc.permissionHandler = async () => ({
      ok: false,
      denied: true,
      error: "probe denied",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-host-details",
        action: "s3_delete",
        connectionId: s3Conn.id,
        payload: { key: "objects/probe.txt" },
        needsConfirm: true,
        meta: { readOnly: false, permission: permissionMeta },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-host-details"));
    const s3PermissionCall = host.rpc.permissionCalls[1];
    assert.deepEqual(s3PermissionCall.metadata.input, {
      operation: "s3 delete objects/probe.txt",
    });
    assert.equal(s3Calls, 0);
  } finally {
    cleanupHost(host);
  }
});

test("approval approver is global and approval scope takes the stricter setting", async () => {
  const host = start();
  try {
    host.rpc.sshExecHandler = () => ({
      stdout: "ok\n",
      stderr: "",
      exitCode: 0,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    const approvalCalls = [];
    host.rpc.approveHandler = (input) => {
      approvalCalls.push(input);
      return { ok: true, decision: "approve", reason: "safe" };
    };
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    assert.equal(conn.approvalScope, "inherit");
    assert.equal(Object.prototype.hasOwnProperty.call(conn, "approvalApprover"), false);

    // Defaults (global human + writes): reads run, writes need human approval.
    host.rpc.incoming.push(
      makeReq({
        id: "job-default-read",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "ls", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-default-read"));
    assert.equal(
      host.latest.pendingConfirms.some((p) => p.jobId === "job-default-read"),
      false
    );
    host.rpc.incoming.push(
      makeReq({
        id: "job-default-write",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/a", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((p) => p.jobId === "job-default-write")
    );
    host.latest.request("confirm", { jobId: "job-default-write", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-default-write"));
    const defaultAudit = host.storeValues.audit.find((e) => e.id === "job-default-write");
    assert.equal(defaultAudit.approvalApprover, "human");
    assert.equal(defaultAudit.approvalScope, "writes");
    assert.equal(defaultAudit.approvalSource, "human");

    // Global "all operations" scope makes read-only jobs require human confirmation too.
    host.latest.request("updateSettings", {
      approvalApprover: "human",
      approvalScope: "all",
    });
    await waitFor(() => host.latest.settings.approvalScope === "all");
    host.rpc.incoming.push(
      makeReq({
        id: "job-all-read",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "pwd", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-all-read"));
    const pendingRead = host.latest.pendingConfirms.find((p) => p.jobId === "job-all-read");
    assert.equal(pendingRead.write, false);
    host.latest.request("confirm", { jobId: "job-all-read", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-all-read"));
    const readAudit = host.storeValues.audit.find((e) => e.id === "job-all-read");
    assert.equal(readAudit.approvalApprover, "human");
    assert.equal(readAudit.approvalScope, "all");

    // Connection "all operations" scope overrides global writes-only scope, even with a human approver.
    host.latest.request("saveConnection", {
      ...sshPayload(host, { approvalScope: "all" }),
      id: conn.id,
      sshKey: "",
    });
    host.latest.request("updateSettings", {
      approvalApprover: "human",
      approvalScope: "writes",
    });
    await waitFor(
      () =>
        host.latest.connections[0].approvalScope === "all" &&
        host.latest.settings.approvalScope === "writes"
    );
    host.rpc.incoming.push(
      makeReq({
        id: "job-conn-all",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "id", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-conn-all"));
    host.latest.request("confirm", { jobId: "job-conn-all", allow: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-conn-all"));

    // Global automatic approver applies to operations allowed by the effective scope; reads still run when scope is writes.
    host.latest.request("saveConnection", {
      ...sshPayload(host, { approvalScope: "writes" }),
      id: conn.id,
      sshKey: "",
    });
    host.latest.request("updateSettings", {
      approvalApprover: "auto",
      approvalScope: "writes",
      approvalModel: { providerId: "openai", modelId: "gpt-4o-mini" },
    });
    await waitFor(
      () =>
        host.latest.connections[0].approvalScope === "writes" &&
        host.latest.settings.approvalApprover === "auto" &&
        !!host.latest.settings.approvalModel
    );
    host.rpc.incoming.push(
      makeReq({
        id: "job-global-auto-read",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "ls", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-global-auto-read"));
    assert.equal(approvalCalls.length, 0);
    host.rpc.incoming.push(
      makeReq({
        id: "job-global-auto-write",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/b", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-global-auto-write"));
    assert.equal(approvalCalls.length, 1);
  } finally {
    cleanupHost(host);
  }
});

test("automatic approval reviews operations with the configured model and fails closed", async () => {
  const host = start();
  try {
    host.rpc.sshExecHandler = () => ({
      stdout: "done\n",
      stderr: "",
      exitCode: 0,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    const approvalCalls = [];
    let approvalResult = { ok: true, decision: "approve", reason: "safe" };
    host.rpc.approveHandler = (input) => {
      approvalCalls.push(input);
      return approvalResult;
    };
    host.latest.request("saveConnection", sshPayload(host, { approvalScope: "writes" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("updateSettings", {
      approvalApprover: "auto",
      approvalScope: "writes",
      approvalModel: { providerId: "openai", modelId: "gpt-4o-mini" },
      approvalExtraPrompt: "  Always confirm DELETE on prod.  ",
    });
    await waitFor(
      () =>
        host.latest.settings.approvalApprover === "auto" &&
        host.latest.settings.approvalScope === "writes" &&
        !!host.latest.settings.approvalModel &&
        host.latest.settings.approvalExtraPrompt === "Always confirm DELETE on prod."
    );

    // Read-only job bypasses approval in the required scope.
    host.rpc.incoming.push(
      makeReq({
        id: "job-ai-read",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "ls", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-ai-read"));
    assert.equal(approvalCalls.length, 0);

    // Write job approved by the model.
    host.rpc.incoming.push(
      makeReq({
        id: "job-ai-ok",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/a", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-ai-ok"));
    assert.equal(approvalCalls.length, 1);
    const call = approvalCalls[0];
    assert.deepEqual(call.model, { providerId: "openai", modelId: "gpt-4o-mini" });
    assert.equal(call.action, "ssh_exec");
    assert.equal(call.connectionKind, "ssh");
    assert.equal(call.connectionName, "prod");
    assert.equal(call.connectionReadOnly, false);
    assert.equal(call.readOnly, false);
    assert.equal(call.write, true);
    assert.equal(call.command, "touch /tmp/a");
    assert.match(call.summary, /ssh: touch/);
    assert.equal(call.locale, "zh");
    assert.equal(call.extraPrompt, "Always confirm DELETE on prod.");
    assert.equal(Object.prototype.hasOwnProperty.call(call, "payload"), false);
    assert.equal(host.latest.pendingConfirms.some((p) => p.jobId === "job-ai-ok"), false);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-ai-ok" && op.status === "ok"));
    const okAudit = host.storeValues.audit.find((e) => e.id === "job-ai-ok");
    assert.equal(okAudit.approvalApprover, "auto");
    assert.equal(okAudit.approvalScope, "writes");
    assert.equal(okAudit.approvalSource, "ai");
    assert.equal(okAudit.approvalDecision, "approve");

    // The approval request follows OpenCode's current interface language.
    host.setLocale("en");
    host.rpc.incoming.push(
      makeReq({
        id: "job-ai-locale",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/locale", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-ai-locale"));
    assert.equal(approvalCalls[approvalCalls.length - 1].locale, "en");
    host.setLocale("zh");

    // High-risk model output escalates to human confirmation with the model reason.
    approvalResult = { ok: true, decision: "confirm", reason: "destructive" };
    host.rpc.incoming.push(
      makeReq({
        id: "job-ai-confirm",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "rm -rf /tmp/x", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((p) => p.jobId === "job-ai-confirm")
    );
    assert.equal(host.rpc.finishCalls.some((f) => f.input.id === "job-ai-confirm"), false);
    assert.equal(
      host.rpc.calls.some((c) => c.method === "sshExec" && c.input.command === "rm -rf /tmp/x"),
      false
    );
    const highRiskConfirm = host.latest.pendingConfirms.find((p) => p.jobId === "job-ai-confirm");
    assert.equal(highRiskConfirm.reason, "destructive");
    host.latest.request("confirm", { jobId: "job-ai-confirm", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-ai-confirm"));
    assert.equal(
      host.rpc.calls.filter(
        (c) => c.method === "sshExec" && c.input.command === "rm -rf /tmp/x"
      ).length,
      1
    );
    const confirmedAudit = host.storeValues.audit.find((e) => e.id === "job-ai-confirm");
    assert.equal(confirmedAudit.status, "ok");
    assert.equal(confirmedAudit.approvalSource, "human");
    assert.equal(confirmedAudit.approvalDecision, "approve");
    assert.equal(confirmedAudit.autoReviewDecision, "confirm");
    assert.equal(confirmedAudit.autoReviewReason, "destructive");

    // A human may still reject the escalated high-risk operation.
    approvalResult = { ok: true, decision: "confirm", reason: "dangerous delete" };
    host.rpc.incoming.push(
      makeReq({
        id: "job-ai-human-deny",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "rm -rf /tmp/human-deny", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((p) => p.jobId === "job-ai-human-deny")
    );
    assert.equal(
      host.latest.pendingConfirms.find((p) => p.jobId === "job-ai-human-deny").reason,
      "dangerous delete"
    );
    host.latest.request("confirm", { jobId: "job-ai-human-deny", allow: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-ai-human-deny"));
    assert.equal(
      host.rpc.calls.some(
        (c) => c.method === "sshExec" && c.input.command === "rm -rf /tmp/human-deny"
      ),
      false
    );
    const humanDenyAudit = host.storeValues.audit.find((e) => e.id === "job-ai-human-deny");
    assert.equal(humanDenyAudit.status, "denied");
    assert.equal(humanDenyAudit.approvalSource, "human");
    assert.equal(humanDenyAudit.approvalDecision, "deny");
    assert.equal(humanDenyAudit.autoReviewDecision, "confirm");
    assert.equal(humanDenyAudit.autoReviewReason, "dangerous delete");

    // Missing high-risk reason still gives the human a localized explanation.
    approvalResult = { ok: true, decision: "confirm", reason: "" };
    host.rpc.incoming.push(
      makeReq({
        id: "job-ai-generic-reason",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/generic", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((p) => p.jobId === "job-ai-generic-reason")
    );
    assert.equal(
      host.latest.pendingConfirms.find((p) => p.jobId === "job-ai-generic-reason").reason,
      "自动审批判断该操作风险较高，需要人工确认。"
    );
    host.latest.request("confirm", { jobId: "job-ai-generic-reason", allow: false });
    await waitFor(() =>
      host.rpc.finishCalls.some((f) => f.input.id === "job-ai-generic-reason")
    );

    // Model error falls back to human confirmation and explains the failure.
    approvalResult = { ok: false, error: "model unavailable" };
    host.rpc.incoming.push(
      makeReq({
        id: "job-ai-fallback",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/b", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((p) => p.jobId === "job-ai-fallback")
    );
    assert.equal(host.rpc.finishCalls.some((f) => f.input.id === "job-ai-fallback"), false);
    assert.match(
      host.latest.pendingConfirms.find((p) => p.jobId === "job-ai-fallback").reason,
      /model unavailable/
    );
    host.latest.request("confirm", { jobId: "job-ai-fallback", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-ai-fallback"));
    assert.equal(
      host.rpc.finishCalls.find((f) => f.input.id === "job-ai-fallback").input.result.exitCode,
      0
    );
    const fallbackAudit = host.storeValues.audit.find((e) => e.id === "job-ai-fallback");
    assert.equal(fallbackAudit.autoReviewDecision, "unavailable");
    assert.match(fallbackAudit.autoReviewReason, /model unavailable/);

    // An RPC exception also falls back to human confirmation with a reason.
    host.rpc.approveHandler = () => {
      throw new Error("approval RPC offline");
    };
    host.rpc.incoming.push(
      makeReq({
        id: "job-ai-throw",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/throw", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-ai-throw"));
    assert.equal(host.rpc.finishCalls.some((f) => f.input.id === "job-ai-throw"), false);
    assert.match(
      host.latest.pendingConfirms.find((p) => p.jobId === "job-ai-throw").reason,
      /approval RPC offline/
    );
    host.latest.request("confirm", { jobId: "job-ai-throw", allow: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-ai-throw"));

    // Missing model configuration falls back to human confirmation without RPC.
    host.rpc.approveHandler = (input) => {
      approvalCalls.push(input);
      return approvalResult;
    };
    const callsBefore = approvalCalls.length;
    host.latest.request("updateSettings", { approvalModel: null });
    await waitFor(() => host.latest.settings.approvalModel === null);
    host.rpc.incoming.push(
      makeReq({
        id: "job-ai-nomodel",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/c", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-ai-nomodel"));
    assert.equal(approvalCalls.length, callsBefore);
    assert.equal(
      host.latest.pendingConfirms.find((p) => p.jobId === "job-ai-nomodel").reason,
      "未配置审批模型，需要人工确认。"
    );
    host.latest.request("confirm", { jobId: "job-ai-nomodel", allow: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-ai-nomodel"));
  } finally {
    cleanupHost(host);
  }
});

test("automatic approval reads locale from string I18n, App.Locale and window report", async () => {
  const host = start();
  try {
    host.rpc.sshExecHandler = () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    const calls = [];
    host.rpc.approveHandler = (input) => {
      calls.push(input);
      return { ok: true, decision: "approve", reason: "ok" };
    };
    host.i18n.Locale = () => "zh-Hans";
    host.latest.request("saveConnection", sshPayload(host, { approvalScope: "writes" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("updateSettings", {
      approvalApprover: "auto",
      approvalScope: "writes",
      approvalModel: { providerId: "p", modelId: "m" },
    });
    await waitFor(
      () => host.latest.settings.approvalApprover === "auto" && !!host.latest.settings.approvalModel
    );
    const runJob = async (id, command) => {
      host.rpc.incoming.push(
        makeReq({
          id,
          action: "ssh_exec",
          connectionId: conn.id,
          payload: { command, timeoutSec: 10 },
          needsConfirm: true,
          meta: { readOnly: false },
        })
      );
      await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === id));
    };

    await runJob("job-locale-string", "touch /tmp/1");
    assert.equal(calls[0].locale, "zh-Hans");

    host.i18n.Locale = () => ({});
    host.appLocale = "zh-CN";
    await runJob("job-locale-app", "touch /tmp/2");
    assert.equal(calls[1].locale, "zh-CN");

    host.latest.request("reportLocale", { locale: "ja" });
    await runJob("job-locale-reported", "touch /tmp/3");
    assert.equal(calls[2].locale, "ja");
  } finally {
    cleanupHost(host);
  }
});

test("automatic approval scope all reviews reads while read-only connections still reject writes", async () => {
  const host = start();
  try {
    host.rpc.sshExecHandler = () => ({
      stdout: "ok\n",
      stderr: "",
      exitCode: 0,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    const approvalCalls = [];
    host.rpc.approveHandler = (input) => {
      approvalCalls.push(input);
      return { ok: true, decision: "approve", reason: "ok" };
    };
    host.latest.request("saveConnection", sshPayload(host, { approvalScope: "writes" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("updateSettings", {
      approvalApprover: "auto",
      approvalScope: "all",
      approvalModel: { providerId: "p", modelId: "m" },
    });
    await waitFor(
      () =>
        host.latest.settings.approvalScope === "all" && !!host.latest.settings.approvalModel
    );
    host.rpc.incoming.push(
      makeReq({
        id: "job-scope-read",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "ls", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-scope-read"));
    assert.equal(approvalCalls.length, 1);
    assert.equal(approvalCalls[0].readOnly, true);
    assert.equal(approvalCalls[0].write, false);

    // Read-only connections reject writes before any approval model call.
    host.latest.request("saveConnection", {
      ...sshPayload(host, { readOnly: true }),
      id: conn.id,
      sshKey: "",
    });
    await waitFor(() => host.latest.connections[0].readOnly === true);
    host.rpc.incoming.push(
      makeReq({
        id: "job-scope-ro-write",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "rm -rf /tmp/x", timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      host.rpc.finishCalls.some((f) => f.input.id === "job-scope-ro-write")
    );
    assert.equal(
      host.rpc.finishCalls.find((f) => f.input.id === "job-scope-ro-write").input.result.denied,
      true
    );
    assert.equal(approvalCalls.length, 1);
  } finally {
    cleanupHost(host);
  }
});

test("ssh connect probe, read/write execution, confirmation denial, readonly denial and audit", async () => {
  const host = start();
  try {
    host.rpc.sshExecHandler = (input) => {
      if (input.command === "ls -la") {
        return { stdout: "file1\n", stderr: "", exitCode: 0, error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
      }
      if (input.command === "touch /tmp/x") {
        return { stdout: "", stderr: "", exitCode: 0, error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
      }
      if (input.command === "failcmd") {
        return { stdout: "", stderr: "boom\n", exitCode: 1, error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
      }
      return { stdout: "", stderr: "", exitCode: 0, error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
    };
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    const probeCalls = host.rpc.calls.filter((c) => c.method === "sshProbe");
    assert.equal(probeCalls.length, 1);
    assert.equal(probeCalls[0].input.host, "10.0.0.5");
    assert.equal(probeCalls[0].input.port, 22);
    assert.equal(probeCalls[0].input.username, "deploy");
    assert.equal(probeCalls[0].input.timeoutSec, 15);
    assert.match(probeCalls[0].input.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(probeCalls[0].input.knownHosts, "");
    assert.equal(host.processes.length, 0);
    assert.equal(host.tunnels.length, 0);

    // read-only job needs no confirmation
    host.rpc.incoming.push(
      makeReq({
        id: "job-1",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "ls -la", timeoutSec: 30 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-1"));
    const finish1 = host.rpc.finishCalls.find((f) => f.input.id === "job-1");
    assert.equal(finish1.input.result.exitCode, 0);
    assert.equal(finish1.input.result.stdout, "file1\n");
    const execCall1 = host.rpc.calls.find((c) => c.method === "sshExec" && c.input.command === "ls -la");
    assert.ok(execCall1);
    assert.match(execCall1.input.requestId, /^ssh-/);
    assert.equal(execCall1.input.timeoutSec, 30);
    assert.match(execCall1.input.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-1" && op.status === "ok"));
    const op1 = host.latest.operations.find((op) => op.id === "job-1");
    assert.equal(op1.write, false);
    assert.equal(op1.readOnly, true);
    assert.match(op1.summary, /ssh: ls -la/);
    assert.match(op1.output, /file1/);
    let audit = host.storeValues.audit;
    assert.equal(audit.length, 1);
    assert.equal(audit[0].status, "ok");
    assert.equal(audit[0].tool, "ssh_exec");
    assert.equal(audit[0].readOnly, true);
    assert.equal(audit[0].exitCode, 0);

    // write job waits for confirmation and is denied
    const execCallsBeforeDeny = host.rpc.calls.filter((c) => c.method === "sshExec").length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-2",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "rm -rf /tmp/x", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-2"));
    assert.equal(host.rpc.finishCalls.some((f) => f.input.id === "job-2"), false);
    assert.equal(host.rpc.calls.filter((c) => c.method === "sshExec").length, execCallsBeforeDeny);
    host.latest.request("confirm", { jobId: "job-2", allow: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-2"));
    const finish2 = host.rpc.finishCalls.find((f) => f.input.id === "job-2");
    assert.equal(finish2.input.result.denied, true);
    assert.match(finish2.input.result.error, /拒绝/);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-2" && op.status === "denied"));
    assert.equal(host.rpc.calls.filter((c) => c.method === "sshExec").length, execCallsBeforeDeny);
    audit = host.storeValues.audit;
    assert.equal(audit[1].status, "denied");
    assert.equal(audit[1].write, true);

    // write job allowed runs
    host.rpc.incoming.push(
      makeReq({
        id: "job-3",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/x", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-3"));
    host.latest.request("confirm", { jobId: "job-3", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-3"));
    const finish3 = host.rpc.finishCalls.find((f) => f.input.id === "job-3");
    assert.equal(finish3.input.result.exitCode, 0);
    assert.ok(host.rpc.calls.some((c) => c.method === "sshExec" && c.input.command === "touch /tmp/x"));
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-3" && op.status === "ok"));

    // readonly connection rejects writes without a confirmation
    host.latest.request("saveConnection", {
      ...sshPayload(host, { readOnly: true }),
      id: conn.id,
      sshKey: "",
    });
    await waitFor(() => host.latest.connections[0].readOnly === true && host.latest.connections[0].status === "disconnected");
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    host.rpc.incoming.push(
      makeReq({
        id: "job-4",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "rm -rf /tmp/y", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-4"));
    const finish4 = host.rpc.finishCalls.find((f) => f.input.id === "job-4");
    assert.equal(finish4.input.result.denied, true);
    assert.match(finish4.input.result.error, /只读/);
    assert.equal(host.latest.pendingConfirms.some((p) => p.jobId === "job-4"), false);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-4" && op.status === "denied"));
    audit = host.storeValues.audit;
    assert.equal(audit[3].status, "denied");

    // non-zero exit is reported as an error
    host.latest.request("saveConnection", {
      ...sshPayload(host, { readOnly: false }),
      id: conn.id,
      sshKey: "",
    });
    await waitFor(() => host.latest.connections[0].readOnly === false && host.latest.connections[0].status === "disconnected");
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    host.rpc.incoming.push(
      makeReq({
        id: "job-5",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "failcmd", timeoutSec: 30 },
        needsConfirm: false,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-5"));
    const finish5 = host.rpc.finishCalls.find((f) => f.input.id === "job-5");
    assert.equal(finish5.input.result.exitCode, 1);
    assert.match(finish5.input.result.stderr, /boom/);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-5" && op.status === "error"));
  } finally {
    cleanupHost(host);
  }
});

test("AI operations auto-connect a saved disconnected connection and share one probe", async () => {
  const host = start();
  try {
    host.rpc.sshExecHandler = (input) => ({
      stdout: input.command === "ls -la" ? "hello\n" : "",
      stderr: "",
      exitCode: 0,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    assert.equal(conn.status, "disconnected");

    host.rpc.incoming.push(
      makeReq({
        id: "job-auto-1",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "ls -la", timeoutSec: 30 },
        needsConfirm: false,
        meta: { readOnly: true },
      }),
      makeReq({
        id: "job-auto-2",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "pwd", timeoutSec: 30 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-auto-1"));
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-auto-2"));
    const f1 = host.rpc.finishCalls.find((f) => f.input.id === "job-auto-1");
    const f2 = host.rpc.finishCalls.find((f) => f.input.id === "job-auto-2");
    assert.equal(f1.input.result.exitCode, 0);
    assert.equal(f2.input.result.exitCode, 0);
    assert.match(f1.input.result.stdout, /hello/);
    await waitFor(() => host.latest.connections[0].status === "connected");
    const probes = host.rpc.calls.filter((c) => c.method === "sshProbe");
    assert.equal(probes.length, 1);
    assert.equal(host.processes.length, 0);
  } finally {
    cleanupHost(host);
  }
});

test("auto-connect failure is returned to the AI with the connection error", async () => {
  const host = start();
  try {
    host.rpc.sshProbeHandler = () => ({
      ok: false,
      error: "Permission denied (publickey).",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.rpc.incoming.push(
      makeReq({
        id: "job-auto-fail",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "ls", timeoutSec: 30 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-auto-fail"));
    const finish = host.rpc.finishCalls.find((f) => f.input.id === "job-auto-fail");
    assert.match(finish.input.result.error, /Permission denied/);
    await waitFor(() => host.latest.connections[0].status === "error");
    assert.match(host.latest.connections[0].error, /Permission denied/);
    await waitFor(() => host.storeValues.audit.some((e) => e.id === "job-auto-fail" && e.status === "error"));
  } finally {
    cleanupHost(host);
  }
});

test("write confirmation happens before auto-connect and execution", async () => {
  const host = start();
  try {
    host.rpc.sshExecHandler = () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.rpc.incoming.push(
      makeReq({
        id: "job-write-auto",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "touch /tmp/auto-confirmed", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-write-auto"));
    assert.equal(host.latest.connections[0].status, "disconnected");
    assert.equal(host.rpc.calls.filter((c) => c.method === "sshProbe").length, 0);
    host.latest.request("confirm", { jobId: "job-write-auto", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-write-auto"));
    const finish = host.rpc.finishCalls.find((f) => f.input.id === "job-write-auto");
    assert.equal(finish.input.result.exitCode, 0);
    assert.ok(host.rpc.calls.some((c) => c.method === "sshExec" && c.input.command === "touch /tmp/auto-confirmed"));
    await waitFor(() => host.latest.connections[0].status === "connected");
    assert.equal(host.rpc.calls.filter((c) => c.method === "sshProbe").length, 1);
  } finally {
    cleanupHost(host);
  }
});

test("ssh2 probe sends stored auth, persists new host keys and fails closed when unavailable", async () => {
  const host = start();
  try {
    let hostKeyLine = "10.0.0.5 ssh-ed25519 AAAANEWHOSTKEY";
    host.rpc.sshProbeHandler = () => ({
      ok: true,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine,
    });
    host.latest.request(
      "saveConnection",
      sshPayload(host, { auth: "password", sshKey: "", sshPassword: "login-pw" })
    );
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    const probes = host.rpc.calls.filter((c) => c.method === "sshProbe");
    assert.equal(probes.length, 1);
    assert.equal(probes[0].input.password, "login-pw");
    assert.equal(probes[0].input.privateKey, "");
    assert.equal(probes[0].input.knownHosts.includes("AAAANEWHOSTKEY"), false);
    const known = Array.from(host.dataFiles.entries()).find(([k]) => k === "data:known_hosts");
    assert.ok(known);
    assert.match(String(known[1]), /AAAANEWHOSTKEY/);
    assert.equal(host.processes.length, 0);
    assert.equal(host.tunnels.length, 0);

    host.latest.request("disconnect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "disconnected");
    hostKeyLine = "";
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    const probes2 = host.rpc.calls.filter((c) => c.method === "sshProbe");
    assert.equal(probes2.length, 2);
    assert.match(probes2[1].input.knownHosts, /AAAANEWHOSTKEY/);

    host.rpc.sshProbeHandler = () => ({
      ok: false,
      error: "Host key verification failed for 10.0.0.5: key mismatch",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    host.latest.request("disconnect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "disconnected");
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "error");
    assert.match(host.latest.connections[0].error, /Host key verification failed/);
  } finally {
    cleanupHost(host);
  }
});

test("SSH fails closed when ssh2 driver or same-machine server is unavailable", async () => {
  const host = start({
    serverEndpoint: { sameMachine: false },
    driverStatusResponse: { ssh: true },
  });
  try {
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "error");
    assert.match(host.latest.connections[0].error, /内置 SSH 驱动不可用/);
    assert.equal(host.rpc.calls.some((c) => c.method === "sshProbe"), false);
  } finally {
    cleanupHost(host);
  }
});

test("database jobs reject wrong tool, redact opt-in output summaries and clear display keeps audit", async () => {
  const host = start({
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    host.rpc.dbRunHandler = (input) => {
      if (input.sql === "SELECT 1") {
        return { columns: ["1"], rows: [["1"]], affectedRows: 0, error: "", cancelled: false, timedOut: false };
      }
      if (input.sql === "SELECT secret") {
        return {
          columns: ["note"],
          rows: [["PGPASSWORD=topsecret"]],
          affectedRows: 0,
          error: "",
          cancelled: false,
          timedOut: false,
        };
      }
      return { columns: [], rows: [], affectedRows: 1, error: "", cancelled: false, timedOut: false };
    };
    host.latest.request("saveConnection", {
      name: "appdb",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "dbpw",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");

    const processesBefore = host.processes.length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-wrong-kind",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "ls", timeoutSec: 30 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-wrong-kind"));
    const wrongKind = host.rpc.finishCalls.find((f) => f.input.id === "job-wrong-kind");
    assert.match(wrongKind.input.result.error, /SSH/);
    assert.equal(host.processes.length, processesBefore);

    // output summary is opt-in and redacted
    host.latest.request("updateSettings", { saveOutputSummary: true });
    await waitFor(() => host.latest.settings.saveOutputSummary === true);
    host.rpc.incoming.push(
      makeReq({
        id: "job-secret",
        action: "db_query",
        connectionId: conn.id,
        payload: { sql: "SELECT secret", maxRows: 200, timeoutSec: 30 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-secret"));
    await waitFor(() => host.storeValues.audit.some((e) => e.id === "job-secret"));
    const secretAudit = host.storeValues.audit.find((e) => e.id === "job-secret");
    assert.match(secretAudit.outputSummary, /REDACTED/);
    assert.ok(!secretAudit.outputSummary.includes("topsecret"));

    // clear display keeps audit
    const auditCountBefore = host.storeValues.audit.length;
    host.latest.request("clearDisplay", {});
    await waitFor(() => host.latest.operations.length === 0);
    assert.equal(host.storeValues.audit.length, auditCountBefore);
    assert.equal(host.latest.auditCount, auditCountBefore);
  } finally {
    cleanupHost(host);
  }
});

test("operations and audits carry sessionId and clearDisplay only clears the requested sessions", async () => {
  const host = start();
  try {
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    const perm = (sessionID) => ({ sessionID, agent: "build" });
    host.rpc.incoming.push(
      makeReq({
        id: "job-s1",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "echo one", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true, permission: perm("ses_1") },
      }),
      makeReq({
        id: "job-s2",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "echo two", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true, permission: perm("ses_2") },
      }),
      makeReq({
        id: "job-nosession",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "echo three", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() =>
      ["job-s1", "job-s2", "job-nosession"].every((id) =>
        host.latest.operations.some((op) => op.id === id && op.status === "ok")
      )
    );
    const ops = host.latest.operations;
    assert.equal(ops.find((op) => op.id === "job-s1").sessionId, "ses_1");
    assert.equal(ops.find((op) => op.id === "job-s2").sessionId, "ses_2");
    assert.equal(ops.find((op) => op.id === "job-nosession").sessionId, "");
    const audit = host.storeValues.audit;
    assert.equal(audit.find((e) => e.id === "job-s1").sessionId, "ses_1");
    assert.equal(audit.find((e) => e.id === "job-s2").sessionId, "ses_2");
    assert.equal(
      Object.prototype.hasOwnProperty.call(audit.find((e) => e.id === "job-nosession"), "sessionId"),
      false
    );

    // Clearing ses_1 keeps ses_2 and the unassigned operation.
    host.latest.request("clearDisplay", { sessionIds: ["ses_1"] });
    await waitFor(() => !host.latest.operations.some((op) => op.id === "job-s1"));
    assert.ok(host.latest.operations.some((op) => op.id === "job-s2"));
    assert.ok(host.latest.operations.some((op) => op.id === "job-nosession"));
    assert.equal(host.storeValues.audit.length, 3, "clearDisplay keeps audit entries");

    // The single-session form works too.
    host.latest.request("clearDisplay", { sessionId: "ses_2" });
    await waitFor(() => !host.latest.operations.some((op) => op.id === "job-s2"));
    assert.ok(host.latest.operations.some((op) => op.id === "job-nosession"));

    // No scope still clears every finished operation.
    host.latest.request("clearDisplay", {});
    await waitFor(() => host.latest.operations.length === 0);
  } finally {
    cleanupHost(host);
  }
});

test("per-session operation limit keeps active jobs and separates sessions", async () => {
  const host = start();
  try {
    let releaseSlow = null;
    const slowGate = new Promise((resolve) => {
      releaseSlow = resolve;
    });
    let slowStarted = false;
    host.rpc.sshExecHandler = async (input) => {
      if (input.command === "slow-op") {
        slowStarted = true;
        await slowGate;
      }
      return {
        stdout: "done\n",
        stderr: "",
        exitCode: 0,
        error: "",
        cancelled: false,
        timedOut: false,
        hostKeyLine: "",
      };
    };
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    const capPerm = { sessionID: "ses_cap", agent: "build" };
    const otherPerm = { sessionID: "ses_other", agent: "build" };
    host.rpc.incoming.push(
      makeReq({
        id: "job-other",
        action: "ssh_exec",
        connectionId: "missing-other",
        payload: { command: "echo other", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true, permission: otherPerm },
      }),
      makeReq({
        id: "job-slow",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "slow-op", timeoutSec: 60 },
        needsConfirm: false,
        meta: { readOnly: true, permission: capPerm },
      })
    );
    await waitFor(
      () =>
        slowStarted &&
        host.latest.operations.some((op) => op.id === "job-slow" && op.status === "running") &&
        host.latest.operations.some((op) => op.id === "job-other" && op.status === "error")
    );

    const bulk = 205;
    for (let i = 0; i < bulk; i += 1) {
      host.rpc.incoming.push(
        makeReq({
          id: "job-bulk-" + i,
          action: "ssh_exec",
          connectionId: "missing-conn",
          payload: { command: "echo " + i, timeoutSec: 10 },
          needsConfirm: false,
          meta: { readOnly: true, permission: capPerm },
        })
      );
    }
    await waitFor(
      () => host.rpc.finishCalls.filter((f) => String(f.input.id).startsWith("job-bulk-")).length >= bulk
    );
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-bulk-204"));
    let capOps = host.latest.operations.filter((op) => op.sessionId === "ses_cap");
    assert.equal(capOps.length, 200);
    assert.ok(capOps.some((op) => op.id === "job-slow" && op.status === "running"));
    assert.ok(capOps.some((op) => op.id === "job-bulk-204"));
    assert.ok(capOps.some((op) => op.id === "job-bulk-6"));
    assert.equal(capOps.some((op) => op.id === "job-bulk-5"), false);
    assert.ok(
      host.latest.operations.some((op) => op.id === "job-other" && op.sessionId === "ses_other"),
      "another session keeps its history"
    );

    // The running job survives and stays listed after it completes.
    releaseSlow();
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-slow"));
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-slow" && op.status === "ok"));
    capOps = host.latest.operations.filter((op) => op.sessionId === "ses_cap");
    assert.equal(capOps.length, 200);
    assert.ok(capOps.some((op) => op.id === "job-slow"));
    assert.ok(capOps.some((op) => op.id === "job-bulk-6"));
  } finally {
    cleanupHost(host);
  }
});

test("global operation limit evicts oldest finished operations across sessions", async () => {
  const host = start();
  try {
    const perSession = 200;
    const fullSessions = 5;
    const total = 1 + fullSessions * perSession;
    // One oldest operation, then five sessions at their per-session cap.
    host.rpc.incoming.push(
      makeReq({
        id: "job-g0",
        action: "ssh_exec",
        connectionId: "missing-conn",
        payload: { command: "echo oldest", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true, permission: { sessionID: "ses_g0" } },
      })
    );
    for (let s = 1; s <= fullSessions; s += 1) {
      for (let i = 0; i < perSession; i += 1) {
        host.rpc.incoming.push(
          makeReq({
            id: `job-g${s}-${i}`,
            action: "ssh_exec",
            connectionId: "missing-conn",
            payload: { command: "echo " + i, timeoutSec: 10 },
            needsConfirm: false,
            meta: { readOnly: true, permission: { sessionID: "ses_g" + s } },
          })
        );
      }
    }
    await waitFor(
      () => host.rpc.finishCalls.filter((f) => String(f.input.id).startsWith("job-g")).length >= total,
      20000
    );
    await waitFor(() => host.latest.operations.length === 1000, 20000);
    const counts = new Map();
    for (const op of host.latest.operations) {
      const key = op.sessionId;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    assert.equal(counts.get("ses_g0") || 0, 0, "oldest operation was evicted");
    assert.equal(counts.get("ses_g1"), 200);
    assert.equal(counts.get("ses_g5"), 200);
    assert.ok(host.latest.operations.some((op) => op.id === "job-g5-199"));
  } finally {
    cleanupHost(host);
  }
});

test("retention settings normalize, persist and immediately trim existing history", async () => {
  const host = start();
  try {
    const total = 205;
    for (let i = 0; i < total; i += 1) {
      host.rpc.incoming.push(
        makeReq({
          id: "job-ret-" + i,
          action: "ssh_exec",
          connectionId: "missing-conn",
          payload: { command: "echo " + i, timeoutSec: 10 },
          needsConfirm: false,
          meta: { readOnly: true, permission: { sessionID: "ses_ret" } },
        })
      );
    }
    await waitFor(
      () => host.rpc.finishCalls.filter((f) => String(f.input.id).startsWith("job-ret-")).length >= total,
      20000
    );
    await waitFor(() => host.latest.operations.length === 200, 20000);
    assert.equal(host.latest.settings.operationLimitPerSession, 200);
    assert.equal(host.latest.settings.auditLimit, 500);
    assert.equal(host.storeValues.audit.length, 205);

    // Lowering both limits takes effect immediately on existing history.
    host.latest.request("updateSettings", { operationLimitPerSession: 100, auditLimit: 200 });
    await waitFor(
      () =>
        host.latest.settings.operationLimitPerSession === 100 &&
        host.latest.settings.auditLimit === 200
    );
    await waitFor(() => host.latest.operations.length === 100);
    await waitFor(() => host.storeValues.audit.length === 200);
    assert.equal(host.latest.operations[0].id, "job-ret-204");
    assert.ok(host.latest.operations.some((op) => op.id === "job-ret-105"));
    assert.equal(host.latest.operations.some((op) => op.id === "job-ret-104"), false);
    assert.equal(host.storeValues.audit[0].id, "job-ret-5");
    assert.equal(host.storeValues.audit[199].id, "job-ret-204");

    // String presets from select controls normalize to numbers.
    host.latest.request("updateSettings", { operationLimitPerSession: "500", auditLimit: "1000" });
    await waitFor(
      () =>
        host.latest.settings.operationLimitPerSession === 500 &&
        host.latest.settings.auditLimit === 1000
    );

    // Out-of-range values keep the current setting.
    host.latest.request("updateSettings", { operationLimitPerSession: 9999, auditLimit: 5 });
    assert.equal(host.latest.settings.operationLimitPerSession, 500);
    assert.equal(host.latest.settings.auditLimit, 1000);
    assert.equal(host.storeValues.settings.operationLimitPerSession, 500);
    assert.equal(host.storeValues.settings.auditLimit, 1000);
  } finally {
    cleanupHost(host);
  }
});

test("ssh tunnel forwards db traffic, maps port and marks error when tunnel exits", async () => {
  const host = start({
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    const dbRunCalls = [];
    host.rpc.dbRunHandler = (input) => {
      dbRunCalls.push(input);
      if (input.sql === "SELECT 1") {
        return { columns: ["1"], rows: [["1"]], affectedRows: 0, error: "", cancelled: false, timedOut: false };
      }
      return { columns: ["v"], rows: [["42"]], affectedRows: 0, error: "", cancelled: false, timedOut: false };
    };
    let tunnelStatus = "open";
    host.rpc.sshTunnelStartHandler = (input) => ({
      ok: true,
      tunnelId: "tunnel-db",
      port: 40001,
      error: "",
      hostKeyLine: "",
    });
    host.rpc.sshTunnelStatusHandler = () => ({ status: tunnelStatus, error: "" });
    host.latest.request("saveConnection", sshPayload(host, { name: "bastion" }));
    await waitFor(() => host.latest.connections.length === 1);
    const ssh = host.latest.connections[0];

    host.latest.request("saveConnection", {
      name: "tunneled-db",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.internal",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: ssh.id,
    });
    await waitFor(() => host.latest.connections.length === 2);
    const db = host.latest.connections.find((c) => c.kind === "mysql");
    host.latest.request("connect", { id: db.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === db.id);
      return c && c.status === "connected";
    });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === ssh.id);
      return c && c.status === "connected";
    });
    const probes = host.rpc.calls.filter((c) => c.method === "sshProbe");
    assert.equal(probes.length, 1);
    const tunnelStart = host.rpc.calls.find((c) => c.method === "sshTunnelStart");
    assert.ok(tunnelStart);
    assert.equal(tunnelStart.input.targetHost, "db.internal");
    assert.equal(tunnelStart.input.targetPort, 3306);
    assert.equal(tunnelStart.input.username, "deploy");
    assert.match(tunnelStart.input.requestId, /^tunnel-/);
    assert.equal(host.processes.length, 0);
    assert.equal(host.tunnels.length, 0);

    host.rpc.incoming.push(
      makeReq({
        id: "job-tunnel",
        action: "db_query",
        connectionId: db.id,
        payload: { sql: "SELECT 42", maxRows: 200, timeoutSec: 60 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-tunnel"));
    const queryCall = dbRunCalls.find((c) => c.sql === "SELECT 42");
    assert.ok(queryCall);
    assert.equal(queryCall.host, "127.0.0.1");
    assert.equal(queryCall.port, 40001);
    const finish = host.rpc.finishCalls.find((f) => f.input.id === "job-tunnel");
    assert.deepEqual(finish.input.result.rows, [["42"]]);

    tunnelStatus = "closed";
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === db.id);
      return c && c.status === "error";
    });
    const broken = host.latest.connections.find((x) => x.id === db.id);
    assert.match(broken.error, /SSH 隧道.*已断开/);
  } finally {
    cleanupHost(host);
  }
});

test("a slow poll target does not block polling other directories", async () => {
  const host = start();
  try {
    host.slowPollDirs = { "/ws/slow": 400 };
    host.latest.request("watchDirectory", { directory: "/ws/slow" });
    host.latest.request("watchDirectory", { directory: "/ws/fast" });
    await waitFor(() => host.rpc.pollCalls.some((c) => c.options && c.options.directory === "/ws/slow"));
    await waitFor(
      () => host.rpc.pollCalls.some((c) => c.options && c.options.directory === "/ws/fast"),
      150
    );
  } finally {
    cleanupHost(host);
  }
});

test("disconnect cancels active SSH RPC jobs, stops tunnels and cleanup withdraws contract", async () => {
  const host = start();
  try {
    let resolveExec = null;
    host.rpc.sshExecHandler = () =>
      new Promise((resolve) => {
        resolveExec = resolve;
      });
    host.rpc.sshCancelHandler = () => {
      if (resolveExec) {
        const finish = resolveExec;
        resolveExec = null;
        finish({
          stdout: "",
          stderr: "",
          exitCode: null,
          error: "",
          cancelled: true,
          timedOut: false,
          hostKeyLine: "",
        });
      }
      return { ok: true };
    };
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    host.rpc.incoming.push(
      makeReq({
        id: "job-hang",
        action: "ssh_exec",
        connectionId: conn.id,
        payload: { command: "hang cmd", timeoutSec: 30 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.calls.some((c) => c.method === "sshExec"));
    const execCall = host.rpc.calls.find((c) => c.method === "sshExec");
    assert.ok(execCall);
    host.latest.request("disconnect", { id: conn.id });
    await waitFor(() => host.rpc.calls.some((c) => c.method === "sshCancel"));
    const cancelCall = host.rpc.calls.find((c) => c.method === "sshCancel");
    assert.equal(cancelCall.input.requestId, execCall.input.requestId);
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-hang"));
    const finish = host.rpc.finishCalls.find((f) => f.input.id === "job-hang");
    assert.equal(finish.input.result.cancelled, true);
    assert.match(finish.input.result.error, /连接已断开/);
    await waitFor(() => host.latest.connections[0].status === "disconnected");

    host.dispose();
    assert.equal(host.withdrawn, true);
  } finally {
    cleanupHost(host);
  }
});

function redisPayload(extra = {}) {
  return {
    name: "cache",
    kind: "redis",
    readOnly: false,
    dbHost: "redis.local",
    dbPort: "6379",
    dbName: "0",
    dbUser: "",
    dbPassword: "",
    sshTunnel: "",
    ...extra,
  };
}

test("builtin Redis connect probes with PING and supports optional credentials", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, redis: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    const calls = [];
    host.rpc.redisRunHandler = (input) => {
      calls.push(input);
      return { resultText: '"PONG"', error: "", cancelled: false, timedOut: false };
    };
    host.latest.request("saveConnection", redisPayload({ dbName: "" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    assert.equal(conn.dbName, "0");
    assert.equal(host.secrets.has("conn." + conn.id + ".dbPassword"), false);
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    const first = calls.find((c) => c.args[0] === "PING");
    assert.ok(first);
    assert.match(first.requestId, /^probe-/);
    assert.equal(first.host, "redis.local");
    assert.equal(first.port, 6379);
    assert.equal(first.username, "");
    assert.equal(first.password, "");
    assert.equal(first.database, "0");
    assert.deepEqual(first.args, ["PING"]);
    assert.equal(first.timeoutSec, 5);
    assert.equal(host.processes.length, 0);
    assert.equal(host.rpc.calls.some((c) => c.method === "dbRun"), false);

    host.latest.request(
      "saveConnection",
      redisPayload({ name: "cache-auth", dbName: "2", dbUser: "acl", dbPassword: "pw" })
    );
    await waitFor(() => host.latest.connections.length === 2);
    const authConn = host.latest.connections.find((c) => c.name === "cache-auth");
    assert.equal(host.secrets.get("conn." + authConn.id + ".dbPassword"), "pw");
    host.latest.request("connect", { id: authConn.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === authConn.id);
      return c && c.status === "connected";
    });
    const authProbe = calls.filter((c) => c.args[0] === "PING").slice(-1)[0];
    assert.equal(authProbe.username, "acl");
    assert.equal(authProbe.password, "pw");
    assert.equal(authProbe.database, "2");
  } finally {
    cleanupHost(host);
  }
});

test("Redis connect tunnels through SSH and probes the mapped port", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, redis: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    const calls = [];
    host.rpc.redisRunHandler = (input) => {
      calls.push(input);
      return { resultText: '"PONG"', error: "", cancelled: false, timedOut: false };
    };
    host.latest.request("saveConnection", sshPayload(host, { name: "bastion" }));
    await waitFor(() => host.latest.connections.length === 1);
    const ssh = host.latest.connections[0];
    host.latest.request(
      "saveConnection",
      redisPayload({
        name: "cache-tunnel",
        dbHost: "redis.internal",
        sshTunnel: ssh.id,
      })
    );
    await waitFor(() => host.latest.connections.length === 2);
    const db = host.latest.connections.find((c) => c.name === "cache-tunnel");
    host.latest.request("connect", { id: db.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === db.id);
      return c && c.status === "connected";
    });
    const probe = calls.find((c) => c.args[0] === "PING");
    assert.equal(probe.host, "127.0.0.1");
    assert.equal(probe.port, 40001);
    const tunnelStart = host.rpc.calls.find((c) => c.method === "sshTunnelStart");
    assert.ok(tunnelStart);
    assert.equal(tunnelStart.input.targetHost, "redis.internal");
    assert.equal(tunnelStart.input.targetPort, 6379);
    assert.equal(host.tunnels.length, 0);
    assert.equal(host.processes.length, 0);
  } finally {
    cleanupHost(host);
  }
});

test("Redis commands run read-only, confirm writes and reject writes on read-only connections", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, redis: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    const calls = [];
    host.rpc.redisRunHandler = (input) => {
      calls.push(input);
      if (input.args[0] === "PING") {
        return { resultText: '"PONG"', error: "", cancelled: false, timedOut: false };
      }
      if (input.args[0] === "GET") {
        return { resultText: '"alice"', error: "", cancelled: false, timedOut: false };
      }
      return { resultText: '"OK"', error: "", cancelled: false, timedOut: false };
    };
    host.latest.request("saveConnection", redisPayload({ name: "cache" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");

    host.rpc.incoming.push(
      makeReq({
        id: "job-redis-read",
        action: "redis_command",
        connectionId: conn.id,
        payload: { args: ["GET", "k"], timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-redis-read"));
    const readFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-redis-read");
    assert.deepEqual(readFinish.input.result.command, ["GET", "k"]);
    assert.equal(readFinish.input.result.resultText, '"alice"');
    assert.equal(readFinish.input.result.exitCode, 0);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-redis-read" && op.status === "ok"));
    const op = host.latest.operations.find((o) => o.id === "job-redis-read");
    assert.match(op.summary, /redis: GET k/);
    assert.match(op.output, /"alice"/);
    const readCall = calls.find((c) => c.args[0] === "GET");
    assert.ok(readCall);
    assert.equal(readCall.host, "redis.local");
    assert.equal(readCall.port, 6379);
    assert.equal(readCall.database, "0");
    assert.equal(host.storeValues.audit.find((e) => e.id === "job-redis-read").tool, "redis_command");

    const callsBeforeWrite = calls.length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-redis-w1",
        action: "redis_command",
        connectionId: conn.id,
        payload: { args: ["SET", "k", "v"], timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-redis-w1"));
    assert.equal(calls.length, callsBeforeWrite);
    host.latest.request("confirm", { jobId: "job-redis-w1", allow: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-redis-w1"));
    const denied = host.rpc.finishCalls.find((f) => f.input.id === "job-redis-w1");
    assert.equal(denied.input.result.denied, true);
    assert.equal(calls.length, callsBeforeWrite);

    host.rpc.incoming.push(
      makeReq({
        id: "job-redis-w2",
        action: "redis_command",
        connectionId: conn.id,
        payload: { args: ["SET", "k", "v"], timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-redis-w2"));
    host.latest.request("confirm", { jobId: "job-redis-w2", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-redis-w2"));
    const allowed = host.rpc.finishCalls.find((f) => f.input.id === "job-redis-w2");
    assert.equal(allowed.input.result.exitCode, 0);
    assert.ok(calls.some((c) => c.args[0] === "SET" && c.args[1] === "k" && c.args[2] === "v"));

    host.latest.request("saveConnection", redisPayload({ name: "cache-ro", readOnly: true }));
    await waitFor(() => host.latest.connections.length === 2);
    const ro = host.latest.connections.find((c) => c.name === "cache-ro");
    const callsBeforeReadonly = calls.length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-redis-ro",
        action: "redis_command",
        connectionId: ro.id,
        payload: { args: ["SET", "k", "v"], timeoutSec: 10 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-redis-ro"));
    const roFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-redis-ro");
    assert.equal(roFinish.input.result.denied, true);
    assert.match(roFinish.input.result.error, /只读/);
    assert.equal(calls.length, callsBeforeReadonly);
  } finally {
    cleanupHost(host);
  }
});

test("Redis command errors, timeouts, cancellation, disconnect and type mismatches", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, redis: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    const pendingSlow = new Map();
    host.rpc.redisRunHandler = (input) => {
      if (input.args[0] === "PING") {
        return { resultText: '"PONG"', error: "", cancelled: false, timedOut: false };
      }
      if (input.args[0] === "TIMEOUT") {
        return { resultText: "", error: "", cancelled: false, timedOut: true };
      }
      if (input.args[0] === "BAD") {
        return { resultText: "", error: "ERR bad command", cancelled: false, timedOut: false };
      }
      if (input.args[0] === "SLOW") {
        return new Promise((resolve) => {
          pendingSlow.set(input.requestId, resolve);
        });
      }
      return { resultText: '"OK"', error: "", cancelled: false, timedOut: false };
    };
    host.rpc.redisCancelHandler = (input) => {
      const resolve = pendingSlow.get(input.requestId);
      if (resolve) {
        pendingSlow.delete(input.requestId);
        resolve({ resultText: "", error: "", cancelled: true, timedOut: false });
      }
      return { ok: true };
    };
    host.latest.request("saveConnection", redisPayload({ name: "cache" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");

    host.rpc.incoming.push(
      makeReq({
        id: "job-redis-timeout",
        action: "redis_command",
        connectionId: conn.id,
        payload: { args: ["TIMEOUT"], timeoutSec: 1 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-redis-timeout"));
    const timed = host.rpc.finishCalls.find((f) => f.input.id === "job-redis-timeout");
    assert.equal(timed.input.result.timedOut, true);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-redis-timeout" && op.status === "timeout"));

    host.rpc.incoming.push(
      makeReq({
        id: "job-redis-error",
        action: "redis_command",
        connectionId: conn.id,
        payload: { args: ["BAD"], timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-redis-error"));
    const bad = host.rpc.finishCalls.find((f) => f.input.id === "job-redis-error");
    assert.match(bad.input.result.error, /ERR bad command/);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-redis-error" && op.status === "error"));

    host.rpc.incoming.push(
      makeReq({
        id: "job-redis-cancel",
        action: "redis_command",
        connectionId: conn.id,
        payload: { args: ["SLOW"], timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => pendingSlow.size === 1);
    const slowCall = host.rpc.calls.find((c) => c.method === "redisRun" && c.input.args[0] === "SLOW");
    assert.ok(slowCall);
    host.rpc.cancelSet.add("job-redis-cancel");
    await waitFor(() => host.rpc.redisCancelCalls.length > 0);
    assert.equal(host.rpc.redisCancelCalls[0].input.requestId, slowCall.input.requestId);
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-redis-cancel"));
    assert.equal(host.rpc.finishCalls.find((f) => f.input.id === "job-redis-cancel").input.result.cancelled, true);

    host.rpc.incoming.push(
      makeReq({
        id: "job-redis-disc",
        action: "redis_command",
        connectionId: conn.id,
        payload: { args: ["SLOW"], timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => pendingSlow.size === 1);
    const cancelCount = host.rpc.redisCancelCalls.length;
    host.latest.request("disconnect", { id: conn.id });
    await waitFor(() => host.rpc.redisCancelCalls.length > cancelCount);
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-redis-disc"));
    const disc = host.rpc.finishCalls.find((f) => f.input.id === "job-redis-disc");
    assert.equal(disc.input.result.cancelled, true);
    assert.equal(host.latest.connections.find((c) => c.id === conn.id).status, "disconnected");

    for (const [id, action, payload, meta] of [
      ["job-type-db", "db_query", { sql: "SELECT 1", maxRows: 200, timeoutSec: 10 }, { readOnly: true }],
      ["job-type-schema", "db_schema", { table: "", timeoutSec: 10 }, { readOnly: true }],
      ["job-type-ssh", "ssh_exec", { command: "ls", timeoutSec: 10 }, { readOnly: true }],
    ]) {
      host.rpc.incoming.push(
        makeReq({
          id,
          action,
          connectionId: conn.id,
          payload,
          needsConfirm: false,
          meta,
        })
      );
      await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === id));
      const finish = host.rpc.finishCalls.find((f) => f.input.id === id);
      assert.match(finish.input.result.error, /连接类型不匹配/, action);
    }

    host.latest.request("saveConnection", {
      name: "mysql-db",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 2);
    const mysql = host.latest.connections.find((c) => c.name === "mysql-db");
    host.rpc.incoming.push(
      makeReq({
        id: "job-type-redis",
        action: "redis_command",
        connectionId: mysql.id,
        payload: { args: ["PING"], timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-type-redis"));
    const wrong = host.rpc.finishCalls.find((f) => f.input.id === "job-type-redis");
    assert.match(wrong.input.result.error, /连接类型不匹配/);
  } finally {
    cleanupHost(host);
  }
});

test("disconnecting a Redis connection cancels a hanging probe", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, redis: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    let resolveProbe = null;
    let probeRequestId = "";
    host.rpc.redisRunHandler = (input) =>
      new Promise((resolve) => {
        probeRequestId = input.requestId;
        resolveProbe = resolve;
      });
    host.rpc.redisCancelHandler = (input) => {
      if (input.requestId === probeRequestId && resolveProbe) {
        resolveProbe({ resultText: "", error: "", cancelled: true, timedOut: false });
      }
      return { ok: true };
    };
    host.latest.request("saveConnection", redisPayload({ name: "cache-probe" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => probeRequestId !== "" && typeof resolveProbe === "function");
    host.latest.request("disconnect", { id: conn.id });
    await waitFor(() => host.rpc.redisCancelCalls.length === 1);
    assert.equal(host.rpc.redisCancelCalls[0].input.requestId, probeRequestId);
    await waitFor(() => host.latest.connections.find((c) => c.id === conn.id).status === "disconnected");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(host.latest.connections.find((c) => c.id === conn.id).status, "disconnected");
  } finally {
    cleanupHost(host);
  }
});

test("Redis connect fails closed when the driver or same-machine endpoint is unavailable", async () => {
  const scenarios = [
    {
      name: "not same machine",
      options: {
        serverEndpoint: { sameMachine: false },
        driverStatusResponse: { builtin: true, mysql: true, postgres: true, redis: true, runtime: "bun", version: "1.4.4" },
      },
    },
    {
      name: "missing Servers service",
      options: {
        noServers: true,
        driverStatusResponse: { builtin: true, mysql: true, postgres: true, redis: true, runtime: "bun", version: "1.4.4" },
      },
    },
    {
      name: "missing Bun.RedisClient",
      options: {
        driverStatusResponse: { builtin: true, mysql: true, postgres: true, redis: false, runtime: "bun", version: "1.4.4" },
      },
    },
  ];
  for (const scenario of scenarios) {
    const host = start({ platform: "windows", ...scenario.options });
    try {
      host.latest.request("saveConnection", redisPayload({ name: "cache-" + scenario.name }));
      await waitFor(() => host.latest.connections.length === 1);
      const conn = host.latest.connections[0];
      host.latest.request("connect", { id: conn.id });
      await waitFor(() => {
        const c = host.latest.connections.find((x) => x.id === conn.id);
        return c && c.status === "error";
      });
      assert.match(
        host.latest.connections.find((x) => x.id === conn.id).error,
        /内置 Redis 驱动不可用/,
        scenario.name
      );
      assert.equal(
        host.rpc.calls.some((c) => c.method === "redisRun"),
        false,
        scenario.name
      );
    } finally {
      cleanupHost(host);
    }
  }
});

function s3Payload(extra = {}) {
  return {
    name: "objects",
    kind: "s3",
    readOnly: false,
    s3Endpoint: "",
    s3Region: "",
    s3Bucket: "my-bucket",
    s3AccessKeyId: "AKIAEXAMPLE",
    s3SecretAccessKey: "s3-secret-key",
    s3SessionToken: "",
    s3VirtualHostedStyle: false,
    ...extra,
  };
}

test("saveConnection stores S3 metadata and keychain secrets only", async () => {
  const host = start();
  try {
    host.latest.request(
      "saveConnection",
      s3Payload({
        s3Endpoint: "https://s3.example.com/",
        s3Region: "",
        s3VirtualHostedStyle: true,
      })
    );
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    assert.match(conn.id, /^c-/);
    assert.equal(conn.kind, "s3");
    assert.equal(conn.s3Endpoint, "https://s3.example.com");
    assert.equal(conn.s3Region, "us-east-1");
    assert.equal(conn.s3Bucket, "my-bucket");
    assert.equal(conn.s3AccessKeyId, "AKIAEXAMPLE");
    assert.equal(conn.s3VirtualHostedStyle, true);
    assert.equal(conn.sshTunnel, "");
    assert.equal(conn.dbHost, "");
    assert.equal(conn.dbPort, 0);
    assert.equal(host.secrets.get("conn." + conn.id + ".s3SecretAccessKey"), "s3-secret-key");
    assert.equal(host.secrets.has("conn." + conn.id + ".s3SessionToken"), false);
    assert.equal(
      host.secretCalls.some((c) => c[0] === "set" && c[1] === "conn." + conn.id + ".s3SessionToken"),
      false
    );
    assert.ok(!JSON.stringify(host.latest.connections).includes("s3-secret-key"));
    assert.ok(!JSON.stringify(host.storeValues.connections).includes("s3-secret-key"));
    assert.equal(Object.prototype.hasOwnProperty.call(host.storeValues.connections[0], "s3SecretAccessKey"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(host.storeValues.connections[0], "s3SessionToken"), false);

    host.latest.request(
      "saveConnection",
      s3Payload({
        id: conn.id,
        name: "objects-edited",
        s3Region: "ap-east-1",
        s3Endpoint: "https://s3.example.com/prefix",
        s3SecretAccessKey: "",
        s3SessionToken: "session-token-1",
      })
    );
    await waitFor(() => host.latest.connections[0].name === "objects-edited");
    assert.equal(host.latest.connections[0].s3Region, "ap-east-1");
    assert.equal(host.latest.connections[0].s3Endpoint, "https://s3.example.com/prefix");
    assert.equal(host.secrets.get("conn." + conn.id + ".s3SecretAccessKey"), "s3-secret-key");
    assert.equal(host.secrets.get("conn." + conn.id + ".s3SessionToken"), "session-token-1");

    host.latest.request(
      "saveConnection",
      s3Payload({
        id: conn.id,
        name: "objects-edited",
        s3Region: "ap-east-1",
        s3Endpoint: "https://s3.example.com/prefix",
        s3Bucket: "other-bucket",
        s3SecretAccessKey: "",
        s3SessionToken: "",
      })
    );
    await waitFor(() => host.latest.connections[0].s3Bucket === "other-bucket");
    assert.equal(host.secrets.get("conn." + conn.id + ".s3SecretAccessKey"), "s3-secret-key");
    assert.equal(host.secrets.get("conn." + conn.id + ".s3SessionToken"), "session-token-1");

    host.latest.request("deleteConnection", { id: conn.id });
    await waitFor(() => host.latest.connections.length === 0);
    await waitFor(() => host.secrets.size === 0);
    assert.equal(host.secrets.has("conn." + conn.id + ".s3SecretAccessKey"), false);
    assert.equal(host.secrets.has("conn." + conn.id + ".s3SessionToken"), false);
    assert.ok(host.secretCalls.some((c) => c[0] === "del" && c[1] === "conn." + conn.id + ".s3SecretAccessKey"));
    assert.ok(host.secretCalls.some((c) => c[0] === "del" && c[1] === "conn." + conn.id + ".s3SessionToken"));
  } finally {
    cleanupHost(host);
  }
});

test("S3 connect probes with s3Run list and never starts a tunnel or CLI", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      redis: true,
      s3: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    const calls = [];
    host.rpc.s3RunHandler = (input) => {
      calls.push(input);
      return { resultText: "objects: 0", error: "", cancelled: false, timedOut: false };
    };
    host.latest.request(
      "saveConnection",
      s3Payload({
        s3Endpoint: "https://s3.example.com/",
        s3Region: "eu-west-1",
        s3SecretAccessKey: "probe-secret",
        s3SessionToken: "probe-token",
        s3VirtualHostedStyle: true,
      })
    );
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    assert.equal(calls.length, 1);
    const probe = calls[0];
    assert.match(probe.requestId, /^probe-/);
    assert.equal(probe.action, "list");
    assert.equal(probe.maxKeys, 1);
    assert.equal(probe.timeoutSec, 5);
    assert.equal(probe.endpoint, "https://s3.example.com");
    assert.equal(probe.region, "eu-west-1");
    assert.equal(probe.bucket, "my-bucket");
    assert.equal(probe.accessKeyId, "AKIAEXAMPLE");
    assert.equal(probe.secretAccessKey, "probe-secret");
    assert.equal(probe.sessionToken, "probe-token");
    assert.equal(probe.virtualHostedStyle, true);
    assert.equal(Object.prototype.hasOwnProperty.call(probe, "port"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(probe, "op"), false);
    assert.equal(host.processes.length, 0);
    assert.equal(host.tunnels.length, 0);
    assert.equal(host.rpc.calls.some((c) => c.method === "dbRun" || c.method === "redisRun"), false);

    host.latest.request("saveConnection", s3Payload({ name: "aws-default", s3Region: "", s3SessionToken: "" }));
    await waitFor(() => host.latest.connections.length === 2);
    const aws = host.latest.connections.find((c) => c.name === "aws-default");
    host.latest.request("connect", { id: aws.id });
    await waitFor(() => host.latest.connections.find((c) => c.id === aws.id).status === "connected");
    const awsProbe = calls[calls.length - 1];
    assert.equal(awsProbe.endpoint, "");
    assert.equal(awsProbe.region, "us-east-1");
    assert.equal(awsProbe.sessionToken, "");
    assert.equal(awsProbe.virtualHostedStyle, false);
  } finally {
    cleanupHost(host);
  }
});

test("S3 save and connect are refused when the OS keychain is unavailable", async () => {
  const host = start();
  try {
    host.secretsAvailable = false;
    host.latest.request("saveConnection", s3Payload({ name: "s3-no-keychain" }));
    await waitFor(() => host.latest.notice && host.latest.notice.level === "error");
    assert.match(host.latest.notice.text, /系统凭据库/);
    assert.equal(host.latest.connections.length, 0);

    host.secretsAvailable = true;
    host.latest.request("saveConnection", s3Payload({ name: "s3-connect-no-keychain" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.secretsAvailable = false;
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === conn.id);
      return c && c.status === "error";
    });
    assert.match(host.latest.connections.find((x) => x.id === conn.id).error, /系统凭据库/);
    assert.equal(host.rpc.calls.some((c) => c.method === "s3Run"), false);
  } finally {
    cleanupHost(host);
  }
});

test("S3 connect reports a missing stored Secret Access Key", async () => {
  const host = start({
    driverStatusResponse: {
      builtin: false,
      mysql: false,
      postgres: false,
      redis: false,
      s3: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    host.latest.request("saveConnection", s3Payload({ name: "s3-missing-secret" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.secrets.delete("conn." + conn.id + ".s3SecretAccessKey");
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === conn.id);
      return c && c.status === "error";
    });
    const error = host.latest.connections.find((x) => x.id === conn.id).error;
    assert.match(error, /系统凭据库/);
    assert.match(error, /S3 Secret Access Key/);
    assert.equal(host.rpc.calls.some((c) => c.method === "s3Run"), false);
  } finally {
    cleanupHost(host);
  }
});

test("S3 connect fails closed when the driver or same-machine endpoint is unavailable", async () => {
  const baseDriver = {
    builtin: true,
    mysql: true,
    postgres: true,
    redis: true,
    s3: true,
    runtime: "bun",
    version: "1.4.4",
  };
  const scenarios = [
    {
      name: "not same machine",
      options: {
        serverEndpoint: { sameMachine: false },
        driverStatusResponse: baseDriver,
      },
    },
    {
      name: "missing Servers service",
      options: {
        noServers: true,
        driverStatusResponse: baseDriver,
      },
    },
    {
      name: "missing Bun.S3Client",
      options: {
        driverStatusResponse: { ...baseDriver, s3: false },
      },
    },
  ];
  for (const scenario of scenarios) {
    const host = start({ platform: "windows", ...scenario.options });
    try {
      host.latest.request("saveConnection", s3Payload({ name: "s3-" + scenario.name }));
      await waitFor(() => host.latest.connections.length === 1);
      const conn = host.latest.connections[0];
      host.latest.request("connect", { id: conn.id });
      await waitFor(() => {
        const c = host.latest.connections.find((x) => x.id === conn.id);
        return c && c.status === "error";
      });
      assert.match(
        host.latest.connections.find((x) => x.id === conn.id).error,
        /内置 S3 驱动不可用/,
        scenario.name
      );
      assert.equal(host.rpc.calls.some((c) => c.method === "s3Run"), false, scenario.name);
    } finally {
      cleanupHost(host);
    }
  }
});

test("disconnecting or unloading cancels a hanging S3 probe", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: false,
      mysql: false,
      postgres: false,
      redis: false,
      s3: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    const pending = new Map();
    host.rpc.s3RunHandler = (input) =>
      new Promise((resolve) => {
        pending.set(input.requestId, resolve);
      });
    host.rpc.s3CancelHandler = (input) => {
      const resolve = pending.get(input.requestId);
      if (resolve) {
        pending.delete(input.requestId);
        resolve({ resultText: "", error: "", cancelled: true, timedOut: false });
      }
      return { ok: true };
    };
    host.latest.request("saveConnection", s3Payload({ name: "s3-probe" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => pending.size === 1);
    const probeRequestId = Array.from(pending.keys())[0];
    host.latest.request("disconnect", { id: conn.id });
    await waitFor(() => host.rpc.s3CancelCalls.length === 1);
    assert.equal(host.rpc.s3CancelCalls[0].input.requestId, probeRequestId);
    await waitFor(() => host.latest.connections.find((c) => c.id === conn.id).status === "disconnected");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(host.latest.connections.find((c) => c.id === conn.id).status, "disconnected");

    host.latest.request("connect", { id: conn.id });
    await waitFor(() => pending.size === 1);
    const secondRequestId = Array.from(pending.keys())[0];
    host.dispose();
    await waitFor(() => host.rpc.s3CancelCalls.length === 2);
    assert.equal(host.rpc.s3CancelCalls[1].input.requestId, secondRequestId);
  } finally {
    cleanupHost(host);
  }
});

test("a failed S3 secret write while editing restores both S3 secrets", async () => {
  const host = start();
  try {
    host.latest.request(
      "saveConnection",
      s3Payload({
        name: "s3-rollback",
        s3SecretAccessKey: "old-secret",
        s3SessionToken: "old-session",
        s3Region: "us-west-2",
      })
    );
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.secretsShouldFail = (secretKey) => secretKey === "conn." + conn.id + ".s3SessionToken";
    host.latest.request(
      "saveConnection",
      s3Payload({
        id: conn.id,
        name: "s3-rollback-edited",
        s3SecretAccessKey: "new-secret",
        s3SessionToken: "new-session",
        s3Region: "us-west-2",
      })
    );
    await waitFor(() => host.latest.notice && host.latest.notice.level === "error");
    const still = host.latest.connections[0];
    assert.equal(still.name, "s3-rollback");
    assert.equal(host.secrets.get("conn." + conn.id + ".s3SecretAccessKey"), "old-secret");
    assert.equal(host.secrets.get("conn." + conn.id + ".s3SessionToken"), "old-session");
    assert.equal(host.secrets.has("conn." + conn.id + ".dbPassword"), false);
  } finally {
    cleanupHost(host);
  }
});

const S3_DRIVER_STATUS = {
  builtin: false,
  mysql: false,
  postgres: false,
  redis: false,
  s3: true,
  runtime: "bun",
  version: "1.4.4",
};

function startS3Host(extraOptions = {}) {
  return start({
    platform: "windows",
    driverStatusResponse: S3_DRIVER_STATUS,
    ...extraOptions,
  });
}

test("S3 list and stat run read-only through s3Run with connection fields, output and audit", async () => {
  const host = startS3Host();
  try {
    const calls = [];
    host.rpc.s3RunHandler = (input) => {
      calls.push(input);
      if (input.requestId.startsWith("probe-")) {
        return { resultText: "objects: 0", error: "", cancelled: false, timedOut: false };
      }
      if (input.action === "list") {
        return {
          resultText: "objects: 2\nimg/a.png | 10 | 2026-01-01T00:00:00.000Z | etag1",
          error: "",
          cancelled: false,
          timedOut: false,
        };
      }
      if (input.action === "stat") {
        return { resultText: "key: img/a.png\nsize: 10", error: "", cancelled: false, timedOut: false };
      }
      return { resultText: "", error: "unexpected action", cancelled: false, timedOut: false };
    };
    host.latest.request(
      "saveConnection",
      s3Payload({
        s3Endpoint: "https://s3.example.com/",
        s3Region: "eu-west-1",
        s3SecretAccessKey: "s3-secret-key",
        s3SessionToken: "s3-session-token",
        s3VirtualHostedStyle: true,
      })
    );
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    const callsBeforeList = calls.length;

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-list",
        action: "s3_list",
        connectionId: conn.id,
        payload: { prefix: "img/", maxKeys: 10, startAfter: "img/a.png", timeoutSec: 15 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-list"));
    const listFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-list");
    assert.equal(listFinish.input.result.action, "list");
    assert.match(listFinish.input.result.resultText, /objects: 2/);
    assert.match(listFinish.input.result.resultText, /img\/a\.png/);
    assert.equal(listFinish.input.result.exitCode, 0);
    assert.equal(listFinish.input.result.timedOut, false);
    assert.equal(listFinish.input.result.cancelled, false);
    assert.equal(listFinish.input.result.error, "");
    assert.equal(Object.prototype.hasOwnProperty.call(listFinish.input.result, "truncated"), false);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-list" && op.status === "ok")
    );
    const listOp = host.latest.operations.find((op) => op.id === "job-s3-list");
    assert.equal(listOp.summary, "s3 list img/");
    assert.match(listOp.output, /objects: 2/);
    assert.match(listOp.output, /img\/a\.png/);
    assert.equal(listOp.readOnly, true);
    assert.equal(listOp.write, false);
    const listAudit = host.storeValues.audit.find((e) => e.id === "job-s3-list");
    assert.equal(listAudit.tool, "s3_list");
    assert.equal(listAudit.status, "ok");
    assert.equal(listAudit.readOnly, true);
    assert.equal(listAudit.write, false);

    const listCall = calls.slice(callsBeforeList).find((c) => c.action === "list");
    assert.ok(listCall);
    assert.match(listCall.requestId, /^s3-job-s3-list-/);
    assert.equal(listCall.endpoint, "https://s3.example.com");
    assert.equal(listCall.region, "eu-west-1");
    assert.equal(listCall.bucket, "my-bucket");
    assert.equal(listCall.accessKeyId, "AKIAEXAMPLE");
    assert.equal(listCall.secretAccessKey, "s3-secret-key");
    assert.equal(listCall.sessionToken, "s3-session-token");
    assert.equal(listCall.virtualHostedStyle, true);
    assert.equal(listCall.prefix, "img/");
    assert.equal(listCall.maxKeys, 10);
    assert.equal(listCall.startAfter, "img/a.png");
    assert.equal(listCall.timeoutSec, 15);
    assert.equal(Object.prototype.hasOwnProperty.call(listCall, "port"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(listCall, "op"), false);
    const listCallRecord = host.rpc.calls.find(
      (c) => c.method === "s3Run" && c.input.requestId === listCall.requestId
    );
    assert.ok(listCallRecord.options.timeout >= 10);
    assert.ok(!JSON.stringify(host.latest).includes("s3-secret-key"));
    assert.ok(!JSON.stringify(host.latest).includes("s3-session-token"));
    assert.ok(!JSON.stringify(host.storeValues).includes("s3-secret-key"));
    assert.ok(!JSON.stringify(host.storeValues).includes("s3-session-token"));

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-stat",
        action: "s3_stat",
        connectionId: conn.id,
        payload: { key: "img/a.png", timeoutSec: 15 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-stat"));
    const statFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-stat");
    assert.equal(statFinish.input.result.action, "stat");
    assert.match(statFinish.input.result.resultText, /size: 10/);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-stat" && op.status === "ok")
    );
    assert.equal(
      host.latest.operations.find((op) => op.id === "job-s3-stat").summary,
      "s3 stat img/a.png"
    );
  } finally {
    cleanupHost(host);
  }
});

test("S3 write and delete require confirmation, honor read-only connections and audit write true", async () => {
  const host = startS3Host();
  try {
    const calls = [];
    host.rpc.s3RunHandler = (input) => {
      calls.push(input);
      if (input.requestId.startsWith("probe-")) {
        return { resultText: "objects: 0", error: "", cancelled: false, timedOut: false };
      }
      if (input.action === "write") {
        return {
          resultText: "key: " + input.key + "\nbytesWritten: " + String(input.content).length,
          error: "",
          cancelled: false,
          timedOut: false,
        };
      }
      if (input.action === "delete") {
        return { resultText: "deleted: " + input.key, error: "", cancelled: false, timedOut: false };
      }
      return { resultText: "", error: "unexpected action", cancelled: false, timedOut: false };
    };
    host.latest.request("saveConnection", s3Payload({ name: "objects-rw" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections.find((c) => c.name === "objects-rw");
    host.latest.request("connect", { id: conn.id });
    await waitFor(
      () => host.latest.connections.find((c) => c.id === conn.id).status === "connected"
    );
    const jobCalls = () => calls.filter((c) => !c.requestId.startsWith("probe-"));

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-w1",
        action: "s3_write",
        connectionId: conn.id,
        payload: { key: "img/a.png", content: "hello", contentType: "text/plain", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-s3-w1"));
    const pendingWrite = host.latest.pendingConfirms.find((p) => p.jobId === "job-s3-w1");
    assert.equal(pendingWrite.action, "s3_write");
    assert.equal(pendingWrite.summary, "s3 write img/a.png");
    assert.equal(jobCalls().length, 0);
    host.latest.request("confirm", { jobId: "job-s3-w1", allow: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-w1"));
    const deniedWrite = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-w1");
    assert.equal(deniedWrite.input.result.denied, true);
    assert.match(deniedWrite.input.result.error, /拒绝/);
    assert.equal(jobCalls().length, 0);
    const deniedAudit = host.storeValues.audit.find((e) => e.id === "job-s3-w1");
    assert.equal(deniedAudit.status, "denied");
    assert.equal(deniedAudit.write, true);
    assert.equal(deniedAudit.tool, "s3_write");

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-w2",
        action: "s3_write",
        connectionId: conn.id,
        payload: { key: "img/a.png", content: "hello", contentType: "text/plain", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-s3-w2"));
    host.latest.request("confirm", { jobId: "job-s3-w2", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-w2"));
    const allowedWrite = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-w2");
    assert.equal(allowedWrite.input.result.action, "write");
    assert.match(allowedWrite.input.result.resultText, /bytesWritten: 5/);
    assert.equal(allowedWrite.input.result.exitCode, 0);
    const writeCall = jobCalls().find((c) => c.action === "write");
    assert.ok(writeCall);
    assert.match(writeCall.requestId, /^s3-job-s3-w2-/);
    assert.equal(writeCall.key, "img/a.png");
    assert.equal(writeCall.content, "hello");
    assert.equal(writeCall.contentType, "text/plain");
    assert.equal(writeCall.timeoutSec, 20);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-w2" && op.status === "ok")
    );
    const writeOp = host.latest.operations.find((op) => op.id === "job-s3-w2");
    assert.equal(writeOp.write, true);
    assert.equal(writeOp.readOnly, false);
    assert.equal(writeOp.summary, "s3 write img/a.png");
    assert.match(writeOp.output, /bytesWritten: 5/);
    const writeAudit = host.storeValues.audit.find((e) => e.id === "job-s3-w2");
    assert.equal(writeAudit.status, "ok");
    assert.equal(writeAudit.write, true);
    assert.equal(writeAudit.readOnly, false);
    assert.equal(writeAudit.tool, "s3_write");

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-d1",
        action: "s3_delete",
        connectionId: conn.id,
        payload: { key: "img/a.png", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-s3-d1"));
    const deleteCallsBeforeDeny = jobCalls().filter((c) => c.action === "delete").length;
    host.latest.request("confirm", { jobId: "job-s3-d1", allow: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-d1"));
    assert.equal(
      host.rpc.finishCalls.find((f) => f.input.id === "job-s3-d1").input.result.denied,
      true
    );
    assert.equal(jobCalls().filter((c) => c.action === "delete").length, deleteCallsBeforeDeny);

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-d2",
        action: "s3_delete",
        connectionId: conn.id,
        payload: { key: "img/a.png", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-s3-d2"));
    host.latest.request("confirm", { jobId: "job-s3-d2", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-d2"));
    const allowedDelete = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-d2");
    assert.equal(allowedDelete.input.result.action, "delete");
    assert.match(allowedDelete.input.result.resultText, /deleted: img\/a\.png/);
    const deleteCall = jobCalls().find((c) => c.action === "delete");
    assert.ok(deleteCall);
    assert.equal(deleteCall.key, "img/a.png");
    assert.equal(deleteCall.timeoutSec, 20);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-d2" && op.status === "ok")
    );
    const deleteAudit = host.storeValues.audit.find((e) => e.id === "job-s3-d2");
    assert.equal(deleteAudit.status, "ok");
    assert.equal(deleteAudit.write, true);
    assert.equal(deleteAudit.tool, "s3_delete");

    host.latest.request("saveConnection", s3Payload({ name: "objects-ro", readOnly: true }));
    await waitFor(() => host.latest.connections.length === 2);
    const ro = host.latest.connections.find((c) => c.name === "objects-ro");
    const roCallsBefore = jobCalls().length;
    for (const [id, action, payload] of [
      ["job-s3-ro-w", "s3_write", { key: "x", content: "y", timeoutSec: 10 }],
      ["job-s3-ro-d", "s3_delete", { key: "x", timeoutSec: 10 }],
    ]) {
      host.rpc.incoming.push(
        makeReq({
          id,
          action,
          connectionId: ro.id,
          payload,
          needsConfirm: true,
          meta: { readOnly: false },
        })
      );
      await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === id));
      const finish = host.rpc.finishCalls.find((f) => f.input.id === id);
      assert.equal(finish.input.result.denied, true, action);
      assert.match(finish.input.result.error, /只读/, action);
      assert.equal(
        host.latest.pendingConfirms.some((p) => p.jobId === id),
        false,
        action
      );
      const audit = host.storeValues.audit.find((e) => e.id === id);
      assert.equal(audit.status, "denied", action);
      assert.equal(audit.write, true, action);
    }
    assert.equal(jobCalls().length, roCallsBefore);
  } finally {
    cleanupHost(host);
  }
});

test("S3 read passes binary/truncated resultText with capped output and presign stays read-only", async () => {
  const host = startS3Host();
  try {
    const longText =
      "key: bin/data.bin\nbinary: true\ntruncated: true\nhex: 0x" + "ab".repeat(35000);
    const calls = [];
    host.rpc.s3RunHandler = (input) => {
      calls.push(input);
      if (input.requestId.startsWith("probe-")) {
        return { resultText: "objects: 0", error: "", cancelled: false, timedOut: false };
      }
      if (input.action === "read") {
        return {
          resultText: longText,
          error: "",
          cancelled: false,
          timedOut: false,
          truncated: true,
        };
      }
      if (input.action === "presign") {
        return {
          resultText:
            "key: " +
            input.key +
            "\nmethod: " +
            input.method +
            "\nexpiresIn: " +
            input.expiresIn +
            "\nurl: https://s3.example.com/my-bucket/img/a.png?X-Amz-Signature=sig123",
          error: "",
          cancelled: false,
          timedOut: false,
        };
      }
      return { resultText: "", error: "unexpected action", cancelled: false, timedOut: false };
    };
    host.latest.request("saveConnection", s3Payload({ name: "objects-read" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-read",
        action: "s3_read",
        connectionId: conn.id,
        payload: { key: "bin/data.bin", offset: 0, maxBytes: 64, timeoutSec: 15 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-read"));
    const readFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-read");
    assert.equal(readFinish.input.result.action, "read");
    assert.equal(readFinish.input.result.resultText, longText);
    assert.equal(readFinish.input.result.truncated, true);
    assert.equal(readFinish.input.result.exitCode, 0);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-read" && op.status === "ok")
    );
    const readOp = host.latest.operations.find((op) => op.id === "job-s3-read");
    assert.equal(readOp.summary, "s3 read bin/data.bin");
    assert.ok(readOp.output.length < longText.length);
    assert.ok(readOp.output.length <= 65536 + 30);
    assert.ok(readOp.output.endsWith(catalogs.zh["op.outputTruncated"]));
    const readAudit = host.storeValues.audit.find((e) => e.id === "job-s3-read");
    assert.equal(readAudit.tool, "s3_read");
    assert.equal(readAudit.status, "ok");
    const readCall = calls.find((c) => c.action === "read");
    assert.ok(readCall);
    assert.equal(readCall.key, "bin/data.bin");
    assert.equal(readCall.offset, 0);
    assert.equal(readCall.maxBytes, 64);
    assert.equal(readCall.timeoutSec, 15);

    host.latest.request("updateSettings", { saveOutputSummary: true });
    await waitFor(() => host.latest.settings.saveOutputSummary === true);
    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-presign-get",
        action: "s3_presign",
        connectionId: conn.id,
        payload: { key: "img/a.png", method: "GET", expiresIn: 600, timeoutSec: 15 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-presign-get"));
    const presignGet = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-presign-get");
    assert.equal(presignGet.input.result.action, "presign");
    assert.match(presignGet.input.result.resultText, /X-Amz-Signature=sig123/);
    assert.equal(presignGet.input.result.exitCode, 0);
    assert.equal(host.latest.pendingConfirms.some((p) => p.jobId === "job-s3-presign-get"), false);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-presign-get" && op.status === "ok")
    );
    const presignOp = host.latest.operations.find((op) => op.id === "job-s3-presign-get");
    assert.equal(presignOp.summary, "s3 presign img/a.png");
    assert.match(presignOp.output, /X-Amz-Signature=sig123/);
    assert.equal(presignOp.readOnly, true);
    assert.equal(presignOp.write, false);
    const presignAudit = host.storeValues.audit.find((e) => e.id === "job-s3-presign-get");
    assert.equal(presignAudit.tool, "s3_presign");
    assert.equal(presignAudit.status, "ok");
    assert.equal(presignAudit.readOnly, true);
    assert.equal(presignAudit.write, false);
    assert.match(presignAudit.outputSummary, /X-Amz-Signature=\[REDACTED\]/);
    assert.ok(!presignAudit.outputSummary.includes("sig123"));
    const presignGetCall = calls.find((c) => c.requestId.startsWith("s3-job-s3-presign-get-"));
    assert.ok(presignGetCall);
    assert.equal(presignGetCall.action, "presign");
    assert.equal(presignGetCall.key, "img/a.png");
    assert.equal(presignGetCall.method, "GET");
    assert.equal(presignGetCall.expiresIn, 600);

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-presign-head",
        action: "s3_presign",
        connectionId: conn.id,
        payload: { key: "img/a.png", method: "HEAD", expiresIn: 120, timeoutSec: 15 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-presign-head"));
    const presignHead = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-presign-head");
    assert.match(presignHead.input.result.resultText, /method: HEAD/);
    const presignHeadCall = calls.find((c) => c.requestId.startsWith("s3-job-s3-presign-head-"));
    assert.ok(presignHeadCall);
    assert.equal(presignHeadCall.method, "HEAD");
    assert.equal(presignHeadCall.expiresIn, 120);
  } finally {
    cleanupHost(host);
  }
});

test("S3 errors, timeouts, cancellation, disconnect, delete and unload map to operation states", async () => {
  const host = startS3Host();
  try {
    const pending = new Map();
    host.rpc.s3RunHandler = (input) => {
      if (input.requestId.startsWith("probe-")) {
        return { resultText: "objects: 0", error: "", cancelled: false, timedOut: false };
      }
      if (input.action === "read" && input.key === "broken") {
        return {
          resultText: "",
          error: "AccessDenied for secretAccessKey=s3-secret-key",
          cancelled: false,
          timedOut: false,
        };
      }
      if (input.action === "list" && input.prefix === "slow-timeout") {
        return { resultText: "", error: "", cancelled: false, timedOut: true };
      }
      if (input.action === "stat" && input.key === "already-cancelled") {
        return { resultText: "", error: "", cancelled: true, timedOut: false };
      }
      return new Promise((resolve) => {
        pending.set(input.requestId, resolve);
      });
    };
    host.rpc.s3CancelHandler = (input) => {
      const resolve = pending.get(input.requestId);
      if (resolve) {
        pending.delete(input.requestId);
        resolve({ resultText: "", error: "", cancelled: true, timedOut: false });
      }
      return { ok: true };
    };
    host.latest.request("saveConnection", s3Payload({ name: "objects-err" }));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-error",
        action: "s3_read",
        connectionId: conn.id,
        payload: { key: "broken", offset: 0, maxBytes: 32, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-error"));
    const errorFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-error");
    assert.equal(errorFinish.input.result.action, "read");
    assert.match(errorFinish.input.result.error, /AccessDenied/);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-error" && op.status === "error")
    );
    const errorOp = host.latest.operations.find((op) => op.id === "job-s3-error");
    assert.match(errorOp.error, /AccessDenied/);
    assert.ok(!errorOp.error.includes("s3-secret-key"));
    const errorAudit = host.storeValues.audit.find((e) => e.id === "job-s3-error");
    assert.equal(errorAudit.status, "error");
    assert.ok(!errorAudit.error.includes("s3-secret-key"));
    assert.ok(!JSON.stringify(host.latest).includes("s3-secret-key"));

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-timeout",
        action: "s3_list",
        connectionId: conn.id,
        payload: { prefix: "slow-timeout", maxKeys: 5, timeoutSec: 1 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-timeout"));
    const timeoutFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-timeout");
    assert.equal(timeoutFinish.input.result.action, "list");
    assert.equal(timeoutFinish.input.result.timedOut, true);
    assert.equal(timeoutFinish.input.result.resultText, "");
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-timeout" && op.status === "timeout")
    );
    assert.equal(host.storeValues.audit.find((e) => e.id === "job-s3-timeout").status, "timeout");

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-cancelled-response",
        action: "s3_stat",
        connectionId: conn.id,
        payload: { key: "already-cancelled", timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() =>
      host.rpc.finishCalls.some((f) => f.input.id === "job-s3-cancelled-response")
    );
    const cancelledFinish = host.rpc.finishCalls.find(
      (f) => f.input.id === "job-s3-cancelled-response"
    );
    assert.equal(cancelledFinish.input.result.action, "stat");
    assert.equal(cancelledFinish.input.result.cancelled, true);
    await waitFor(() =>
      host.latest.operations.some(
        (op) => op.id === "job-s3-cancelled-response" && op.status === "cancelled"
      )
    );
    assert.equal(
      host.storeValues.audit.find((e) => e.id === "job-s3-cancelled-response").status,
      "cancelled"
    );

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-cancel",
        action: "s3_read",
        connectionId: conn.id,
        payload: { key: "slow-cancel", offset: 0, maxBytes: 64, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => pending.size === 1);
    const slowCall = host.rpc.calls.find(
      (c) => c.method === "s3Run" && c.input.action === "read" && c.input.key === "slow-cancel"
    );
    assert.ok(slowCall);
    const cancelsBefore = host.rpc.s3CancelCalls.length;
    host.rpc.cancelSet.add("job-s3-cancel");
    await waitFor(() => host.rpc.s3CancelCalls.length > cancelsBefore);
    assert.equal(
      host.rpc.s3CancelCalls.some((c) => c.input.requestId === slowCall.input.requestId),
      true
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-cancel"));
    const cancelFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-cancel");
    assert.equal(cancelFinish.input.result.action, "read");
    assert.equal(cancelFinish.input.result.cancelled, true);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-cancel" && op.status === "cancelled")
    );
    assert.equal(host.storeValues.audit.find((e) => e.id === "job-s3-cancel").status, "cancelled");

    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-disconnect",
        action: "s3_read",
        connectionId: conn.id,
        payload: { key: "slow-disconnect", offset: 0, maxBytes: 64, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => pending.size === 1);
    const disconnectCall = host.rpc.calls.find(
      (c) => c.method === "s3Run" && c.input.action === "read" && c.input.key === "slow-disconnect"
    );
    assert.ok(disconnectCall);
    host.latest.request("disconnect", { id: conn.id });
    await waitFor(() =>
      host.rpc.s3CancelCalls.some((c) => c.input.requestId === disconnectCall.input.requestId)
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-disconnect"));
    const disconnectFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-s3-disconnect");
    assert.equal(disconnectFinish.input.result.cancelled, true);
    assert.match(disconnectFinish.input.result.error, /连接已断开/);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-s3-disconnect" && op.status === "cancelled")
    );
    assert.equal(
      host.latest.connections.find((c) => c.id === conn.id).status,
      "disconnected"
    );

    host.latest.request("connect", { id: conn.id });
    await waitFor(
      () => host.latest.connections.find((c) => c.id === conn.id).status === "connected"
    );
    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-delete-conn",
        action: "s3_read",
        connectionId: conn.id,
        payload: { key: "slow-delete", offset: 0, maxBytes: 64, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => pending.size === 1);
    const deleteConnCall = host.rpc.calls.find(
      (c) => c.method === "s3Run" && c.input.action === "read" && c.input.key === "slow-delete"
    );
    assert.ok(deleteConnCall);
    host.latest.request("deleteConnection", { id: conn.id });
    await waitFor(() =>
      host.rpc.s3CancelCalls.some((c) => c.input.requestId === deleteConnCall.input.requestId)
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-delete-conn"));
    assert.equal(
      host.rpc.finishCalls.find((f) => f.input.id === "job-s3-delete-conn").input.result.cancelled,
      true
    );
    assert.equal(host.latest.connections.length, 0);

    host.latest.request("saveConnection", s3Payload({ name: "objects-unload" }));
    await waitFor(() => host.latest.connections.length === 1);
    const unloadConn = host.latest.connections[0];
    host.latest.request("connect", { id: unloadConn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");
    host.rpc.incoming.push(
      makeReq({
        id: "job-s3-unload",
        action: "s3_read",
        connectionId: unloadConn.id,
        payload: { key: "slow-unload", offset: 0, maxBytes: 64, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => pending.size === 1);
    const unloadCall = host.rpc.calls.find(
      (c) => c.method === "s3Run" && c.input.action === "read" && c.input.key === "slow-unload"
    );
    assert.ok(unloadCall);
    const cancelCountBeforeUnload = host.rpc.s3CancelCalls.length;
    host.dispose();
    await waitFor(() =>
      host.rpc.s3CancelCalls
        .slice(cancelCountBeforeUnload)
        .some((c) => c.input.requestId === unloadCall.input.requestId)
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-s3-unload"));
    assert.equal(
      host.rpc.finishCalls.find((f) => f.input.id === "job-s3-unload").input.result.cancelled,
      true
    );
  } finally {
    cleanupHost(host);
  }
});

test("S3 job type checks reject mismatched tools and connections without calling s3Run", async () => {
  const host = startS3Host();
  try {
    const s3Calls = [];
    host.rpc.s3RunHandler = (input) => {
      s3Calls.push(input);
      return { resultText: "objects: 0", error: "", cancelled: false, timedOut: false };
    };
    host.latest.request("saveConnection", s3Payload({ name: "objects-type" }));
    await waitFor(() => host.latest.connections.length === 1);
    const s3 = host.latest.connections[0];
    host.latest.request("connect", { id: s3.id });
    await waitFor(
      () => host.latest.connections.find((c) => c.id === s3.id).status === "connected"
    );
    const s3RunBefore = s3Calls.length;
    for (const [id, action, payload] of [
      ["job-type-s3-db", "db_query", { sql: "SELECT 1", maxRows: 200, timeoutSec: 10 }],
      ["job-type-s3-schema", "db_schema", { table: "", timeoutSec: 10 }],
      ["job-type-s3-redis", "redis_command", { args: ["PING"], timeoutSec: 10 }],
      ["job-type-s3-ssh", "ssh_exec", { command: "ls", timeoutSec: 10 }],
    ]) {
      host.rpc.incoming.push(
        makeReq({
          id,
          action,
          connectionId: s3.id,
          payload,
          needsConfirm: false,
          meta: { readOnly: true },
        })
      );
      await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === id));
      const finish = host.rpc.finishCalls.find((f) => f.input.id === id);
      assert.match(finish.input.result.error, /连接类型不匹配/, action);
    }
    assert.equal(s3Calls.length, s3RunBefore);
    assert.equal(
      host.rpc.calls.some((c) => c.method === "dbRun" || c.method === "redisRun"),
      false
    );
    assert.equal(host.processes.length, 0);

    host.latest.request("saveConnection", {
      name: "mysql-type",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 2);
    host.latest.request("saveConnection", redisPayload({ name: "redis-type" }));
    await waitFor(() => host.latest.connections.length === 3);
    host.latest.request("saveConnection", sshPayload(host, { name: "ssh-type" }));
    await waitFor(() => host.latest.connections.length === 4);
    const others = host.latest.connections.filter((c) => c.id !== s3.id);
    for (const other of others) {
      for (const [suffix, action, payload, needsConfirm, meta] of [
        ["list", "s3_list", { prefix: "", maxKeys: 10, timeoutSec: 10 }, false, { readOnly: true }],
        ["write", "s3_write", { key: "a", content: "x", timeoutSec: 10 }, true, { readOnly: false }],
      ]) {
        const id = "job-type-" + other.kind + "-" + suffix;
        host.rpc.incoming.push(
          makeReq({
            id,
            action,
            connectionId: other.id,
            payload,
            needsConfirm,
            meta,
          })
        );
        await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === id));
        const finish = host.rpc.finishCalls.find((f) => f.input.id === id);
        assert.match(finish.input.result.error, /连接类型不匹配/, id);
        assert.equal(
          host.latest.pendingConfirms.some((p) => p.jobId === id),
          false,
          id
        );
      }
    }
    assert.equal(s3Calls.length, s3RunBefore);
    assert.equal(s3Calls.some((c) => c.requestId.includes("job-type")), false);
    assert.equal(
      host.rpc.calls.some((c) => c.method === "dbRun" || c.method === "redisRun"),
      false
    );
  } finally {
    cleanupHost(host);
  }
});

test("SSH file upload and download resolve workspace paths, confirm, enforce readonly, cancel and report errors", async () => {
  const host = start();
  try {
    let pendingTransfer = null;
    host.rpc.sshTransferHandler = (input) => {
      if (input.remotePath === "/srv/fail.bin") {
        return {
          error: "scp: /srv/fail.bin: No such file or directory",
          cancelled: false,
          timedOut: false,
          hostKeyLine: "",
        };
      }
      if (input.remotePath === "/srv/hang.bin") {
        return new Promise((resolve) => {
          pendingTransfer = { input, resolve };
        });
      }
      return { error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
    };
    host.rpc.sshCancelHandler = (input) => {
      if (pendingTransfer && pendingTransfer.input.requestId === input.requestId) {
        const finish = pendingTransfer.resolve;
        pendingTransfer = null;
        finish({ error: "", cancelled: true, timedOut: false, hostKeyLine: "" });
      }
      return { ok: true };
    };
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");

    host.slowPollDirs = { "<default>": 400 };
    host.latest.request("watchDirectory", { directory: "/ws" });
    await waitFor(() => host.rpc.pollCalls.some((c) => c.options && c.options.directory === "/ws"));

    const transferCalls = () => host.rpc.calls.filter((c) => c.method === "sshTransfer");

    host.rpc.incoming.push(
      makeReq({
        id: "job-upload",
        action: "ssh_upload",
        connectionId: conn.id,
        payload: { localPath: "upload.txt", remotePath: "/srv/upload.txt", timeoutSec: 45 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-upload"));
    const uploadConfirm = host.latest.pendingConfirms.find((p) => p.jobId === "job-upload");
    assert.match(uploadConfirm.summary, /ssh 上传 \/ws\/upload\.txt -> \/srv\/upload\.txt/);
    assert.equal(transferCalls().length, 0);
    host.latest.request("confirm", { jobId: "job-upload", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-upload"));
    const uploadFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-upload");
    assert.equal(uploadFinish.input.result.action, "ssh_upload");
    assert.equal(uploadFinish.input.result.localPath, "/ws/upload.txt");
    assert.equal(uploadFinish.input.result.remotePath, "/srv/upload.txt");
    assert.equal(uploadFinish.input.result.exitCode, 0);
    const uploadCall = transferCalls().find((c) => c.input.direction === "upload");
    assert.ok(uploadCall);
    assert.equal(uploadCall.input.localPath, "/ws/upload.txt");
    assert.equal(uploadCall.input.remotePath, "/srv/upload.txt");
    assert.equal(uploadCall.input.timeoutSec, 45);
    assert.equal(uploadCall.input.host, "10.0.0.5");
    assert.equal(uploadCall.input.username, "deploy");
    assert.match(uploadCall.input.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(host.processes.length, 0);
    assert.equal(host.dataWrites.some((w) => w.temp && w.rel.startsWith("remoteops-key-")), false);
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-upload" && op.status === "ok"));
    const uploadOp = host.latest.operations.find((op) => op.id === "job-upload");
    assert.equal(uploadOp.write, true);
    assert.equal(uploadOp.readOnly, false);
    assert.match(uploadOp.summary, /ssh 上传/);

    // Download is allowed on a read-only connection but still requires confirmation.
    host.latest.request("saveConnection", {
      ...sshPayload(host, { readOnly: true }),
      id: conn.id,
      sshKey: "",
    });
    await waitFor(
      () => host.latest.connections[0].readOnly === true && host.latest.connections[0].status === "disconnected"
    );
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");

    host.rpc.incoming.push(
      makeReq({
        id: "job-download",
        action: "ssh_download",
        connectionId: conn.id,
        payload: { remotePath: "/srv/report.txt", localPath: "report.txt", timeoutSec: 60 },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-download"));
    const downloadConfirm = host.latest.pendingConfirms.find((p) => p.jobId === "job-download");
    assert.match(downloadConfirm.summary, /ssh 下载 \/srv\/report\.txt -> \/ws\/report\.txt/);
    host.latest.request("confirm", { jobId: "job-download", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-download"));
    const downloadFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-download");
    assert.equal(downloadFinish.input.result.action, "ssh_download");
    assert.equal(downloadFinish.input.result.localPath, "/ws/report.txt");
    assert.equal(downloadFinish.input.result.remotePath, "/srv/report.txt");
    assert.equal(downloadFinish.input.result.exitCode, 0);
    const downloadCall = transferCalls().find((c) => c.input.direction === "download");
    assert.ok(downloadCall);
    assert.equal(downloadCall.input.remotePath, "/srv/report.txt");
    assert.equal(downloadCall.input.localPath, "/ws/report.txt");
    await waitFor(() => host.latest.operations.some((op) => op.id === "job-download" && op.status === "ok"));
    const downloadOp = host.latest.operations.find((op) => op.id === "job-download");
    assert.equal(downloadOp.write, false);
    assert.equal(downloadOp.readOnly, true);

    // Upload on a read-only connection is denied before confirmation/execution.
    const transferBeforeReadonly = transferCalls().length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-upload-ro",
        action: "ssh_upload",
        connectionId: conn.id,
        payload: { localPath: "/tmp/a.txt", remotePath: "/srv/a.txt", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-upload-ro"));
    const uploadRo = host.rpc.finishCalls.find((f) => f.input.id === "job-upload-ro");
    assert.equal(uploadRo.input.result.denied, true);
    assert.match(uploadRo.input.result.error, /只读/);
    assert.equal(host.latest.pendingConfirms.some((p) => p.jobId === "job-upload-ro"), false);
    assert.equal(transferCalls().length, transferBeforeReadonly);

    // SFTP errors are reported and status becomes error.
    host.rpc.incoming.push(
      makeReq({
        id: "job-download-fail",
        action: "ssh_download",
        connectionId: conn.id,
        payload: { remotePath: "/srv/fail.bin", localPath: "fail.bin", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-download-fail"));
    host.latest.request("confirm", { jobId: "job-download-fail", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-download-fail"));
    const failFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-download-fail");
    assert.match(failFinish.input.result.error, /No such file/);
    await waitFor(
      () => host.latest.operations.some((op) => op.id === "job-download-fail" && op.status === "error")
    );

    // Cancelling sends sshCancel for the active transfer and finalizes as cancelled.
    host.rpc.incoming.push(
      makeReq({
        id: "job-download-cancel",
        action: "ssh_download",
        connectionId: conn.id,
        payload: { remotePath: "/srv/hang.bin", localPath: "/tmp/hang.bin", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-download-cancel"));
    host.latest.request("confirm", { jobId: "job-download-cancel", allow: true });
    await waitFor(() => pendingTransfer !== null);
    const cancelRequestId = pendingTransfer.input.requestId;
    host.rpc.cancelSet.add("job-download-cancel");
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-download-cancel"));
    const cancelFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-download-cancel");
    assert.equal(cancelFinish.input.result.cancelled, true);
    const cancelCall = host.rpc.calls.find((c) => c.method === "sshCancel");
    assert.ok(cancelCall);
    assert.equal(cancelCall.input.requestId, cancelRequestId);
  } finally {
    cleanupHost(host);
  }
});

test("relative SSH transfer paths require a workspace and SSH driver availability fails closed", async () => {
  const host = start();
  try {
    host.latest.request("saveConnection", sshPayload(host));
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => host.latest.connections[0].status === "connected");

    host.rpc.incoming.push(
      makeReq({
        id: "job-upload-rel",
        action: "ssh_upload",
        connectionId: conn.id,
        payload: { localPath: "a.txt", remotePath: "/srv/a.txt", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((p) => p.jobId === "job-upload-rel"));
    host.latest.request("confirm", { jobId: "job-upload-rel", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-upload-rel"));
    const relFinish = host.rpc.finishCalls.find((f) => f.input.id === "job-upload-rel");
    assert.match(relFinish.input.result.error, /工作区/);
    assert.equal(host.rpc.calls.some((c) => c.method === "sshTransfer"), false);
    await waitFor(
      () => host.latest.operations.some((op) => op.id === "job-upload-rel" && op.status === "error")
    );
  } finally {
    cleanupHost(host);
  }

  const unavailable = start({ driverStatusResponse: { ssh: false } });
  try {
    unavailable.latest.request("saveConnection", sshPayload(unavailable));
    await waitFor(() => unavailable.latest.connections.length === 1);
    const conn = unavailable.latest.connections[0];
    unavailable.latest.request("connect", { id: conn.id });
    await waitFor(() => unavailable.latest.connections[0].status === "error");
    assert.match(unavailable.latest.connections[0].error, /内置 SSH 驱动不可用/);
    assert.equal(unavailable.rpc.calls.some((c) => c.method === "sshProbe"), false);
  } finally {
    cleanupHost(unavailable);
  }
});

test("testConnection probes current form values, reuses saved secrets and redacts failures", async () => {
  const host = start();
  try {
    await waitFor(() => host.latest);
    host.latest.request("testConnection", {
      testId: "test-ssh-new",
      payload: sshPayload(host, { name: "probe-only", host: "10.0.0.9", port: "2222" }),
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-ssh-new" &&
        host.latest.connectionTest.status === "ok"
    );
    assert.equal(host.latest.connectionTest.message, "连接成功");
    assert.equal(host.latest.connections.length, 0);
    assert.equal(host.storeValues.connections.length, 0);
    const probe = host.rpc.calls.find((c) => c.method === "sshProbe");
    assert.ok(probe);
    assert.equal(probe.input.host, "10.0.0.9");
    assert.equal(probe.input.port, 2222);
    assert.equal(probe.input.username, "deploy");
    assert.match(probe.input.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(probe.input.timeoutSec, 15);

    host.latest.request(
      "saveConnection",
      sshPayload(host, { name: "saved", auth: "password", sshKey: "", sshPassword: "saved-pw" })
    );
    await waitFor(() => host.latest.connections.length === 1);
    const saved = host.latest.connections[0];
    const probesBefore = host.rpc.calls.filter((c) => c.method === "sshProbe").length;
    host.latest.request("testConnection", {
      testId: "test-ssh-edit",
      payload: {
        ...sshPayload(host, { name: "saved", auth: "password", sshKey: "", sshPassword: "" }),
        id: saved.id,
      },
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-ssh-edit" &&
        host.latest.connectionTest.status === "ok"
    );
    const probes = host.rpc.calls.filter((c) => c.method === "sshProbe");
    assert.equal(probes.length, probesBefore + 1);
    assert.equal(probes[probes.length - 1].input.password, "saved-pw");
    assert.equal(probes[probes.length - 1].input.privateKey, "");
    assert.equal(host.latest.connections[0].status, "disconnected");
    assert.equal(Object.prototype.hasOwnProperty.call(host.latest.connections[0], "password"), false);

    host.rpc.sshProbeHandler = () => ({
      ok: false,
      error: "auth rejected supersecret",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    host.latest.request("testConnection", {
      testId: "test-ssh-fail",
      payload: sshPayload(host, {
        name: "bad",
        auth: "password",
        sshKey: "",
        sshPassword: "supersecret",
      }),
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-ssh-fail" &&
        host.latest.connectionTest.status === "error"
    );
    assert.match(host.latest.connectionTest.message, /\[REDACTED\]/);
    assert.equal(host.latest.connectionTest.message.includes("supersecret"), false);

    const probesNow = host.rpc.calls.filter((c) => c.method === "sshProbe").length;
    host.latest.request("testConnection", {
      testId: "test-invalid",
      payload: { name: "", kind: "ssh" },
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-invalid" &&
        host.latest.connectionTest.status === "error"
    );
    assert.match(host.latest.connectionTest.message, /连接信息有误/);
    assert.equal(host.rpc.calls.filter((c) => c.method === "sshProbe").length, probesNow);
    assert.equal(host.latest.connections.length, 1);
  } finally {
    cleanupHost(host);
  }
});

test("testConnection probes S3 and tunneled databases with temporary tunnels cleaned up", async () => {
  const host = start({
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      redis: true,
      s3: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    await waitFor(() => host.latest);
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.redisRunHandler = () => ({
      resultText: '"PONG"',
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.s3RunHandler = () => ({
      resultText: "ok",
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.latest.request("saveConnection", sshPayload(host, { name: "bastion" }));
    await waitFor(() => host.latest.connections.length === 1);
    const bastion = host.latest.connections[0];

    host.latest.request("testConnection", {
      testId: "test-mysql",
      payload: {
        name: "db-probe",
        kind: "mysql",
        readOnly: false,
        dbHost: "db.internal",
        dbPort: "3306",
        dbName: "app",
        dbUser: "app",
        dbPassword: "dbpw",
        sshTunnel: bastion.id,
      },
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-mysql" &&
        host.latest.connectionTest.status === "ok"
    );
    const tunnelStart = host.rpc.calls.find((c) => c.method === "sshTunnelStart");
    assert.ok(tunnelStart);
    assert.equal(tunnelStart.input.targetHost, "db.internal");
    assert.equal(tunnelStart.input.targetPort, 3306);
    assert.equal(tunnelStart.input.username, "deploy");
    assert.match(tunnelStart.input.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    const dbCall = host.rpc.calls.find((c) => c.method === "dbRun");
    assert.ok(dbCall);
    assert.equal(dbCall.input.host, "127.0.0.1");
    assert.equal(dbCall.input.port, 40001);
    assert.equal(dbCall.input.sql, "SELECT 1");
    assert.equal(dbCall.input.password, "dbpw");
    const tunnelStop = host.rpc.calls.find((c) => c.method === "sshTunnelStop");
    assert.ok(tunnelStop);
    assert.equal(tunnelStop.input.tunnelId, "tunnel-1");
    assert.equal(host.latest.connections.length, 1);

    host.latest.request("testConnection", {
      testId: "test-redis",
      payload: {
        name: "cache-probe",
        kind: "redis",
        readOnly: false,
        dbHost: "redis.internal",
        dbPort: "6379",
        dbName: "2",
        dbUser: "",
        dbPassword: "",
        sshTunnel: bastion.id,
      },
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-redis" &&
        host.latest.connectionTest.status === "ok"
    );
    const redisCall = host.rpc.calls.find((c) => c.method === "redisRun");
    assert.ok(redisCall);
    assert.deepEqual(redisCall.input.args, ["PING"]);
    assert.equal(redisCall.input.host, "127.0.0.1");
    assert.equal(redisCall.input.port, 40002);
    assert.equal(host.rpc.calls.filter((c) => c.method === "sshTunnelStop").length, 2);

    host.latest.request("testConnection", {
      testId: "test-s3",
      payload: {
        name: "bucket-probe",
        kind: "s3",
        readOnly: false,
        s3Endpoint: "https://s3.example.com",
        s3Region: "us-east-1",
        s3Bucket: "bucket",
        s3AccessKeyId: "AKIA",
        s3SecretAccessKey: "s3-secret",
        s3SessionToken: "",
        s3VirtualHostedStyle: false,
      },
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-s3" &&
        host.latest.connectionTest.status === "ok"
    );
    const s3Call = host.rpc.calls.find(
      (c) => c.method === "s3Run" && c.input.bucket === "bucket"
    );
    assert.ok(s3Call);
    assert.equal(s3Call.input.action, "list");
    assert.equal(s3Call.input.maxKeys, 1);
    assert.equal(s3Call.input.secretAccessKey, "s3-secret");
    assert.equal(host.latest.connections.length, 1);

    let resolveProbe = null;
    host.rpc.sshProbeHandler = () =>
      new Promise((resolve) => {
        resolveProbe = resolve;
      });
    host.rpc.sshCancelHandler = () => {
      if (resolveProbe) {
        const finish = resolveProbe;
        resolveProbe = null;
        finish({ ok: false, error: "", cancelled: true, timedOut: false, hostKeyLine: "" });
      }
      return { ok: true };
    };
    host.latest.request("testConnection", {
      testId: "test-cancel",
      payload: sshPayload(host, {
        name: "cancel-probe",
        host: "10.0.0.8",
        auth: "password",
        sshKey: "",
        sshPassword: "pw-cancel",
      }),
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-cancel" &&
        host.latest.connectionTest.status === "testing"
    );
    await waitFor(() => resolveProbe !== null);
    host.latest.request("clearConnectionTest", { testId: "test-cancel" });
    await waitFor(() => host.rpc.calls.some((c) => c.method === "sshCancel"));
    assert.equal(host.latest.connectionTest, null);
    assert.equal(host.latest.connections.length, 1);
  } finally {
    cleanupHost(host);
  }
});

test("app half user-facing errors follow the OpenCode interface language", async () => {
  const host = start({ locale: "zh" });
  try {
    await waitFor(() => host.latest);
    host.setLocale("en");
    host.latest.request("saveConnection", {});
    await waitFor(() => host.latest.notice && /Invalid connection information/.test(host.latest.notice.text));
    assert.match(host.latest.notice.text, /Name is required/);
    assert.match(host.latest.notice.text, /Connection type must be/);
    assert.doesNotMatch(host.latest.notice.text, /连接信息有误/);
    const firstId = host.latest.notice.id;

    host.setLocale("ja");
    host.latest.request("saveConnection", {});
    await waitFor(() => host.latest.notice && host.latest.notice.id > firstId);
    assert.match(host.latest.notice.text, /接続情報に誤りがあります/);
    assert.match(host.latest.notice.text, /名前は必須です/);
  } finally {
    cleanupHost(host);
  }
});

const BUILTIN_DRIVER_STATUS = {
  builtin: true,
  mysql: true,
  postgres: true,
  redis: true,
  s3: true,
  runtime: "bun",
  version: "1.4.4",
};

function addConnectionPayload(overrides = {}) {
  return {
    name: "prompt-db",
    kind: "mysql",
    readOnly: false,
    approvalScope: "inherit",
    dbHost: "db.internal",
    dbPort: 3306,
    dbName: "app",
    dbUser: "app",
    sshTunnel: "",
    ...overrides,
  };
}

async function waitForAddFinish(host, id) {
  await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === id));
  return host.rpc.finishCalls.find((f) => f.input.id === id);
}

test("add_connection saves after a passing probe when the password is supplied directly", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-add-direct",
        action: "add_connection",
        payload: addConnectionPayload({ dbPassword: "pw-direct" }),
        needsConfirm: false,
        meta: { readOnly: false, permission: { sessionID: "s1" } },
      })
    );
    const finished = await waitForAddFinish(host, "job-add-direct");
    assert.equal(finished.input.result.ok, true);
    assert.equal(finished.input.result.connection.name, "prompt-db");
    assert.equal(finished.input.result.connection.kind, "mysql");
    assert.match(finished.input.result.connection.id, /^c-/);
    assert.equal(finished.input.result.target, "app@db.internal:3306/app");
    const savedId = finished.input.result.connection.id;
    const saved = host.latest.connections.find((c) => c.name === "prompt-db");
    assert.ok(saved);
    assert.equal(saved.id, savedId);
    assert.equal(host.secrets.get("conn." + savedId + ".dbPassword"), "pw-direct");
    assert.equal((host.latest.pendingSecrets || []).length, 0);
    const dbCall = host.rpc.calls.find((c) => c.method === "dbRun" && c.input.sql === "SELECT 1");
    assert.ok(dbCall);
    assert.equal(dbCall.input.password, "pw-direct");
    assert.equal(JSON.stringify(host.latest).includes("pw-direct"), false);
    assert.equal(JSON.stringify(host.storeValues).includes("pw-direct"), false);
    assert.equal(JSON.stringify(host.rpc.finishCalls).includes("pw-direct"), false);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-add-direct" && op.status === "ok")
    );
    const op = host.latest.operations.find((o) => o.id === "job-add-direct");
    assert.equal(op.sessionId, "s1");
    assert.equal(op.write, true);
    assert.equal(op.readOnly, false);
    assert.match(op.summary, /添加 mysql 连接「prompt-db」/);
    assert.equal(op.command.includes("pw-direct"), false);
    assert.equal(op.output.includes("pw-direct"), false);
    const audit = host.storeValues.audit.find((e) => e.id === "job-add-direct");
    assert.ok(audit);
    assert.equal(audit.status, "ok");
    assert.equal(audit.tool, "add_connection");
    assert.equal(audit.sessionId, "s1");
    assert.equal(JSON.stringify(audit).includes("pw-direct"), false);
  } finally {
    cleanupHost(host);
  }
});

test("add_connection prompts for a missing password and never exposes it in snapshots or audit", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.incoming.push(
      makeReq({
        id: "job-add-prompt",
        action: "add_connection",
        payload: {
          name: "prompt-ssh",
          kind: "ssh",
          readOnly: false,
          approvalScope: "inherit",
          host: "10.0.0.7",
          port: 22,
          username: "deploy",
          auth: "password",
        },
        needsConfirm: false,
        meta: { readOnly: false, permission: { sessionID: "s1" } },
      })
    );
    await waitFor(
      () =>
        host.latest.pendingSecrets &&
        host.latest.pendingSecrets.some((p) => p.jobId === "job-add-prompt")
    );
    const item = host.latest.pendingSecrets.find((p) => p.jobId === "job-add-prompt");
    assert.equal(item.mode, "prompt");
    assert.equal(item.secretKind, "sshPassword");
    assert.equal(item.allowEmpty, false);
    assert.equal(item.connectionName, "prompt-ssh");
    assert.equal(item.target, "deploy@10.0.0.7:22");
    assert.equal(host.rpc.calls.some((c) => c.method === "sshProbe"), false);
    assert.equal(JSON.stringify(host.latest).includes("typed-pw"), false);

    host.latest.request("provideSecret", { id: "unknown-id", value: "ignored" });
    host.latest.request("provideSecret", { id: item.id, value: "typed-pw" });
    const finished = await waitForAddFinish(host, "job-add-prompt");
    assert.equal(finished.input.result.ok, true);
    const probe = host.rpc.calls.find((c) => c.method === "sshProbe");
    assert.ok(probe);
    assert.equal(probe.input.password, "typed-pw");
    assert.equal(probe.input.host, "10.0.0.7");
    const savedId = finished.input.result.connection.id;
    assert.equal(host.secrets.get("conn." + savedId + ".sshPassword"), "typed-pw");
    await waitFor(() => (host.latest.pendingSecrets || []).length === 0);
    assert.equal(JSON.stringify(host.latest).includes("typed-pw"), false);
    assert.equal(JSON.stringify(host.storeValues).includes("typed-pw"), false);
    assert.equal(JSON.stringify(host.rpc.finishCalls).includes("typed-pw"), false);
    const audit = host.storeValues.audit.find((e) => e.id === "job-add-prompt");
    assert.equal(audit.status, "ok");
    assert.equal(JSON.stringify(audit).includes("typed-pw"), false);
  } finally {
    cleanupHost(host);
  }
});

test("add_connection rejects invalid prechecks, duplicates and failed probes without saving", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });

    host.rpc.incoming.push(
      makeReq({
        id: "job-add-invalid",
        action: "add_connection",
        payload: addConnectionPayload({ dbHost: "", dbPassword: "pw-invalid" }),
        needsConfirm: false,
      })
    );
    const invalid = await waitForAddFinish(host, "job-add-invalid");
    assert.equal(invalid.input.result.ok, false);
    assert.match(invalid.input.result.error, /连接信息有误/);
    assert.equal(host.latest.connections.length, 0);

    host.latest.request("saveConnection", {
      name: "dup",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw-existing",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const dbRunsBefore = host.rpc.calls.filter((c) => c.method === "dbRun").length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-add-dup",
        action: "add_connection",
        payload: addConnectionPayload({ name: "dup", dbPassword: "pw-dup" }),
        needsConfirm: false,
      })
    );
    const dup = await waitForAddFinish(host, "job-add-dup");
    assert.equal(dup.input.result.ok, false);
    assert.match(dup.input.result.error, /同名|已存在/);
    assert.equal(host.latest.connections.length, 1);
    assert.equal(host.rpc.calls.filter((c) => c.method === "dbRun").length, dbRunsBefore);

    host.rpc.dbRunHandler = () => ({
      columns: [],
      rows: [],
      affectedRows: 0,
      error: "access denied for pw-bad",
      cancelled: false,
      timedOut: false,
    });
    const secretsBefore = host.secrets.size;
    host.rpc.incoming.push(
      makeReq({
        id: "job-add-fail",
        action: "add_connection",
        payload: addConnectionPayload({ name: "bad-probe", dbPassword: "pw-bad" }),
        needsConfirm: false,
      })
    );
    const failed = await waitForAddFinish(host, "job-add-fail");
    assert.equal(failed.input.result.ok, false);
    assert.match(failed.input.result.error, /连接测试未通过/);
    assert.match(failed.input.result.error, /\[REDACTED\]/);
    assert.equal(failed.input.result.error.includes("pw-bad"), false);
    assert.equal(host.latest.connections.length, 1);
    assert.equal(host.secrets.size, secretsBefore);
    assert.equal(JSON.stringify(host.latest).includes("pw-bad"), false);
    assert.equal(JSON.stringify(host.storeValues).includes("pw-bad"), false);
    const failedAudit = host.storeValues.audit.find((e) => e.id === "job-add-fail");
    assert.equal(failedAudit.status, "error");
    assert.equal(JSON.stringify(failedAudit).includes("pw-bad"), false);
  } finally {
    cleanupHost(host);
  }
});

test("add_connection rejects empty required secrets and supports user cancellation", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });

    host.rpc.incoming.push(
      makeReq({
        id: "job-add-empty",
        action: "add_connection",
        payload: addConnectionPayload(),
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-add-empty")
    );
    const emptyItem = host.latest.pendingSecrets.find((p) => p.jobId === "job-add-empty");
    host.latest.request("provideSecret", { id: emptyItem.id, value: "" });
    const emptyFinished = await waitForAddFinish(host, "job-add-empty");
    assert.equal(emptyFinished.input.result.ok, false);
    assert.match(emptyFinished.input.result.error, /凭据不能为空/);
    assert.equal(host.latest.connections.length, 0);
    assert.equal(host.secrets.size, 0);

    host.rpc.incoming.push(
      makeReq({
        id: "job-add-cancel",
        action: "add_connection",
        payload: {
          name: "cancel-ssh",
          kind: "ssh",
          readOnly: false,
          host: "10.0.0.7",
          port: 22,
          username: "deploy",
          auth: "password",
        },
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-add-cancel")
    );
    const cancelItem = host.latest.pendingSecrets.find((p) => p.jobId === "job-add-cancel");
    host.latest.request("provideSecret", { id: cancelItem.id, value: null });
    const cancelled = await waitForAddFinish(host, "job-add-cancel");
    assert.equal(cancelled.input.result.cancelled, true);
    assert.match(cancelled.input.result.error, /取消/);
    assert.equal(host.latest.connections.length, 0);
    assert.equal(host.secrets.size, 0);
    await waitFor(() => (host.latest.pendingSecrets || []).length === 0);
    const audit = host.storeValues.audit.find((e) => e.id === "job-add-cancel");
    assert.equal(audit.status, "cancelled");
  } finally {
    cleanupHost(host);
  }
});

test("add_connection handles input timeout and tool cancellation without saving", async () => {
  const timeoutHost = start({
    driverStatusResponse: BUILTIN_DRIVER_STATUS,
    taskScale: 0.001,
  });
  try {
    await waitFor(() => timeoutHost.latest);
    timeoutHost.rpc.incoming.push(
      makeReq({
        id: "job-add-timeout",
        action: "add_connection",
        payload: addConnectionPayload(),
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (timeoutHost.latest.pendingSecrets || []).some((p) => p.jobId === "job-add-timeout")
    );
    const timed = await waitForAddFinish(timeoutHost, "job-add-timeout");
    assert.equal(timed.input.result.ok, false);
    assert.equal(timed.input.result.timedOut, true);
    assert.match(timed.input.result.error, /超时/);
    assert.equal(timeoutHost.latest.connections.length, 0);
    await waitFor(() => (timeoutHost.latest.pendingSecrets || []).length === 0);
    const audit = timeoutHost.storeValues.audit.find((e) => e.id === "job-add-timeout");
    assert.equal(audit.status, "timeout");
  } finally {
    cleanupHost(timeoutHost);
  }

  const cancelHost = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => cancelHost.latest);
    cancelHost.rpc.incoming.push(
      makeReq({
        id: "job-add-tool-cancel",
        action: "add_connection",
        payload: addConnectionPayload(),
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (cancelHost.latest.pendingSecrets || []).some((p) => p.jobId === "job-add-tool-cancel")
    );
    cancelHost.rpc.cancelSet.add("job-add-tool-cancel");
    const cancelled = await waitForAddFinish(cancelHost, "job-add-tool-cancel");
    assert.equal(cancelled.input.result.cancelled, true);
    assert.equal(cancelHost.latest.connections.length, 0);
    await waitFor(() => (cancelHost.latest.pendingSecrets || []).length === 0);
  } finally {
    cleanupHost(cancelHost);
  }
});

test("add_connection supports Redis empty password, S3 direct secret and the SSH key form flow", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.redisRunHandler = () => ({
      resultText: '"PONG"',
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.s3RunHandler = () => ({
      resultText: "objects: 0",
      error: "",
      cancelled: false,
      timedOut: false,
    });

    host.rpc.incoming.push(
      makeReq({
        id: "job-add-redis",
        action: "add_connection",
        payload: {
          name: "cache",
          kind: "redis",
          readOnly: false,
          dbHost: "redis.local",
          dbPort: 6379,
          dbName: "0",
          dbUser: "",
          sshTunnel: "",
        },
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-add-redis")
    );
    const redisItem = host.latest.pendingSecrets.find((p) => p.jobId === "job-add-redis");
    assert.equal(redisItem.secretKind, "dbPassword");
    assert.equal(redisItem.allowEmpty, true);
    host.latest.request("provideSecret", { id: redisItem.id, value: "" });
    const redisDone = await waitForAddFinish(host, "job-add-redis");
    assert.equal(redisDone.input.result.ok, true);
    const redisCall = host.rpc.calls.find((c) => c.method === "redisRun");
    assert.ok(redisCall);
    assert.deepEqual(redisCall.input.args, ["PING"]);
    assert.equal(redisCall.input.password, "");
    const redisId = redisDone.input.result.connection.id;
    assert.equal(host.secrets.has("conn." + redisId + ".dbPassword"), false);

    host.rpc.incoming.push(
      makeReq({
        id: "job-add-s3",
        action: "add_connection",
        payload: {
          name: "assets",
          kind: "s3",
          readOnly: false,
          s3Endpoint: "",
          s3Region: "us-east-1",
          s3Bucket: "my-bucket",
          s3AccessKeyId: "AKIA123",
          s3SecretAccessKey: "s3-secret",
          s3SessionToken: "",
          s3VirtualHostedStyle: false,
        },
        needsConfirm: false,
      })
    );
    const s3Done = await waitForAddFinish(host, "job-add-s3");
    assert.equal(s3Done.input.result.ok, true);
    const s3Call = host.rpc.calls.find(
      (c) => c.method === "s3Run" && c.input.bucket === "my-bucket"
    );
    assert.ok(s3Call);
    assert.equal(s3Call.input.action, "list");
    assert.equal(s3Call.input.maxKeys, 1);
    assert.equal(s3Call.input.secretAccessKey, "s3-secret");
    assert.equal(JSON.stringify(host.latest).includes("s3-secret"), false);

    host.rpc.sshProbeHandler = () => ({
      ok: true,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-add-form",
        action: "add_connection",
        payload: {
          name: "keyconn",
          kind: "ssh",
          readOnly: false,
          approvalScope: "inherit",
          tags: ["prod"],
          host: "10.0.0.8",
          port: 22,
          username: "deploy",
          auth: "key",
        },
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-add-form")
    );
    const formItem = host.latest.pendingSecrets.find((p) => p.jobId === "job-add-form");
    assert.equal(formItem.mode, "connectionForm");
    assert.equal(formItem.prefill.name, "keyconn");
    assert.equal(formItem.prefill.host, "10.0.0.8");
    assert.equal(formItem.prefill.username, "deploy");
    assert.deepEqual(formItem.prefill.tags, ["prod"]);
    assert.equal(Object.prototype.hasOwnProperty.call(formItem.prefill, "sshKey"), false);
    host.latest.request("saveConnection", {
      name: "keyconn",
      kind: "ssh",
      readOnly: false,
      approvalScope: "inherit",
      tags: ["prod"],
      host: "10.0.0.8",
      port: "22",
      username: "deploy",
      auth: "key",
      sshKey: SHORT_KEY,
      sshPassphrase: "",
      sshPassword: "",
      addJobId: "job-add-form",
    });
    const formDone = await waitForAddFinish(host, "job-add-form");
    assert.equal(formDone.input.result.ok, true);
    assert.equal(formDone.input.result.connection.name, "keyconn");
    assert.equal(
      host.secrets.get("conn." + formDone.input.result.connection.id + ".sshKey"),
      SHORT_KEY
    );

    host.rpc.incoming.push(
      makeReq({
        id: "job-add-form-cancel",
        action: "add_connection",
        payload: {
          name: "keyconn-cancel",
          kind: "ssh",
          readOnly: false,
          host: "10.0.0.9",
          port: 22,
          username: "deploy",
          auth: "key",
        },
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-add-form-cancel")
    );
    const countBefore = host.latest.connections.length;
    host.latest.request("cancelAddConnection", { jobId: "job-add-form-cancel" });
    const formCancelled = await waitForAddFinish(host, "job-add-form-cancel");
    assert.equal(formCancelled.input.result.cancelled, true);
    assert.equal(host.latest.connections.length, countBefore);

    host.rpc.incoming.push(
      makeReq({
        id: "job-add-key-direct",
        action: "add_connection",
        payload: {
          name: "keydirect",
          kind: "ssh",
          readOnly: false,
          host: "10.0.0.10",
          port: 22,
          username: "deploy",
          auth: "key",
          sshKey: SHORT_KEY,
          sshPassphrase: "",
        },
        needsConfirm: false,
      })
    );
    const directKey = await waitForAddFinish(host, "job-add-key-direct");
    assert.equal(directKey.input.result.ok, true);
    assert.equal(
      host.secrets.get("conn." + directKey.input.result.connection.id + ".sshKey"),
      SHORT_KEY
    );
    assert.equal(JSON.stringify(host.latest).includes("PRIVATE KEY"), false);
  } finally {
    cleanupHost(host);
  }
});

test("add_connection form save rejects a stale addJobId instead of saving normally", async () => {
  const host = start();
  try {
    await waitFor(() => host.latest);
    host.latest.request("saveConnection", {
      ...sshPayload(host, { name: "stale-form" }),
      addJobId: "job-missing",
    });
    await waitFor(() => host.latest.notice && host.latest.notice.level === "error");
    assert.match(host.latest.notice.text, /已结束|未保存/);
    assert.equal(host.latest.connections.length, 0);
    assert.equal(host.secrets.size, 0);
  } finally {
    cleanupHost(host);
  }
});

test("add_connection form test and save reuse a directly supplied SSH passphrase", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    const probeInputs = [];
    host.rpc.sshProbeHandler = (input) => {
      probeInputs.push(input);
      return { ok: true, error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
    };
    host.rpc.incoming.push(
      makeReq({
        id: "job-add-passphrase",
        action: "add_connection",
        payload: {
          name: "keypass",
          kind: "ssh",
          readOnly: false,
          approvalScope: "inherit",
          host: "10.0.0.11",
          port: 22,
          username: "deploy",
          auth: "key",
          sshPassphrase: "pp-direct",
        },
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-add-passphrase")
    );
    const item = host.latest.pendingSecrets.find((p) => p.jobId === "job-add-passphrase");
    assert.equal(item.mode, "connectionForm");
    assert.equal(JSON.stringify(host.latest).includes("pp-direct"), false);
    const formPayload = {
      name: "keypass",
      kind: "ssh",
      readOnly: false,
      approvalScope: "inherit",
      host: "10.0.0.11",
      port: "22",
      username: "deploy",
      auth: "key",
      sshKey: SHORT_KEY,
      sshPassphrase: "",
      sshPassword: "",
    };
    host.latest.request("testConnection", {
      testId: "test-pass",
      addJobId: "job-add-passphrase",
      payload: formPayload,
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-pass" &&
        host.latest.connectionTest.status === "ok"
    );
    assert.equal(probeInputs.length, 1);
    assert.equal(probeInputs[0].passphrase, "pp-direct");
    host.latest.request("saveConnection", { ...formPayload, addJobId: "job-add-passphrase" });
    const done = await waitForAddFinish(host, "job-add-passphrase");
    assert.equal(done.input.result.ok, true);
    assert.equal(
      host.secrets.get("conn." + done.input.result.connection.id + ".sshPassphrase"),
      "pp-direct"
    );
    assert.equal(JSON.stringify(host.latest).includes("pp-direct"), false);
    assert.equal(JSON.stringify(host.storeValues).includes("pp-direct"), false);
  } finally {
    cleanupHost(host);
  }
});

test("add_connection re-checks duplicate names before saving after credential collection", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-add-race",
        action: "add_connection",
        payload: addConnectionPayload({ name: "race" }),
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-add-race")
    );
    host.latest.request("saveConnection", {
      name: "race",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw-existing",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const secretCount = host.secrets.size;
    const item = host.latest.pendingSecrets.find((p) => p.jobId === "job-add-race");
    host.latest.request("provideSecret", { id: item.id, value: "pw-race" });
    const done = await waitForAddFinish(host, "job-add-race");
    assert.equal(done.input.result.ok, false);
    assert.match(done.input.result.error, /同名|已存在/);
    assert.equal(host.latest.connections.length, 1);
    assert.equal(host.secrets.size, secretCount);
  } finally {
    cleanupHost(host);
  }
});

async function saveExistingConnection(host, payload) {
  host.latest.request("saveConnection", payload);
  await waitFor(() => host.latest.connections.some((c) => c.name === payload.name));
  return host.latest.connections.find((c) => c.name === payload.name);
}

const MYSQL_CONN_PAYLOAD = {
  name: "app-db",
  kind: "mysql",
  readOnly: false,
  dbHost: "db.local",
  dbPort: "3306",
  dbName: "app",
  dbUser: "app",
  dbPassword: "pw-old",
  sshTunnel: "",
};

test("update_connection changes non-secret fields without prompting and reuses stored secrets", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    const existing = await saveExistingConnection(host, MYSQL_CONN_PAYLOAD);
    const secretKey = "conn." + existing.id + ".dbPassword";
    assert.equal(host.secrets.get(secretKey), "pw-old");
    let sawPending = false;
    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-host",
        action: "update_connection",
        connectionId: existing.id,
        payload: {
          connectionId: existing.id,
          kind: "mysql",
          dbHost: "new.db.local",
          name: "app-db-renamed",
        },
        needsConfirm: false,
        meta: { readOnly: false, permission: { sessionID: "s1" } },
      })
    );
    await waitFor(() => {
      if ((host.latest.pendingSecrets || []).length) sawPending = true;
      return host.rpc.finishCalls.some((f) => f.input.id === "job-upd-host");
    });
    const finished = await waitForAddFinish(host, "job-upd-host");
    assert.equal(sawPending, false);
    assert.equal(finished.input.result.ok, true);
    assert.equal(finished.input.result.connection.id, existing.id);
    assert.equal(finished.input.result.connection.name, "app-db-renamed");
    assert.equal(finished.input.result.target, "app@new.db.local:3306/app");
    const dbCall = host.rpc.calls.find(
      (c) => c.method === "dbRun" && c.input.sql === "SELECT 1" && c.input.host === "new.db.local"
    );
    assert.ok(dbCall);
    assert.equal(dbCall.input.password, "pw-old");
    assert.equal(host.secrets.get(secretKey), "pw-old");
    const saved = host.latest.connections.find((c) => c.id === existing.id);
    assert.equal(saved.dbHost, "new.db.local");
    assert.equal(saved.name, "app-db-renamed");
    assert.equal(host.latest.connections.length, 1);
    assert.equal(JSON.stringify(host.latest).includes("pw-old"), false);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-upd-host" && op.status === "ok")
    );
    const op = host.latest.operations.find((o) => o.id === "job-upd-host");
    assert.match(op.summary, /^更新 mysql 连接「app-db-renamed」/);
    assert.equal(op.tool, "update_connection");
    assert.equal(op.write, true);
    const audit = host.storeValues.audit.find((e) => e.id === "job-upd-host");
    assert.equal(audit.tool, "update_connection");
    assert.equal(audit.status, "ok");
    assert.equal(JSON.stringify(audit).includes("pw-old"), false);
  } finally {
    cleanupHost(host);
  }
});

test("update_connection writes a newly provided password and rejects invalid updates", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    const existing = await saveExistingConnection(host, MYSQL_CONN_PAYLOAD);
    const secretKey = "conn." + existing.id + ".dbPassword";
    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-pw",
        action: "update_connection",
        connectionId: existing.id,
        payload: { connectionId: existing.id, kind: "mysql", password: "pw-new" },
        needsConfirm: false,
      })
    );
    const finished = await waitForAddFinish(host, "job-upd-pw");
    assert.equal(finished.input.result.ok, true);
    assert.equal(host.secrets.get(secretKey), "pw-new");
    const dbCall = host.rpc.calls.find(
      (c) => c.method === "dbRun" && c.input.sql === "SELECT 1" && c.input.password === "pw-new"
    );
    assert.ok(dbCall);
    assert.equal(JSON.stringify(host.latest).includes("pw-new"), false);
    assert.equal(JSON.stringify(host.rpc.finishCalls).includes("pw-new"), false);

    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-missing",
        action: "update_connection",
        connectionId: "c-nope",
        payload: { connectionId: "c-nope", kind: "mysql" },
        needsConfirm: false,
      })
    );
    const missing = await waitForAddFinish(host, "job-upd-missing");
    assert.equal(missing.input.result.ok, false);
    assert.match(missing.input.result.error, /不存在/);

    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-kind",
        action: "update_connection",
        connectionId: existing.id,
        payload: { connectionId: existing.id, kind: "postgres", dbHost: "x.local" },
        needsConfirm: false,
      })
    );
    const kindMismatch = await waitForAddFinish(host, "job-upd-kind");
    assert.equal(kindMismatch.input.result.ok, false);
    assert.match(kindMismatch.input.result.error, /不能更改|类型/);

    await saveExistingConnection(host, { ...MYSQL_CONN_PAYLOAD, name: "other-db" });
    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-dup",
        action: "update_connection",
        connectionId: existing.id,
        payload: { connectionId: existing.id, kind: "mysql", name: "other-db" },
        needsConfirm: false,
      })
    );
    const dup = await waitForAddFinish(host, "job-upd-dup");
    assert.equal(dup.input.result.ok, false);
    assert.match(dup.input.result.error, /同名|已存在/);

    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-self",
        action: "update_connection",
        connectionId: existing.id,
        payload: { connectionId: existing.id, kind: "mysql", name: "app-db", dbHost: "self.db.local" },
        needsConfirm: false,
      })
    );
    const self = await waitForAddFinish(host, "job-upd-self");
    assert.equal(self.input.result.ok, true);
    assert.equal(host.latest.connections.find((c) => c.id === existing.id).dbHost, "self.db.local");
  } finally {
    cleanupHost(host);
  }
});

test("update_connection handles SSH auth switches, prompts and the edit form fallback", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    const probeInputs = [];
    host.rpc.sshProbeHandler = (input) => {
      probeInputs.push(input);
      return { ok: true, error: "", cancelled: false, timedOut: false, hostKeyLine: "" };
    };
    host.latest.request(
      "saveConnection",
      sshPayload(host, { name: "ssh-key-conn", auth: "key", sshKey: SHORT_KEY })
    );
    await waitFor(() => host.latest.connections.some((c) => c.name === "ssh-key-conn"));
    const keyConn = host.latest.connections.find((c) => c.name === "ssh-key-conn");

    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-ssh-pw",
        action: "update_connection",
        connectionId: keyConn.id,
        payload: { connectionId: keyConn.id, kind: "ssh", auth: "password" },
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-upd-ssh-pw")
    );
    const promptItem = host.latest.pendingSecrets.find((p) => p.jobId === "job-upd-ssh-pw");
    assert.equal(promptItem.secretKind, "sshPassword");
    assert.equal(promptItem.allowEmpty, false);
    host.latest.request("provideSecret", { id: promptItem.id, value: "typed-pw" });
    const switched = await waitForAddFinish(host, "job-upd-ssh-pw");
    assert.equal(switched.input.result.ok, true);
    const pwConn = host.latest.connections.find((c) => c.id === keyConn.id);
    assert.equal(pwConn.auth, "password");
    assert.equal(host.secrets.get("conn." + keyConn.id + ".sshPassword"), "typed-pw");
    assert.equal(host.secrets.has("conn." + keyConn.id + ".sshKey"), false);
    assert.equal(probeInputs[probeInputs.length - 1].password, "typed-pw");
    assert.equal(JSON.stringify(host.latest).includes("typed-pw"), false);

    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-ssh-key",
        action: "update_connection",
        connectionId: keyConn.id,
        payload: { connectionId: keyConn.id, kind: "ssh", auth: "key", passphrase: "pp-upd" },
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-upd-ssh-key")
    );
    const formItem = host.latest.pendingSecrets.find((p) => p.jobId === "job-upd-ssh-key");
    assert.equal(formItem.mode, "connectionForm");
    assert.equal(formItem.prefill.id, keyConn.id);
    assert.equal(formItem.prefill.auth, "key");
    assert.equal(formItem.prefill.host, "10.0.0.5");
    assert.equal(JSON.stringify(host.latest).includes("pp-upd"), false);

    const formPayload = {
      id: keyConn.id,
      name: "ssh-key-conn",
      kind: "ssh",
      readOnly: false,
      host: "10.0.0.5",
      port: "22",
      username: "deploy",
      auth: "key",
      sshKey: SHORT_KEY,
      sshPassphrase: "",
      sshPassword: "",
    };
    host.latest.request("testConnection", {
      testId: "test-upd-key",
      addJobId: "job-upd-ssh-key",
      payload: formPayload,
    });
    await waitFor(
      () =>
        host.latest.connectionTest &&
        host.latest.connectionTest.id === "test-upd-key" &&
        host.latest.connectionTest.status === "ok"
    );
    const usedProbe = probeInputs[probeInputs.length - 1];
    assert.match(usedProbe.privateKey, /BEGIN OPENSSH PRIVATE KEY/);
    assert.equal(usedProbe.passphrase, "pp-upd");

    host.latest.request("saveConnection", { ...formPayload, addJobId: "job-upd-ssh-key" });
    const formDone = await waitForAddFinish(host, "job-upd-ssh-key");
    assert.equal(formDone.input.result.ok, true);
    assert.equal(host.secrets.get("conn." + keyConn.id + ".sshKey"), SHORT_KEY);
    assert.equal(host.secrets.get("conn." + keyConn.id + ".sshPassphrase"), "pp-upd");
    assert.equal(host.secrets.has("conn." + keyConn.id + ".sshPassword"), false);
    assert.equal(JSON.stringify(host.latest).includes("pp-upd"), false);
    assert.equal(JSON.stringify(host.storeValues).includes("pp-upd"), false);
  } finally {
    cleanupHost(host);
  }
});

test("update_connection rejects auth/secret mismatches, probe failures and cancellation", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    const mysql = await saveExistingConnection(host, MYSQL_CONN_PAYLOAD);

    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-fail",
        action: "update_connection",
        connectionId: mysql.id,
        payload: { connectionId: mysql.id, kind: "mysql", dbHost: "bad.db.local" },
        needsConfirm: false,
      })
    );
    host.rpc.dbRunHandler = () => ({
      columns: [],
      rows: [],
      affectedRows: 0,
      error: "access denied for pw-old",
      cancelled: false,
      timedOut: false,
    });
    const failed = await waitForAddFinish(host, "job-upd-fail");
    assert.equal(failed.input.result.ok, false);
    assert.match(failed.input.result.error, /连接测试未通过/);
    assert.match(failed.input.result.error, /\[REDACTED\]/);
    assert.equal(host.latest.connections.find((c) => c.id === mysql.id).dbHost, "db.local");
    assert.equal(JSON.stringify(host.latest).includes("pw-old"), false);

    await saveExistingConnection(
      host,
      sshPayload(host, { name: "ssh-key-only", auth: "key", sshKey: SHORT_KEY })
    );
    const ssh = host.latest.connections.find((c) => c.name === "ssh-key-only");
    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-mismatch",
        action: "update_connection",
        connectionId: ssh.id,
        payload: { connectionId: ssh.id, kind: "ssh", password: "bad-secret" },
        needsConfirm: false,
      })
    );
    const mismatch = await waitForAddFinish(host, "job-upd-mismatch");
    assert.equal(mismatch.input.result.ok, false);
    assert.match(mismatch.input.result.error, /不匹配/);

    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-cancel",
        action: "update_connection",
        connectionId: ssh.id,
        payload: { connectionId: ssh.id, kind: "ssh", auth: "password" },
        needsConfirm: false,
      })
    );
    await waitFor(() =>
      (host.latest.pendingSecrets || []).some((p) => p.jobId === "job-upd-cancel")
    );
    const item = host.latest.pendingSecrets.find((p) => p.jobId === "job-upd-cancel");
    host.latest.request("provideSecret", { id: item.id, value: null });
    const cancelled = await waitForAddFinish(host, "job-upd-cancel");
    assert.equal(cancelled.input.result.cancelled, true);
    assert.match(cancelled.input.result.error, /取消/);
    assert.equal(host.latest.connections.find((c) => c.id === ssh.id).auth, "key");
    assert.equal(host.secrets.get("conn." + ssh.id + ".sshKey"), SHORT_KEY);
  } finally {
    cleanupHost(host);
  }
});

test("update_connection disconnects a connected runtime so later operations use the new config", async () => {
  const host = start({ driverStatusResponse: BUILTIN_DRIVER_STATUS });
  try {
    await waitFor(() => host.latest);
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    const existing = await saveExistingConnection(host, MYSQL_CONN_PAYLOAD);
    host.latest.request("connect", { id: existing.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === existing.id);
      return c && c.connected === true;
    });
    const probesBefore = host.rpc.calls.filter((c) => c.method === "dbRun").length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-upd-live",
        action: "update_connection",
        connectionId: existing.id,
        payload: { connectionId: existing.id, kind: "mysql", password: "pw-new" },
        needsConfirm: false,
      })
    );
    const updated = await waitForAddFinish(host, "job-upd-live");
    assert.equal(updated.input.result.ok, true);
    assert.equal(host.secrets.get("conn." + existing.id + ".dbPassword"), "pw-new");
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === existing.id);
      return c && c.connected === false && c.status === "disconnected";
    });

    host.rpc.incoming.push(
      makeReq({
        id: "job-q-after-update",
        action: "db_query",
        connectionId: existing.id,
        payload: { sql: "SELECT 1", maxRows: 200, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    const query = await waitForAddFinish(host, "job-q-after-update");
    assert.equal(query.input.result.exitCode, 0);
    const dbCalls = host.rpc.calls.filter((c) => c.method === "dbRun").slice(probesBefore);
    assert.equal(dbCalls[dbCalls.length - 1].input.password, "pw-new");
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === existing.id);
      return c && c.connected === true;
    });
  } finally {
    cleanupHost(host);
  }
});

function vaultMysqlPayload(extra = {}) {
  return {
    name: "app-db",
    kind: "mysql",
    readOnly: false,
    dbHost: "db.local",
    dbPort: "3306",
    dbName: "app",
    dbUser: "app",
    dbPassword: "db-pass",
    sshTunnel: "",
    ...extra,
  };
}

async function saveVaultConnection(host, payload) {
  const before = host.latest.connections.length;
  host.latest.request("saveConnection", payload);
  await waitFor(() => host.latest.connections.length === before + 1);
  return host.latest.connections[host.latest.connections.length - 1];
}

function vaultSealHandler() {
  return async (input) => ({
    ok: true,
    envelope: await sealVaultPayload(input.payload, input.passphrase),
  });
}

function vaultSealCalls(host) {
  return host.rpc.calls.filter((call) => call.method === "vaultSeal");
}

test("vaultExport encrypts selected connections with credentials into Downloads", async () => {
  const host = start();
  try {
    host.rpc.vaultSealHandler = vaultSealHandler();
    await saveVaultConnection(host, sshPayload(host, { name: "prod", sshPassphrase: "old-pass" }));
    await saveVaultConnection(host, vaultMysqlPayload({ name: "app-db", dbPassword: "db-pass" }));
    const s3 = await saveVaultConnection(
      host,
      s3Payload({ name: "objects", s3SecretAccessKey: "s3-secret", s3SessionToken: "s3-session" })
    );
    await saveVaultConnection(host, redisPayload({ name: "cache", dbPassword: "" }));

    host.latest.request("vaultExport", {
      selectedIds: [s3.id],
      passphrase: "backup-pass-1",
    });
    await waitFor(() => host.downloadsWrites.length === 1);
    const write = host.downloadsWrites[0];
    assert.match(write.name, /^remote-ops-accounts-\d{8}-\d{6}\.json$/);
    assert.equal(write.content.includes("s3-secret"), false);
    assert.equal(write.content.includes("s3-session"), false);
    assert.equal(write.content.includes("backup-pass-1"), false);
    const envelope = JSON.parse(write.content);
    assert.equal(envelope.format, "remote-ops.accounts.encrypted");
    const plaintext = await openVaultText(write.content, "backup-pass-1");
    const payload = JSON.parse(plaintext);
    assert.equal(payload.format, "remote-ops.accounts");
    assert.equal(payload.version, 1);
    assert.equal(Number.isNaN(Date.parse(payload.exportedAt)), false);
    assert.equal(payload.connections.length, 1);
    assert.equal(payload.connections[0].id, s3.id);
    assert.equal("sshKeyChunks" in payload.connections[0], false);
    assert.deepEqual(payload.connections[0].secrets, {
      s3SecretAccessKey: "s3-secret",
      s3SessionToken: "s3-session",
    });

    await waitFor(() =>
      host.toasts.some((toast) => toast.kind === "success" && toast.description.includes("/downloads/"))
    );
    const success = host.toasts.find((toast) => toast.kind === "success");
    assert.ok(success.description.includes("1"));
    assert.ok(success.description.includes("/downloads/" + write.name));
    assert.equal(host.latest.vaultBusy, false);
    const snapshotText = JSON.stringify(host.latest);
    for (const secret of ["old-pass", "db-pass", "s3-secret", "s3-session", "backup-pass-1"]) {
      assert.equal(snapshotText.includes(secret), false);
    }
    assert.deepEqual(host.storeValues.audit, []);
    const sealCalls = vaultSealCalls(host);
    assert.equal(sealCalls.length, 1);
    assert.equal(sealCalls[0].input.passphrase, "backup-pass-1");
    assert.equal(JSON.parse(sealCalls[0].input.payload).connections[0].id, s3.id);
  } finally {
    cleanupHost(host);
  }
});

test("vaultExport auto-includes SSH tunnel dependencies and ignores unselected or blocked connections", async () => {
  const host = start();
  try {
    host.rpc.vaultSealHandler = vaultSealHandler();
    const bastion = await saveVaultConnection(host, sshPayload(host, { name: "bastion" }));
    const appDb = await saveVaultConnection(
      host,
      vaultMysqlPayload({ name: "app-db", sshTunnel: bastion.id })
    );
    const broken = await saveVaultConnection(host, vaultMysqlPayload({ name: "broken" }));
    host.secrets.delete("conn." + broken.id + ".dbPassword");
    const list = host.stores.connections.Get();
    host.stores.connections.Set(
      list.concat([
        {
          id: "c-dangling",
          name: "dangling",
          kind: "mysql",
          sshTunnel: "missing-ssh",
          dbHost: "10.0.0.9",
          dbPort: 3306,
          dbName: "app",
          dbUser: "app",
          dbPassword: "",
          tags: [],
          approvalScope: "inherit",
          readOnly: false,
        },
      ])
    );

    host.latest.request("vaultExport", {
      selectedIds: [appDb.id, "missing-id", "c-dangling"],
      passphrase: "partial-pass",
    });
    await waitFor(() => host.downloadsWrites.length === 1);
    const firstPayload = JSON.parse(
      await openVaultText(host.downloadsWrites[0].content, "partial-pass")
    );
    assert.deepEqual(
      firstPayload.connections.map((entry) => entry.id),
      [bastion.id, appDb.id]
    );
    assert.equal(
      firstPayload.connections.find((entry) => entry.id === appDb.id).sshTunnel,
      bastion.id
    );
    assert.equal(host.toasts.find((toast) => toast.kind === "success").description.includes("2"), true);
    await waitFor(() => host.latest.vaultBusy === false);

    host.downloadsWrites.length = 0;
    host.latest.request("vaultExport", {
      selectedIds: [bastion.id],
      passphrase: "partial-pass",
    });
    await waitFor(() => host.downloadsWrites.length === 1);
    const secondPayload = JSON.parse(
      await openVaultText(host.downloadsWrites[0].content, "partial-pass")
    );
    assert.deepEqual(secondPayload.connections.map((entry) => entry.id), [bastion.id]);
    assert.equal(host.toasts.filter((toast) => toast.kind === "success").length, 2);
  } finally {
    cleanupHost(host);
  }
});

test("vaultExport aborts without writing when any selected connection lacks keychain credentials", async () => {
  const host = start();
  try {
    host.rpc.vaultSealHandler = vaultSealHandler();
    const ssh = await saveVaultConnection(host, sshPayload(host, { name: "prod" }));
    const broken = await saveVaultConnection(host, vaultMysqlPayload({ name: "broken" }));
    host.secrets.delete("conn." + broken.id + ".dbPassword");

    host.latest.request("vaultExport", {
      selectedIds: [ssh.id, broken.id],
      passphrase: "backup-pass-1",
    });
    await waitFor(() => host.toasts.some((toast) => toast.kind === "error"));
    const errorToast = host.toasts.find((toast) => toast.kind === "error");
    assert.ok(errorToast.description.includes("broken"));
    assert.ok(errorToast.description.includes(catalogs.zh["errors.keychainDbPassword"]));
    assert.equal(host.downloadsWrites.length, 0);
    assert.equal(vaultSealCalls(host).length, 0);
    await waitFor(() => host.latest.vaultBusy === false);
    assert.equal(host.latest.vaultBusy, false);
  } finally {
    cleanupHost(host);
  }
});

test("vaultExport maps input, same-machine, keychain, workspace and RPC errors", async () => {
  const host = start();
  try {
    host.rpc.vaultSealHandler = vaultSealHandler();
    const ssh = await saveVaultConnection(host, sshPayload(host, { name: "prod" }));
    const expectErrorToast = async (pattern) => {
      await waitFor(() =>
        host.toasts.some((toast) => toast.kind === "error" && pattern.test(toast.description))
      );
      return host.toasts.find((toast) => toast.kind === "error" && pattern.test(toast.description));
    };

    host.latest.request("vaultExport", { selectedIds: [], passphrase: "short" });
    await expectErrorToast(/口令至少需要 8/);
    assert.equal(vaultSealCalls(host).length, 0);

    host.latest.request("vaultExport", {
      selectedIds: [ssh.id],
      passphrase: "x".repeat(1025),
    });
    await expectErrorToast(/口令不能超过 1024/);
    assert.equal(vaultSealCalls(host).length, 0);

    host.serverEndpoint = { sameMachine: false };
    host.latest.request("vaultExport", {
      selectedIds: [ssh.id],
      passphrase: "backup-pass-1",
    });
    await expectErrorToast(/需要本机 OpenCode server/);
    assert.equal(vaultSealCalls(host).length, 0);
    host.serverEndpoint = { sameMachine: true };

    host.secretsAvailable = false;
    host.latest.request("vaultExport", {
      selectedIds: [ssh.id],
      passphrase: "backup-pass-1",
    });
    const secretToast = await expectErrorToast(
      new RegExp(catalogs.zh["errors.secretsUnavailable"].replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    );
    assert.equal(secretToast.description, catalogs.zh["errors.secretsUnavailable"]);
    assert.equal(vaultSealCalls(host).length, 0);
    host.secretsAvailable = true;

    host.latest.request("vaultExport", { selectedIds: [], passphrase: "backup-pass-1" });
    await expectErrorToast(/没有可导出的连接/);
    assert.equal(vaultSealCalls(host).length, 0);

    const originalSaveDownload = host.workspace.SaveDownloadAsync;
    host.workspace.SaveDownloadAsync = undefined;
    host.latest.request("vaultExport", {
      selectedIds: [ssh.id],
      passphrase: "backup-pass-1",
    });
    await expectErrorToast(/不支持保存导出文件/);
    assert.equal(vaultSealCalls(host).length, 0);
    host.workspace.SaveDownloadAsync = originalSaveDownload;

    host.rpc.vaultSealHandler = async () => ({ ok: false, code: "TOO_LARGE" });
    host.latest.request("vaultExport", {
      selectedIds: [ssh.id],
      passphrase: "backup-pass-1",
    });
    await expectErrorToast(/导出内容过大/);
    assert.equal(host.downloadsWrites.length, 0);
    await waitFor(() => host.latest.vaultBusy === false);

    host.rpc.vaultSealHandler = vaultSealHandler();
    host.saveDownloadHandler = () => ({ error: "disk full" });
    host.latest.request("vaultExport", {
      selectedIds: [ssh.id],
      passphrase: "backup-pass-1",
    });
    await expectErrorToast(/disk full/);
    assert.equal(host.downloadsWrites.length, 1);
    await waitFor(() => host.latest.vaultBusy === false);
    host.saveDownloadHandler = null;

    const list = host.stores.connections.Get();
    host.stores.connections.Set(
      list.concat([
        {
          id: "c-huge",
          name: "huge",
          kind: "ssh",
          host: "10.0.0.5",
          port: 22,
          username: "deploy",
          auth: "key",
          sshKeyChunks: 33,
          tags: [],
          approvalScope: "inherit",
          readOnly: false,
        },
      ])
    );
    host.secrets.set("conn.c-huge.sshKey", "A".repeat(2000));
    for (let i = 1; i < 33; i++) {
      host.secrets.set("conn.c-huge.sshKey." + i, "A".repeat(2000));
    }
    host.latest.request("vaultExport", {
      selectedIds: ["c-huge"],
      passphrase: "backup-pass-1",
    });
    await expectErrorToast(/huge/);
    const lastError = host.toasts.filter((toast) => toast.kind === "error").pop();
    assert.ok(lastError.description.includes("65536"));
    assert.equal(host.downloadsWrites.length, 1);
  } finally {
    cleanupHost(host);
  }
});

test("vaultExport rejects overlapping requests while busy", async () => {
  const host = start();
  try {
    const ssh = await saveVaultConnection(host, sshPayload(host, { name: "prod" }));
    let resolveSeal;
    let sealCalls = 0;
    host.rpc.vaultSealHandler = (input) => {
      sealCalls += 1;
      return new Promise((resolve) => {
        resolveSeal = resolve;
      });
    };
    host.latest.request("vaultExport", {
      selectedIds: [ssh.id],
      passphrase: "backup-pass-1",
    });
    await waitFor(() => host.latest.vaultBusy === true);
    await waitFor(() => sealCalls === 1);
    const mark = host.toasts.length;
    host.latest.request("vaultExport", {
      selectedIds: [ssh.id],
      passphrase: "backup-pass-1",
    });
    await waitFor(() =>
      host.toasts.slice(mark).some((toast) => toast.kind === "error" && /已有账号导入导出任务正在进行/.test(toast.description))
    );
    assert.equal(sealCalls, 1);
    resolveSeal({ ok: true, envelope: "enc" });
    await waitFor(() => host.latest.vaultBusy === false);
    await waitFor(() => host.toasts.some((toast) => toast.kind === "success"));
  } finally {
    cleanupHost(host);
  }
});

function vaultSshEntry(id, name, extra = {}) {
  return {
    id,
    name,
    kind: "ssh",
    host: "10.0.0.5",
    port: 22,
    username: "deploy",
    auth: "key",
    tags: [],
    approvalScope: "inherit",
    readOnly: false,
    secrets: { sshKey: SHORT_KEY },
    ...extra,
  };
}

function vaultMysqlEntry(id, name, extra = {}) {
  return {
    id,
    name,
    kind: "mysql",
    dbHost: "db.local",
    dbPort: 3306,
    dbName: "app",
    dbUser: "app",
    sshTunnel: "",
    tags: [],
    approvalScope: "inherit",
    readOnly: false,
    secrets: { dbPassword: "pw" },
    ...extra,
  };
}

function vaultRedisEntry(id, name, extra = {}) {
  return {
    ...vaultMysqlEntry(id, name, extra),
    kind: "redis",
    dbHost: "redis.local",
    dbPort: 6379,
    dbName: "0",
    dbUser: "",
    secrets: { dbPassword: "" },
    ...extra,
  };
}

function vaultS3Entry(id, name, extra = {}) {
  return {
    id,
    name,
    kind: "s3",
    s3Endpoint: "",
    s3Region: "us-east-1",
    s3Bucket: "bucket",
    s3AccessKeyId: "AKIA123",
    s3VirtualHostedStyle: false,
    tags: [],
    approvalScope: "inherit",
    readOnly: false,
    secrets: { s3SecretAccessKey: "s3-secret" },
    ...extra,
  };
}

function vaultPayload(connections, exportedAt = "2026-12-27T00:00:00.000Z") {
  return { format: "remote-ops.accounts", version: 1, exportedAt, connections };
}

function vaultOpenHandlerFor(files) {
  return async (input) => {
    try {
      return { ok: true, payload: await openVaultText(files.get(input.path), input.passphrase) };
    } catch (e) {
      return { ok: false, code: e && e.code ? e.code : "BAD_FORMAT" };
    }
  };
}

async function decryptVaultForTest(host, payload, options = {}) {
  const passphrase = options.passphrase || "import-pass-1";
  const windowId = options.windowId || "w1";
  const path = options.path || "/tmp/accounts.json";
  const files = options.files || new Map();
  files.set(path, await sealVaultPayload(JSON.stringify(payload), passphrase));
  host.rpc.vaultOpenHandler = vaultOpenHandlerFor(files);
  host.latest.request("vaultImportDecrypt", { path, passphrase, windowId });
  await waitFor(() => Boolean(host.latest.vaultImport) && host.latest.vaultBusy === false);
  return host.latest.vaultImport;
}

test("vaultImport decrypts to a safe preview and applies overwrite with full credential replacement", async () => {
  const host = start();
  try {
    host.rpc.sshProbeHandler = async () => ({
      ok: true,
      error: "",
      cancelled: false,
      timedOut: false,
      hostKeyLine: "",
    });
    const bastion = await saveVaultConnection(
      host,
      sshPayload(host, { name: "bastion", sshPassphrase: "old-pass" })
    );
    const bucket = await saveVaultConnection(
      host,
      s3Payload({ name: "bucket", s3SecretAccessKey: "old-s3", s3SessionToken: "old-session" })
    );
    const cache = await saveVaultConnection(
      host,
      redisPayload({ name: "cache", dbPassword: "old-redis" })
    );
    const keep = await saveVaultConnection(host, sshPayload(host, { name: "keep" }));

    host.latest.request("connect", { id: bastion.id });
    await waitFor(() => {
      const current = host.latest.connections.find((c) => c.id === bastion.id);
      return current && current.status === "connected";
    });
    const originalOrder = host.latest.connections.map((c) => c.id);

    const payload = vaultPayload([
      vaultSshEntry(bastion.id, "bastion", {
        host: "10.0.0.9",
        secrets: { sshKey: SHORT_KEY },
      }),
      vaultS3Entry(bucket.id, "bucket", {
        s3Endpoint: "https://s3.new.example.com",
        secrets: { s3SecretAccessKey: "new-s3" },
      }),
      vaultRedisEntry(cache.id, "cache", { dbName: "2", secrets: {} }),
      vaultSshEntry("exp-new-ssh", "new-bastion"),
      vaultMysqlEntry("exp-new-db", "new-db", {
        sshTunnel: "exp-new-ssh",
        secrets: { dbPassword: "new-db-pass" },
      }),
      vaultRedisEntry("exp-new-cache", "new-cache", {
        sshTunnel: bastion.id,
        secrets: { dbPassword: "new-cache-pass" },
      }),
    ]);
    const preview = await decryptVaultForTest(host, payload, {
      windowId: "w1",
      path: "/tmp/accounts.json",
    });
    assert.equal(preview.windowId, "w1");
    assert.deepEqual(preview.counts, { total: 6, addable: 3, conflict: 3, invalid: 0 });
    assert.equal(preview.entries.length, 6);
    for (const entry of preview.entries) {
      assert.ok(
        Object.keys(entry).every((key) =>
          ["index", "name", "kind", "target", "hasSecrets", "conflict", "existingName", "invalidReason"].includes(key)
        )
      );
    }
    assert.equal(host.latest.vaultBusy, false);
    assert.equal("vaultImportCandidate" in host.latest, false);
    const previewSnapshot = JSON.stringify(host.latest);
    for (const secret of [
      "old-pass",
      "old-s3",
      "old-session",
      "old-redis",
      "new-s3",
      "new-db-pass",
      "new-cache-pass",
      "import-pass-1",
      "/tmp/accounts.json",
    ]) {
      assert.equal(previewSnapshot.includes(secret), false, secret);
    }

    host.latest.request("vaultImportApply", {
      id: preview.id,
      policy: "overwrite",
      windowId: "w1",
    });
    const summary = "新增 3，覆盖 3，跳过 0，失败 0";
    await waitFor(
      () =>
        host.latest.vaultImport === null &&
        host.latest.vaultBusy === false &&
        host.toasts.some((toast) => toast.kind === "success" && toast.description === summary)
    );
    assert.equal(host.latest.notice, null);
    assert.equal(host.storeValues.audit.length, 0);

    const after = host.stores.connections.Get();
    assert.equal(after.length, 7);
    assert.deepEqual(after.slice(0, 4).map((c) => c.id), originalOrder);
    const byName = new Map(after.map((c) => [c.name, c]));
    const newBastion = byName.get("new-bastion");
    const newDb = byName.get("new-db");
    const newCache = byName.get("new-cache");
    assert.ok(newBastion && newDb && newCache);
    assert.equal(new Set([...originalOrder, newBastion.id, newDb.id, newCache.id]).size, 7);
    for (const id of [newBastion.id, newDb.id, newCache.id]) assert.match(id, /^c-/);
    assert.equal(byName.get("bastion").id, bastion.id);
    assert.equal(byName.get("bastion").host, "10.0.0.9");
    assert.equal(
      host.latest.connections.find((c) => c.id === bastion.id).status,
      "disconnected"
    );
    assert.equal(byName.get("bucket").s3Endpoint, "https://s3.new.example.com");
    assert.equal(byName.get("cache").dbName, "2");
    assert.equal(newDb.sshTunnel, newBastion.id);
    assert.equal(newCache.sshTunnel, bastion.id);

    assert.equal(host.secrets.has("conn." + bastion.id + ".sshPassphrase"), false);
    assert.equal(host.secrets.get("conn." + bastion.id + ".sshKey"), SHORT_KEY);
    assert.equal(host.secrets.get("conn." + bucket.id + ".s3SecretAccessKey"), "new-s3");
    assert.equal(host.secrets.has("conn." + bucket.id + ".s3SessionToken"), false);
    assert.equal(host.secrets.has("conn." + cache.id + ".dbPassword"), false);
    assert.equal(host.secrets.get("conn." + newBastion.id + ".sshKey"), SHORT_KEY);
    assert.equal(host.secrets.get("conn." + newDb.id + ".dbPassword"), "new-db-pass");
    assert.equal(host.secrets.get("conn." + newCache.id + ".dbPassword"), "new-cache-pass");
    assert.equal(keep.id, byName.get("keep").id);
    assert.equal(host.stores.approvals, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(host.latest, "rememberedApprovals"), false);
  } finally {
    cleanupHost(host);
  }
});

test("vaultImport apply skip imports only new entries and reports invalid failures", async () => {
  const host = start();
  try {
    const existing = await saveVaultConnection(
      host,
      vaultMysqlPayload({ name: "app-db", dbPassword: "local-pass" })
    );
    const payload = vaultPayload([
      vaultMysqlEntry("exp-app-db", "app-db", {
        dbHost: "new.db.local",
        dbName: "newapp",
        secrets: { dbPassword: "remote-new-pass" },
      }),
      vaultSshEntry("exp-edge", "edge"),
      vaultMysqlEntry("exp-edge-db", "edge-db", {
        sshTunnel: "exp-edge",
        secrets: { dbPassword: "edge-pass" },
      }),
      vaultS3Entry("exp-s3-bad", "bad-bucket", { secrets: {} }),
    ]);
    const preview = await decryptVaultForTest(host, payload, { windowId: "w2" });
    assert.deepEqual(preview.counts, { total: 4, addable: 2, conflict: 1, invalid: 1 });

    host.latest.request("vaultImportApply", {
      id: preview.id,
      policy: "skip",
      windowId: "w2",
    });
    const summary = "新增 2，覆盖 0，跳过 1，失败 1";
    await waitFor(
      () =>
        host.latest.vaultImport === null &&
        host.latest.vaultBusy === false &&
        host.toasts.some((toast) => toast.kind === "error" && toast.description === summary)
    );
    const after = host.stores.connections.Get();
    assert.equal(after.length, 3);
    const byName = new Map(after.map((c) => [c.name, c]));
    assert.equal(byName.get("app-db").id, existing.id);
    assert.equal(byName.get("app-db").dbHost, "db.local");
    assert.equal(byName.get("app-db").dbName, "app");
    assert.equal(host.secrets.get("conn." + existing.id + ".dbPassword"), "local-pass");
    const edge = byName.get("edge");
    const edgeDb = byName.get("edge-db");
    assert.ok(edge && edgeDb);
    assert.equal(edgeDb.sshTunnel, edge.id);
    assert.equal(host.secrets.get("conn." + edge.id + ".sshKey"), SHORT_KEY);
    assert.equal(host.secrets.get("conn." + edgeDb.id + ".dbPassword"), "edge-pass");
    assert.equal(after.some((c) => c.name === "bad-bucket"), false);
    assert.equal(
      [...host.secrets.values()].includes("remote-new-pass"),
      false
    );

    assert.ok(host.latest.notice);
    assert.equal(host.latest.notice.level, "error");
    assert.ok(host.latest.notice.text.includes("bad-bucket"));
    assert.ok(host.latest.notice.text.includes(catalogs.zh["validation.secret.required"]));
    const noticeText = JSON.stringify(host.latest.notice);
    for (const secret of ["remote-new-pass", "edge-pass", "import-pass-1", "/tmp/accounts.json"]) {
      assert.equal(noticeText.includes(secret), false, secret);
    }
  } finally {
    cleanupHost(host);
  }
});

test("vaultImport fails dependent entries when the tunnel target fails to persist", async () => {
  const host = start();
  try {
    const payload = vaultPayload([
      vaultSshEntry("exp-target", "target"),
      vaultMysqlEntry("exp-dep", "dep", {
        sshTunnel: "exp-target",
        secrets: { dbPassword: "dep-pass" },
      }),
    ]);
    const preview = await decryptVaultForTest(host, payload, { windowId: "w1" });
    host.secretsSetFail = true;
    const secretMark = host.secretCalls.length;
    host.latest.request("vaultImportApply", {
      id: preview.id,
      policy: "skip",
      windowId: "w1",
    });
    const summary = "新增 0，覆盖 0，跳过 0，失败 2";
    await waitFor(
      () =>
        host.latest.vaultImport === null &&
        host.latest.vaultBusy === false &&
        host.toasts.some((toast) => toast.kind === "error" && toast.description === summary)
    );
    assert.equal(host.stores.connections.Get().length, 0);
    assert.ok(host.latest.notice);
    assert.ok(host.latest.notice.text.includes("target"));
    assert.ok(host.latest.notice.text.includes("dep"));
    assert.ok(host.latest.notice.text.includes(catalogs.zh["vault.tunnelTargetFailed"]));
    const setCalls = host.secretCalls.slice(secretMark).filter((call) => call[0] === "set");
    assert.equal(setCalls.some((call) => String(call[1]).endsWith(".dbPassword")), false);
    host.secretsSetFail = false;
  } finally {
    cleanupHost(host);
  }
});

test("vaultImport overwrite replaces SSH password auth and switches SSH auth modes", async () => {
  const host = start();
  try {
    const pwSsh = await saveVaultConnection(
      host,
      sshPayload(host, {
        name: "pw-ssh",
        auth: "password",
        sshKey: "",
        sshPassphrase: "",
        sshPassword: "old-ssh-pass",
      })
    );
    const keySsh = await saveVaultConnection(
      host,
      sshPayload(host, { name: "key-ssh", sshPassphrase: "old-key-pass" })
    );
    const toKey = await saveVaultConnection(
      host,
      sshPayload(host, {
        name: "to-key",
        auth: "password",
        sshKey: "",
        sshPassphrase: "",
        sshPassword: "old-to-key",
      })
    );
    assert.equal(host.secrets.get("conn." + pwSsh.id + ".sshPassword"), "old-ssh-pass");
    assert.equal(host.secrets.get("conn." + keySsh.id + ".sshKey"), SHORT_KEY);
    assert.equal(host.secrets.get("conn." + keySsh.id + ".sshPassphrase"), "old-key-pass");
    assert.equal(host.secrets.get("conn." + toKey.id + ".sshPassword"), "old-to-key");

    const preview = await decryptVaultForTest(
      host,
      vaultPayload([
        vaultSshEntry(pwSsh.id, "pw-ssh", {
          host: "10.0.0.7",
          auth: "password",
          secrets: { sshPassword: "new-ssh-pass" },
        }),
        vaultSshEntry(keySsh.id, "key-ssh", {
          auth: "password",
          secrets: { sshPassword: "converted-pass" },
        }),
        vaultSshEntry(toKey.id, "to-key", { secrets: { sshKey: SHORT_KEY } }),
      ]),
      { windowId: "w1" }
    );
    assert.deepEqual(preview.counts, { total: 3, addable: 0, conflict: 3, invalid: 0 });
    host.latest.request("vaultImportApply", {
      id: preview.id,
      policy: "overwrite",
      windowId: "w1",
    });
    const summary = "新增 0，覆盖 3，跳过 0，失败 0";
    await waitFor(
      () =>
        host.latest.vaultImport === null &&
        host.latest.vaultBusy === false &&
        host.toasts.some((toast) => toast.kind === "success" && toast.description === summary)
    );
    const after = host.stores.connections.Get();
    assert.equal(after.length, 3);
    const byName = new Map(after.map((c) => [c.name, c]));
    assert.equal(byName.get("pw-ssh").id, pwSsh.id);
    assert.equal(byName.get("pw-ssh").host, "10.0.0.7");
    assert.equal(byName.get("pw-ssh").auth, "password");
    assert.equal(host.secrets.get("conn." + pwSsh.id + ".sshPassword"), "new-ssh-pass");
    assert.equal(host.secrets.has("conn." + pwSsh.id + ".sshKey"), false);
    assert.equal(host.secrets.has("conn." + pwSsh.id + ".sshPassphrase"), false);
    assert.equal(byName.get("key-ssh").id, keySsh.id);
    assert.equal(byName.get("key-ssh").auth, "password");
    assert.equal(host.secrets.get("conn." + keySsh.id + ".sshPassword"), "converted-pass");
    assert.equal(host.secrets.has("conn." + keySsh.id + ".sshKey"), false);
    assert.equal(host.secrets.has("conn." + keySsh.id + ".sshPassphrase"), false);
    assert.equal(byName.get("to-key").id, toKey.id);
    assert.equal(byName.get("to-key").auth, "key");
    assert.equal(host.secrets.get("conn." + toKey.id + ".sshKey"), SHORT_KEY);
    assert.equal(host.secrets.has("conn." + toKey.id + ".sshPassword"), false);
    assert.equal(host.latest.notice, null);
  } finally {
    cleanupHost(host);
  }
});

test("vaultImport overwrite failure rolls back metadata and credentials", async () => {
  const host = start();
  try {
    const bucket = await saveVaultConnection(
      host,
      s3Payload({ name: "bucket", s3SecretAccessKey: "old-s3", s3SessionToken: "old-session" })
    );
    const preview = await decryptVaultForTest(
      host,
      vaultPayload([
        vaultS3Entry(bucket.id, "bucket", {
          s3Endpoint: "https://s3.new.example.com",
          secrets: { s3SecretAccessKey: "new-s3", s3SessionToken: "new-session" },
        }),
      ]),
      { windowId: "w1" }
    );
    host.secretsShouldFail = (key) => key === "conn." + bucket.id + ".s3SessionToken";
    host.latest.request("vaultImportApply", {
      id: preview.id,
      policy: "overwrite",
      windowId: "w1",
    });
    const summary = "新增 0，覆盖 0，跳过 0，失败 1";
    await waitFor(
      () =>
        host.latest.vaultImport === null &&
        host.latest.vaultBusy === false &&
        host.toasts.some((toast) => toast.kind === "error" && toast.description === summary)
    );
    const after = host.stores.connections.Get();
    assert.equal(after.length, 1);
    assert.equal(after[0].id, bucket.id);
    assert.equal(after[0].s3Endpoint, "");
    assert.equal(host.secrets.get("conn." + bucket.id + ".s3SecretAccessKey"), "old-s3");
    assert.equal(host.secrets.get("conn." + bucket.id + ".s3SessionToken"), "old-session");
    assert.equal(host.stores.approvals, undefined);
    assert.ok(host.latest.notice);
    assert.ok(host.latest.notice.text.includes("bucket"));
    assert.equal(JSON.stringify(host.latest.notice).includes("new-s3"), false);
    assert.equal(JSON.stringify(host.latest.notice).includes("new-session"), false);
    host.secretsShouldFail = null;
  } finally {
    cleanupHost(host);
  }
});

test("vaultImport errors, stale requests, cancel, busy and apply-time cancel guards", async () => {
  const host = start();
  try {
    const base = await saveVaultConnection(host, sshPayload(host, { name: "base" }));
    const waitNewError = async (mark, pattern) => {
      await waitFor(() =>
        host.toasts
          .slice(mark)
          .some((toast) => toast.kind === "error" && pattern.test(toast.description))
      );
      return host.toasts
        .slice(mark)
        .find((toast) => toast.kind === "error" && pattern.test(toast.description));
    };
    const vaultOpenCount = () => host.rpc.calls.filter((call) => call.method === "vaultOpen").length;
    const vaultSealCount = () => host.rpc.calls.filter((call) => call.method === "vaultSeal").length;

    const files = new Map();
    files.set(
      "/tmp/accounts-wrong.json",
      await sealVaultPayload(JSON.stringify(vaultPayload([vaultSshEntry("exp-w", "edge")])), "correct-pass-1")
    );
    host.rpc.vaultOpenHandler = vaultOpenHandlerFor(files);
    let mark = host.toasts.length;
    host.latest.request("vaultImportDecrypt", {
      path: "/tmp/accounts-wrong.json",
      passphrase: "wrong-pass-1",
      windowId: "w1",
    });
    await waitNewError(mark, /口令错误或文件损坏/);
    assert.equal(host.latest.vaultImport, null);
    assert.equal(host.latest.vaultBusy, false);
    assert.equal(JSON.stringify(host.latest).includes("/tmp/accounts-wrong.json"), false);

    host.rpc.vaultOpenHandler = async () => ({ ok: true, payload: "not json" });
    mark = host.toasts.length;
    host.latest.request("vaultImportDecrypt", {
      path: "/tmp/not-json.json",
      passphrase: "import-pass-1",
      windowId: "w1",
    });
    await waitNewError(mark, /导出文件内容无效/);

    host.rpc.vaultOpenHandler = async () => ({
      ok: true,
      payload: JSON.stringify({ format: "x", version: 1, connections: [] }),
    });
    mark = host.toasts.length;
    host.latest.request("vaultImportDecrypt", {
      path: "/tmp/bad-shape.json",
      passphrase: "import-pass-1",
      windowId: "w1",
    });
    await waitNewError(mark, /导出文件内容无效/);
    assert.equal(host.latest.vaultImport, null);
    assert.equal(host.latest.vaultBusy, false);

    host.serverEndpoint = { sameMachine: false };
    const openBeforeSameMachine = vaultOpenCount();
    mark = host.toasts.length;
    host.latest.request("vaultImportDecrypt", {
      path: "/tmp/accounts.json",
      passphrase: "import-pass-1",
      windowId: "w1",
    });
    await waitNewError(mark, /需要本机 OpenCode server/);
    assert.equal(vaultOpenCount(), openBeforeSameMachine);
    host.serverEndpoint = { sameMachine: true };

    const openBeforeShort = vaultOpenCount();
    mark = host.toasts.length;
    host.latest.request("vaultImportDecrypt", {
      path: "/tmp/accounts.json",
      passphrase: "short",
      windowId: "w1",
    });
    const shortToast = await waitNewError(mark, new RegExp("口令错误或文件损坏"));
    assert.equal(shortToast.description, catalogs.zh["errors.vaultBadPassphrase"]);
    assert.equal(vaultOpenCount(), openBeforeShort);

    for (const [code, description] of [
      ["BAD_FORMAT", catalogs.zh["errors.vaultBadFormat"]],
      ["BAD_PASSPHRASE", catalogs.zh["errors.vaultBadPassphrase"]],
      ["FILE_TOO_LARGE", catalogs.zh["errors.vaultFileTooLarge"]],
      ["READ_FAILED", catalogs.zh["errors.vaultReadFailed"]],
      ["TOO_LARGE", catalogs.zh["errors.vaultTooLarge"]],
      ["INTERNAL", catalogs.zh["errors.vaultFailed"]],
    ]) {
      host.rpc.vaultOpenHandler = async () => ({ ok: false, code });
      mark = host.toasts.length;
      host.latest.request("vaultImportDecrypt", {
        path: "/tmp/code-" + code + ".json",
        passphrase: "import-pass-1",
        windowId: "w1",
      });
      await waitFor(() => host.toasts.length > mark);
      const toast = host.toasts[host.toasts.length - 1];
      assert.equal(toast.kind, "error");
      assert.equal(toast.description, description);
      assert.equal(host.latest.vaultImport, null);
      assert.equal(host.latest.vaultBusy, false);
    }

    const cancelFiles = new Map();
    const previewA = await decryptVaultForTest(
      host,
      vaultPayload([vaultSshEntry("exp-a", "edge-a")]),
      { files: cancelFiles, path: "/tmp/a.json", windowId: "w1" }
    );
    host.latest.request("vaultImportCancel", { id: "bad", windowId: "w1" });
    host.latest.request("vaultImportCancel", { id: previewA.id, windowId: "w2" });
    host.latest.request("vaultImportApply", { id: "bad", policy: "skip", windowId: "w1" });
    host.latest.request("vaultImportApply", { id: previewA.id, policy: "skip", windowId: "w2" });
    assert.equal(host.latest.vaultImport.id, previewA.id);
    assert.equal(host.stores.connections.Get().length, 1);
    host.latest.request("vaultImportCancel", { id: previewA.id, windowId: "w1" });
    assert.equal(host.latest.vaultImport, null);
    assert.equal(host.latest.vaultBusy, false);
    const toastMarkAfterCancel = host.toasts.length;
    host.latest.request("vaultImportApply", {
      id: previewA.id,
      policy: "skip",
      windowId: "w1",
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(host.stores.connections.Get().length, 1);
    assert.equal(host.toasts.length, toastMarkAfterCancel);
    assert.equal("vaultImportCandidate" in host.latest, false);

    const previewB1 = await decryptVaultForTest(
      host,
      vaultPayload([vaultSshEntry("exp-b1", "edge-b1")]),
      { files: cancelFiles, path: "/tmp/b1.json", windowId: "w1" }
    );
    const previewB2 = await decryptVaultForTest(
      host,
      vaultPayload([vaultSshEntry("exp-b2", "edge-b2")]),
      { files: cancelFiles, path: "/tmp/b2.json", windowId: "w1" }
    );
    assert.notEqual(previewB2.id, previewB1.id);
    assert.equal(host.latest.vaultImport.id, previewB2.id);
    host.latest.request("vaultImportCancel", { id: previewB1.id, windowId: "w1" });
    host.latest.request("vaultImportApply", { id: previewB1.id, policy: "skip", windowId: "w1" });
    assert.equal(host.latest.vaultImport.id, previewB2.id);
    assert.equal(host.stores.connections.Get().length, 1);
    host.latest.request("vaultImportCancel", { id: previewB2.id, windowId: "w1" });
    assert.equal(host.latest.vaultImport, null);

    let resolveOpen;
    const openBeforeBusy = vaultOpenCount();
    const sealBeforeBusy = vaultSealCount();
    host.rpc.vaultOpenHandler = () =>
      new Promise((resolve) => {
        resolveOpen = resolve;
      });
    mark = host.toasts.length;
    host.latest.request("vaultImportDecrypt", {
      path: "/tmp/slow.json",
      passphrase: "import-pass-1",
      windowId: "w1",
    });
    await waitFor(() => host.latest.vaultBusy === true);
    const exportMark = host.toasts.length;
    host.latest.request("vaultExport", {
      selectedIds: [base.id],
      passphrase: "backup-pass-1",
    });
    await waitNewError(exportMark, /已有账号导入导出任务正在进行/);
    const decryptMark = host.toasts.length;
    host.latest.request("vaultImportDecrypt", {
      path: "/tmp/other.json",
      passphrase: "import-pass-1",
      windowId: "w1",
    });
    await waitNewError(decryptMark, /已有账号导入导出任务正在进行/);
    assert.equal(vaultOpenCount(), openBeforeBusy + 1);
    assert.equal(vaultSealCount(), sealBeforeBusy);
    resolveOpen({
      ok: true,
      payload: JSON.stringify(vaultPayload([vaultSshEntry("exp-busy", "busy-edge")])),
    });
    await waitFor(() => Boolean(host.latest.vaultImport) && host.latest.vaultBusy === false);
    const busyPreview = host.latest.vaultImport;
    host.latest.request("vaultImportCancel", { id: busyPreview.id, windowId: "w1" });
    assert.equal(host.latest.vaultImport, null);

    const previewC = await decryptVaultForTest(
      host,
      vaultPayload([vaultSshEntry("exp-apply", "apply-edge")]),
      { files: cancelFiles, path: "/tmp/c.json", windowId: "w1" }
    );
    let releaseSet;
    const gate = new Promise((resolve) => {
      releaseSet = resolve;
    });
    let gateUsed = false;
    host.beforeSecretSet = async () => {
      if (!gateUsed) {
        gateUsed = true;
        await gate;
      }
    };
    host.latest.request("vaultImportApply", {
      id: previewC.id,
      policy: "skip",
      windowId: "w1",
    });
    await waitFor(() => host.latest.vaultBusy === true);
    assert.equal(host.latest.vaultImport.id, previewC.id);
    host.latest.request("vaultImportCancel", { id: previewC.id, windowId: "w1" });
    host.latest.request("vaultImportCancel", { id: "other", windowId: "w1" });
    assert.equal(host.latest.vaultImport.id, previewC.id);
    assert.ok(host.stores.connections.Get().some((c) => c.name === "apply-edge") === false);
    releaseSet();
    await waitFor(
      () =>
        host.latest.vaultImport === null &&
        host.latest.vaultBusy === false &&
        host.toasts.some(
          (toast) => toast.kind === "success" && toast.description === "新增 1，覆盖 0，跳过 0，失败 0"
        )
    );
    assert.ok(host.stores.connections.Get().some((c) => c.name === "apply-edge"));
    host.beforeSecretSet = null;
  } finally {
    cleanupHost(host);
  }
});

test("db_export resolves paths, confirms under normal policy and executes export", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    const exportCalls = [];
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.dbExportRunHandler = (input) => {
      exportCalls.push(input);
      return {
        ok: true,
        localPath: input.localPath,
        bytes: 2048,
        tables: 1,
        rows: 2,
        statements: 3,
        error: "",
        cancelled: false,
        timedOut: false,
      };
    };
    host.latest.request("saveConnection", {
      name: "builtin-db",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "s3cretpw",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => {
      const current = host.latest.connections.find((item) => item.id === conn.id);
      return current && current.status === "connected";
    });

    host.slowPollDirs = { "<default>": 400 };
    host.latest.request("watchDirectory", { directory: "/ws" });
    await waitFor(() =>
      host.rpc.pollCalls.some((call) => call.options && call.options.directory === "/ws")
    );

    host.rpc.incoming.push(
      makeReq({
        id: "job-export-1",
        action: "db_export",
        connectionId: conn.id,
        payload: {
          localPath: "backup/out.sql",
          tables: ["users"],
          includeSchema: true,
          includeData: true,
          timeoutSec: 45,
        },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((item) => item.jobId === "job-export-1"));
    const confirm = host.latest.pendingConfirms.find((item) => item.jobId === "job-export-1");
    assert.match(confirm.summary, /sql 导出 \/ws\/backup\/out\.sql（表 users，结构\+数据）/);
    assert.match(confirm.command, /sql 导出 \/ws\/backup\/out\.sql（表 users，结构\+数据）/);
    assert.equal(exportCalls.length, 0);
    host.latest.request("confirm", { jobId: "job-export-1", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((item) => item.input.id === "job-export-1"));

    assert.equal(exportCalls.length, 1);
    const call = exportCalls[0];
    assert.equal(call.localPath, "/ws/backup/out.sql");
    assert.deepEqual(call.tables, ["users"]);
    assert.equal(call.includeSchema, true);
    assert.equal(call.includeData, true);
    assert.equal(call.timeoutSec, 45);
    assert.equal(call.host, "db.local");
    assert.equal(call.port, 3306);
    assert.equal(call.username, "app");
    assert.equal(call.password, "s3cretpw");
    assert.equal(call.database, "app");
    assert.equal(call.kind, "mysql");
    assert.match(call.requestId, /^db-job-export-1-/);

    const finish = host.rpc.finishCalls.find((item) => item.input.id === "job-export-1");
    assert.deepEqual(finish.input.result, {
      action: "db_export",
      localPath: "/ws/backup/out.sql",
      bytes: 2048,
      tables: 1,
      rows: 2,
      statements: 3,
      exitCode: 0,
      cancelled: false,
      timedOut: false,
      error: "",
    });
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-export-1" && op.status === "ok")
    );
    const op = host.latest.operations.find((item) => item.id === "job-export-1");
    assert.equal(op.status, "ok");
    assert.equal(op.write, false);
    assert.equal(op.readOnly, true);
    assert.match(op.output, /已导出 1 张表 \/ 2 行 \/ 2\.0 KiB 到 \/ws\/backup\/out\.sql/);
    assert.match(op.summary, /sql 导出 \/ws\/backup\/out\.sql（表 users，结构\+数据）/);
    const audit = host.storeValues.audit.find((entry) => entry.id === "job-export-1");
    assert.equal(audit.status, "ok");
    assert.equal(audit.tool, "db_export");
    assert.ok(!JSON.stringify(host.latest).includes("s3cretpw"));
    assert.ok(!JSON.stringify(host.storeValues).includes("s3cretpw"));
  } finally {
    cleanupHost(host);
  }
});

test("db_export handles default filename, session approval, read-only connections and failures", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    const mysqlPayload = (extra = {}) => ({
      name: "builtin-db",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "s3cretpw",
      sshTunnel: "",
      ...extra,
    });
    const exportCalls = [];
    let exportMode = "ok";
    let pendingExport = null;
    host.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    host.rpc.dbExportRunHandler = (input) => {
      exportCalls.push(input);
      if (exportMode === "error") {
        return {
          ok: false,
          localPath: input.localPath,
          bytes: 10,
          tables: 0,
          rows: 0,
          statements: 0,
          error: "permission denied",
          cancelled: false,
          timedOut: false,
        };
      }
      if (exportMode === "timeout") {
        return {
          ok: false,
          localPath: input.localPath,
          bytes: 0,
          tables: 0,
          rows: 0,
          statements: 0,
          error: "",
          cancelled: false,
          timedOut: true,
        };
      }
      if (exportMode === "hang") {
        return new Promise((resolve) => {
          pendingExport = { input, resolve };
        });
      }
      return {
        ok: true,
        localPath: input.localPath,
        bytes: 2048,
        tables: 1,
        rows: 2,
        statements: 3,
        error: "",
        cancelled: false,
        timedOut: false,
      };
    };
    host.rpc.dbCancelHandler = (input) => {
      if (pendingExport && pendingExport.input.requestId === input.requestId) {
        const pending = pendingExport;
        pendingExport = null;
        pending.resolve({
          ok: false,
          localPath: pending.input.localPath,
          bytes: 700,
          tables: 1,
          rows: 1,
          statements: 2,
          error: "",
          cancelled: true,
          timedOut: false,
        });
      }
      return { ok: true };
    };

    host.latest.request("saveConnection", mysqlPayload());
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => {
      const current = host.latest.connections.find((item) => item.id === conn.id);
      return current && current.status === "connected";
    });

    host.slowPollDirs = { "<default>": 400 };
    host.latest.request("watchDirectory", { directory: "/ws" });
    await waitFor(() =>
      host.rpc.pollCalls.some((call) => call.options && call.options.directory === "/ws")
    );

    // Omitted localPath gets a generated workspace filename under /ws.
    host.rpc.incoming.push(
      makeReq({
        id: "job-export-default",
        action: "db_export",
        connectionId: conn.id,
        payload: {},
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((item) => item.jobId === "job-export-default")
    );
    const defaultConfirm = host.latest.pendingConfirms.find(
      (item) => item.jobId === "job-export-default"
    );
    const defaultPathMatch = defaultConfirm.summary.match(
      /\/ws\/db-export-\d{8}-\d{6}-[0-9a-f]{4}\.sql/
    );
    assert.ok(defaultPathMatch);
    assert.match(
      defaultConfirm.summary,
      /sql 导出 \/ws\/db-export-\d{8}-\d{6}-[0-9a-f]{4}\.sql（整库，结构\+数据）/
    );
    assert.equal(exportCalls.length, 0);
    host.latest.request("confirm", { jobId: "job-export-default", allow: true });
    await waitFor(() =>
      host.rpc.finishCalls.some((item) => item.input.id === "job-export-default")
    );
    const defaultFinish = host.rpc.finishCalls.find(
      (item) => item.input.id === "job-export-default"
    );
    assert.equal(defaultFinish.input.result.localPath, defaultPathMatch[0]);
    assert.equal(defaultFinish.input.result.exitCode, 0);
    const defaultCall = exportCalls.find((call) => call.localPath === defaultPathMatch[0]);
    assert.ok(defaultCall);
    assert.deepEqual(defaultCall.tables, []);
    assert.equal(defaultCall.includeSchema, true);
    assert.equal(defaultCall.includeData, true);
    assert.equal(defaultCall.timeoutSec, 600);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-export-default" && op.status === "ok")
    );
    const defaultOp = host.latest.operations.find((op) => op.id === "job-export-default");
    assert.ok(
      defaultOp.output.includes("已导出 1 张表 / 2 行 / 2.0 KiB 到 " + defaultPathMatch[0])
    );

    // A matching session rule starts the export without prompting again.
    host.rpc.permissionSessionCheckHandler = async (input) => ({
      ok: true,
      allowed:
        input &&
        Array.isArray(input.resources) &&
        input.resources[0] === conn.id + "|db_export|read",
      error: "",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-export-remembered",
        action: "db_export",
        connectionId: conn.id,
        payload: {
          localPath: "dump.sql",
          tables: ["t1", "t2", "t3", "t4", "t5", "t6"],
          includeSchema: true,
          includeData: false,
          timeoutSec: 30,
        },
        needsConfirm: true,
        meta: { readOnly: true, permission: { sessionID: "ses_export" } },
      })
    );
    await waitFor(() =>
      host.rpc.finishCalls.some((item) => item.input.id === "job-export-remembered")
    );
    assert.equal(
      host.latest.pendingConfirms.some((item) => item.jobId === "job-export-remembered"),
      false
    );
    const rememberedCall = exportCalls.find((call) => call.localPath === "/ws/dump.sql");
    assert.ok(rememberedCall);
    assert.deepEqual(rememberedCall.tables, ["t1", "t2", "t3", "t4", "t5", "t6"]);
    assert.equal(rememberedCall.includeSchema, true);
    assert.equal(rememberedCall.includeData, false);
    assert.equal(rememberedCall.timeoutSec, 30);
    await waitFor(() =>
      host.latest.operations.some(
        (op) => op.id === "job-export-remembered" && op.status === "ok"
      )
    );
    const rememberedOp = host.latest.operations.find(
      (op) => op.id === "job-export-remembered"
    );
    assert.match(
      rememberedOp.summary,
      /sql 导出 \/ws\/dump\.sql（表 t1；t2；t3；t4；t5…，仅结构）/
    );
    const rememberedAudit = host.storeValues.audit.find(
      (entry) => entry.id === "job-export-remembered"
    );
    assert.equal(rememberedAudit.status, "ok");
    assert.equal(rememberedAudit.approvalSource, "session");
    assert.ok(
      host.rpc.permissionSessionCheckCalls.some(
        (call) =>
          call.sessionID === "ses_export" &&
          call.resources &&
          call.resources[0] === conn.id + "|db_export|read"
      )
    );

    // Exports are read-only operations and remain allowed on read-only connections.
    host.latest.request(
      "saveConnection",
      mysqlPayload({ name: "readonly-db", readOnly: true, dbPassword: "ropw" })
    );
    await waitFor(() => host.latest.connections.length === 2);
    const roConn = host.latest.connections.find((item) => item.name === "readonly-db");
    assert.equal(roConn.readOnly, true);
    host.latest.request("connect", { id: roConn.id });
    await waitFor(() => {
      const current = host.latest.connections.find((item) => item.id === roConn.id);
      return current && current.status === "connected";
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-export-ro",
        action: "db_export",
        connectionId: roConn.id,
        payload: { localPath: "ro.sql", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => host.latest.pendingConfirms.some((item) => item.jobId === "job-export-ro"));
    host.latest.request("confirm", { jobId: "job-export-ro", allow: true });
    await waitFor(() => host.rpc.finishCalls.some((item) => item.input.id === "job-export-ro"));
    const roFinish = host.rpc.finishCalls.find((item) => item.input.id === "job-export-ro");
    assert.equal(roFinish.input.result.error, "");
    assert.equal(roFinish.input.result.exitCode, 0);
    const roCall = exportCalls.find((call) => call.localPath === "/ws/ro.sql");
    assert.ok(roCall);
    assert.equal(roCall.password, "ropw");
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-export-ro" && op.status === "ok")
    );

    // RPC error results keep stats and report an error operation.
    exportMode = "error";
    host.rpc.incoming.push(
      makeReq({
        id: "job-export-fail",
        action: "db_export",
        connectionId: conn.id,
        payload: { localPath: "/tmp/fail.sql", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((item) => item.jobId === "job-export-fail")
    );
    host.latest.request("confirm", { jobId: "job-export-fail", allow: true });
    await waitFor(() =>
      host.rpc.finishCalls.some((item) => item.input.id === "job-export-fail")
    );
    const failFinish = host.rpc.finishCalls.find((item) => item.input.id === "job-export-fail");
    assert.equal(failFinish.input.result.action, "db_export");
    assert.equal(failFinish.input.result.localPath, "/tmp/fail.sql");
    assert.equal(failFinish.input.result.bytes, 10);
    assert.equal(failFinish.input.result.tables, 0);
    assert.equal(failFinish.input.result.rows, 0);
    assert.equal(failFinish.input.result.statements, 0);
    assert.equal(failFinish.input.result.exitCode, null);
    assert.equal(failFinish.input.result.cancelled, false);
    assert.equal(failFinish.input.result.timedOut, false);
    assert.equal(failFinish.input.result.error, "permission denied");
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-export-fail" && op.status === "error")
    );
    const failOp = host.latest.operations.find((op) => op.id === "job-export-fail");
    assert.equal(failOp.error, "permission denied");
    const failAudit = host.storeValues.audit.find((entry) => entry.id === "job-export-fail");
    assert.equal(failAudit.status, "error");
    assert.match(failAudit.error, /permission denied/);

    // Timed out exports map to the timeout state.
    exportMode = "timeout";
    host.rpc.incoming.push(
      makeReq({
        id: "job-export-timeout",
        action: "db_export",
        connectionId: conn.id,
        payload: { localPath: "/tmp/slow.sql", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((item) => item.jobId === "job-export-timeout")
    );
    host.latest.request("confirm", { jobId: "job-export-timeout", allow: true });
    await waitFor(() =>
      host.rpc.finishCalls.some((item) => item.input.id === "job-export-timeout")
    );
    const timeoutFinish = host.rpc.finishCalls.find(
      (item) => item.input.id === "job-export-timeout"
    );
    assert.equal(timeoutFinish.input.result.action, "db_export");
    assert.equal(timeoutFinish.input.result.localPath, "/tmp/slow.sql");
    assert.equal(timeoutFinish.input.result.timedOut, true);
    assert.equal(timeoutFinish.input.result.cancelled, false);
    assert.equal(timeoutFinish.input.result.exitCode, null);
    assert.equal(timeoutFinish.input.result.error, "");
    await waitFor(() =>
      host.latest.operations.some(
        (op) => op.id === "job-export-timeout" && op.status === "timeout"
      )
    );
    const timeoutOp = host.latest.operations.find((op) => op.id === "job-export-timeout");
    assert.equal(timeoutOp.error, "");

    // Cancelling a running export sends dbCancel and finalizes as cancelled.
    exportMode = "hang";
    host.rpc.incoming.push(
      makeReq({
        id: "job-export-cancel",
        action: "db_export",
        connectionId: conn.id,
        payload: { localPath: "/tmp/cancel.sql", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((item) => item.jobId === "job-export-cancel")
    );
    host.latest.request("confirm", { jobId: "job-export-cancel", allow: true });
    await waitFor(() => pendingExport !== null);
    const cancelRequestId = pendingExport.input.requestId;
    host.rpc.cancelSet.add("job-export-cancel");
    await waitFor(() =>
      host.rpc.finishCalls.some((item) => item.input.id === "job-export-cancel")
    );
    const cancelFinish = host.rpc.finishCalls.find(
      (item) => item.input.id === "job-export-cancel"
    );
    assert.equal(cancelFinish.input.result.action, "db_export");
    assert.equal(cancelFinish.input.result.localPath, "/tmp/cancel.sql");
    assert.equal(cancelFinish.input.result.bytes, 700);
    assert.equal(cancelFinish.input.result.tables, 1);
    assert.equal(cancelFinish.input.result.rows, 1);
    assert.equal(cancelFinish.input.result.statements, 2);
    assert.equal(cancelFinish.input.result.cancelled, true);
    assert.equal(cancelFinish.input.result.timedOut, false);
    assert.equal(cancelFinish.input.result.exitCode, null);
    assert.equal(cancelFinish.input.result.error, "");
    assert.ok(
      host.rpc.dbCancelCalls.some((call) => call.input.requestId === cancelRequestId)
    );
    await waitFor(() =>
      host.latest.operations.some(
        (op) => op.id === "job-export-cancel" && op.status === "cancelled"
      )
    );
    const cancelOp = host.latest.operations.find((op) => op.id === "job-export-cancel");
    assert.equal(cancelOp.error, "已取消");
  } finally {
    cleanupHost(host);
  }

  const bare = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    bare.latest.request("saveConnection", {
      name: "builtin-db",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "s3cretpw",
      sshTunnel: "",
    });
    await waitFor(() => bare.latest.connections.length === 1);
    const dbConn = bare.latest.connections[0];
    bare.latest.request("saveConnection", {
      name: "cache",
      kind: "redis",
      readOnly: false,
      dbHost: "redis.local",
      dbPort: "6379",
      dbName: "0",
      dbUser: "",
      dbPassword: "",
      sshTunnel: "",
    });
    await waitFor(() => bare.latest.connections.length === 2);
    const redisConn = bare.latest.connections.find((item) => item.kind === "redis");

    // Relative paths and omitted paths without a workspace fail before confirmation/RPC.
    bare.rpc.incoming.push(
      makeReq({
        id: "job-export-no-ws",
        action: "db_export",
        connectionId: dbConn.id,
        payload: { localPath: "out.sql", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => bare.rpc.finishCalls.some((item) => item.input.id === "job-export-no-ws"));
    const noWsFinish = bare.rpc.finishCalls.find((item) => item.input.id === "job-export-no-ws");
    assert.equal(noWsFinish.input.result.action, "db_export");
    assert.equal(noWsFinish.input.result.localPath, "out.sql");
    assert.equal(noWsFinish.input.result.error, "相对本地路径需要当前会话工作区目录");
    assert.equal(noWsFinish.input.result.bytes, 0);
    assert.equal(noWsFinish.input.result.tables, 0);
    assert.equal(noWsFinish.input.result.rows, 0);
    assert.equal(noWsFinish.input.result.statements, 0);
    assert.equal(noWsFinish.input.result.exitCode, null);
    assert.equal(noWsFinish.input.result.cancelled, false);
    assert.equal(noWsFinish.input.result.timedOut, false);
    await waitFor(() =>
      bare.latest.operations.some((op) => op.id === "job-export-no-ws" && op.status === "error")
    );
    const noWsOp = bare.latest.operations.find((op) => op.id === "job-export-no-ws");
    assert.equal(noWsOp.error, "相对本地路径需要当前会话工作区目录");
    assert.equal(bare.rpc.calls.some((call) => call.method === "dbExportRun"), false);
    assert.equal(
      bare.latest.pendingConfirms.some((item) => item.jobId === "job-export-no-ws"),
      false
    );

    bare.rpc.incoming.push(
      makeReq({
        id: "job-export-no-ws-default",
        action: "db_export",
        connectionId: dbConn.id,
        payload: {},
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() =>
      bare.rpc.finishCalls.some((item) => item.input.id === "job-export-no-ws-default")
    );
    const noWsDefault = bare.rpc.finishCalls.find(
      (item) => item.input.id === "job-export-no-ws-default"
    );
    assert.equal(noWsDefault.input.result.localPath, "");
    assert.equal(noWsDefault.input.result.error, "相对本地路径需要当前会话工作区目录");
    assert.equal(bare.rpc.calls.some((call) => call.method === "dbExportRun"), false);

    // Non-database connections are rejected for both SQL file tools.
    bare.rpc.incoming.push(
      makeReq({
        id: "job-export-redis",
        action: "db_export",
        connectionId: redisConn.id,
        payload: { localPath: "/tmp/x.sql", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: true },
      })
    );
    await waitFor(() =>
      bare.rpc.finishCalls.some((item) => item.input.id === "job-export-redis")
    );
    const redisMismatch = bare.rpc.finishCalls.find(
      (item) => item.input.id === "job-export-redis"
    );
    assert.equal(
      redisMismatch.input.result.error,
      "连接类型不匹配：该连接是 redis 连接，不能执行 SQL 查询或查看表结构。"
    );
    await waitFor(() =>
      bare.latest.operations.some((op) => op.id === "job-export-redis" && op.status === "error")
    );

    bare.rpc.incoming.push(
      makeReq({
        id: "job-import-redis",
        action: "db_import",
        connectionId: redisConn.id,
        payload: { localPath: "/tmp/x.sql", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      bare.rpc.finishCalls.some((item) => item.input.id === "job-import-redis")
    );
    const importMismatch = bare.rpc.finishCalls.find(
      (item) => item.input.id === "job-import-redis"
    );
    assert.equal(
      importMismatch.input.result.error,
      "连接类型不匹配：该连接是 redis 连接，不能执行 SQL 查询或查看表结构。"
    );

    // db_import path resolution is shared; missing workspace fails before preflight.
    bare.rpc.incoming.push(
      makeReq({
        id: "job-import-no-ws",
        action: "db_import",
        connectionId: dbConn.id,
        payload: { localPath: "dump.sql", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: false },
      })
    );
    await waitFor(() =>
      bare.rpc.finishCalls.some((item) => item.input.id === "job-import-no-ws")
    );
    const importNoWs = bare.rpc.finishCalls.find(
      (item) => item.input.id === "job-import-no-ws"
    );
    assert.equal(importNoWs.input.result.action, "db_import");
    assert.equal(importNoWs.input.result.localPath, "dump.sql");
    assert.equal(importNoWs.input.result.error, "相对本地路径需要当前会话工作区目录");
    assert.equal(bare.rpc.calls.some((call) => call.method === "dbImportRun"), false);
    assert.equal(bare.rpc.calls.some((call) => call.method === "dbImportScan"), false);
  } finally {
    cleanupHost(bare);
  }
});

const DB_IMPORT_SQL_SENTINEL = "INSERT INTO secrets VALUES ('row-42');";

function dbImportMysqlPayload(extra = {}) {
  return {
    name: "builtin-db",
    kind: "mysql",
    readOnly: false,
    dbHost: "db.local",
    dbPort: "3306",
    dbName: "app",
    dbUser: "app",
    dbPassword: "s3cretpw",
    sshTunnel: "",
    ...extra,
  };
}

function dbImportScanSuccess(extra = {}) {
  return {
    ok: true,
    bytes: 2048,
    statements: 3,
    counts: {
      create: 1,
      insert: 1,
      alter: 0,
      drop: 0,
      truncate: 0,
      delete: 0,
      update: 0,
      select: 1,
      other: 0,
    },
    destructive: false,
    code: "",
    error: "",
    ...extra,
  };
}

function dbImportRunSuccess(input, extra = {}) {
  return {
    ok: true,
    localPath: input.localPath,
    bytes: 2048,
    statements: 3,
    executed: 3,
    failedStatement: 0,
    failedLine: 0,
    affectedRows: 7,
    error: "",
    cancelled: false,
    timedOut: false,
    ...extra,
  };
}

async function prepareDbImportHost(host, payload = dbImportMysqlPayload()) {
  host.rpc.dbRunHandler = () => ({
    columns: ["1"],
    rows: [["1"]],
    affectedRows: 0,
    error: "",
    cancelled: false,
    timedOut: false,
  });
  host.latest.request("saveConnection", payload);
  await waitFor(() => host.latest.connections.length >= 1);
  const conn = host.latest.connections.find((item) => item.name === payload.name) ||
    host.latest.connections[0];
  host.latest.request("connect", { id: conn.id });
  await waitFor(() => {
    const current = host.latest.connections.find((item) => item.id === conn.id);
    return current && current.status === "connected";
  });
  return conn;
}

async function watchDbImportWorkspace(host, directory = "/ws") {
  host.slowPollDirs = { "<default>": 400 };
  host.latest.request("watchDirectory", { directory });
  await waitFor(() =>
    host.rpc.pollCalls.some((call) => call.options && call.options.directory === directory)
  );
}

test("db_import preflights, forces human approval and execs only after confirmation", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    const conn = await prepareDbImportHost(host);
    const scanCalls = [];
    const pendingScanResolvers = [];
    let deferScan = true;
    host.rpc.dbImportScanHandler = (input) => {
      scanCalls.push(input);
      const result = dbImportScanSuccess();
      if (deferScan) {
        return new Promise((resolve) => pendingScanResolvers.push(() => resolve(result)));
      }
      return result;
    };
    const importCalls = [];
    host.rpc.dbImportRunHandler = (input) => {
      importCalls.push(input);
      return dbImportRunSuccess(input);
    };
    await watchDbImportWorkspace(host);

    host.rpc.incoming.push(
      makeReq({
        id: "job-import-1",
        action: "db_import",
        connectionId: conn.id,
        payload: {
          localPath: "dump.sql",
          timeoutSec: 120,
          sqlContent: DB_IMPORT_SQL_SENTINEL,
        },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() => scanCalls.some((call) => call.path === "/ws/dump.sql"));
    const scanCall = scanCalls.find((call) => call.path === "/ws/dump.sql");
    assert.equal(scanCall.kind, "mysql");
    assert.match(scanCall.requestId, /^dbscan-job-import-1-/);
    // No confirmation and no execution before preflight resolves.
    assert.equal(host.latest.pendingConfirms.some((item) => item.jobId === "job-import-1"), false);
    assert.equal(importCalls.length, 0);
    await waitFor(() => {
      const op = host.latest.operations.find((item) => item.id === "job-import-1");
      return op && op.status === "running";
    });
    pendingScanResolvers.shift()();
    await waitFor(() => host.latest.pendingConfirms.some((item) => item.jobId === "job-import-1"));

    const confirm = host.latest.pendingConfirms.find((item) => item.jobId === "job-import-1");
    assert.equal(confirm.forceManual, true);
    assert.equal(confirm.allowAlways, false);
    assert.equal(confirm.reason, "SQL 文件导入必须由人工审核确认");
    assert.match(confirm.summary, /sql 导入 \/ws\/dump\.sql/);
    assert.match(confirm.command, /sql 导入 \/ws\/dump\.sql/);
    for (const part of [
      "3 条语句",
      "CREATE 1",
      "INSERT 1",
      "SELECT 1",
      "2.0 KiB",
      "破坏性语句 0 条",
    ]) {
      assert.ok(confirm.summary.includes(part), "confirm summary should include " + part);
      assert.ok(confirm.command.includes(part), "confirm command should include " + part);
    }
    assert.equal(importCalls.length, 0);
    assert.equal(
      host.latest.operations.find((item) => item.id === "job-import-1").status,
      "waiting_confirm"
    );
    assert.equal(JSON.stringify(host.latest).includes(DB_IMPORT_SQL_SENTINEL), false);

    // Without session context there is no always-allow; an explicit always behaves as once.
    host.latest.request("confirm", { jobId: "job-import-1", decision: "always" });
    await waitFor(() => host.rpc.finishCalls.some((item) => item.input.id === "job-import-1"));
    assert.equal(host.stores.approvals, undefined);
    assert.equal(importCalls.length, 1);
    const call = importCalls[0];
    assert.equal(call.kind, "mysql");
    assert.equal(call.localPath, "/ws/dump.sql");
    assert.equal(call.host, "db.local");
    assert.equal(call.port, 3306);
    assert.equal(call.username, "app");
    assert.equal(call.password, "s3cretpw");
    assert.equal(call.database, "app");
    assert.equal(call.timeoutSec, 120);
    assert.match(call.requestId, /^db-job-import-1-/);
    const finish = host.rpc.finishCalls.find((item) => item.input.id === "job-import-1");
    assert.deepEqual(finish.input.result, {
      action: "db_import",
      localPath: "/ws/dump.sql",
      bytes: 2048,
      statements: 3,
      executed: 3,
      failedStatement: 0,
      failedLine: 0,
      affectedRows: 7,
      exitCode: 0,
      cancelled: false,
      timedOut: false,
      error: "",
    });
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-import-1" && op.status === "ok")
    );
    const op = host.latest.operations.find((item) => item.id === "job-import-1");
    assert.equal(op.status, "ok");
    assert.equal(op.readOnly, false);
    assert.equal(op.write, true);
    assert.equal(op.summary, "sql 导入 /ws/dump.sql");
    assert.ok(op.command.startsWith("sql 导入 /ws/dump.sql\n"));
    assert.ok(op.command.includes("3 条语句"));
    assert.ok(op.output.includes("已执行 3/3 条语句，影响 7 行"));
    const audit = host.storeValues.audit.find((entry) => entry.id === "job-import-1");
    assert.equal(audit.status, "ok");
    assert.equal(audit.tool, "db_import");
    assert.equal(audit.approvalSource, "human");
    assert.equal(audit.approvalDecision, "approve");
    assert.equal(JSON.stringify(host.latest).includes("s3cretpw"), false);
    assert.equal(JSON.stringify(host.storeValues).includes("s3cretpw"), false);
    assert.equal(JSON.stringify(host.storeValues.audit).includes(DB_IMPORT_SQL_SENTINEL), false);
    assert.equal(host.latest.pendingConfirms.some((item) => item.jobId === "job-import-1"), false);

    // Host permission path uses the scope resource without save and carries the fixed reason/summary.
    deferScan = false;
    host.rpc.permissionHandler = async () => ({
      ok: true,
      denied: false,
      error: "",
      decision: "always",
    });
    host.rpc.incoming.push(
      makeReq({
        id: "job-import-perm",
        action: "db_import",
        connectionId: conn.id,
        payload: { localPath: "perm.sql", sqlContent: DB_IMPORT_SQL_SENTINEL },
        needsConfirm: true,
        meta: {
          readOnly: false,
          forceManual: true,
          permission: { sessionID: "ses-import" },
        },
      })
    );
    await waitFor(() => host.rpc.permissionCalls.some((item) => item.sessionID === "ses-import"));
    const permCall = host.rpc.permissionCalls.find((item) => item.sessionID === "ses-import");
    assert.deepEqual(permCall.save, [conn.id + "|db_import|write"]);
    assert.deepEqual(permCall.resources, [conn.id + "|db_import|write"]);
    assert.equal(permCall.metadata.tool, "db_import");
    assert.equal(permCall.metadata.approvalMemoryMode, undefined);
    assert.equal(permCall.metadata.forceManual, true);
    assert.equal(permCall.metadata.reason, "SQL 文件导入必须由人工审核确认");
    assert.match(permCall.metadata.command, /sql 导入 \/ws\/perm\.sql/);
    assert.ok(permCall.metadata.command.includes("3 条语句"));
    assert.ok(permCall.metadata.command.includes("破坏性语句 0 条"));
    assert.equal(permCall.metadata.command.includes(DB_IMPORT_SQL_SENTINEL), false);
    await waitFor(() => host.rpc.finishCalls.some((item) => item.input.id === "job-import-perm"));
    const permFinish = host.rpc.finishCalls.find((item) => item.input.id === "job-import-perm");
    assert.equal(permFinish.input.result.action, "db_import");
    assert.equal(permFinish.input.result.localPath, "/ws/perm.sql");
    assert.equal(permFinish.input.result.exitCode, 0);
    const permRun = importCalls.find((item) => item.localPath === "/ws/perm.sql");
    assert.ok(permRun);
    assert.equal(permRun.timeoutSec, 600);
    assert.equal(host.stores.approvals, undefined);
    const permAudit = host.storeValues.audit.find((entry) => entry.id === "job-import-perm");
    assert.equal(permAudit.status, "ok");
    assert.equal(permAudit.approvalSource, "human");
    assert.equal(host.latest.pendingConfirms.some((item) => item.jobId === "job-import-perm"), false);
  } finally {
    cleanupHost(host);
  }
});

test("db_import skips AI approver but uses normal always-allow rules", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    const conn = await prepareDbImportHost(host);
    const scanCalls = [];
    host.rpc.dbImportScanHandler = (input) => {
      scanCalls.push(input);
      return dbImportScanSuccess();
    };
    const importCalls = [];
    host.rpc.dbImportRunHandler = (input) => {
      importCalls.push(input);
      return dbImportRunSuccess(input);
    };
    const approvalCalls = [];
    host.rpc.approveHandler = (input) => {
      approvalCalls.push(input);
      return { ok: true, decision: "approve", reason: "safe" };
    };
    host.rpc.permissionSessionCheckHandler = async () => ({
      ok: true,
      allowed: false,
      error: "",
    });
    host.latest.request("updateSettings", {
      approvalApprover: "auto",
      approvalScope: "all",
      approvalModel: { providerId: "openai", modelId: "gpt-4o-mini" },
    });
    await waitFor(
      () =>
        host.latest.settings.approvalApprover === "auto" &&
        host.latest.settings.approvalScope === "all" &&
        !!host.latest.settings.approvalModel
    );
    await watchDbImportWorkspace(host);
    const scopeKey = conn.id + "|db_import|write";
    const finished = (id) =>
      waitFor(() => host.rpc.finishCalls.some((item) => item.input.id === id));
    const pushImport = (id, localPath, extraMeta = {}) =>
      host.rpc.incoming.push(
        makeReq({
          id,
          action: "db_import",
          connectionId: conn.id,
          payload: { localPath, timeoutSec: 60 },
          needsConfirm: true,
          meta: { readOnly: false, forceManual: true, ...extraMeta },
        })
      );

    // Global auto approval still requires human confirmation (never the AI approver).
    pushImport("job-import-manual-a", "manual-a.sql");
    await waitFor(() =>
      host.latest.pendingConfirms.some((item) => item.jobId === "job-import-manual-a")
    );
    const confirmA = host.latest.pendingConfirms.find(
      (item) => item.jobId === "job-import-manual-a"
    );
    assert.equal(confirmA.forceManual, true);
    // No session context, so session-mode fallback cannot offer always allow.
    assert.equal(confirmA.allowAlways, false);
    assert.match(confirmA.summary, /sql 导入 \/ws\/manual-a\.sql/);
    assert.equal(approvalCalls.length, 0);
    assert.equal(host.rpc.permissionCalls.length, 0);
    assert.equal(host.rpc.permissionSessionCheckCalls.length, 0);
    assert.equal(importCalls.length, 0);
    assert.equal(host.stores.approvals, undefined);
    host.latest.request("confirm", { jobId: "job-import-manual-a", decision: "always" });
    await finished("job-import-manual-a");
    assert.equal(approvalCalls.length, 0);
    assert.equal(importCalls.length, 1);
    assert.equal(importCalls[0].localPath, "/ws/manual-a.sql");
    assert.equal(importCalls[0].timeoutSec, 60);
    assert.equal(
      host.rpc.finishCalls.find((item) => item.input.id === "job-import-manual-a").input.result
        .exitCode,
      0
    );
    assert.equal(host.stores.approvals, undefined);
    assert.equal(host.rpc.permissionSessionRememberCalls.length, 0);
    const auditA = host.storeValues.audit.find((entry) => entry.id === "job-import-manual-a");
    assert.equal(auditA.status, "ok");
    assert.equal(auditA.approvalSource, "human");
    assert.equal(auditA.autoReviewDecision, undefined);
    assert.equal(auditA.autoReviewReason, undefined);

    // A matching session rule short-circuits after preflight without host prompt or AI review.
    host.rpc.permissionSessionCheckHandler = async () => ({
      ok: true,
      allowed: true,
      error: "",
    });
    pushImport("job-import-session-hit", "session-hit.sql", {
      permission: { sessionID: "ses-hit" },
    });
    await finished("job-import-session-hit");
    assert.equal(approvalCalls.length, 0);
    assert.equal(importCalls.length, 2);
    assert.ok(scanCalls.some((call) => call.path === "/ws/session-hit.sql"));
    assert.equal(host.rpc.permissionSessionCheckCalls.length, 1);
    assert.deepEqual(host.rpc.permissionSessionCheckCalls[0], {
      sessionID: "ses-hit",
      resources: [scopeKey],
    });
    assert.equal(host.rpc.permissionCalls.length, 0);
    assert.equal(
      host.latest.pendingConfirms.some((item) => item.jobId === "job-import-session-hit"),
      false
    );
    const auditHit = host.storeValues.audit.find(
      (entry) => entry.id === "job-import-session-hit"
    );
    assert.equal(auditHit.status, "ok");
    assert.equal(auditHit.approvalSource, "session");
    assert.equal(auditHit.approvalDecision, "approve");

    // Session-mode miss then host prompt: db_import sends save and carries the fixed reason/summary.
    host.rpc.permissionSessionCheckHandler = async () => ({
      ok: true,
      allowed: false,
      error: "",
    });
    host.rpc.permissionHandler = async () => ({
      ok: true,
      denied: false,
      error: "",
      decision: "always",
    });
    pushImport("job-import-manual-b", "manual-b.sql", {
      permission: { sessionID: "ses-manual-b" },
    });
    await finished("job-import-manual-b");
    assert.equal(host.rpc.permissionSessionCheckCalls.length, 2);
    assert.deepEqual(host.rpc.permissionSessionCheckCalls[1], {
      sessionID: "ses-manual-b",
      resources: [scopeKey],
    });
    const permB = host.rpc.permissionCalls.find((item) => item.sessionID === "ses-manual-b");
    assert.ok(permB);
    assert.deepEqual(permB.save, [scopeKey]);
    assert.deepEqual(permB.resources, [scopeKey]);
    assert.equal(permB.metadata.reason, "SQL 文件导入必须由人工审核确认");
    assert.equal(permB.metadata.approvalMemoryMode, undefined);
    assert.equal(permB.metadata.forceManual, true);
    assert.equal(approvalCalls.length, 0);
    assert.equal(host.stores.approvals, undefined);
    assert.equal(
      host.rpc.finishCalls.find((item) => item.input.id === "job-import-manual-b").input.result
        .exitCode,
      0
    );
    const auditB = host.storeValues.audit.find((entry) => entry.id === "job-import-manual-b");
    assert.equal(auditB.status, "ok");
    assert.equal(auditB.approvalSource, "human");

    // Session-mode fallback always allow writes the session rule and runs the import.
    host.rpc.permissionHandler = async () => ({
      ok: false,
      denied: false,
      error: "宿主权限弹窗不可用",
    });
    const remembered = [];
    host.rpc.permissionSessionRememberHandler = async (input) => {
      remembered.push(input);
      return { ok: true, error: "" };
    };
    pushImport("job-import-fallback-always", "fallback-always.sql", {
      permission: { sessionID: "ses-fallback" },
    });
    await waitFor(() =>
      host.latest.pendingConfirms.some((item) => item.jobId === "job-import-fallback-always")
    );
    const confirmFallback = host.latest.pendingConfirms.find(
      (item) => item.jobId === "job-import-fallback-always"
    );
    assert.equal(confirmFallback.forceManual, true);
    assert.equal(confirmFallback.allowAlways, true);
    assert.equal(host.rpc.permissionSessionCheckCalls.length, 3);
    host.latest.request("confirm", {
      jobId: "job-import-fallback-always",
      decision: "always",
    });
    await finished("job-import-fallback-always");
    assert.deepEqual(remembered, [{ sessionID: "ses-fallback", resource: scopeKey }]);
    assert.equal(approvalCalls.length, 0);
    assert.ok(importCalls.some((call) => call.localPath === "/ws/fallback-always.sql"));
    const auditFallback = host.storeValues.audit.find(
      (entry) => entry.id === "job-import-fallback-always"
    );
    assert.equal(auditFallback.status, "ok");
    assert.equal(auditFallback.approvalSource, "human");

    // Read-only connections are denied before any preflight scan.
    host.latest.request(
      "saveConnection",
      dbImportMysqlPayload({ name: "readonly-import-db", readOnly: true, dbPassword: "ropw" })
    );
    await waitFor(() => host.latest.connections.length === 2);
    const roConn = host.latest.connections.find((item) => item.name === "readonly-import-db");
    const scansBeforeRo = scanCalls.length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-import-ro",
        action: "db_import",
        connectionId: roConn.id,
        payload: { localPath: "ro.sql" },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((item) => item.input.id === "job-import-ro"));
    const roFinish = host.rpc.finishCalls.find((item) => item.input.id === "job-import-ro");
    assert.equal(roFinish.input.result.denied, true);
    assert.equal(roFinish.input.result.error, "该连接为只读，已拒绝写操作。");
    assert.equal(scanCalls.length, scansBeforeRo);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-import-ro" && op.status === "denied")
    );
    const roOp = host.latest.operations.find((op) => op.id === "job-import-ro");
    assert.equal(roOp.error, "只读连接拒绝写操作");
    assert.equal(host.latest.pendingConfirms.some((item) => item.jobId === "job-import-ro"), false);

    // Non-database connections are rejected with the shared kind mismatch error.
    host.latest.request("saveConnection", {
      name: "import-redis",
      kind: "redis",
      readOnly: false,
      dbHost: "redis.local",
      dbPort: "6379",
      dbName: "0",
      dbUser: "",
      dbPassword: "",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 3);
    const redisConn = host.latest.connections.find((item) => item.name === "import-redis");
    const scansBeforeMismatch = scanCalls.length;
    host.rpc.incoming.push(
      makeReq({
        id: "job-import-redis-mismatch",
        action: "db_import",
        connectionId: redisConn.id,
        payload: { localPath: "/tmp/x.sql" },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() =>
      host.rpc.finishCalls.some((item) => item.input.id === "job-import-redis-mismatch")
    );
    const mismatchFinish = host.rpc.finishCalls.find(
      (item) => item.input.id === "job-import-redis-mismatch"
    );
    assert.equal(
      mismatchFinish.input.result.error,
      "连接类型不匹配：该连接是 redis 连接，不能执行 SQL 查询或查看表结构。"
    );
    assert.equal(scanCalls.length, scansBeforeMismatch);
  } finally {
    cleanupHost(host);
  }

  // Missing workspace directory rejects relative paths before preflight/RPC.
  const bare = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    bare.rpc.dbRunHandler = () => ({
      columns: ["1"],
      rows: [["1"]],
      affectedRows: 0,
      error: "",
      cancelled: false,
      timedOut: false,
    });
    bare.latest.request("saveConnection", dbImportMysqlPayload());
    await waitFor(() => bare.latest.connections.length === 1);
    const dbConn = bare.latest.connections[0];
    bare.rpc.incoming.push(
      makeReq({
        id: "job-import-manual-nows",
        action: "db_import",
        connectionId: dbConn.id,
        payload: { localPath: "dump.sql", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() =>
      bare.rpc.finishCalls.some((item) => item.input.id === "job-import-manual-nows")
    );
    const noWsFinish = bare.rpc.finishCalls.find(
      (item) => item.input.id === "job-import-manual-nows"
    );
    assert.equal(noWsFinish.input.result.action, "db_import");
    assert.equal(noWsFinish.input.result.localPath, "dump.sql");
    assert.equal(noWsFinish.input.result.error, "相对本地路径需要当前会话工作区目录");
    assert.equal(bare.rpc.calls.some((call) => call.method === "dbImportScan"), false);
    assert.equal(bare.rpc.calls.some((call) => call.method === "dbImportRun"), false);
    await waitFor(() =>
      bare.latest.operations.some(
        (op) => op.id === "job-import-manual-nows" && op.status === "error"
      )
    );
    assert.equal(
      bare.latest.pendingConfirms.some((item) => item.jobId === "job-import-manual-nows"),
      false
    );
  } finally {
    cleanupHost(bare);
  }
});

test("db_import scan failure, execution failure, cancel and timeout are handled", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: {
      builtin: true,
      mysql: true,
      postgres: true,
      runtime: "bun",
      version: "1.4.4",
    },
  });
  try {
    const conn = await prepareDbImportHost(host);
    const scanCalls = [];
    let pendingScan = null;
    host.rpc.dbImportScanHandler = (input) => {
      scanCalls.push(input);
      if (input.path === "/ws/scan-cancel.sql") {
        return new Promise((resolve) => {
          pendingScan = resolve;
        });
      }
      if (input.path === "/ws/bad.sql") {
        return {
          ok: false,
          bytes: 0,
          statements: 0,
          counts: {},
          destructive: false,
          code: "UNSUPPORTED_COPY",
          error: "不支持 PostgreSQL COPY ... FROM stdin ...",
        };
      }
      if (input.path === "/ws/throw.sql") {
        throw new Error("scan rpc exploded");
      }
      return dbImportScanSuccess({ bytes: 1024, statements: 5 });
    };
    const importCalls = [];
    let pendingRun = null;
    host.rpc.dbImportRunHandler = (input) => {
      importCalls.push(input);
      if (input.localPath === "/ws/fail.sql") {
        return {
          ok: false,
          localPath: input.localPath,
          bytes: 500,
          statements: 5,
          executed: 2,
          failedStatement: 3,
          failedLine: 8,
          affectedRows: 4,
          error: "syntax error",
          cancelled: false,
          timedOut: false,
        };
      }
      if (input.localPath === "/ws/slow.sql") {
        return {
          ok: false,
          localPath: input.localPath,
          bytes: 300,
          statements: 5,
          executed: 1,
          failedStatement: 0,
          failedLine: 0,
          affectedRows: 2,
          error: "",
          cancelled: false,
          timedOut: true,
        };
      }
      if (input.localPath === "/ws/run-cancel.sql") {
        return new Promise((resolve) => {
          pendingRun = { input, resolve };
        });
      }
      return dbImportRunSuccess(input, { bytes: 1024, statements: 5, executed: 5, affectedRows: 9 });
    };
    host.rpc.dbCancelHandler = (input) => {
      if (pendingRun && pendingRun.input.requestId === input.requestId) {
        const pending = pendingRun;
        pendingRun = null;
        pending.resolve({
          ok: false,
          localPath: pending.input.localPath,
          bytes: 200,
          statements: 5,
          executed: 1,
          failedStatement: 0,
          failedLine: 0,
          affectedRows: 3,
          error: "",
          cancelled: true,
          timedOut: false,
        });
      }
      return { ok: true };
    };
    await watchDbImportWorkspace(host);

    // Scan failure finalizes as error without confirmation or execution.
    host.rpc.incoming.push(
      makeReq({
        id: "job-import-bad",
        action: "db_import",
        connectionId: conn.id,
        payload: { localPath: "bad.sql", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((item) => item.input.id === "job-import-bad"));
    const badFinish = host.rpc.finishCalls.find((item) => item.input.id === "job-import-bad");
    assert.equal(badFinish.input.result.action, "db_import");
    assert.equal(badFinish.input.result.localPath, "/ws/bad.sql");
    assert.match(badFinish.input.result.error, /不支持 PostgreSQL COPY/);
    assert.equal(badFinish.input.result.bytes, 0);
    assert.equal(badFinish.input.result.statements, 0);
    assert.equal(badFinish.input.result.executed, 0);
    assert.equal(badFinish.input.result.failedStatement, 0);
    assert.equal(badFinish.input.result.failedLine, 0);
    assert.equal(badFinish.input.result.exitCode, null);
    assert.equal(badFinish.input.result.cancelled, false);
    assert.equal(badFinish.input.result.timedOut, false);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-import-bad" && op.status === "error")
    );
    const badOp = host.latest.operations.find((op) => op.id === "job-import-bad");
    assert.match(badOp.error, /不支持 PostgreSQL COPY/);
    assert.equal(host.latest.pendingConfirms.some((item) => item.jobId === "job-import-bad"), false);
    assert.equal(importCalls.some((item) => item.localPath === "/ws/bad.sql"), false);
    assert.equal(host.rpc.calls.some((call) => call.method === "dbImportRun"), false);

    // Scan exceptions are caught and turned into a safe error result.
    host.rpc.incoming.push(
      makeReq({
        id: "job-import-throw",
        action: "db_import",
        connectionId: conn.id,
        payload: { localPath: "throw.sql", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() => host.rpc.finishCalls.some((item) => item.input.id === "job-import-throw"));
    const throwFinish = host.rpc.finishCalls.find((item) => item.input.id === "job-import-throw");
    assert.equal(throwFinish.input.result.action, "db_import");
    assert.equal(throwFinish.input.result.localPath, "/ws/throw.sql");
    assert.equal(throwFinish.input.result.error, "scan rpc exploded");
    assert.equal(host.latest.pendingConfirms.some((item) => item.jobId === "job-import-throw"), false);
    assert.equal(importCalls.some((item) => item.localPath === "/ws/throw.sql"), false);

    // Execution failure preserves server stats and reports the error.
    host.rpc.incoming.push(
      makeReq({
        id: "job-import-fail",
        action: "db_import",
        connectionId: conn.id,
        payload: { localPath: "fail.sql", timeoutSec: 45 },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((item) => item.jobId === "job-import-fail")
    );
    host.latest.request("confirm", { jobId: "job-import-fail", decision: "once" });
    await waitFor(() => host.rpc.finishCalls.some((item) => item.input.id === "job-import-fail"));
    const failRun = importCalls.find((item) => item.localPath === "/ws/fail.sql");
    assert.ok(failRun);
    assert.match(failRun.requestId, /^db-job-import-fail-/);
    assert.equal(failRun.timeoutSec, 45);
    const failFinish = host.rpc.finishCalls.find((item) => item.input.id === "job-import-fail");
    assert.equal(failFinish.input.result.action, "db_import");
    assert.equal(failFinish.input.result.localPath, "/ws/fail.sql");
    assert.equal(failFinish.input.result.bytes, 500);
    assert.equal(failFinish.input.result.statements, 5);
    assert.equal(failFinish.input.result.executed, 2);
    assert.equal(failFinish.input.result.failedStatement, 3);
    assert.equal(failFinish.input.result.failedLine, 8);
    assert.equal(failFinish.input.result.affectedRows, 4);
    assert.equal(failFinish.input.result.exitCode, null);
    assert.equal(failFinish.input.result.cancelled, false);
    assert.equal(failFinish.input.result.timedOut, false);
    assert.equal(failFinish.input.result.error, "syntax error");
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-import-fail" && op.status === "error")
    );
    const failOp = host.latest.operations.find((op) => op.id === "job-import-fail");
    assert.equal(failOp.error, "syntax error");
    const failAudit = host.storeValues.audit.find((entry) => entry.id === "job-import-fail");
    assert.equal(failAudit.status, "error");
    assert.equal(failAudit.error, "syntax error");

    // Timed out imports map to timeout with stats preserved.
    host.rpc.incoming.push(
      makeReq({
        id: "job-import-timeout",
        action: "db_import",
        connectionId: conn.id,
        payload: { localPath: "slow.sql", timeoutSec: 20 },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((item) => item.jobId === "job-import-timeout")
    );
    host.latest.request("confirm", { jobId: "job-import-timeout", allow: true });
    await waitFor(() =>
      host.rpc.finishCalls.some((item) => item.input.id === "job-import-timeout")
    );
    const timeoutFinish = host.rpc.finishCalls.find(
      (item) => item.input.id === "job-import-timeout"
    );
    assert.equal(timeoutFinish.input.result.action, "db_import");
    assert.equal(timeoutFinish.input.result.localPath, "/ws/slow.sql");
    assert.equal(timeoutFinish.input.result.timedOut, true);
    assert.equal(timeoutFinish.input.result.cancelled, false);
    assert.equal(timeoutFinish.input.result.exitCode, null);
    assert.equal(timeoutFinish.input.result.error, "");
    assert.equal(timeoutFinish.input.result.bytes, 300);
    assert.equal(timeoutFinish.input.result.statements, 5);
    assert.equal(timeoutFinish.input.result.executed, 1);
    assert.equal(timeoutFinish.input.result.affectedRows, 2);
    await waitFor(() =>
      host.latest.operations.some(
        (op) => op.id === "job-import-timeout" && op.status === "timeout"
      )
    );
    assert.equal(
      host.latest.operations.find((op) => op.id === "job-import-timeout").error,
      ""
    );

    // Cancelling during preflight finalizes cancelled and ignores the late scan result.
    host.rpc.incoming.push(
      makeReq({
        id: "job-import-scan-cancel",
        action: "db_import",
        connectionId: conn.id,
        payload: { localPath: "scan-cancel.sql", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() => pendingScan !== null);
    assert.equal(
      host.latest.pendingConfirms.some((item) => item.jobId === "job-import-scan-cancel"),
      false
    );
    await waitFor(() => {
      const op = host.latest.operations.find((item) => item.id === "job-import-scan-cancel");
      return op && op.status === "running";
    });
    host.rpc.cancelSet.add("job-import-scan-cancel");
    await waitFor(() =>
      host.rpc.finishCalls.some((item) => item.input.id === "job-import-scan-cancel")
    );
    const scanCancelFinish = host.rpc.finishCalls.find(
      (item) => item.input.id === "job-import-scan-cancel"
    );
    assert.equal(scanCancelFinish.input.result.action, "db_import");
    assert.equal(scanCancelFinish.input.result.localPath, "/ws/scan-cancel.sql");
    assert.equal(scanCancelFinish.input.result.cancelled, true);
    assert.equal(scanCancelFinish.input.result.timedOut, false);
    assert.equal(scanCancelFinish.input.result.exitCode, null);
    assert.equal(scanCancelFinish.input.result.error, "");
    await waitFor(() =>
      host.latest.operations.some(
        (op) => op.id === "job-import-scan-cancel" && op.status === "cancelled"
      )
    );
    assert.equal(
      host.latest.operations.find((op) => op.id === "job-import-scan-cancel").error,
      "已取消"
    );
    const resolveScan = pendingScan;
    pendingScan = null;
    resolveScan(dbImportScanSuccess());
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(
      host.rpc.finishCalls.filter((item) => item.input.id === "job-import-scan-cancel").length,
      1
    );
    assert.equal(
      host.latest.pendingConfirms.some((item) => item.jobId === "job-import-scan-cancel"),
      false
    );
    assert.equal(importCalls.some((item) => item.localPath === "/ws/scan-cancel.sql"), false);

    // Cancelling while running sends dbCancel and finalizes as cancelled.
    host.rpc.incoming.push(
      makeReq({
        id: "job-import-run-cancel",
        action: "db_import",
        connectionId: conn.id,
        payload: { localPath: "run-cancel.sql", timeoutSec: 30 },
        needsConfirm: true,
        meta: { readOnly: false, forceManual: true },
      })
    );
    await waitFor(() =>
      host.latest.pendingConfirms.some((item) => item.jobId === "job-import-run-cancel")
    );
    host.latest.request("confirm", { jobId: "job-import-run-cancel", decision: "once" });
    await waitFor(() => pendingRun !== null && pendingRun.input.localPath === "/ws/run-cancel.sql");
    const cancelRequestId = pendingRun.input.requestId;
    assert.match(cancelRequestId, /^db-job-import-run-cancel-/);
    assert.equal(pendingRun.input.timeoutSec, 30);
    host.rpc.cancelSet.add("job-import-run-cancel");
    await waitFor(() =>
      host.rpc.dbCancelCalls.some((call) => call.input.requestId === cancelRequestId)
    );
    await waitFor(() =>
      host.rpc.finishCalls.some((item) => item.input.id === "job-import-run-cancel")
    );
    const runCancelFinish = host.rpc.finishCalls.find(
      (item) => item.input.id === "job-import-run-cancel"
    );
    assert.equal(runCancelFinish.input.result.action, "db_import");
    assert.equal(runCancelFinish.input.result.localPath, "/ws/run-cancel.sql");
    assert.equal(runCancelFinish.input.result.bytes, 200);
    assert.equal(runCancelFinish.input.result.statements, 5);
    assert.equal(runCancelFinish.input.result.executed, 1);
    assert.equal(runCancelFinish.input.result.affectedRows, 3);
    assert.equal(runCancelFinish.input.result.failedStatement, 0);
    assert.equal(runCancelFinish.input.result.failedLine, 0);
    assert.equal(runCancelFinish.input.result.cancelled, true);
    assert.equal(runCancelFinish.input.result.timedOut, false);
    assert.equal(runCancelFinish.input.result.exitCode, null);
    assert.equal(runCancelFinish.input.result.error, "");
    await waitFor(() =>
      host.latest.operations.some(
        (op) => op.id === "job-import-run-cancel" && op.status === "cancelled"
      )
    );
    assert.equal(
      host.latest.operations.find((op) => op.id === "job-import-run-cancel").error,
      "已取消"
    );
  } finally {
    cleanupHost(host);
  }
});
