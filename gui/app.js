// App half of the remote-ops plugin: owns connections, OS-keychain secrets,
// child processes/tunnels, the Askpass listener, the RPC polling loop and the
// contract snapshot the window panel renders. Runs once per app process.

const plugin = require("@opencode/plugin");
const commands = require("./lib/commands.js");
const clientsLib = require("./lib/clients.js");
const clientInstallLib = require("./lib/client-install.js");
const secretsLib = require("./lib/secrets.js");
const { redactSecrets } = require("./lib/redact.js");
const { pushAudit, makeOutputSummary, AUDIT_LIMIT } = require("./lib/audit.js");
const { parseMysqlBatch, parsePsqlCsv, formatDbRows } = require("./lib/parse.js");
const { buildSchemaSql } = require("./lib/schema.js");

const CONTRACT_ID = "remote-ops";
const RPC_ID = "remoteops";
const POLL_INTERVAL_SEC = 0.3;
const TUNNEL_PROBE_DEADLINE_MS = 8000;
const SSH_CONNECT_TIMEOUT_SEC = 15;
const DB_CONNECT_TIMEOUT_SEC = 10;
const DB_PROBE_TIMEOUT_SEC = 5;
const AUTO_CONNECT_TIMEOUT_MS = 30000;
const MAX_CAPTURE_CHARS = 512 * 1024;
const MAX_OPERATIONS = 200;
const MAX_SNAPSHOT_OUTPUT_CHARS = 65536;
const SUMMARY_MAX_CHARS = 2000;
const REQUEST_TIMEOUT_SEC = 5;

module.exports = plugin.defineApp((ctx) => {
  const Process = ctx.GetService("Process");
  const Store = ctx.GetService("Store");
  const Secrets = ctx.GetService("Secrets");
  const Server = ctx.GetService("Server");
  const Contracts = ctx.GetService("Contracts");
  const App = ctx.GetService("App");
  const System = ctx.GetService("System");
  const Askpass = ctx.GetService("Askpass");
  let Console = null;
  try {
    Console = ctx.GetService("Console");
  } catch (e) {
    Console = null;
  }
  let Servers = null;
  try {
    Servers = ctx.GetService("Servers");
  } catch (e) {
    Servers = null;
  }
  let Http = null;
  try {
    Http = ctx.GetService("Http");
  } catch (e) {
    Http = null;
  }

  const platform = App.Platform;
  const connectionsStore = Store.Value("connections", []);
  const auditStore = Store.Value("audit", []);
  const settingsStore = Store.Value("settings", { saveOutputSummary: false });
  const drivers = {
    checked: false,
    sameMachine: false,
    builtin: false,
    mysql: false,
    postgres: false,
    runtime: "",
    version: "",
  };
  const clientsState = {
    mysql: newClientState("mysql"),
    postgres: newClientState("postgres"),
  };
  let driverStatusPromise = null;
  let driverStatusWarned = false;
  let clientsRefreshChain = Promise.resolve();

  const runtime = new Map();
  const jobs = new Map();
  const pendingConfirms = new Map();
  const watchedDirs = new Set();
  const rpcErrorsLogged = new Set();
  let opsList = [];
  let notice = null;
  let noticeSeq = 0;
  let requestSeq = 0;
  let attemptSeq = 0;
  let idCounter = 0;
  let disposed = false;
  const pollInflight = new Set();
  let publishScheduled = false;
  let publishDirty = false;
  let published = null;
  let knownHostsError = "";
  let knownHostsReady = null;

  // ------------------------------------------------------------------ utils

  function errorText(error) {
    if (error && typeof error.message === "string") return error.message;
    return String(error === undefined || error === null ? "未知错误" : error);
  }

  function safeRandomId() {
    try {
      const id = String(System.RandomId()).replace(/[^A-Za-z0-9]/g, "");
      if (id) return id;
    } catch (e) {
      // fall through
    }
    return String(Math.random()).replace(/[^0-9]/g, "") + String(++idCounter);
  }

  const clientId = "remote-ops-app-" + safeRandomId();

  function logWarn(message) {
    try {
      if (Console && typeof Console.Warn === "function") Console.Warn(redactSecrets(String(message)));
    } catch (e) {
      // ignore
    }
  }

  function logError(message) {
    try {
      if (Console && typeof Console.Error === "function") Console.Error(redactSecrets(String(message)));
    } catch (e) {
      // ignore
    }
  }

  function joinPath(base, name) {
    const a = String(base || "").replace(/[\\/]+$/, "");
    const b = String(name || "").replace(/^[\\/]+/, "");
    return a ? a + "/" + b : b;
  }

  function collapse(text, max) {
    const value = String(text === undefined || text === null ? "" : text)
      .replace(/\s+/g, " ")
      .trim();
    const limit = max || 200;
    if (value.length <= limit) return value;
    return value.slice(0, limit - 1) + "…";
  }

  function appendCapped(previous, chunk) {
    const next = String(previous || "") + String(chunk === undefined || chunk === null ? "" : chunk);
    if (next.length <= MAX_CAPTURE_CHARS) return next;
    return next.slice(0, MAX_CAPTURE_CHARS);
  }

  function combinedOutput(stdout, stderr) {
    const out = String(stdout || "");
    const err = String(stderr || "");
    if (!err) return out;
    if (!out) return err;
    return out + (out.endsWith("\n") ? "" : "\n") + err;
  }

  function capSnapshotOutput(text) {
    const value = String(text || "");
    if (value.length <= MAX_SNAPSHOT_OUTPUT_CHARS) return value;
    return value.slice(0, MAX_SNAPSHOT_OUTPUT_CHARS) + "\n… (output truncated)";
  }

  function readConnections() {
    const raw = connectionsStore.Get();
    if (!Array.isArray(raw)) return [];
    const list = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !entry.id) continue;
      list.push(commands.sanitizeConnection(entry));
    }
    return list;
  }

  function readAudit() {
    const raw = auditStore.Get();
    return Array.isArray(raw) ? raw : [];
  }

  function readSettings() {
    const raw = settingsStore.Get();
    return { saveOutputSummary: !!(raw && typeof raw === "object" && raw.saveOutputSummary === true) };
  }

  function secretsAvailable() {
    try {
      return Secrets.Available() === true;
    } catch (e) {
      return false;
    }
  }

  function knownHostsPath() {
    return joinPath(App.PluginDataDir(), "known_hosts");
  }

  function newClientState(tool) {
    return {
      available: false,
      source: "none",
      version: "",
      path: "",
      installable: clientsLib.supportsInstall(tool, platform),
      installing: false,
      phase: "",
      error: "",
    };
  }

  function isSameMachineServer() {
    try {
      if (!Servers || typeof Servers.Endpoint !== "function") return false;
      const endpoint = Servers.Endpoint();
      return !!(endpoint && endpoint.sameMachine === true);
    } catch (e) {
      // Fail closed: built-in RPC receives the password, so require a
      // confirmed same-machine endpoint.
      return false;
    }
  }

  async function refreshDriverStatus() {
    const sameMachine = isSameMachineServer();
    try {
      const res = await rpcCall("driverStatus", {}, null);
      const r = res && typeof res === "object" ? res : {};
      drivers.checked = true;
      drivers.sameMachine = sameMachine;
      drivers.builtin = r.builtin === true && sameMachine;
      drivers.mysql = r.mysql === true && sameMachine;
      drivers.postgres = r.postgres === true && sameMachine;
      drivers.runtime = typeof r.runtime === "string" ? r.runtime : "";
      drivers.version = typeof r.version === "string" ? r.version : "";
    } catch (e) {
      drivers.checked = true;
      drivers.sameMachine = sameMachine;
      drivers.builtin = false;
      drivers.mysql = false;
      drivers.postgres = false;
      drivers.runtime = "";
      drivers.version = "";
      if (!driverStatusWarned) {
        driverStatusWarned = true;
        logWarn("[remote-ops] driverStatus failed: " + errorText(e));
      }
    }
    bump(true);
  }

  function ensureDriverStatus() {
    if (!driverStatusPromise) driverStatusPromise = refreshDriverStatus();
    return driverStatusPromise;
  }

  async function hasManagedClient(tool) {
    if (tool !== "mysql") return false;
    const rel = clientsLib.managedLicenseRel("mysql");
    if (!rel) return false;
    try {
      const content = await App.ReadDataFileAsync(rel);
      return content !== null && content !== undefined;
    } catch (e) {
      return false;
    }
  }

  async function resolveClientProgram(tool) {
    if (
      tool === "mysql" &&
      clientsLib.supportsInstall("mysql", platform) &&
      (await hasManagedClient("mysql"))
    ) {
      return clientsLib.managedProgramPath(App.PluginDataDir(), "mysql", platform);
    }
    return commands.programFor(tool, platform);
  }

  async function probeSystemClient(tool) {
    const program = commands.programFor(tool, platform);
    try {
      const out = await Process.RunAsync({ program, args: ["--version"], timeout: 5 });
      const ok = out && out.ok === true && out.code === 0;
      const text = ok ? String(out.stdout || "") + " " + String(out.stderr || "") : "";
      const match = /(\d+\.\d+(?:\.\d+)?)/.exec(text);
      if (match) return { available: true, source: "system", version: match[1], path: program };
    } catch (e) {
      // Missing client or failed probe: treated as not installed.
    }
    return { available: false, source: "none", version: "", path: "" };
  }

  async function doRefreshClients() {
    const next = {
      mysql: { ...clientsState.mysql },
      postgres: { ...clientsState.postgres },
    };
    if (await hasManagedClient("mysql")) {
      next.mysql.available = true;
      next.mysql.source = "managed";
      next.mysql.version = clientsLib.MYSQL_MANIFEST.version;
      next.mysql.path = clientsLib.managedProgramPath(App.PluginDataDir(), "mysql", platform);
    } else {
      const sys = await probeSystemClient("mysql");
      next.mysql.available = sys.available;
      next.mysql.source = sys.source;
      next.mysql.version = sys.version;
      next.mysql.path = sys.path;
    }
    const pg = await probeSystemClient("psql");
    next.postgres.available = pg.available;
    next.postgres.source = pg.source;
    next.postgres.version = pg.version;
    next.postgres.path = pg.path;
    next.mysql.installable = clientsLib.supportsInstall("mysql", platform);
    next.postgres.installable = clientsLib.supportsInstall("postgres", platform);
    for (const tool of ["mysql", "postgres"]) {
      next[tool].installing = clientsState[tool].installing === true;
      next[tool].phase = clientsState[tool].phase || "";
      next[tool].error = clientsState[tool].error || "";
    }
    clientsState.mysql = next.mysql;
    clientsState.postgres = next.postgres;
    bump(true);
  }

  function refreshClients() {
    clientsRefreshChain = clientsRefreshChain
      .catch(() => {})
      .then(() => doRefreshClients())
      .catch((e) => {
        logWarn("[remote-ops] refreshClients failed: " + errorText(e));
      });
    return clientsRefreshChain;
  }

  async function ensureKnownHosts() {
    try {
      const existing = await App.ReadDataFileAsync("known_hosts");
      if (typeof existing !== "string") {
        const res = await App.WriteDataFileAsync("known_hosts", "", { createDirs: true });
        if (res && res.ok === false) {
          knownHostsError = "无法初始化 known_hosts：" + (res.error || "写入失败");
        }
      }
    } catch (e) {
      try {
        const res = await App.WriteDataFileAsync("known_hosts", "", { createDirs: true });
        if (res && res.ok === false) {
          knownHostsError = "无法初始化 known_hosts：" + (res.error || "写入失败");
        }
      } catch (e2) {
        knownHostsError = "无法初始化 known_hosts：" + errorText(e2);
      }
    }
  }

  function generateConnectionId() {
    const existing = new Set(readConnections().map((c) => c.id));
    for (let i = 0; i < 5; i++) {
      const id = "c-" + safeRandomId().slice(0, 12);
      if (id.length > 3 && !existing.has(id)) return id;
    }
    return "c-" + Date.now().toString(36) + "-" + ++idCounter;
  }

  // ------------------------------------------------------------- snapshots

  function snapshotConnectionList() {
    return readConnections().map((conn) => {
      const rt = runtime.get(conn.id);
      const status = rt ? rt.status : "disconnected";
      return {
        ...commands.sanitizeConnection(conn),
        status,
        connected: status === "connected",
        error: redactSecrets(rt && rt.error ? String(rt.error) : ""),
        target: commands.connectionTarget(conn),
      };
    });
  }

  function opDuration(op) {
    if (!op || !(op.startedAt > 0)) return 0;
    const end = op.finishedAt > 0 ? op.finishedAt : System.Now();
    return Math.max(0, end - op.startedAt);
  }

  function buildSnapshot() {
    const connections = snapshotConnectionList();
    const operations = [];
    for (const op of opsList) {
      operations.push({
        id: op.id,
        ts: op.ts,
        connectionId: op.connectionId,
        connectionName: op.connectionName,
        kind: op.kind,
        tool: op.tool,
        summary: op.summary,
        readOnly: op.readOnly === true,
        write: op.write === true,
        needsConfirm: op.needsConfirm === true,
        status: op.status,
        exitCode: op.exitCode === undefined ? null : op.exitCode,
        durationMs: opDuration(op),
        error: op.error || "",
        output: capSnapshotOutput(combinedOutput(op.stdout, op.stderr)),
      });
    }
    const confirms = [];
    for (const job of pendingConfirms.values()) {
      confirms.push({
        jobId: job.id,
        connectionId: job.connectionId,
        connectionName: job.connectionName,
        kind: job.kind,
        action: job.action,
        summary: job.confirmSummary || job.summary,
      });
    }
    return {
      revision: ++revision,
      connections,
      operations,
      pendingConfirms: confirms,
      settings: readSettings(),
      drivers: { ...drivers },
      clients: {
        mysql: { ...clientsState.mysql },
        postgres: { ...clientsState.postgres },
      },
      secretsAvailable: secretsAvailable(),
      notice: notice ? { id: notice.id, level: notice.level, text: notice.text } : null,
      auditCount: readAudit().length,
      request: (kind, payload) => request(kind, payload),
    };
  }

  let revision = 0;

  function publishNow() {
    if (disposed) return;
    try {
      const snapshot = buildSnapshot();
      published = Contracts.Provide(CONTRACT_ID, snapshot);
    } catch (e) {
      logError("[remote-ops] publish failed: " + errorText(e));
    }
  }

  function publishSoon() {
    publishDirty = true;
    if (publishScheduled || disposed) return;
    publishScheduled = true;
    task.delay(0.15, () => {
      publishScheduled = false;
      if (disposed) return;
      if (publishDirty) {
        publishDirty = false;
        publishNow();
      }
    });
  }

  function bump(immediate) {
    if (immediate === false) {
      publishSoon();
    } else {
      publishDirty = false;
      publishNow();
    }
  }

  function setNotice(level, text) {
    notice = {
      id: ++noticeSeq,
      level: level === "error" ? "error" : "info",
      text: redactSecrets(String(text || "")).slice(0, 1000),
    };
    bump(true);
  }

  // ---------------------------------------------------- process / resource

  function killHandle(handle) {
    if (!handle) return;
    try {
      handle.Kill();
    } catch (e) {
      // ignore
    }
  }

  function closeListener(listener) {
    if (!listener) return;
    try {
      listener.Close();
    } catch (e) {
      // ignore
    }
  }

  async function deleteTempKey(rel) {
    if (!rel) return;
    try {
      await App.DeleteDataFileAsync(rel, { temp: true });
    } catch (e) {
      // ignore
    }
  }

  function cleanupTempKey(rel) {
    if (!rel) return;
    const promise = deleteTempKey(rel);
    if (promise && typeof promise.catch === "function") promise.catch(() => {});
  }

  async function writeTempKey(keyText) {
    const rel = "remoteops-key-" + safeRandomId().slice(0, 16);
    let res;
    try {
      res = await App.WriteDataFileAsync(rel, String(keyText || ""), { temp: true });
    } catch (e) {
      throw new Error("写入临时私钥文件失败：" + errorText(e));
    }
    if (!res || res.ok === false) {
      throw new Error("写入临时私钥文件失败：" + ((res && res.error) || "未知错误"));
    }
    const fullPath = joinPath(App.TempDir(), rel);
    if (platform !== "windows") {
      try {
        const chmod = await Process.RunAsync({ program: "chmod", args: ["600", fullPath] });
        if (!chmod || chmod.ok === false) {
          const detail = chmod ? chmod.error || chmod.stderr || "chmod 失败" : "chmod 失败";
          throw new Error("设置私钥文件权限失败：" + detail);
        }
      } catch (e) {
        await deleteTempKey(rel);
        throw new Error(errorText(e));
      }
    }
    return { rel, path: fullPath };
  }

  function missingClientMessage(tool, program, error) {
    const hint = tool === "mysql" ? "，或在连接面板中安装 MySQL 客户端/切换到内置驱动" : "";
    return (
      "未找到或无法启动 " +
      tool +
      " 客户端（" +
      program +
      "）：" +
      (error || "未知错误") +
      "。请确认已安装 " +
      tool +
      " 客户端并加入 PATH" +
      hint +
      "。"
    );
  }

  function runCaptured(spec, onHandle) {
    return new Promise((resolve) => {
      let handle;
      try {
        handle = Process.Spawn(spec);
      } catch (e) {
        resolve({
          ok: false,
          code: undefined,
          error: errorText(e),
          timedOut: false,
          killed: false,
          stdout: "",
          stderr: "",
        });
        return;
      }
      try {
        if (onHandle) onHandle(handle);
      } catch (e) {
        // ignore
      }
      const out = [];
      const err = [];
      try {
        handle.Output.Connect((stream, text) => {
          if (stream === "stderr") err.push(String(text));
          else out.push(String(text));
        });
      } catch (e) {
        // ignore
      }
      Promise.resolve(handle.WaitAsync()).then(
        (exit) => {
          const e = exit || {};
          resolve({
            ok: !e.error && !e.timedOut && e.code === 0,
            code: e.code,
            error: e.error,
            timedOut: e.timedOut === true,
            killed: e.killed === true,
            stdout: out.join(""),
            stderr: err.join(""),
          });
        },
        (e) => {
          resolve({
            ok: false,
            code: undefined,
            error: errorText(e),
            timedOut: false,
            killed: false,
            stdout: out.join(""),
            stderr: err.join(""),
          });
        }
      );
    });
  }

  // --------------------------------------------------------------- runtime

  function newRuntime(id) {
    return {
      id,
      status: "disconnected",
      error: "",
      token: 0,
      listener: null,
      secrets: null,
      connectProc: null,
      tunnel: null,
      tunnelKeyRel: "",
      tunnelPort: 0,
      tunnelStderr: "",
      driver: "",
      program: "",
    };
  }

  function getRuntime(id) {
    let rt = runtime.get(id);
    if (!rt) {
      rt = newRuntime(id);
      runtime.set(id, rt);
    }
    return rt;
  }

  function runtimeIsCurrent(rt, token) {
    return !disposed && !!rt && rt.token === token && runtime.get(rt.id) === rt;
  }

  function stopRuntime(id, finalStatus, finalError) {
    const rt = runtime.get(id);
    if (!rt) return;
    rt.token = ++attemptSeq;
    rt.status = finalStatus || "disconnected";
    rt.error = finalError || "";
    killHandle(rt.connectProc);
    rt.connectProc = null;
    const tunnel = rt.tunnel;
    rt.tunnel = null;
    killHandle(tunnel);
    if (rt.tunnelKeyRel) {
      cleanupTempKey(rt.tunnelKeyRel);
      rt.tunnelKeyRel = "";
    }
    closeListener(rt.listener);
    rt.listener = null;
    rt.secrets = null;
    rt.tunnelPort = 0;
    rt.tunnelStderr = "";
    rt.driver = "";
    rt.program = "";
  }

  function disconnectConnection(id, finalStatus, finalError) {
    const status = finalStatus || "disconnected";
    const reason = status === "error" ? finalError || "连接已断开" : "连接已断开";
    cancelJobsForConnection(id, reason);
    stopRuntime(id, status, finalError || "");
    const list = readConnections();
    let isSsh = false;
    for (const c of list) {
      if (c.id === id && c.kind === "ssh") {
        isSsh = true;
        break;
      }
    }
    if (isSsh) {
      for (const c of list) {
        if (c.kind === "ssh" || c.sshTunnel !== id) continue;
        const rt = runtime.get(c.id);
        if (rt && (rt.status === "connected" || rt.status === "connecting")) {
          disconnectConnection(c.id, "error", "SSH 隧道连接已断开");
        }
      }
    }
  }

  // --------------------------------------------------------------- secrets

  function secretKey(id, name) {
    return "conn." + id + "." + name;
  }

  function sshKeyKey(id, index) {
    return secretsLib.chunkKey(secretKey(id, "sshKey"), index);
  }

  async function setSecretChecked(key, value) {
    if (!secretsLib.isValidSecretKey(key)) throw new Error("凭据键名无效");
    let ok = false;
    try {
      ok = await Secrets.SetAsync(key, String(value));
    } catch (e) {
      throw new Error("写入系统凭据库失败：" + errorText(e));
    }
    if (!ok) throw new Error("写入系统凭据库失败（系统凭据库不可用或值过大）");
  }

  async function deleteSecretQuietly(key) {
    if (!secretsLib.isValidSecretKey(key)) return;
    try {
      await Secrets.DeleteAsync(key);
    } catch (e) {
      // ignore
    }
  }

  async function deleteKeyChunks(id, meta) {
    const count = Math.max(0, Math.floor(Number(meta && meta.sshKeyChunks) || 0));
    for (let i = 0; i < count; i++) {
      await deleteSecretQuietly(sshKeyKey(id, i));
    }
  }

  async function deleteConnectionSecrets(meta) {
    if (!meta || !meta.id) return;
    await deleteKeyChunks(meta.id, meta);
    await deleteSecretQuietly(secretKey(meta.id, "sshPassphrase"));
    await deleteSecretQuietly(secretKey(meta.id, "sshPassword"));
    await deleteSecretQuietly(secretKey(meta.id, "dbPassword"));
  }

  async function readSecret(key) {
    try {
      const value = await Secrets.GetAsync(key);
      return typeof value === "string" ? value : "";
    } catch (e) {
      return "";
    }
  }

  async function loadSecrets(conn) {
    const out = { sshKey: "", sshPassphrase: "", sshPassword: "", dbPassword: "" };
    if (conn.kind === "ssh") {
      if (conn.auth === "password") {
        out.sshPassword = await readSecret(secretKey(conn.id, "sshPassword"));
        if (!out.sshPassword) {
          throw new Error("系统凭据库中未找到该连接的 SSH 密码，请在面板中编辑连接并重新填写密码。");
        }
      } else {
        const count = Math.max(0, Math.floor(Number(conn.sshKeyChunks) || 0));
        const chunks = [];
        for (let i = 0; i < count; i++) {
          const value = await readSecret(sshKeyKey(conn.id, i));
          if (!value) {
            throw new Error("系统凭据库中未找到完整的 SSH 私钥，请在面板中编辑连接并重新粘贴私钥。");
          }
          chunks.push(value);
        }
        if (!chunks.length) {
          throw new Error("系统凭据库中未找到 SSH 私钥，请在面板中编辑连接并重新粘贴私钥。");
        }
        out.sshKey = secretsLib.joinSecret(chunks);
        out.sshPassphrase = await readSecret(secretKey(conn.id, "sshPassphrase"));
      }
    } else {
      out.dbPassword = await readSecret(secretKey(conn.id, "dbPassword"));
      if (!out.dbPassword) {
        throw new Error("系统凭据库中未找到该连接的数据库密码，请在面板中编辑连接并重新填写密码。");
      }
    }
    return out;
  }

  function buildConnectionMeta(payload, id, sshKeyChunks) {
    const kind = payload.kind;
    const base = {
      id,
      name: String(payload.name || "").trim(),
      kind,
      readOnly: payload.readOnly === true,
    };
    if (kind === "ssh") {
      const auth = payload.auth === "password" ? "password" : "key";
      return {
        ...base,
        host: String(payload.host || "").trim(),
        port: Number(payload.port || 22),
        username: String(payload.username || "").trim(),
        auth,
        sshKeyChunks: auth === "key" ? Math.max(0, Number(sshKeyChunks) || 0) : 0,
        driver: "auto",
      };
    }
    return {
      ...base,
      dbHost: String(payload.dbHost || "").trim(),
      dbPort: Number(payload.dbPort || (kind === "postgres" ? 5432 : 3306)),
      dbName: String(payload.dbName || "").trim(),
      dbUser: String(payload.dbUser || "").trim(),
      sshTunnel: String(payload.sshTunnel || "").trim(),
      driver: payload.driver === "builtin" || payload.driver === "cli" ? payload.driver : "auto",
    };
  }

  async function readSecretRaw(key) {
    if (!secretsLib.isValidSecretKey(key)) return null;
    try {
      const value = await Secrets.GetAsync(key);
      return typeof value === "string" ? value : null;
    } catch (e) {
      return null;
    }
  }

  async function restoreSecrets(backup) {
    const keys = Array.from(backup.keys());
    for (const key of keys) {
      const previous = backup.get(key);
      try {
        if (typeof previous === "string") {
          await Secrets.SetAsync(key, previous);
        } else {
          await Secrets.DeleteAsync(key);
        }
      } catch (e) {
        // Best-effort rollback; keep restoring remaining keys.
      }
    }
  }

  async function persistConnection(payload, prev) {
    const id = prev ? prev.id : generateConnectionId();
    const kind = payload.kind;
    const auth = kind === "ssh" ? (payload.auth === "password" ? "password" : "key") : "";
    const keyBase = secretKey(id, "sshKey");
    const passphraseKey = secretKey(id, "sshPassphrase");
    const sshPasswordKey = secretKey(id, "sshPassword");
    const dbPasswordKey = secretKey(id, "dbPassword");
    const oldChunkCount =
      prev && prev.kind === "ssh" && prev.auth === "key" ? Math.max(0, Number(prev.sshKeyChunks) || 0) : 0;
    let chunkCount = oldChunkCount;
    const newKey = kind === "ssh" && auth === "key" ? String(payload.sshKey || "") : "";
    const newKeyChunks = newKey.trim() ? secretsLib.chunkSecret(newKey) : [];
    const maxChunks = Math.max(oldChunkCount, newKeyChunks.length);

    const backup = new Map();
    for (let i = 0; i < maxChunks; i++) {
      const key = secretsLib.chunkKey(keyBase, i);
      backup.set(key, await readSecretRaw(key));
    }
    backup.set(passphraseKey, await readSecretRaw(passphraseKey));
    backup.set(sshPasswordKey, await readSecretRaw(sshPasswordKey));
    backup.set(dbPasswordKey, await readSecretRaw(dbPasswordKey));

    try {
      if (kind === "ssh") {
        if (auth === "key") {
          if (prev && prev.kind === "ssh" && prev.auth === "password") {
            await deleteSecretQuietly(sshPasswordKey);
          }
          if (prev && prev.kind !== "ssh") {
            await deleteSecretQuietly(dbPasswordKey);
          }
          if (newKeyChunks.length) {
            for (let i = 0; i < newKeyChunks.length; i++) {
              await setSecretChecked(secretsLib.chunkKey(keyBase, i), newKeyChunks[i]);
            }
            for (let i = newKeyChunks.length; i < oldChunkCount; i++) {
              await deleteSecretQuietly(secretsLib.chunkKey(keyBase, i));
            }
            chunkCount = newKeyChunks.length;
          }
          if (payload.sshPassphrase) {
            await setSecretChecked(passphraseKey, String(payload.sshPassphrase));
          }
        } else {
          if (payload.sshPassword) {
            await setSecretChecked(sshPasswordKey, String(payload.sshPassword));
          }
          if (prev && prev.kind === "ssh" && prev.auth === "key") {
            await deleteKeyChunks(id, prev);
            await deleteSecretQuietly(passphraseKey);
          }
          if (prev && prev.kind !== "ssh") {
            await deleteSecretQuietly(dbPasswordKey);
          }
          chunkCount = 0;
        }
      } else {
        if (payload.dbPassword) {
          await setSecretChecked(dbPasswordKey, String(payload.dbPassword));
        }
        if (prev && prev.kind === "ssh") {
          await deleteKeyChunks(id, prev);
          await deleteSecretQuietly(passphraseKey);
          await deleteSecretQuietly(sshPasswordKey);
        }
      }
    } catch (e) {
      // A failed keychain write must leave the previously saved connection intact.
      await restoreSecrets(backup);
      throw e;
    }

    const meta = buildConnectionMeta(payload, id, chunkCount);
    const list = readConnections();
    const index = list.findIndex((c) => c.id === id);
    if (prev && index < 0) {
      // The connection was deleted while this save was in flight: remove any
      // secrets this save wrote and never resurrect the metadata.
      await deleteKeyChunks(id, { sshKeyChunks: Math.max(chunkCount, oldChunkCount) });
      await deleteSecretQuietly(passphraseKey);
      await deleteSecretQuietly(sshPasswordKey);
      await deleteSecretQuietly(dbPasswordKey);
      throw new Error("连接已被删除，保存已取消");
    }
    const nextList = index >= 0 ? list.map((c, i) => (i === index ? meta : c)) : list.concat([meta]);
    connectionsStore.Set(nextList);
    return meta;
  }

  // --------------------------------------------------------------- connect

  function connectConnection(id) {
    const conn = readConnections().find((c) => c.id === id);
    if (!conn) {
      setNotice("error", "连接不存在");
      return;
    }
    const rt = getRuntime(id);
    if (rt.status === "connecting" || rt.status === "connected") return;
    stopRuntime(id, "connecting", "");
    const token = rt.token;
    bump(true);
    task.spawn(async () => {
      try {
        await doConnect(conn, rt, token);
      } catch (e) {
        failRuntime(conn.id, rt, token, errorText(e));
      }
    });
  }

  async function doConnect(conn, rt, token) {
    await knownHostsReady;
    if (!runtimeIsCurrent(rt, token)) return;
    if (knownHostsError) throw new Error(knownHostsError);
    if (!secretsAvailable()) {
      throw new Error("系统凭据库不可用，无法读取密码或私钥。");
    }
    const secrets = await loadSecrets(conn);
    if (!runtimeIsCurrent(rt, token)) return;
    rt.secrets = secrets;
    if (conn.kind === "ssh") {
      await connectSsh(conn, rt, token, secrets);
    } else {
      await connectDb(conn, rt, token, secrets);
    }
  }

  function failRuntime(connId, rt, token, message) {
    if (!runtimeIsCurrent(rt, token)) return;
    const text = redactSecrets(String(message || "连接失败")).slice(0, 800);
    killHandle(rt.connectProc);
    rt.connectProc = null;
    const tunnel = rt.tunnel;
    rt.tunnel = null;
    killHandle(tunnel);
    if (rt.tunnelKeyRel) {
      cleanupTempKey(rt.tunnelKeyRel);
      rt.tunnelKeyRel = "";
    }
    closeListener(rt.listener);
    rt.listener = null;
    rt.secrets = null;
    rt.tunnelPort = 0;
    rt.tunnelStderr = "";
    rt.driver = "";
    rt.program = "";
    rt.status = "error";
    rt.error = text;
    logWarn("[remote-ops] connect " + connId + " failed: " + text);
    bump(true);
  }

  async function connectSsh(conn, rt, token, secrets) {
    let listener = null;
    try {
      listener = Askpass.Listen();
    } catch (e) {
      throw new Error("无法启动 SSH 认证代理（Askpass）：" + errorText(e));
    }
    if (!runtimeIsCurrent(rt, token)) {
      closeListener(listener);
      return;
    }
    rt.listener = listener;
    listener.Prompted.Connect((prompt) => {
      if (!runtimeIsCurrent(rt, token) || rt.listener !== listener) {
        try {
          if (prompt) prompt.Respond(null);
        } catch (e) {
          // ignore
        }
        return;
      }
      let answer = null;
      if (prompt && prompt.Secret === true && rt.secrets) {
        if (conn.auth === "password") answer = rt.secrets.sshPassword || null;
        else answer = rt.secrets.sshPassphrase || null;
      }
      try {
        if (prompt) prompt.Respond(answer);
      } catch (e) {
        // ignore
      }
    });
    listener.Cleared.Connect(() => {});

    let tempKey = null;
    try {
      let keyPath = "";
      if (conn.auth === "key") {
        tempKey = await writeTempKey(secrets.sshKey || "");
        if (!runtimeIsCurrent(rt, token)) return;
        keyPath = tempKey.path;
      }
      const args = commands.buildSshExecArgs(conn, "echo remote-ops-ok", {
        keyPath,
        knownHostsPath: knownHostsPath(),
        hasPassphrase: conn.auth === "key" && !!secrets.sshPassphrase,
      });
      const program = commands.programFor("ssh", platform);
      const out = await runCaptured(
        {
          program,
          args,
          env: listener.Env || {},
          timeout: SSH_CONNECT_TIMEOUT_SEC,
          stderrFile: true,
        },
        (handle) => {
          if (runtimeIsCurrent(rt, token)) rt.connectProc = handle;
          else killHandle(handle);
        }
      );
      if (rt.connectProc) rt.connectProc = null;
      if (!runtimeIsCurrent(rt, token)) return;
      if (out.error) throw new Error(missingClientMessage("ssh", program, out.error));
      if (out.timedOut) throw new Error("连接 SSH 超时（" + SSH_CONNECT_TIMEOUT_SEC + " 秒）");
      if (out.code !== 0) {
        const detail = String(out.stderr || out.stdout || "").trim();
        throw new Error(
          detail
            ? detail.slice(0, 600)
            : "SSH 连接失败（退出码 " + (out.code === undefined ? "?" : out.code) + "）"
        );
      }
      rt.status = "connected";
      rt.error = "";
      bump(true);
    } finally {
      if (tempKey) await deleteTempKey(tempKey.rel);
    }
  }

  function buildDbArgs(conn, sql) {
    return conn.kind === "postgres" ? commands.buildPsqlArgs(conn, sql) : commands.buildMysqlArgs(conn, sql);
  }

  function buildDbEnv(kind, password) {
    return kind === "postgres" ? commands.buildPsqlEnv(password) : commands.buildMysqlEnv(password);
  }

  function dbToolName(kind) {
    return kind === "postgres" ? "psql" : "mysql";
  }

  function dbProbeFailure(kind, program, out) {
    const tool = dbToolName(kind);
    if (out.error) return missingClientMessage(tool, program, out.error);
    if (out.timedOut) return "数据库连接探测超时";
    if (out.code !== 0) {
      const detail = String(out.stderr || out.stdout || "").trim();
      if (detail) return detail.slice(0, 600);
      return "数据库连接失败（退出码 " + (out.code === undefined ? "?" : out.code) + "）";
    }
    return "";
  }

  async function probeTunnelDb(conn, rt, token, localPort, program) {
    const effective = { ...conn, dbHost: "127.0.0.1", dbPort: localPort };
    const deadline = System.Now() + TUNNEL_PROBE_DEADLINE_MS;
    await task.wait(0.5);
    let lastFailure = "";
    let firstProbe = true;
    while (runtimeIsCurrent(rt, token)) {
      const remainingMs = deadline - System.Now();
      if (!firstProbe && remainingMs <= 0) break;
      firstProbe = false;
      const probeTimeoutSec = Math.max(
        1,
        Math.min(DB_PROBE_TIMEOUT_SEC, Math.ceil(Math.max(remainingMs, 1000) / 1000))
      );
      const out = await runCaptured(
        {
          program,
          args: buildDbArgs(effective, "SELECT 1"),
          env: buildDbEnv(conn.kind, rt.secrets ? rt.secrets.dbPassword : ""),
          timeout: probeTimeoutSec,
          stderrFile: true,
        },
        (handle) => {
          if (runtimeIsCurrent(rt, token)) rt.connectProc = handle;
          else killHandle(handle);
        }
      );
      if (rt.connectProc) rt.connectProc = null;
      if (!runtimeIsCurrent(rt, token)) return;
      const failure = dbProbeFailure(conn.kind, program, out);
      if (!failure) return;
      lastFailure = failure;
      if (out.error) break;
      if (System.Now() >= deadline) break;
      await task.wait(0.5);
    }
    if (!runtimeIsCurrent(rt, token)) return;
    throw new Error(lastFailure || "无法通过 SSH 隧道连接数据库");
  }

  function onTunnelExited(conn, rt, token, tunnelProc, exit) {
    if (!runtimeIsCurrent(rt, token) || rt.tunnel !== tunnelProc) return;
    rt.tunnel = null;
    rt.tunnelPort = 0;
    if (rt.tunnelKeyRel) {
      cleanupTempKey(rt.tunnelKeyRel);
      rt.tunnelKeyRel = "";
    }
    const e = exit || {};
    const detail = rt.tunnelStderr ? rt.tunnelStderr.trim() : "";
    const codeText =
      e.code !== undefined && e.code !== null
        ? "退出码 " + e.code
        : e.error
          ? String(e.error)
          : "已退出";
    const reason = redactSecrets(
      "SSH 隧道已断开（" + codeText + "）" + (detail ? "：" + detail : "")
    ).slice(0, 600);
    if (rt.status === "connecting") {
      rt.token = ++attemptSeq;
      rt.status = "error";
      rt.error = reason;
      rt.tunnelStderr = "";
      killHandle(rt.connectProc);
      rt.connectProc = null;
      closeListener(rt.listener);
      rt.listener = null;
      rt.secrets = null;
      logWarn("[remote-ops] tunnel for " + conn.id + " exited while connecting: " + reason);
      bump(true);
      return;
    }
    rt.status = "error";
    rt.error = reason;
    rt.tunnelStderr = "";
    closeListener(rt.listener);
    rt.listener = null;
    rt.secrets = null;
    cancelJobsForConnection(conn.id, "SSH 隧道已断开");
    bump(true);
  }

  async function ensureTunnelConnection(tunnelConn, isStillWanted) {
    const deadline = System.Now() + AUTO_CONNECT_TIMEOUT_MS;
    let connectStarted = false;
    while (!disposed) {
      if (isStillWanted && !isStillWanted()) return "";
      const rt = runtime.get(tunnelConn.id);
      const status = rt ? rt.status : "disconnected";
      if (status === "connected" && rt && rt.listener && rt.secrets) return "";
      if (status === "connecting") {
        if (System.Now() > deadline) {
          return "SSH 隧道连接「" + tunnelConn.name + "」自动连接超时";
        }
        await task.wait(0.12);
        continue;
      }
      if (connectStarted) {
        const detail = rt && rt.error ? rt.error : "连接已断开或不存在";
        return "SSH 隧道连接「" + tunnelConn.name + "」自动连接失败：" + detail;
      }
      connectStarted = true;
      connectConnection(tunnelConn.id);
      await task.wait(0.05);
    }
    return "插件已卸载";
  }

  async function resolveDbEngine(conn) {
    const mode = conn.driver === "builtin" || conn.driver === "cli" ? conn.driver : "auto";
    const tool = dbToolName(conn.kind);
    const kindKey = conn.kind === "postgres" ? "postgres" : "mysql";
    if (mode === "cli") {
      return { engine: "cli", program: await resolveClientProgram(tool) };
    }
    await ensureDriverStatus();
    const builtinReady = drivers.builtin === true && drivers[kindKey] === true && isSameMachineServer();
    if (mode === "builtin") {
      if (!builtinReady) {
        throw new Error(
          "内置驱动不可用（当前 OpenCode server 运行时未提供 Bun.SQL 或不是本机 server）；请切换为自动或系统客户端。"
        );
      }
      return { engine: "builtin" };
    }
    if (builtinReady) return { engine: "builtin" };
    return { engine: "cli", program: await resolveClientProgram(tool) };
  }

  async function startDbTunnel(conn, rt, token) {
    const tunnelConn = readConnections().find((c) => c.id === conn.sshTunnel);
    if (!tunnelConn || tunnelConn.kind !== "ssh") {
      throw new Error("SSH 隧道连接不存在：请编辑连接并重新选择 SSH 隧道。");
    }
    const tunnelReadyError = await ensureTunnelConnection(tunnelConn, () =>
      runtimeIsCurrent(rt, token)
    );
    if (!runtimeIsCurrent(rt, token)) return 0;
    if (tunnelReadyError) throw new Error(tunnelReadyError);
    const tunnelRt = runtime.get(tunnelConn.id);
    if (!tunnelRt || tunnelRt.status !== "connected" || !tunnelRt.listener || !tunnelRt.secrets) {
      throw new Error("SSH 隧道连接「" + tunnelConn.name + "」未就绪");
    }
    const localPort = System.FreePort();
    if (!localPort) throw new Error("无法分配本地空闲端口用于 SSH 隧道");
    let tempKey = null;
    let tunnelProc = null;
    try {
      let keyPath = "";
      if (tunnelConn.auth === "key") {
        tempKey = await writeTempKey(tunnelRt.secrets.sshKey || "");
        keyPath = tempKey.path;
      }
      if (!runtimeIsCurrent(rt, token)) {
        if (tempKey) await deleteTempKey(tempKey.rel);
        return 0;
      }
      const args = commands.buildSshTunnelArgs(
        tunnelConn,
        { localPort, dbHost: conn.dbHost, dbPort: conn.dbPort },
        {
          keyPath,
          knownHostsPath: knownHostsPath(),
          hasPassphrase: tunnelConn.auth === "key" && !!tunnelRt.secrets.sshPassphrase,
        }
      );
      try {
        tunnelProc = Process.Spawn({
          program: commands.programFor("ssh", platform),
          args,
          keepStdin: true,
          stderrFile: false,
          env: tunnelRt.listener.Env || {},
        });
      } catch (e) {
        if (tempKey) await deleteTempKey(tempKey.rel);
        throw new Error(missingClientMessage("ssh", commands.programFor("ssh", platform), errorText(e)));
      }
      rt.tunnel = tunnelProc;
      rt.tunnelPort = localPort;
      rt.tunnelKeyRel = tempKey ? tempKey.rel : "";
      rt.tunnelStderr = "";
      try {
        tunnelProc.Output.Connect((stream, text) => {
          if (stream === "stderr" && runtimeIsCurrent(rt, token) && rt.tunnel === tunnelProc) {
            rt.tunnelStderr = (rt.tunnelStderr + String(text)).slice(-4096);
          }
        });
      } catch (e) {
        // ignore
      }
      try {
        tunnelProc.Exited.Connect((exit) => {
          onTunnelExited(conn, rt, token, tunnelProc, exit);
        });
      } catch (e) {
        // ignore
      }
      return localPort;
    } catch (e) {
      if (tempKey && (!rt.tunnel || rt.tunnelKeyRel !== tempKey.rel)) {
        await deleteTempKey(tempKey.rel);
      }
      throw e;
    }
  }

  async function probeBuiltinDb(conn, rt, token, secrets, host, port) {
    const deadline = System.Now() + (conn.sshTunnel ? TUNNEL_PROBE_DEADLINE_MS : 0);
    let lastFailure = "";
    let firstProbe = true;
    while (runtimeIsCurrent(rt, token)) {
      const remainingMs = deadline - System.Now();
      if (!firstProbe && (!conn.sshTunnel || remainingMs <= 0)) break;
      firstProbe = false;
      const probeTimeoutSec = conn.sshTunnel
        ? Math.max(1, Math.min(DB_PROBE_TIMEOUT_SEC, Math.ceil(Math.max(remainingMs, 1000) / 1000)))
        : Math.min(DB_PROBE_TIMEOUT_SEC, 5);
      const requestId = "probe-" + safeRandomId().slice(0, 16);
      let res;
      try {
        res = await rpcCall(
          "dbRun",
          {
            requestId,
            kind: conn.kind,
            host,
            port: Number(port),
            username: conn.dbUser,
            password: secrets.dbPassword || "",
            database: conn.dbName,
            sql: "SELECT 1",
            timeoutSec: probeTimeoutSec,
          },
          null,
          probeTimeoutSec + 5
        );
      } catch (e) {
        throw new Error(errorText(e));
      }
      if (!runtimeIsCurrent(rt, token)) return;
      if (!res || typeof res !== "object") {
        lastFailure = "数据库连接探测失败";
      } else if (res.cancelled === true) {
        throw new Error("数据库连接探测已取消");
      } else if (res.timedOut === true) {
        lastFailure = "数据库连接探测超时";
      } else if (res.error) {
        lastFailure = String(res.error);
      } else {
        return;
      }
      if (!conn.sshTunnel) break;
      if (System.Now() >= deadline) break;
      await task.wait(0.5);
    }
    if (!runtimeIsCurrent(rt, token)) return;
    throw new Error(lastFailure || "无法连接数据库");
  }

  async function connectDb(conn, rt, token, secrets) {
    const defaultPort = conn.kind === "postgres" ? 5432 : 3306;
    const selection = await resolveDbEngine(conn);
    if (!runtimeIsCurrent(rt, token)) return;
    if (selection.engine === "builtin") {
      let host = conn.dbHost;
      let port = Number(conn.dbPort || defaultPort);
      if (conn.sshTunnel) {
        const localPort = await startDbTunnel(conn, rt, token);
        if (!runtimeIsCurrent(rt, token)) return;
        if (!localPort) return;
        host = "127.0.0.1";
        port = localPort;
      }
      try {
        await probeBuiltinDb(conn, rt, token, secrets, host, port);
      } catch (e) {
        if (!runtimeIsCurrent(rt, token)) return;
        const detail = rt.tunnelStderr ? String(rt.tunnelStderr).trim() : "";
        const suffix = detail ? "；SSH 隧道输出：" + detail.slice(-500) : "";
        throw new Error(errorText(e) + suffix);
      }
      if (!runtimeIsCurrent(rt, token)) return;
      rt.driver = "builtin";
      rt.program = "";
      rt.status = "connected";
      rt.error = "";
      bump(true);
      return;
    }
    const program = selection.program || commands.programFor(dbToolName(conn.kind), platform);
    rt.driver = "cli";
    rt.program = program;
    if (conn.sshTunnel) {
      const localPort = await startDbTunnel(conn, rt, token);
      if (!runtimeIsCurrent(rt, token)) return;
      if (!localPort) return;
      try {
        await probeTunnelDb(conn, rt, token, localPort, program);
      } catch (e) {
        const detail = rt.tunnelStderr ? String(rt.tunnelStderr).trim() : "";
        const suffix = detail ? "；SSH 隧道输出：" + detail.slice(-500) : "";
        throw new Error(errorText(e) + suffix);
      }
      if (!runtimeIsCurrent(rt, token)) return;
      rt.status = "connected";
      rt.error = "";
      bump(true);
      return;
    }
    const out = await runCaptured(
      {
        program,
        args: buildDbArgs(conn, "SELECT 1"),
        env: buildDbEnv(conn.kind, secrets.dbPassword || ""),
        timeout: DB_CONNECT_TIMEOUT_SEC,
        stderrFile: true,
      },
      (handle) => {
        if (runtimeIsCurrent(rt, token)) rt.connectProc = handle;
        else killHandle(handle);
      }
    );
    if (rt.connectProc) rt.connectProc = null;
    if (!runtimeIsCurrent(rt, token)) return;
    const failure = dbProbeFailure(conn.kind, program, out);
    if (failure) throw new Error(failure);
    rt.status = "connected";
    rt.error = "";
    bump(true);
  }

  // ------------------------------------------------------------ operations

  function makeSummaryRaw(action, payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    if (action === "ssh_exec") return "ssh: " + collapse(p.command, 180);
    if (action === "db_query") return "sql: " + collapse(p.sql, 180);
    if (action === "db_schema") {
      return p.table ? "schema: " + collapse(p.table, 80) : "schema: 列出所有表";
    }
    return String(action || "操作");
  }

  function createOp(req, conn, rawSummary) {
    const now = System.Now();
    const readOnlyOp =
      req.meta && typeof req.meta.readOnly === "boolean" ? req.meta.readOnly : !req.needsConfirm;
    const op = {
      id: String(req.id),
      ts: now,
      connectionId: conn ? conn.id : String(req.connectionId || ""),
      connectionName: conn ? conn.name : "未知连接",
      kind: conn ? conn.kind : "",
      tool: String(req.action || ""),
      summary: redactSecrets(rawSummary).slice(0, 200),
      readOnly: readOnlyOp === true,
      write: readOnlyOp !== true,
      needsConfirm: req.needsConfirm === true,
      status: "queued",
      exitCode: null,
      startedAt: 0,
      finishedAt: 0,
      error: "",
      stdout: "",
      stderr: "",
    };
    opsList.unshift(op);
    if (opsList.length > MAX_OPERATIONS) opsList = opsList.slice(0, MAX_OPERATIONS);
    return op;
  }

  function writeAudit(job, status, exitCode, durationMs, errorMessage) {
    try {
      const settings = readSettings();
      const entry = {
        id: job.id,
        ts: job.op.ts,
        connectionId: job.connectionId,
        connectionName: job.connectionName,
        kind: job.kind,
        tool: job.tool,
        summary: job.op.summary,
        readOnly: job.readOnly === true,
        write: job.write === true,
        status,
        exitCode: exitCode === undefined ? null : exitCode,
        durationMs: Number(durationMs) || 0,
      };
      if (errorMessage) {
        entry.error = redactSecrets(String(errorMessage)).slice(0, 500);
      }
      if (settings.saveOutputSummary) {
        const output = combinedOutput(job.op.stdout, job.op.stderr);
        if (output) entry.outputSummary = makeOutputSummary(output, SUMMARY_MAX_CHARS);
      }
      auditStore.Set(pushAudit(readAudit(), entry, AUDIT_LIMIT));
    } catch (e) {
      logWarn("[remote-ops] audit write failed: " + errorText(e));
    }
  }

  async function finishRemoteJob(jobRef, result) {
    if (jobRef.finished) return;
    jobRef.finished = true;
    if (jobs.get(jobRef.id) === jobRef) jobs.delete(jobRef.id);
    try {
      const out =
        result && typeof result === "object" && !Array.isArray(result) ? result : {};
      await rpcCall("finish", { id: jobRef.id, result: out }, jobRef.dir || null);
    } catch (e) {
      logWarn("[remote-ops] finish RPC failed (" + jobRef.id + "): " + errorText(e));
    }
  }

  async function finalizeJob(job, info) {
    if (job.finished) return;
    pendingConfirms.delete(job.id);
    const status = info.status || "ok";
    const durationMs = job.op.startedAt > 0 ? Math.max(0, System.Now() - job.op.startedAt) : 0;
    job.op.status = status;
    job.op.exitCode = info.exitCode === undefined ? null : info.exitCode;
    job.op.error = redactSecrets(String(info.error || "")).slice(0, 1000);
    job.op.finishedAt = System.Now();
    writeAudit(job, status, job.op.exitCode, durationMs, info.error || "");
    if (!job.finished) {
      job.finished = true;
      if (jobs.get(job.id) === job) jobs.delete(job.id);
      try {
        const result =
          info.result && typeof info.result === "object" && !Array.isArray(info.result)
            ? info.result
            : {};
        await rpcCall("finish", { id: job.id, result }, job.dir || null);
      } catch (e) {
        logWarn("[remote-ops] finish RPC failed (" + job.id + "): " + errorText(e));
      }
    }
    bump(true);
  }

  async function finalizeCancelled(job, sql) {
    const op = job.op;
    const reason = job.cancelReason || "已取消";
    const durationMs = op.startedAt > 0 ? Math.max(0, System.Now() - op.startedAt) : 0;
    const errorForResult = reason === "已取消" ? "" : reason;
    if (job.action === "ssh_exec") {
      await finalizeJob(job, {
        status: "cancelled",
        exitCode: null,
        error: reason,
        result: {
          exitCode: null,
          stdout: op.stdout,
          stderr: op.stderr,
          durationMs,
          timedOut: false,
          cancelled: true,
          error: errorForResult,
        },
      });
    } else {
      await finalizeJob(job, {
        status: "cancelled",
        exitCode: null,
        error: reason,
        result: {
          sql: sql || job.sql || "",
          columns: [],
          rows: [],
          exitCode: null,
          stderr: op.stderr,
          timedOut: false,
          cancelled: true,
          error: errorForResult,
        },
      });
    }
  }

  function dbErrorResult(job, message, exitCode, op, extra) {
    const ex = extra || {};
    return {
      sql: ex.sql || job.sql || "",
      columns: [],
      rows: [],
      exitCode: exitCode === undefined ? null : exitCode,
      stderr: op ? op.stderr : "",
      timedOut: ex.timedOut === true,
      cancelled: ex.cancelled === true,
      error: message || "",
    };
  }

  function handleIncomingRequest(req, dir) {
    const id = String(req.id);
    const action = String(req.action || "");
    if (action === "list_connections") {
      finishRemoteJob({ id, dir: dir || null, finished: false }, { connections: snapshotConnectionList() });
      return;
    }
    if (jobs.has(id)) return;
    const payload = req.payload && typeof req.payload === "object" ? req.payload : {};
    const conn = readConnections().find((c) => c.id === String(req.connectionId || ""));
    const rawSummary = makeSummaryRaw(action, payload);
    const op = createOp(req, conn, rawSummary);
    const readOnlyOp =
      req.meta && typeof req.meta.readOnly === "boolean" ? req.meta.readOnly : !req.needsConfirm;
    const job = {
      id,
      action,
      connectionId: conn ? conn.id : String(req.connectionId || ""),
      connectionName: conn ? conn.name : "未知连接",
      kind: conn ? conn.kind : "",
      tool: action,
      payload,
      needsConfirm: req.needsConfirm === true,
      readOnly: readOnlyOp === true,
      write: readOnlyOp !== true,
      summary: op.summary,
      confirmSummary: rawSummary.slice(0, 300),
      dir: dir || null,
      op,
      phase: "queued",
      handle: null,
      cancelRequested: false,
      cancelReason: "",
      finished: false,
      sql: "",
      builtinRequestId: "",
      builtinCancelSent: false,
    };
    jobs.set(id, job);

    if (!conn) {
      op.status = "error";
      op.error = "连接不存在或已被删除";
      finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: op.error,
        result: { error: "连接不存在或已被删除：" + job.connectionId + "。请让用户在右侧面板中新建连接。" },
      });
      return;
    }
    if (job.action === "ssh_exec" && conn.kind !== "ssh") {
      const msg = "连接类型不匹配：ssh_exec 只能用于 SSH 连接，该连接是 " + conn.kind + "。";
      op.status = "error";
      op.error = msg;
      finalizeJob(job, { status: "error", exitCode: null, error: msg, result: { error: msg } });
      return;
    }
    if ((job.action === "db_query" || job.action === "db_schema") && conn.kind === "ssh") {
      const msg = "连接类型不匹配：该连接是 SSH 连接，不能执行 SQL 查询或查看表结构。";
      op.status = "error";
      op.error = msg;
      finalizeJob(job, { status: "error", exitCode: null, error: msg, result: { error: msg } });
      return;
    }
    if (job.needsConfirm && conn.readOnly === true) {
      op.status = "denied";
      op.error = "只读连接拒绝写操作";
      finalizeJob(job, {
        status: "denied",
        exitCode: null,
        error: "只读连接拒绝写操作",
        result: { denied: true, error: "该连接为只读，已拒绝写操作。" },
      });
      return;
    }
    if (job.needsConfirm) {
      job.phase = "confirm";
      op.status = "waiting_confirm";
      pendingConfirms.set(id, job);
      bump(true);
      return;
    }
    job.phase = "running";
    op.status = "running";
    op.startedAt = System.Now();
    bump(true);
    startJobExecution(job);
  }

  async function ensureConnectionReady(job) {
    const connectionId = job.connectionId;
    const deadline = System.Now() + AUTO_CONNECT_TIMEOUT_MS;
    let connectStarted = false;
    while (!disposed) {
      if (job.cancelRequested) return "__cancelled__";
      const conn = readConnections().find((c) => c.id === connectionId);
      if (!conn) return "连接不存在或已被删除";
      const rt = runtime.get(connectionId);
      const status = rt ? rt.status : "disconnected";
      if (status === "connected") return "";
      if (status === "connecting") {
        if (System.Now() > deadline) return "自动连接超时，请在右侧面板检查连接配置";
        await task.wait(0.12);
        continue;
      }
      if (connectStarted) {
        if (status === "error" && rt && rt.error) return rt.error;
        return "自动连接失败或连接已断开";
      }
      connectStarted = true;
      connectConnection(connectionId);
      await task.wait(0.05);
    }
    return "插件已卸载";
  }

  function startJobExecution(job) {
    task.spawn(async () => {
      try {
        if (job.action === "ssh_exec") await executeSshJob(job);
        else if (job.action === "db_query" || job.action === "db_schema") await executeDbJob(job);
        else {
          await finalizeJob(job, {
            status: "error",
            exitCode: null,
            error: "不支持的操作类型",
            result: { error: "不支持的操作类型" },
          });
        }
      } catch (e) {
        if (job.finished) return;
        const msg = errorText(e);
        const cancelled = job.cancelRequested === true;
        const result =
          job.action === "ssh_exec"
            ? {
                exitCode: null,
                stdout: job.op.stdout,
                stderr: job.op.stderr,
                durationMs: job.op.startedAt > 0 ? Math.max(0, System.Now() - job.op.startedAt) : 0,
                timedOut: false,
                cancelled,
                error: msg,
              }
            : dbErrorResult(job, msg, null, job.op, { cancelled });
        await finalizeJob(job, {
          status: cancelled ? "cancelled" : "error",
          exitCode: null,
          error: job.cancelRequested && job.cancelReason ? job.cancelReason : msg,
          result,
        });
      }
    });
  }

  async function executeSshJob(job) {
    const op = job.op;
    const conn = readConnections().find((c) => c.id === job.connectionId);
    if (!conn) {
      const msg = "连接不存在或已被删除，请让用户在右侧面板中新建连接。";
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: {
          exitCode: null,
          stdout: op.stdout,
          stderr: op.stderr,
          durationMs: 0,
          timedOut: false,
          cancelled: false,
          error: msg,
        },
      });
      return;
    }
    const ready = await ensureConnectionReady(job);
    if (job.cancelRequested || ready === "__cancelled__") {
      await finalizeCancelled(job);
      return;
    }
    if (ready) {
      const msg = ready;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: {
          exitCode: null,
          stdout: op.stdout,
          stderr: op.stderr,
          durationMs: op.startedAt > 0 ? Math.max(0, System.Now() - op.startedAt) : 0,
          timedOut: false,
          cancelled: false,
          error: msg,
        },
      });
      return;
    }
    const rt = runtime.get(job.connectionId);
    if (!rt || rt.status !== "connected" || !rt.listener || !rt.secrets) {
      const msg = "连接未开启或已断开，请重新连接后再试。";
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: {
          exitCode: null,
          stdout: op.stdout,
          stderr: op.stderr,
          durationMs: 0,
          timedOut: false,
          cancelled: false,
          error: msg,
        },
      });
      return;
    }
    if (job.cancelRequested) {
      await finalizeCancelled(job);
      return;
    }
    const program = commands.programFor("ssh", platform);
    const timeoutSec = Math.max(1, Number(job.payload.timeoutSec) || 60);
    let tempKey = null;
    let handle = null;
    try {
      let keyPath = "";
      if (conn.auth === "key") {
        tempKey = await writeTempKey(rt.secrets.sshKey || "");
        keyPath = tempKey.path;
      }
      if (job.cancelRequested) {
        await finalizeCancelled(job);
        return;
      }
      const args = commands.buildSshExecArgs(conn, String(job.payload.command || ""), {
        keyPath,
        knownHostsPath: knownHostsPath(),
        hasPassphrase: conn.auth === "key" && !!rt.secrets.sshPassphrase,
      });
      try {
        handle = Process.Spawn({
          program,
          args,
          env: rt.listener.Env || {},
          timeout: timeoutSec,
          stderrFile: true,
        });
      } catch (e) {
        throw new Error(missingClientMessage("ssh", program, errorText(e)));
      }
      job.handle = handle;
      if (job.cancelRequested) killHandle(handle);
      handle.Output.Connect((stream, text) => {
        if (stream === "stderr") op.stderr = appendCapped(op.stderr, String(text));
        else op.stdout = appendCapped(op.stdout, String(text));
        publishSoon();
      });
      let exit;
      try {
        exit = await handle.WaitAsync();
      } catch (e) {
        exit = { error: errorText(e), timedOut: false, killed: true };
      }
      if (job.handle === handle) job.handle = null;
      const e = exit || {};
      const cancelled = job.cancelRequested === true;
      const timedOut = e.timedOut === true && !cancelled;
      let errorMsg = "";
      if (e.error) errorMsg = missingClientMessage("ssh", program, e.error);
      if (job.cancelReason) errorMsg = job.cancelReason;
      const exitCode = e.code !== undefined && e.code !== null ? e.code : null;
      let status;
      if (cancelled) status = "cancelled";
      else if (timedOut) status = "timeout";
      else if (e.error) status = "error";
      else if (exitCode === 0) status = "ok";
      else status = "error";
      const durationMs = Math.max(0, System.Now() - op.startedAt);
      const auditError =
        errorMsg || (status === "error" ? String(op.stderr || "").trim().slice(0, 500) : "");
      await finalizeJob(job, {
        status,
        exitCode,
        error: auditError,
        result: {
          exitCode,
          stdout: op.stdout,
          stderr: op.stderr,
          durationMs,
          timedOut,
          cancelled,
          error: errorMsg,
        },
      });
    } catch (e) {
      const msg = errorText(e);
      if (job.cancelRequested) {
        await finalizeCancelled(job);
      } else {
        await finalizeJob(job, {
          status: "error",
          exitCode: null,
          error: msg,
          result: {
            exitCode: null,
            stdout: op.stdout,
            stderr: op.stderr,
            durationMs: op.startedAt > 0 ? Math.max(0, System.Now() - op.startedAt) : 0,
            timedOut: false,
            cancelled: false,
            error: msg,
          },
        });
      }
    } finally {
      if (job.handle === handle) job.handle = null;
      if (tempKey) await deleteTempKey(tempKey.rel);
    }
  }

  async function executeDbJob(job) {
    const op = job.op;
    const conn = readConnections().find((c) => c.id === job.connectionId);
    if (!conn) {
      const msg = "连接不存在或已被删除，请让用户在右侧面板中新建连接。";
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: dbErrorResult(job, msg, null, op),
      });
      return;
    }
    const tool = dbToolName(conn.kind);
    let sql = "";
    try {
      sql =
        job.action === "db_schema"
          ? buildSchemaSql(conn.kind, job.payload.table || "")
          : String(job.payload.sql || "");
    } catch (e) {
      const msg = errorText(e);
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: dbErrorResult(job, msg, null, op),
      });
      return;
    }
    job.sql = sql;
    if (job.cancelRequested) {
      await finalizeCancelled(job, sql);
      return;
    }
    const ready = await ensureConnectionReady(job);
    if (job.cancelRequested || ready === "__cancelled__") {
      await finalizeCancelled(job, sql);
      return;
    }
    if (ready) {
      const msg = ready;
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: dbErrorResult(job, msg, null, op, { sql }),
      });
      return;
    }
    const rt = runtime.get(job.connectionId);
    if (!rt || rt.status !== "connected" || !rt.secrets) {
      const msg = "连接未开启或已断开，请在右侧面板重新连接后再试。";
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: dbErrorResult(job, msg, null, op, { sql }),
      });
      return;
    }
    const timeoutSec = Math.max(1, Number(job.payload.timeoutSec) || 60);
    if (rt.driver === "builtin") {
      let effective = conn;
      if (conn.sshTunnel) {
        if (!rt.tunnel || !rt.tunnelPort) {
          const msg = "SSH 隧道未运行，请重新连接该数据库连接。";
          op.status = "error";
          op.error = msg;
          await finalizeJob(job, {
            status: "error",
            exitCode: null,
            error: msg,
            result: dbErrorResult(job, msg, null, op, { sql }),
          });
          return;
        }
        effective = { ...conn, dbHost: "127.0.0.1", dbPort: rt.tunnelPort };
      }
      const requestId = "db-" + job.id + "-" + safeRandomId().slice(0, 8);
      job.builtinRequestId = requestId;
      let res;
      try {
        res = await rpcCall(
          "dbRun",
          {
            requestId,
            kind: conn.kind,
            host: effective.dbHost,
            port: Number(effective.dbPort || (conn.kind === "postgres" ? 5432 : 3306)),
            username: conn.dbUser,
            password: rt.secrets.dbPassword || "",
            database: conn.dbName,
            sql,
            timeoutSec,
            maxRows:
              job.action === "db_schema"
                ? 200
                : Math.min(200, Math.max(1, Number(job.payload.maxRows) || 200)),
          },
          job.dir,
          timeoutSec + 30
        );
      } catch (e) {
        if (job.cancelRequested) {
          await finalizeCancelled(job, sql);
        } else {
          const msg = errorText(e);
          op.status = "error";
          op.error = msg;
          await finalizeJob(job, {
            status: "error",
            exitCode: null,
            error: msg,
            result: dbErrorResult(job, msg, null, op, { sql }),
          });
        }
        return;
      } finally {
        if (job.builtinRequestId === requestId) job.builtinRequestId = "";
      }
      if (job.cancelRequested || (res && res.cancelled === true)) {
        await finalizeCancelled(job, sql);
        return;
      }
      const r = res && typeof res === "object" ? res : {};
      if (r.timedOut === true) {
        await finalizeJob(job, {
          status: "timeout",
          exitCode: null,
          error: "",
          result: {
            sql,
            columns: [],
            rows: [],
            exitCode: null,
            stderr: "",
            timedOut: true,
            cancelled: false,
            error: "",
          },
        });
        return;
      }
      if (r.error) {
        const msg = String(r.error);
        op.status = "error";
        op.error = msg;
        await finalizeJob(job, {
          status: "error",
          exitCode: null,
          error: msg,
          result: {
            sql,
            columns: [],
            rows: [],
            exitCode: null,
            stderr: "",
            timedOut: false,
            cancelled: false,
            error: msg,
          },
        });
        return;
      }
      const columns = Array.isArray(r.columns) ? r.columns.map(String) : [];
      const rows = Array.isArray(r.rows) ? r.rows : [];
      op.stdout = appendCapped("", formatDbRows(columns, rows));
      await finalizeJob(job, {
        status: "ok",
        exitCode: 0,
        error: "",
        result: {
          sql,
          columns,
          rows,
          exitCode: 0,
          stderr: "",
          timedOut: false,
          cancelled: false,
          error: "",
          ...(r.truncated === true ? { truncated: true } : {}),
        },
      });
      return;
    }
    const program = rt.program || commands.programFor(tool, platform);
    let handle = null;
    try {
      let effective = conn;
      if (conn.sshTunnel) {
        if (!rt.tunnel || !rt.tunnelPort) {
          throw new Error("SSH 隧道未运行，请重新连接该数据库连接。");
        }
        effective = { ...conn, dbHost: "127.0.0.1", dbPort: rt.tunnelPort };
      }
      const args = buildDbArgs(effective, sql);
      const env = buildDbEnv(conn.kind, rt.secrets.dbPassword || "");
      try {
        handle = Process.Spawn({ program, args, env, timeout: timeoutSec, stderrFile: true });
      } catch (e) {
        throw new Error(missingClientMessage(tool, program, errorText(e)));
      }
      job.handle = handle;
      if (job.cancelRequested) killHandle(handle);
      handle.Output.Connect((stream, text) => {
        if (stream === "stderr") op.stderr = appendCapped(op.stderr, String(text));
        else op.stdout = appendCapped(op.stdout, String(text));
        publishSoon();
      });
      let exit;
      try {
        exit = await handle.WaitAsync();
      } catch (e) {
        exit = { error: errorText(e), timedOut: false, killed: true };
      }
      if (job.handle === handle) job.handle = null;
      const e = exit || {};
      const cancelled = job.cancelRequested === true;
      const timedOut = e.timedOut === true && !cancelled;
      let errorMsg = "";
      if (e.error) errorMsg = missingClientMessage(tool, program, e.error);
      if (job.cancelReason) errorMsg = job.cancelReason;
      const exitCode = e.code !== undefined && e.code !== null ? e.code : null;
      const durationMs = Math.max(0, System.Now() - op.startedAt);
      let status;
      if (cancelled) status = "cancelled";
      else if (timedOut) status = "timeout";
      else if (e.error) status = "error";
      else if (exitCode === 0) status = "ok";
      else status = "error";
      let result;
      if (status === "ok") {
        const parsed =
          conn.kind === "postgres" ? parsePsqlCsv(op.stdout) : parseMysqlBatch(op.stdout);
        result = {
          sql,
          columns: parsed.columns,
          rows: parsed.rows,
          exitCode: exitCode === null ? 0 : exitCode,
          stderr: op.stderr,
          timedOut: false,
          cancelled: false,
          error: "",
        };
      } else if (cancelled) {
        result = {
          sql,
          columns: [],
          rows: [],
          exitCode,
          stderr: op.stderr,
          timedOut: false,
          cancelled: true,
          error: job.cancelReason && job.cancelReason !== "已取消" ? job.cancelReason : "",
        };
      } else if (timedOut) {
        result = {
          sql,
          columns: [],
          rows: [],
          exitCode,
          stderr: op.stderr,
          timedOut: true,
          cancelled: false,
          error: "",
        };
      } else {
        result = {
          sql,
          columns: [],
          rows: [],
          exitCode,
          stderr: op.stderr,
          timedOut: false,
          cancelled: false,
          error: errorMsg,
        };
      }
      const auditError =
        job.cancelReason && cancelled
          ? job.cancelReason
          : errorMsg ||
            (status === "timeout"
              ? "执行超时"
              : status === "error"
                ? String(op.stderr || "").trim().slice(0, 500)
                : "");
      await finalizeJob(job, { status, exitCode, error: auditError, result });
    } catch (e) {
      const msg = errorText(e);
      const cancelled = job.cancelRequested === true;
      const reason =
        cancelled && job.cancelReason
          ? job.cancelReason
          : msg;
      await finalizeJob(job, {
        status: cancelled ? "cancelled" : "error",
        exitCode: null,
        error: reason,
        result: dbErrorResult(job, cancelled && job.cancelReason === "已取消" ? "" : reason, null, op, {
          cancelled,
          sql,
        }),
      });
    } finally {
      if (job.handle === handle) job.handle = null;
    }
  }

  function cancelJob(id, reason) {
    const job = jobs.get(String(id));
    if (!job || job.finished) return;
    job.cancelRequested = true;
    job.cancelReason = reason || "已取消";
    if (job.phase === "confirm") {
      pendingConfirms.delete(job.id);
      finalizeCancelled(job);
      return;
    }
    if (job.builtinRequestId && job.phase === "running") {
      if (!job.builtinCancelSent) {
        job.builtinCancelSent = true;
        rpcCall("dbCancel", { requestId: job.builtinRequestId }, job.dir).catch((e) => {
          logWarn("[remote-ops] dbCancel failed (" + job.id + "): " + errorText(e));
        });
      }
      return;
    }
    if (job.handle) {
      killHandle(job.handle);
      return;
    }
    if (job.phase === "queued") {
      finalizeCancelled(job);
    }
  }

  function cancelJobsForConnection(connectionId, reason) {
    const list = [];
    for (const job of jobs.values()) {
      if (job.connectionId === connectionId) list.push(job);
    }
    for (const job of list) {
      cancelJob(job.id, reason);
    }
  }

  function handleConfirm(payload) {
    const jobId = String((payload && payload.jobId) || "");
    const job = jobs.get(jobId);
    if (!job || job.finished || job.phase !== "confirm") return;
    pendingConfirms.delete(jobId);
    if (!payload || payload.allow !== true) {
      const msg = "用户拒绝执行";
      job.op.status = "denied";
      job.op.error = msg;
      finalizeJob(job, {
        status: "denied",
        exitCode: null,
        error: msg,
        result: { denied: true, error: msg },
      });
      return;
    }
    job.phase = "running";
    job.op.status = "running";
    job.op.startedAt = System.Now();
    bump(true);
    startJobExecution(job);
  }

  // -------------------------------------------------------------- requests

  function handleSaveConnection(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    const existingId = p.id ? String(p.id) : "";
    const prev = existingId ? readConnections().find((c) => c.id === existingId) || null : null;
    if (existingId && !prev) {
      setNotice("error", "要编辑的连接不存在");
      return;
    }
    if (prev && p.kind !== prev.kind) {
      setNotice("error", "编辑连接时不能更改类型");
      return;
    }
    const validation = commands.validateConnectionInput(p, prev);
    if (!validation.ok) {
      setNotice("error", "连接信息有误：" + validation.errors.join("；"));
      return;
    }
    const duplicate = commands.findDuplicateConnectionName(readConnections(), p, existingId);
    if (duplicate) {
      setNotice(
        "error",
        "同一类型下已存在同名连接：" +
          (duplicate.name || duplicate.id) +
          "（" +
          duplicate.kind +
          "），请修改名称"
      );
      return;
    }
    if (!secretsAvailable()) {
      setNotice("error", "系统凭据库不可用，无法保存密码或私钥。请检查系统凭据库后重试。");
      return;
    }
    if (p.kind !== "ssh") {
      const tunnelId = String(p.sshTunnel || "").trim();
      if (tunnelId) {
        const tunnelConn = readConnections().find((c) => c.id === tunnelId);
        if (!tunnelConn || tunnelConn.kind !== "ssh") {
          setNotice("error", "所选的 SSH 隧道连接不存在");
          return;
        }
      }
    }
    if (prev) {
      const rt = runtime.get(prev.id);
      if (rt && (rt.status === "connected" || rt.status === "connecting")) {
        disconnectConnection(prev.id, "disconnected", "");
        bump(true);
      }
    }
    const copy = { ...p };
    task.spawn(async () => {
      try {
        await persistConnection(copy, prev);
        notice = null;
        bump(true);
      } catch (e) {
        setNotice("error", "保存连接失败：" + errorText(e));
      }
    });
  }

  function handleDeleteConnection(payload) {
    const id = String((payload && payload.id) || "");
    const conn = readConnections().find((c) => c.id === id);
    if (!conn) return;
    disconnectConnection(id, "disconnected", "");
    runtime.delete(id);
    const next = readConnections().filter((c) => c.id !== id);
    connectionsStore.Set(next);
    bump(true);
    task.spawn(async () => {
      try {
        await deleteConnectionSecrets(conn);
      } catch (e) {
        logWarn("[remote-ops] delete secrets failed: " + errorText(e));
      }
    });
  }

  function handleDisconnect(id) {
    const conn = readConnections().find((c) => c.id === id);
    if (!conn) return;
    disconnectConnection(id, "disconnected", "");
    bump(true);
  }

  function handleInstallClient(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    const tool = String(p.tool || "");
    if (tool !== "mysql" || !clientsLib.supportsInstall(tool, platform)) {
      setNotice(
        "error",
        "当前平台仅支持一键安装 MySQL 客户端；PostgreSQL 请使用内置驱动或手动安装 psql。"
      );
      return;
    }
    if (clientsState.mysql.installing === true) return;
    if (!Http || typeof Http.FetchAsync !== "function") {
      clientsState.mysql = {
        ...clientsState.mysql,
        installing: false,
        phase: "",
        error: "缺少网络权限（network），无法下载客户端安装包",
      };
      bump(true);
      return;
    }
    const manifest = clientsLib.getManifest("mysql");
    clientsState.mysql = {
      ...clientsState.mysql,
      installing: true,
      phase: "downloading",
      error: "",
    };
    bump(true);
    task.spawn(async () => {
      let result;
      try {
        result = await clientInstallLib.installClientPackage({
          manifest,
          platform,
          Http,
          App,
          Process,
          onPhase: (phase) => {
            if (clientsState.mysql.installing) {
              clientsState.mysql.phase = phase;
              bump(true);
            }
          },
        });
      } catch (e) {
        result = { ok: false, error: errorText(e) };
      }
      if (result && result.ok === true) {
        clientsState.mysql = {
          available: true,
          source: "managed",
          version: manifest.version,
          path: clientsLib.managedProgramPath(App.PluginDataDir(), "mysql", platform),
          installable: clientsLib.supportsInstall("mysql", platform),
          installing: false,
          phase: "",
          error: "",
        };
        bump(true);
      } else {
        const message = redactSecrets(String((result && result.error) || "安装客户端失败")).slice(0, 600);
        clientsState.mysql = {
          ...clientsState.mysql,
          installing: false,
          phase: "",
          error: message,
        };
        logWarn("[remote-ops] install mysql client failed: " + message);
        bump(true);
      }
    });
  }

  function handleUpdateSettings(payload) {
    const current = readSettings();
    const p = payload && typeof payload === "object" ? payload : {};
    settingsStore.Set({
      ...current,
      saveOutputSummary: p.saveOutputSummary === true,
    });
    bump(true);
  }

  function handleClearDisplay() {
    const activeIds = new Set();
    for (const job of jobs.values()) activeIds.add(job.id);
    opsList = opsList.filter((op) => activeIds.has(op.id));
    bump(true);
  }

  function request(kind, payload) {
    const id = ++requestSeq;
    try {
      const p = payload && typeof payload === "object" ? payload : {};
      if (kind === "saveConnection") handleSaveConnection(p);
      else if (kind === "deleteConnection") handleDeleteConnection(p);
      else if (kind === "connect") {
        if (p.id) connectConnection(String(p.id));
      } else if (kind === "disconnect") {
        if (p.id) handleDisconnect(String(p.id));
      } else if (kind === "confirm") handleConfirm(p);
      else if (kind === "clearDisplay") handleClearDisplay();
      else if (kind === "updateSettings") handleUpdateSettings(p);
      else if (kind === "clearAudit") {
        auditStore.Set([]);
        bump(true);
      } else if (kind === "watchDirectory") {
        const dir = String(p.directory || "").trim();
        if (dir) {
          if (!watchedDirs.has(dir) && watchedDirs.size >= 32) {
            const oldest = Array.from(watchedDirs)[0];
            if (oldest) watchedDirs.delete(oldest);
          }
          watchedDirs.add(dir);
        }
      } else if (kind === "clearNotice") {
        notice = null;
        bump(true);
      } else if (kind === "refreshClients") {
        task.spawn(async () => {
          await refreshClients();
        });
      } else if (kind === "installClient") {
        handleInstallClient(p);
      } else {
        logWarn("[remote-ops] unknown contract request: " + String(kind));
      }
    } catch (e) {
      setNotice("error", "请求失败：" + errorText(e));
    }
    return id;
  }

  // ------------------------------------------------------------------- RPC

  function unwrapRpc(res) {
    if (!res) throw new Error("RPC 无响应");
    if (res.ok === false) throw new Error(res.error || "RPC 失败 (" + (res.status || 0) + ")");
    let body = res.json;
    if (body === undefined || body === null) {
      if (typeof res.text === "string" && res.text.trim()) {
        try {
          body = JSON.parse(res.text);
        } catch (e) {
          body = null;
        }
      }
    }
    if (
      body &&
      typeof body === "object" &&
      Object.prototype.hasOwnProperty.call(body, "output")
    ) {
      return body.output;
    }
    return body;
  }

  async function rpcCall(method, input, dir, timeoutSec) {
    const options = { timeout: timeoutSec || REQUEST_TIMEOUT_SEC };
    if (dir) options.directory = dir;
    const res = await Server.RpcAsync(RPC_ID, method, input, options);
    return unwrapRpc(res);
  }

  function buildPollInput() {
    const running = Array.from(jobs.keys());
    // Every saved connection is claimable: the app half auto-connects it when
    // the AI operation actually runs (write operations still confirm first).
    const connected = readConnections().map((conn) => conn.id);
    return { clientId, running, connected };
  }

  function pollTarget(dir) {
    if (disposed) return;
    const targetKey = dir === null || dir === undefined ? "<default>" : String(dir);
    if (pollInflight.has(targetKey)) return;
    pollInflight.add(targetKey);
    const input = buildPollInput();
    const cleanup = () => {
      pollInflight.delete(targetKey);
    };
    rpcCall("poll", input, dir)
      .then((out) => {
        if (disposed || !out || typeof out !== "object") return;
        const requests = Array.isArray(out.requests) ? out.requests : [];
        for (const req of requests) {
          if (!req || !req.id) continue;
          try {
            handleIncomingRequest(req, dir);
          } catch (e) {
            logError("[remote-ops] handle request failed: " + errorText(e));
          }
        }
        const cancelled = Array.isArray(out.cancelled) ? out.cancelled : [];
        for (const jobId of cancelled) cancelJob(String(jobId), "已取消");
      })
      .then(cleanup, (e) => {
        cleanup();
        const msg = errorText(e);
        const signature = targetKey + "|" + msg;
        if (!rpcErrorsLogged.has(signature)) {
          rpcErrorsLogged.add(signature);
          logWarn("[remote-ops] poll RPC failed (" + targetKey + "): " + msg);
        }
      });
  }

  function pollAll() {
    if (disposed) return;
    const targets = [null].concat(Array.from(watchedDirs));
    for (const dir of targets) pollTarget(dir);
  }

  // --------------------------------------------------------------- cleanup

  function cleanupAll() {
    for (const job of jobs.values()) {
      job.cancelRequested = true;
      job.cancelReason = "插件已卸载";
      pendingConfirms.delete(job.id);
      if (job.handle) killHandle(job.handle);
    }
    for (const rt of runtime.values()) {
      rt.token = ++attemptSeq;
      killHandle(rt.connectProc);
      rt.connectProc = null;
      const tunnel = rt.tunnel;
      rt.tunnel = null;
      killHandle(tunnel);
      if (rt.tunnelKeyRel) {
        cleanupTempKey(rt.tunnelKeyRel);
        rt.tunnelKeyRel = "";
      }
      closeListener(rt.listener);
      rt.listener = null;
      rt.secrets = null;
      rt.status = "disconnected";
      rt.error = "";
      rt.tunnelPort = 0;
      rt.tunnelStderr = "";
    }
    pendingConfirms.clear();
  }

  // ------------------------------------------------------------------ boot

  knownHostsReady = ensureKnownHosts();
  publishNow();
  ensureDriverStatus();
  refreshClients();

  task.spawn(async () => {
    while (!disposed) {
      await task.wait(POLL_INTERVAL_SEC);
      if (disposed) break;
      pollAll();
    }
  });

  if (App.BeforeQuit && typeof App.BeforeQuit.Connect === "function") {
    App.BeforeQuit.Connect(() => {
      cleanupAll();
    });
  }

  ctx.Disposing.Connect(() => {
    if (disposed) return;
    disposed = true;
    cleanupAll();
    try {
      if (published && typeof published.Withdraw === "function") published.Withdraw();
    } catch (e) {
      // ignore
    }
    published = null;
  });
});
