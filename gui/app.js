// App half of the remote-ops plugin: owns connections, OS-keychain secrets,
// RPC-driven SSH/SFTP/tunnels, the RPC polling loop and the contract snapshot
// the window panel renders. Runs once per app process.

const plugin = require("@opencode/plugin");
const commands = require("./lib/commands.js");
const secretsLib = require("./lib/secrets.js");
const { redactSecrets } = require("./lib/redact.js");
const {
  pushAudit,
  makeOutputSummary,
  buildAuditExport,
  auditExportFileName,
} = require("./lib/audit.js");
const { formatDbRows } = require("./lib/parse.js");
const { buildSchemaSql } = require("./lib/schema.js");
const messages = require("./lib/messages.js");
const vaultLib = require("./lib/vault.js");

const CONTRACT_ID = "remote-ops";
const RPC_ID = "remoteops";
const POLL_INTERVAL_SEC = 0.3;
const TUNNEL_PROBE_DEADLINE_MS = 8000;
const SSH_CONNECT_TIMEOUT_SEC = 15;
const DB_PROBE_TIMEOUT_SEC = 5;
const AUTO_CONNECT_TIMEOUT_MS = 30000;
const MAX_CAPTURE_CHARS = 512 * 1024;
const MAX_SNAPSHOT_OUTPUT_CHARS = 65536;
const SUMMARY_MAX_CHARS = 2000;
const REQUEST_TIMEOUT_SEC = 5;
const APPROVAL_RPC_TIMEOUT_SEC = 30;
const HOST_PERMISSION_TIMEOUT_SEC = 3600;
const HOST_PERMISSION_ACTION = "remote_ops";
const ADD_CONNECTION_INPUT_TIMEOUT_SEC = 300;
const ADD_CONNECTION_SECRET_FIELDS = [
  "sshKey",
  "sshPassphrase",
  "sshPassword",
  "dbPassword",
  "s3SecretAccessKey",
  "s3SessionToken",
];
const ADD_CONNECTION_RAW_SECRET_FIELDS = [
  "password",
  "privateKey",
  "passphrase",
  "secretAccessKey",
  "sessionToken",
];
const ADD_CONNECTION_ALL_SECRET_FIELDS = ADD_CONNECTION_SECRET_FIELDS.concat(
  ADD_CONNECTION_RAW_SECRET_FIELDS
);

module.exports = plugin.defineApp((ctx) => {
  const Store = ctx.GetService("Store");
  const Secrets = ctx.GetService("Secrets");
  const Server = ctx.GetService("Server");
  const Contracts = ctx.GetService("Contracts");
  const App = ctx.GetService("App");
  const System = ctx.GetService("System");
  const I18n = ctx.GetService("I18n");

  function t(key, args) {
    try {
      if (I18n && typeof I18n.T === "function") return I18n.T(key, args);
    } catch (e) {
      // ignore
    }
    return key;
  }

  function localeFromInfo(info) {
    if (!info) return "";
    if (typeof info === "string") return info.trim();
    if (typeof info === "object") return String(info.tag || info.id || "").trim();
    return "";
  }

  function currentLocaleTag() {
    if (reportedLocale) return reportedLocale;
    try {
      const info = I18n && typeof I18n.Locale === "function" ? I18n.Locale() : null;
      const tag = localeFromInfo(info);
      if (tag) return tag;
    } catch (e) {
      // ignore
    }
    try {
      if (App && typeof App.Locale === "function") {
        const tag = String(App.Locale() || "").trim();
        if (tag) return tag;
      }
    } catch (e) {
      // ignore
    }
    return "";
  }

  messages.setTranslator(t);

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
  let Workspace = null;
  try {
    Workspace = ctx.GetService("Workspace");
  } catch (e) {
    Workspace = null;
  }
  let Toast = null;
  try {
    Toast = ctx.GetService("Toast");
  } catch (e) {
    Toast = null;
  }

  const connectionsStore = Store.Value("connections", []);
  const auditStore = Store.Value("audit", []);
  const settingsStore = Store.Value("settings", {
    saveOutputSummary: false,
    approvalMemoryMode: "host",
    operationLimitPerSession: commands.DEFAULT_OPERATION_LIMIT_PER_SESSION,
    auditLimit: commands.DEFAULT_AUDIT_LIMIT,
  });
  const drivers = {
    checked: false,
    sameMachine: false,
    builtin: false,
    mysql: false,
    postgres: false,
    redis: false,
    s3: false,
    ssh: false,
    runtime: "",
    version: "",
  };
  let driverStatusPromise = null;
  let driverStatusWarned = false;

  const runtime = new Map();
  const jobs = new Map();
  const pendingConfirms = new Map();
  const pendingSecrets = new Map();
  const watchedDirs = new Set();
  const rpcErrorsLogged = new Set();
  let opsList = [];
  let notice = null;
  let noticeSeq = 0;
  let connectionTest = null;
  let activeConnectionTest = null;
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
  let reportedLocale = "";
  let vaultBusy = false;
  let vaultImport = null;
  let vaultImportCandidate = null;
  let vaultImportSeq = 0;

  // ------------------------------------------------------------------ utils

  function errorText(error) {
    if (error && typeof error.message === "string") return error.message;
    return String(error === undefined || error === null ? t("errors.unknown") : error);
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

  function randomHex4() {
    return Math.floor(Math.random() * 0x10000)
      .toString(16)
      .padStart(4, "0");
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

  function isAbsoluteLocalPath(value) {
    const text = String(value || "");
    return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith("\\\\") || text.startsWith("/");
  }

  function resolveTransferLocalPath(localPath, dir) {
    const raw = String(localPath ?? "");
    if (!raw.trim()) return "";
    if (isAbsoluteLocalPath(raw)) return raw;
    if (!dir) return "";
    return joinPath(String(dir), raw);
  }

  function prepareSqlFilePath(action, payload, dir) {
    if (!payload || typeof payload !== "object") return "";
    const workspaceDir = String(dir || "");
    if (action === "db_export") {
      const raw = typeof payload.localPath === "string" ? payload.localPath : "";
      if (raw) {
        const validationError = commands.validateLocalPath(raw);
        if (validationError) return validationError;
        const resolved = resolveTransferLocalPath(raw, workspaceDir);
        if (!resolved) return t("errors.localPathWorkspaceRequired");
        payload.localPath = resolved;
        return "";
      }
      if (!workspaceDir) return t("errors.localPathWorkspaceRequired");
      payload.localPath = joinPath(
        workspaceDir,
        commands.defaultSqlExportFileName(System.Now(), randomHex4())
      );
      return "";
    }
    if (action === "db_import") {
      const raw = String(payload.localPath ?? "");
      const validationError = commands.validateLocalPath(raw);
      if (validationError) return validationError;
      const resolved = resolveTransferLocalPath(raw, workspaceDir);
      if (!resolved) return t("errors.localPathWorkspaceRequired");
      payload.localPath = resolved;
      return "";
    }
    return "";
  }

  function collapse(text, max) {
    const value = String(text === undefined || text === null ? "" : text)
      .replace(/\s+/g, " ")
      .trim();
    const limit = max || 200;
    if (value.length <= limit) return value;
    return value.slice(0, limit - 1) + "…";
  }

  function formatByteSize(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0) return "0 B";
    if (n < 1024) return String(Math.round(n)) + " B";
    const units = ["KiB", "MiB", "GiB"];
    let value = n;
    let index = -1;
    while (value >= 1024 && index < units.length - 1) {
      value /= 1024;
      index += 1;
    }
    return value.toFixed(1) + " " + units[index];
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
    return value.slice(0, MAX_SNAPSHOT_OUTPUT_CHARS) + "\n" + t("op.outputTruncated");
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
    const obj = raw && typeof raw === "object" ? raw : {};
    const hasNewApproval =
      obj.approvalApprover !== undefined || obj.approvalScope !== undefined;
    const approval = hasNewApproval
      ? {
          approvalApprover: commands.normalizeApprovalApprover(obj.approvalApprover, "human"),
          approvalScope: commands.normalizeApprovalScope(obj.approvalScope, "writes"),
        }
      : commands.legacyApprovalSettings(obj.approvalMode, obj.approvalAutoScope);
    return {
      saveOutputSummary: obj.saveOutputSummary === true,
      operationLimitPerSession: commands.normalizeOperationLimitPerSession(
        obj.operationLimitPerSession
      ),
      auditLimit: commands.normalizeAuditLimit(obj.auditLimit),
      approvalApprover: approval.approvalApprover,
      approvalScope: approval.approvalScope,
      approvalMemoryMode: commands.normalizeApprovalMemoryMode(obj.approvalMemoryMode, "host"),
      approvalModel: commands.normalizeApprovalModel(obj.approvalModel),
      approvalExtraPrompt: commands.normalizeApprovalExtraPrompt(obj.approvalExtraPrompt),
    };
  }

  function jobApprovalScopeKey(job) {
    if (!job) return "";
    return commands.approvalScopeKey(job.connectionId, job.action, job.write === true);
  }

  function canRememberSessionApproval(job) {
    return (
      !!job &&
      job.approvalMemoryMode === "session" &&
      !!job.permission &&
      typeof job.permission.sessionID === "string" &&
      !!job.permission.sessionID &&
      !!jobApprovalScopeKey(job)
    );
  }

  function secretsAvailable() {
    try {
      return Secrets.Available() === true;
    } catch (e) {
      return false;
    }
  }

  async function readKnownHostsText() {
    try {
      await knownHostsReady;
    } catch (e) {
      // ignore
    }
    try {
      const text = await App.ReadDataFileAsync("known_hosts");
      return typeof text === "string" ? text : "";
    } catch (e) {
      return "";
    }
  }

  async function persistKnownHostsLine(line) {
    const entry = String(line || "").trim();
    if (!entry) return;
    try {
      const current = await App.ReadDataFileAsync("known_hosts");
      const text = typeof current === "string" ? current : "";
      const existing = text.split(/\r?\n/).some((row) => row.trim() === entry);
      if (existing) return;
      const next =
        text && !text.endsWith("\n") ? text + "\n" + entry + "\n" : text + entry + "\n";
      const res = await App.WriteDataFileAsync("known_hosts", next, { createDirs: true });
      if (res && res.ok === false) {
        logWarn("[remote-ops] known_hosts write failed: " + String(res.error || "write failed"));
      }
    } catch (e) {
      logWarn("[remote-ops] known_hosts update failed: " + errorText(e));
    }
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
      drivers.redis = r.redis === true && sameMachine;
      drivers.s3 = r.s3 === true && sameMachine;
      drivers.ssh = r.ssh === true && sameMachine;
      drivers.runtime = typeof r.runtime === "string" ? r.runtime : "";
      drivers.version = typeof r.version === "string" ? r.version : "";
    } catch (e) {
      drivers.checked = true;
      drivers.sameMachine = sameMachine;
      drivers.builtin = false;
      drivers.mysql = false;
      drivers.postgres = false;
      drivers.redis = false;
      drivers.s3 = false;
      drivers.ssh = false;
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

  async function ensureSshReady() {
    await ensureDriverStatus();
    if (!(drivers.ssh === true && isSameMachineServer())) {
      throw new Error(t("errors.sshDriverUnavailable"));
    }
  }

  function sshSessionInput(conn, secrets) {
    const base = {
      host: String(conn.host || ""),
      port: Number(conn.port || 22),
      username: String(conn.username || ""),
    };
    if (conn.auth === "password") {
      return {
        ...base,
        password: String((secrets && secrets.sshPassword) || ""),
        privateKey: "",
        passphrase: "",
      };
    }
    return {
      ...base,
      password: "",
      privateKey: String((secrets && secrets.sshKey) || ""),
      passphrase: String((secrets && secrets.sshPassphrase) || ""),
    };
  }

  async function ensureKnownHosts() {
    try {
      const existing = await App.ReadDataFileAsync("known_hosts");
      if (typeof existing !== "string") {
        const res = await App.WriteDataFileAsync("known_hosts", "", { createDirs: true });
        if (res && res.ok === false) {
          knownHostsError = t("errors.knownHostsInit", {
            detail: res.error || t("errors.writeFailed"),
          });
        }
      }
    } catch (e) {
      try {
        const res = await App.WriteDataFileAsync("known_hosts", "", { createDirs: true });
        if (res && res.ok === false) {
          knownHostsError = t("errors.knownHostsInit", {
            detail: res.error || t("errors.writeFailed"),
          });
        }
      } catch (e2) {
        knownHostsError = t("errors.knownHostsInit", { detail: errorText(e2) });
      }
    }
  }

  function generateConnectionId(usedIds) {
    const existing =
      usedIds instanceof Set ? usedIds : new Set(readConnections().map((c) => c.id));
    for (let i = 0; i < 5; i++) {
      const id = "c-" + safeRandomId().slice(0, 12);
      if (id.length > 3 && !existing.has(id)) return id;
    }
    let id = "c-" + Date.now().toString(36) + "-" + ++idCounter;
    while (existing.has(id)) {
      id = "c-" + Date.now().toString(36) + "-" + ++idCounter;
    }
    return id;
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
        sessionId: op.sessionId || "",
        connectionId: op.connectionId,
        connectionName: op.connectionName,
        kind: op.kind,
        tool: op.tool,
        summary: op.summary,
        command: op.command || op.summary || "",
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
        command: job.op.command || job.confirmSummary || job.summary || "",
        write: job.write === true,
        forceManual: job.forceManual === true,
        allowAlways: canRememberSessionApproval(job),
        reason: redactSecrets(String(job.confirmReason || "")).slice(0, 500),
      });
    }
    return {
      revision: ++revision,
      connections,
      operations,
      pendingConfirms: confirms,
      pendingSecrets: buildPendingSecretList(),
      settings: readSettings(),
      secretsAvailable: secretsAvailable(),
      vaultBusy: vaultBusy === true,
      vaultImport: vaultImport
        ? {
            id: vaultImport.id,
            windowId: vaultImport.windowId,
            entries: (vaultImport.entries || []).map((entry) => ({ ...entry })),
            counts: { ...(vaultImport.counts || {}) },
          }
        : null,
      notice: notice ? { id: notice.id, level: notice.level, text: notice.text } : null,
      connectionTest: connectionTest ? { ...connectionTest } : null,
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

  // --------------------------------------------------------------- runtime

  function newRuntime(id) {
    return {
      id,
      status: "disconnected",
      error: "",
      token: 0,
      secrets: null,
      tunnel: null,
      tunnelPort: 0,
      probeRequestId: "",
      probeKind: "",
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

  function cancelRuntimeProbe(rt) {
    if (!rt || !rt.probeRequestId) return;
    const requestId = rt.probeRequestId;
    const method =
      rt.probeKind === "redis"
        ? "redisCancel"
        : rt.probeKind === "s3"
          ? "s3Cancel"
          : rt.probeKind === "ssh"
            ? "sshCancel"
            : "dbCancel";
    rt.probeRequestId = "";
    rt.probeKind = "";
    rpcCall(method, { requestId }, null).catch((e) => {
      logWarn("[remote-ops] " + method + " probe failed: " + errorText(e));
    });
  }

  function stopTunnelRuntime(rt) {
    const tunnel = rt ? rt.tunnel : null;
    if (rt) {
      rt.tunnel = null;
      rt.tunnelPort = 0;
    }
    if (tunnel && tunnel.tunnelId) {
      rpcCall("sshTunnelStop", { tunnelId: tunnel.tunnelId }, null).catch((e) => {
        logWarn("[remote-ops] sshTunnelStop failed: " + errorText(e));
      });
    }
  }

  function stopRuntime(id, finalStatus, finalError) {
    const rt = runtime.get(id);
    if (!rt) return;
    rt.token = ++attemptSeq;
    rt.status = finalStatus || "disconnected";
    rt.error = finalError || "";
    cancelRuntimeProbe(rt);
    if (rt.tunnelStartRequestId) {
      const requestId = rt.tunnelStartRequestId;
      rt.tunnelStartRequestId = "";
      rpcCall("sshCancel", { requestId }, null).catch(() => {});
    }
    stopTunnelRuntime(rt);
    rt.secrets = null;
  }

  function disconnectConnection(id, finalStatus, finalError, excludeJobId) {
    const status = finalStatus || "disconnected";
    const disconnectedText = t("errors.disconnected");
    const reason = status === "error" ? finalError || disconnectedText : disconnectedText;
    cancelJobsForConnection(id, reason, excludeJobId);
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
          disconnectConnection(c.id, "error", t("errors.sshTunnelClosed"));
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
    if (!secretsLib.isValidSecretKey(key)) {
      throw new Error(t("errors.secretKeyInvalid"));
    }
    let ok = false;
    try {
      ok = await Secrets.SetAsync(key, String(value));
    } catch (e) {
      throw new Error(t("errors.keychainWrite", { detail: errorText(e) }));
    }
    if (!ok) throw new Error(t("errors.keychainWriteUnavailable"));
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
    await deleteSecretQuietly(secretKey(meta.id, "s3SecretAccessKey"));
    await deleteSecretQuietly(secretKey(meta.id, "s3SessionToken"));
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
    const out = {
      sshKey: "",
      sshPassphrase: "",
      sshPassword: "",
      dbPassword: "",
      s3SecretAccessKey: "",
      s3SessionToken: "",
    };
    if (conn.kind === "ssh") {
      if (conn.auth === "password") {
        out.sshPassword = await readSecret(secretKey(conn.id, "sshPassword"));
        if (!out.sshPassword) {
          throw new Error(t("errors.keychainSshPassword"));
        }
      } else {
        const count = Math.max(0, Math.floor(Number(conn.sshKeyChunks) || 0));
        const chunks = [];
        for (let i = 0; i < count; i++) {
          const value = await readSecret(sshKeyKey(conn.id, i));
          if (!value) {
            throw new Error(t("errors.keychainSshKeyIncomplete"));
          }
          chunks.push(value);
        }
        if (!chunks.length) {
          throw new Error(t("errors.keychainSshKey"));
        }
        out.sshKey = secretsLib.joinSecret(chunks);
        out.sshPassphrase = await readSecret(secretKey(conn.id, "sshPassphrase"));
      }
    } else if (conn.kind === "s3") {
      out.s3SecretAccessKey = await readSecret(secretKey(conn.id, "s3SecretAccessKey"));
      if (!out.s3SecretAccessKey) {
        throw new Error(t("errors.keychainS3Secret"));
      }
      out.s3SessionToken = await readSecret(secretKey(conn.id, "s3SessionToken"));
    } else {
      out.dbPassword = await readSecret(secretKey(conn.id, "dbPassword"));
      if (!out.dbPassword && conn.kind !== "redis") {
        throw new Error(t("errors.keychainDbPassword"));
      }
    }
    return out;
  }

  function buildConnectionMeta(payload, id, sshKeyChunks) {
    const kind = payload.kind;
    const approvalScope =
      payload.approvalScope !== undefined
        ? commands.normalizeConnectionApprovalScope(payload.approvalScope, "inherit")
        : commands.legacyConnectionScope(payload.approvalMode);
    const base = {
      id,
      name: String(payload.name || "").trim(),
      kind,
      tags: commands.normalizeTags(payload.tags),
      approvalScope,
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
      };
    }
    if (kind === "s3") {
      return {
        ...base,
        s3Endpoint: commands.normalizeS3Endpoint(payload.s3Endpoint),
        s3Region: String(payload.s3Region || "").trim() || "us-east-1",
        s3Bucket: String(payload.s3Bucket || "").trim(),
        s3AccessKeyId: String(payload.s3AccessKeyId || "").trim(),
        s3VirtualHostedStyle: payload.s3VirtualHostedStyle === true,
      };
    }
    const defaultDbPort = kind === "postgres" ? 5432 : kind === "redis" ? 6379 : 3306;
    return {
      ...base,
      dbHost: String(payload.dbHost || "").trim(),
      dbPort: Number(payload.dbPort || defaultDbPort),
      dbName: String(payload.dbName || "").trim() || (kind === "redis" ? "0" : ""),
      dbUser: String(payload.dbUser || "").trim(),
      sshTunnel: String(payload.sshTunnel || "").trim(),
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

  async function persistConnection(payload, prev, options = {}) {
    const opts = options && typeof options === "object" ? options : {};
    const id = prev ? prev.id : String(opts.id || generateConnectionId());
    const replaceSecrets = opts.replaceSecrets === true;
    const kind = payload.kind;
    const auth = kind === "ssh" ? (payload.auth === "password" ? "password" : "key") : "";
    const keyBase = secretKey(id, "sshKey");
    const passphraseKey = secretKey(id, "sshPassphrase");
    const sshPasswordKey = secretKey(id, "sshPassword");
    const dbPasswordKey = secretKey(id, "dbPassword");
    const s3SecretKey = secretKey(id, "s3SecretAccessKey");
    const s3SessionKey = secretKey(id, "s3SessionToken");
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
    backup.set(s3SecretKey, await readSecretRaw(s3SecretKey));
    backup.set(s3SessionKey, await readSecretRaw(s3SessionKey));

    try {
      if (kind === "ssh") {
        if (auth === "key") {
          if (prev && prev.kind === "ssh" && prev.auth === "password") {
            await deleteSecretQuietly(sshPasswordKey);
          }
          if (prev && prev.kind !== "ssh") {
            await deleteSecretQuietly(dbPasswordKey);
            await deleteSecretQuietly(s3SecretKey);
            await deleteSecretQuietly(s3SessionKey);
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
          } else if (replaceSecrets) {
            await deleteSecretQuietly(passphraseKey);
          }
          if (replaceSecrets) {
            await deleteSecretQuietly(sshPasswordKey);
            await deleteSecretQuietly(dbPasswordKey);
            await deleteSecretQuietly(s3SecretKey);
            await deleteSecretQuietly(s3SessionKey);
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
            await deleteSecretQuietly(s3SecretKey);
            await deleteSecretQuietly(s3SessionKey);
          }
          if (replaceSecrets) {
            await deleteKeyChunks(id, prev);
            await deleteSecretQuietly(passphraseKey);
            await deleteSecretQuietly(dbPasswordKey);
            await deleteSecretQuietly(s3SecretKey);
            await deleteSecretQuietly(s3SessionKey);
          }
          chunkCount = 0;
        }
      } else if (kind === "s3") {
        const newS3Secret = String(payload.s3SecretAccessKey ?? "");
        if (newS3Secret.trim()) {
          await setSecretChecked(s3SecretKey, newS3Secret);
        }
        const newS3Session = String(payload.s3SessionToken ?? "");
        if (newS3Session.trim()) {
          await setSecretChecked(s3SessionKey, newS3Session);
        } else if (replaceSecrets) {
          await deleteSecretQuietly(s3SessionKey);
        }
        if (prev && prev.kind === "ssh") {
          await deleteKeyChunks(id, prev);
          await deleteSecretQuietly(passphraseKey);
          await deleteSecretQuietly(sshPasswordKey);
        }
        if (prev && prev.kind !== "s3") {
          await deleteSecretQuietly(dbPasswordKey);
        }
        if (replaceSecrets) {
          await deleteKeyChunks(id, prev);
          await deleteSecretQuietly(passphraseKey);
          await deleteSecretQuietly(sshPasswordKey);
          await deleteSecretQuietly(dbPasswordKey);
        }
      } else {
        if (payload.dbPassword) {
          await setSecretChecked(dbPasswordKey, String(payload.dbPassword));
        } else if (replaceSecrets) {
          await deleteSecretQuietly(dbPasswordKey);
        }
        if (prev && prev.kind === "ssh") {
          await deleteKeyChunks(id, prev);
          await deleteSecretQuietly(passphraseKey);
          await deleteSecretQuietly(sshPasswordKey);
        }
        if (prev && prev.kind === "s3") {
          await deleteSecretQuietly(s3SecretKey);
          await deleteSecretQuietly(s3SessionKey);
        }
        if (replaceSecrets) {
          await deleteKeyChunks(id, prev);
          await deleteSecretQuietly(passphraseKey);
          await deleteSecretQuietly(sshPasswordKey);
          await deleteSecretQuietly(s3SecretKey);
          await deleteSecretQuietly(s3SessionKey);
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
      await deleteSecretQuietly(s3SecretKey);
      await deleteSecretQuietly(s3SessionKey);
      throw new Error(t("errors.saveCancelledDeleted"));
    }
    const nextList = index >= 0 ? list.map((c, i) => (i === index ? meta : c)) : list.concat([meta]);
    connectionsStore.Set(nextList);
    return meta;
  }

  // --------------------------------------------------------------- connect

  function connectConnection(id) {
    const conn = readConnections().find((c) => c.id === id);
    if (!conn) {
      setNotice("error", t("errors.connectionMissing"));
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
      throw new Error(t("errors.keychainRead"));
    }
    const secrets = await loadSecrets(conn);
    if (!runtimeIsCurrent(rt, token)) return;
    rt.secrets = secrets;
    if (conn.kind === "ssh") {
      await connectSsh(conn, rt, token, secrets);
    } else if (conn.kind === "s3") {
      await connectS3(conn, rt, token, secrets);
    } else {
      await connectDb(conn, rt, token, secrets);
    }
  }

  function failRuntime(connId, rt, token, message) {
    if (!runtimeIsCurrent(rt, token)) return;
    const text = redactSecrets(
      String(message || t("errors.connectFailed"))
    ).slice(0, 800);
    stopRuntime(connId, "error", text);
    logWarn("[remote-ops] connect " + connId + " failed: " + text);
    bump(true);
  }

  async function connectSsh(conn, rt, token, secrets) {
    await ensureSshReady();
    if (!runtimeIsCurrent(rt, token)) return;
    const requestId = "probe-" + safeRandomId().slice(0, 16);
    rt.probeRequestId = requestId;
    rt.probeKind = "ssh";
    let res;
    try {
      res = await rpcCall(
        "sshProbe",
        {
          requestId,
          ...sshSessionInput(conn, secrets),
          knownHosts: await readKnownHostsText(),
          timeoutSec: SSH_CONNECT_TIMEOUT_SEC,
        },
        null,
        SSH_CONNECT_TIMEOUT_SEC + 5
      );
    } catch (e) {
      throw new Error(errorText(e));
    } finally {
      if (rt.probeRequestId === requestId) {
        rt.probeRequestId = "";
        rt.probeKind = "";
      }
    }
    if (!runtimeIsCurrent(rt, token)) return;
    if (res && res.hostKeyLine) await persistKnownHostsLine(res.hostKeyLine);
    if (res && res.cancelled === true) {
      throw new Error(t("errors.sshProbeCancelled"));
    }
    if (res && res.timedOut === true) {
      throw new Error(t("errors.sshTimeout", { seconds: SSH_CONNECT_TIMEOUT_SEC }));
    }
    if (!res || res.ok !== true) {
      throw new Error((res && res.error) || t("errors.connectFailed"));
    }
    rt.status = "connected";
    rt.error = "";
    bump(true);
  }

  async function ensureTunnelConnection(tunnelConn, isStillWanted) {
    const deadline = System.Now() + AUTO_CONNECT_TIMEOUT_MS;
    let connectStarted = false;
    while (!disposed) {
      if (isStillWanted && !isStillWanted()) return "";
      const rt = runtime.get(tunnelConn.id);
      const status = rt ? rt.status : "disconnected";
      if (status === "connected" && rt && rt.secrets) return "";
      if (status === "connecting") {
        if (System.Now() > deadline) {
          return t("errors.sshTunnelAutoTimeout", { name: tunnelConn.name });
        }
        await task.wait(0.12);
        continue;
      }
      if (connectStarted) {
        const detail = rt && rt.error ? rt.error : t("errors.disconnectedOrMissing");
        return t("errors.sshTunnelAutoFailed", {
          name: tunnelConn.name,
          detail,
        });
      }
      connectStarted = true;
      connectConnection(tunnelConn.id);
      await task.wait(0.05);
    }
    return t("errors.pluginUnloaded");
  }

  async function ensureBuiltinDbReady(conn) {
    await ensureDriverStatus();
    if (conn.kind === "s3") {
      if (!(drivers.s3 === true && isSameMachineServer())) {
        throw new Error(t("errors.s3DriverUnavailable"));
      }
      return;
    }
    if (conn.kind === "redis") {
      if (!(drivers.redis === true && isSameMachineServer())) {
        throw new Error(t("errors.redisDriverUnavailable"));
      }
      return;
    }
    const kindKey = conn.kind === "postgres" ? "postgres" : "mysql";
    if (!(drivers.builtin === true && drivers[kindKey] === true && isSameMachineServer())) {
      throw new Error(t("errors.dbDriverUnavailable"));
    }
  }

  async function startDbTunnel(conn, rt, token) {
    const tunnelConn = readConnections().find((c) => c.id === conn.sshTunnel);
    if (!tunnelConn || tunnelConn.kind !== "ssh") {
      throw new Error(t("errors.sshTunnelMissing"));
    }
    const tunnelReadyError = await ensureTunnelConnection(tunnelConn, () =>
      runtimeIsCurrent(rt, token)
    );
    if (!runtimeIsCurrent(rt, token)) return 0;
    if (tunnelReadyError) throw new Error(tunnelReadyError);
    const tunnelRt = runtime.get(tunnelConn.id);
    if (!tunnelRt || tunnelRt.status !== "connected" || !tunnelRt.secrets) {
      throw new Error(t("errors.sshTunnelNotReady", { name: tunnelConn.name }));
    }
    await ensureSshReady();
    if (!runtimeIsCurrent(rt, token)) return 0;
    const requestId = "tunnel-" + safeRandomId().slice(0, 16);
    rt.tunnelStartRequestId = requestId;
    let res;
    try {
      res = await rpcCall(
        "sshTunnelStart",
        {
          requestId,
          ...sshSessionInput(tunnelConn, tunnelRt.secrets),
          knownHosts: await readKnownHostsText(),
          targetHost: conn.dbHost,
          targetPort: Number(conn.dbPort),
          timeoutSec: 15,
        },
        null,
        20
      );
    } catch (e) {
      throw new Error(errorText(e));
    } finally {
      if (rt.tunnelStartRequestId === requestId) rt.tunnelStartRequestId = "";
    }
    if (res && res.hostKeyLine) await persistKnownHostsLine(res.hostKeyLine);
    if (!res || res.ok !== true) {
      throw new Error((res && res.error) || t("errors.connectFailed"));
    }
    if (!runtimeIsCurrent(rt, token)) {
      rpcCall("sshTunnelStop", { tunnelId: res.tunnelId }, null).catch(() => {});
      return 0;
    }
    const port = Number(res.port) || 0;
    if (!port) {
      if (res.tunnelId) {
        rpcCall("sshTunnelStop", { tunnelId: res.tunnelId }, null).catch(() => {});
      }
      throw new Error(t("errors.localPortFailed"));
    }
    rt.tunnel = { tunnelId: res.tunnelId };
    rt.tunnelPort = port;
    return port;
  }

  async function probeBuiltinDb(conn, rt, token, secrets, host, port) {
    const deadline = System.Now() + (conn.sshTunnel ? TUNNEL_PROBE_DEADLINE_MS : 0);
    const isRedis = conn.kind === "redis";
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
      rt.probeRequestId = requestId;
      rt.probeKind = isRedis ? "redis" : "db";
      let res;
      try {
        res = await rpcCall(
          isRedis ? "redisRun" : "dbRun",
          isRedis
            ? {
                requestId,
                host,
                port: Number(port),
                username: conn.dbUser || "",
                password: secrets.dbPassword || "",
                database: conn.dbName || "0",
                args: ["PING"],
                timeoutSec: probeTimeoutSec,
              }
            : {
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
      } finally {
        if (rt.probeRequestId === requestId) {
          rt.probeRequestId = "";
          rt.probeKind = "";
        }
      }
      if (!runtimeIsCurrent(rt, token)) return;
      if (!res || typeof res !== "object") {
        lastFailure = isRedis
          ? t("errors.redisProbeFailed")
          : t("errors.dbProbeFailed");
      } else if (res.cancelled === true) {
        throw new Error(
          isRedis ? t("errors.redisProbeCancelled") : t("errors.dbProbeCancelled")
        );
      } else if (res.timedOut === true) {
        lastFailure = isRedis
          ? t("errors.redisProbeTimeout")
          : t("errors.dbProbeTimeout");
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
    throw new Error(
      lastFailure ||
        (isRedis ? t("errors.cannotConnectRedis") : t("errors.cannotConnectDb"))
    );
  }

  async function connectDb(conn, rt, token, secrets) {
    const defaultPort = conn.kind === "postgres" ? 5432 : conn.kind === "redis" ? 6379 : 3306;
    await ensureBuiltinDbReady(conn);
    if (!runtimeIsCurrent(rt, token)) return;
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
      throw new Error(errorText(e));
    }
    if (!runtimeIsCurrent(rt, token)) return;
    rt.status = "connected";
    rt.error = "";
    bump(true);
  }

  async function probeS3(conn, rt, token, secrets) {
    const probeTimeoutSec = DB_PROBE_TIMEOUT_SEC;
    const requestId = "probe-" + safeRandomId().slice(0, 16);
    rt.probeRequestId = requestId;
    rt.probeKind = "s3";
    let res;
    try {
      res = await rpcCall(
        "s3Run",
        {
          requestId,
          action: "list",
          endpoint: conn.s3Endpoint || "",
          region: conn.s3Region || "us-east-1",
          bucket: conn.s3Bucket || "",
          accessKeyId: conn.s3AccessKeyId || "",
          secretAccessKey: secrets.s3SecretAccessKey || "",
          sessionToken: secrets.s3SessionToken || "",
          virtualHostedStyle: conn.s3VirtualHostedStyle === true,
          maxKeys: 1,
          timeoutSec: probeTimeoutSec,
        },
        null,
        probeTimeoutSec + 5
      );
    } catch (e) {
      throw new Error(errorText(e));
    } finally {
      if (rt.probeRequestId === requestId) {
        rt.probeRequestId = "";
        rt.probeKind = "";
      }
    }
    if (!runtimeIsCurrent(rt, token)) return;
    if (!res || typeof res !== "object") {
      throw new Error(t("errors.s3ProbeFailed"));
    }
    if (res.cancelled === true) {
      throw new Error(t("errors.s3ProbeCancelled"));
    }
    if (res.timedOut === true) {
      throw new Error(t("errors.s3ProbeTimeout"));
    }
    if (res.error) {
      throw new Error(String(res.error));
    }
  }

  async function connectS3(conn, rt, token, secrets) {
    await ensureBuiltinDbReady(conn);
    if (!runtimeIsCurrent(rt, token)) return;
    await probeS3(conn, rt, token, secrets);
    if (!runtimeIsCurrent(rt, token)) return;
    rt.status = "connected";
    rt.error = "";
    bump(true);
  }

  // ------------------------------------------------------ connection test

  function redactTestSecrets(message, secrets) {
    let text = redactSecrets(String(message || ""));
    if (secrets && typeof secrets === "object") {
      const values = [
        secrets.sshKey,
        secrets.sshPassphrase,
        secrets.sshPassword,
        secrets.dbPassword,
        secrets.s3SecretAccessKey,
        secrets.s3SessionToken,
      ]
        .filter((value) => typeof value === "string" && value.length >= 4)
        .sort((a, b) => b.length - a.length);
      for (const value of values) text = text.split(value).join("[REDACTED]");
    }
    return text;
  }

  function cancelTestProbe(testState) {
    if (!testState || !testState.probeRequestId) return;
    const requestId = testState.probeRequestId;
    const kind = testState.probeKind;
    testState.probeRequestId = "";
    testState.probeKind = "";
    const method =
      kind === "redis"
        ? "redisCancel"
        : kind === "s3"
          ? "s3Cancel"
          : kind === "ssh"
            ? "sshCancel"
            : "dbCancel";
    rpcCall(method, { requestId }, null).catch((e) => {
      logWarn("[remote-ops] " + method + " test probe failed: " + errorText(e));
    });
  }

  function stopTestTunnel(testState) {
    if (!testState || !testState.tunnelId) return;
    const tunnelId = testState.tunnelId;
    testState.tunnelId = "";
    rpcCall("sshTunnelStop", { tunnelId }, null).catch((e) => {
      logWarn("[remote-ops] sshTunnelStop test tunnel failed: " + errorText(e));
    });
  }

  function createTestState(id) {
    return {
      id,
      cancelled: false,
      probeRequestId: "",
      probeKind: "",
      tunnelId: "",
      secrets: null,
      cancel() {
        if (this.cancelled) return;
        this.cancelled = true;
        cancelTestProbe(this);
        stopTestTunnel(this);
      },
    };
  }

  async function loadTestSecrets(payload, prev) {
    const kind = payload.kind;
    const out = {
      sshKey: "",
      sshPassphrase: "",
      sshPassword: "",
      dbPassword: "",
      s3SecretAccessKey: "",
      s3SessionToken: "",
    };
    if (kind === "ssh") {
      const auth = payload.auth === "password" ? "password" : "key";
      if (auth === "password") {
        out.sshPassword = String(payload.sshPassword || "");
        if (
          !out.sshPassword &&
          prev &&
          prev.kind === "ssh" &&
          prev.auth === "password"
        ) {
          out.sshPassword = await readSecret(secretKey(prev.id, "sshPassword"));
        }
        if (!out.sshPassword) throw new Error(t("validation.sshPassword.required"));
      } else {
        out.sshKey = String(payload.sshKey || "");
        if (!out.sshKey.trim() && prev && prev.kind === "ssh" && prev.auth === "key") {
          const count = Math.max(0, Math.floor(Number(prev.sshKeyChunks) || 0));
          const chunks = [];
          for (let i = 0; i < count; i++) {
            const value = await readSecret(sshKeyKey(prev.id, i));
            if (!value) throw new Error(t("errors.keychainSshKeyIncomplete"));
            chunks.push(value);
          }
          if (!chunks.length) throw new Error(t("errors.keychainSshKey"));
          out.sshKey = secretsLib.joinSecret(chunks);
        }
        if (!out.sshKey.trim()) throw new Error(t("validation.key.required"));
        out.sshPassphrase = String(payload.sshPassphrase || "");
        if (
          !out.sshPassphrase &&
          prev &&
          prev.kind === "ssh" &&
          prev.auth === "key"
        ) {
          out.sshPassphrase = await readSecret(secretKey(prev.id, "sshPassphrase"));
        }
      }
    } else if (kind === "s3") {
      out.s3SecretAccessKey = String(payload.s3SecretAccessKey || "");
      if (!out.s3SecretAccessKey.trim() && prev && prev.kind === "s3") {
        out.s3SecretAccessKey = await readSecret(secretKey(prev.id, "s3SecretAccessKey"));
      }
      if (!out.s3SecretAccessKey.trim()) throw new Error(t("validation.secret.required"));
      out.s3SessionToken = String(payload.s3SessionToken || "");
      if (!out.s3SessionToken.trim() && prev && prev.kind === "s3") {
        out.s3SessionToken = await readSecret(secretKey(prev.id, "s3SessionToken"));
      }
    } else {
      out.dbPassword = String(payload.dbPassword || "");
      if (!out.dbPassword && prev && prev.kind === kind) {
        out.dbPassword = await readSecret(secretKey(prev.id, "dbPassword"));
      }
      if (!out.dbPassword && kind !== "redis") {
        throw new Error(t("validation.dbPassword.required"));
      }
    }
    return out;
  }

  async function testSshConnection(conn, secrets, testState) {
    await ensureSshReady();
    if (testState.cancelled) return;
    const requestId = "test-" + testState.id + "-" + safeRandomId().slice(0, 8);
    testState.probeRequestId = requestId;
    testState.probeKind = "ssh";
    let res;
    try {
      res = await rpcCall(
        "sshProbe",
        {
          requestId,
          ...sshSessionInput(conn, secrets),
          knownHosts: await readKnownHostsText(),
          timeoutSec: SSH_CONNECT_TIMEOUT_SEC,
        },
        null,
        SSH_CONNECT_TIMEOUT_SEC + 5
      );
    } catch (e) {
      throw new Error(errorText(e));
    } finally {
      if (testState.probeRequestId === requestId) {
        testState.probeRequestId = "";
        testState.probeKind = "";
      }
    }
    if (res && res.hostKeyLine) await persistKnownHostsLine(res.hostKeyLine);
    if (testState.cancelled) return;
    if (res && res.cancelled === true) {
      throw new Error(t("errors.sshProbeCancelled"));
    }
    if (res && res.timedOut === true) {
      throw new Error(t("errors.sshTimeout", { seconds: SSH_CONNECT_TIMEOUT_SEC }));
    }
    if (!res || res.ok !== true) {
      throw new Error((res && res.error) || t("errors.connectFailed"));
    }
  }

  async function testS3Connection(conn, secrets, testState) {
    await ensureBuiltinDbReady(conn);
    if (testState.cancelled) return;
    const requestId = "test-" + testState.id + "-" + safeRandomId().slice(0, 8);
    testState.probeRequestId = requestId;
    testState.probeKind = "s3";
    let res;
    try {
      res = await rpcCall(
        "s3Run",
        {
          requestId,
          action: "list",
          endpoint: conn.s3Endpoint || "",
          region: conn.s3Region || "us-east-1",
          bucket: conn.s3Bucket || "",
          accessKeyId: conn.s3AccessKeyId || "",
          secretAccessKey: secrets.s3SecretAccessKey || "",
          sessionToken: secrets.s3SessionToken || "",
          virtualHostedStyle: conn.s3VirtualHostedStyle === true,
          maxKeys: 1,
          timeoutSec: DB_PROBE_TIMEOUT_SEC,
        },
        null,
        DB_PROBE_TIMEOUT_SEC + 5
      );
    } catch (e) {
      throw new Error(errorText(e));
    } finally {
      if (testState.probeRequestId === requestId) {
        testState.probeRequestId = "";
        testState.probeKind = "";
      }
    }
    if (testState.cancelled) return;
    if (!res || typeof res !== "object") throw new Error(t("errors.s3ProbeFailed"));
    if (res.cancelled === true) throw new Error(t("errors.s3ProbeCancelled"));
    if (res.timedOut === true) throw new Error(t("errors.s3ProbeTimeout"));
    if (res.error) throw new Error(String(res.error));
  }

  async function testDbConnection(conn, secrets, testState) {
    await ensureBuiltinDbReady(conn);
    if (testState.cancelled) return;
    const defaultPort = conn.kind === "postgres" ? 5432 : conn.kind === "redis" ? 6379 : 3306;
    let host = conn.dbHost;
    let port = Number(conn.dbPort || defaultPort);
    if (conn.sshTunnel) {
      const tunnelConn = readConnections().find(
        (c) => c.id === conn.sshTunnel && c.kind === "ssh"
      );
      if (!tunnelConn) throw new Error(t("errors.tunnelMissing"));
      await ensureSshReady();
      if (testState.cancelled) return;
      const tunnelSecrets = await loadSecrets(tunnelConn);
      testState.secrets = { ...(testState.secrets || {}), ...tunnelSecrets };
      if (testState.cancelled) return;
      const requestId = "test-" + testState.id + "-" + safeRandomId().slice(0, 8);
      testState.probeRequestId = requestId;
      testState.probeKind = "ssh";
      let res;
      try {
        res = await rpcCall(
          "sshTunnelStart",
          {
            requestId,
            ...sshSessionInput(tunnelConn, tunnelSecrets),
            knownHosts: await readKnownHostsText(),
            targetHost: conn.dbHost,
            targetPort: Number(conn.dbPort || defaultPort),
            timeoutSec: 15,
          },
          null,
          20
        );
      } catch (e) {
        throw new Error(errorText(e));
      } finally {
        if (testState.probeRequestId === requestId) {
          testState.probeRequestId = "";
          testState.probeKind = "";
        }
      }
      if (res && res.hostKeyLine) await persistKnownHostsLine(res.hostKeyLine);
      if (testState.cancelled) {
        if (res && res.tunnelId) {
          rpcCall("sshTunnelStop", { tunnelId: res.tunnelId }, null).catch(() => {});
        }
        return;
      }
      if (!res || res.ok !== true) {
        throw new Error((res && res.error) || t("errors.connectFailed"));
      }
      const localPort = Number(res.port) || 0;
      if (!localPort) {
        if (res.tunnelId) {
          rpcCall("sshTunnelStop", { tunnelId: res.tunnelId }, null).catch(() => {});
        }
        throw new Error(t("errors.localPortFailed"));
      }
      testState.tunnelId = res.tunnelId;
      host = "127.0.0.1";
      port = localPort;
    }

    const isRedis = conn.kind === "redis";
    const deadline = System.Now() + (conn.sshTunnel ? TUNNEL_PROBE_DEADLINE_MS : 0);
    let lastFailure = "";
    let firstProbe = true;
    while (!testState.cancelled) {
      const remainingMs = deadline - System.Now();
      if (!firstProbe && (!conn.sshTunnel || remainingMs <= 0)) break;
      firstProbe = false;
      const probeTimeoutSec = conn.sshTunnel
        ? Math.max(1, Math.min(DB_PROBE_TIMEOUT_SEC, Math.ceil(Math.max(remainingMs, 1000) / 1000)))
        : Math.min(DB_PROBE_TIMEOUT_SEC, 5);
      const requestId = "test-" + testState.id + "-" + safeRandomId().slice(0, 8);
      testState.probeRequestId = requestId;
      testState.probeKind = isRedis ? "redis" : "db";
      let res;
      try {
        res = await rpcCall(
          isRedis ? "redisRun" : "dbRun",
          isRedis
            ? {
                requestId,
                host,
                port: Number(port),
                username: conn.dbUser || "",
                password: secrets.dbPassword || "",
                database: conn.dbName || "0",
                args: ["PING"],
                timeoutSec: probeTimeoutSec,
              }
            : {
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
      } finally {
        if (testState.probeRequestId === requestId) {
          testState.probeRequestId = "";
          testState.probeKind = "";
        }
      }
      if (testState.cancelled) return;
      if (!res || typeof res !== "object") {
        lastFailure = isRedis ? t("errors.redisProbeFailed") : t("errors.dbProbeFailed");
      } else if (res.cancelled === true) {
        throw new Error(
          isRedis ? t("errors.redisProbeCancelled") : t("errors.dbProbeCancelled")
        );
      } else if (res.timedOut === true) {
        lastFailure = isRedis ? t("errors.redisProbeTimeout") : t("errors.dbProbeTimeout");
      } else if (res.error) {
        lastFailure = String(res.error);
      } else {
        return;
      }
      if (!conn.sshTunnel) break;
      if (System.Now() >= deadline) break;
      await task.wait(0.3);
    }
    if (testState.cancelled) return;
    throw new Error(
      lastFailure ||
        (isRedis ? t("errors.cannotConnectRedis") : t("errors.cannotConnectDb"))
    );
  }

  async function runConnectionTest(payload, prev, testState) {
    await knownHostsReady;
    if (knownHostsError) throw new Error(knownHostsError);
    if (testState.cancelled) return;
    const secrets = await loadTestSecrets(payload, prev);
    testState.secrets = { ...(testState.secrets || {}), ...secrets };
    if (testState.cancelled) return;
    const chunkCount =
      payload.kind === "ssh" && payload.auth !== "password"
        ? secrets.sshKey.trim()
          ? secretsLib.chunkSecret(secrets.sshKey).length
          : Math.max(0, Number(prev && prev.sshKeyChunks) || 0)
        : 0;
    const conn = buildConnectionMeta(payload, prev ? prev.id : "test-connection", chunkCount);
    if (conn.kind === "ssh") {
      await testSshConnection(conn, secrets, testState);
    } else if (conn.kind === "s3") {
      await testS3Connection(conn, secrets, testState);
    } else {
      await testDbConnection(conn, secrets, testState);
    }
  }

  // ------------------------------------------------------------ operations

  function makeSummaryRaw(action, payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    if (action === "add_connection") {
      const kindText = collapse(p.kind, 20);
      const nameText = collapse(p.name, 60);
      const targetText = collapse(addConnectionTarget(p), 180);
      return t("summary.addConnection", {
        kind: kindText,
        name: nameText,
        target: targetText ? " " + targetText : "",
      });
    }
    if (action === "update_connection") {
      const kindText = collapse(p.kind, 20);
      const nameText = collapse(p.name, 60);
      const targetText = collapse(addConnectionTarget(p), 180);
      return t("summary.updateConnection", {
        kind: kindText,
        name: nameText,
        target: targetText ? " " + targetText : "",
      });
    }
    if (action === "ssh_exec") return "ssh: " + collapse(p.command, 180);
    if (action === "ssh_upload") {
      return t("summary.sshUpload", {
        localPath: collapse(p.localPath, 180),
        remotePath: collapse(p.remotePath, 180),
      });
    }
    if (action === "ssh_download") {
      return t("summary.sshDownload", {
        remotePath: collapse(p.remotePath, 180),
        localPath: collapse(p.localPath, 180),
      });
    }
    if (action === "db_query") return "sql: " + collapse(p.sql, 180);
    if (action === "db_schema") {
      return p.table
        ? "schema: " + collapse(p.table, 80)
        : t("summary.schemaListAll");
    }
    if (action === "db_export") {
      const tables = Array.isArray(p.tables) ? p.tables : [];
      const names =
        tables
          .slice(0, 5)
          .map((item) => String(item))
          .join(t("common.listSeparator")) + (tables.length > 5 ? "…" : "");
      const scope = tables.length
        ? t("summary.dbExportScopeTables", { names })
        : t("summary.dbExportScopeAll");
      const includeSchema = p.includeSchema !== false;
      const includeData = p.includeData !== false;
      const mode =
        includeSchema && includeData
          ? t("summary.dbExportModeBoth")
          : includeSchema
            ? t("summary.dbExportModeSchema")
            : t("summary.dbExportModeData");
      return t("summary.dbExport", {
        path: collapse(p.localPath, 180),
        scope,
        mode,
      });
    }
    if (action === "db_import") {
      return t("summary.dbImport", { path: collapse(p.localPath, 180) });
    }
    if (action === "redis_command") {
      const args = Array.isArray(p.args) ? p.args.map((item) => String(item)) : [];
      return "redis: " + collapse(args.join(" "), 180);
    }
    if (action.startsWith("s3_")) {
      const verb = action.slice(3);
      if (verb === "list") {
        const prefix = collapse(p.prefix, 180);
        return prefix ? "s3 list " + prefix : "s3 list";
      }
      if (
        verb === "stat" ||
        verb === "read" ||
        verb === "write" ||
        verb === "delete" ||
        verb === "presign"
      ) {
        const key = collapse(p.key, 180);
        return key ? "s3 " + verb + " " + key : "s3 " + verb;
      }
      return "s3: " + action;
    }
    return String(action || t("summary.operation"));
  }

  function makeCommandText(action, payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    let text = "";
    if (action === "ssh_exec") text = String(p.command || "");
    else if (action === "db_query") text = String(p.sql || "");
    else if (action === "redis_command") {
      text = Array.isArray(p.args) ? p.args.map((item) => String(item)).join(" ") : "";
    } else {
      text = makeSummaryRaw(action, p);
    }
    return redactSecrets(text).slice(0, 65536);
  }

  // Trim operations so each session keeps its own recent history while the
  // whole process stays bounded. Active jobs always keep a slot (they are
  // never evicted) and count toward the limits, so a long-running operation
  // does not vanish the moment it finishes.
  function trimOperations() {
    const settings = readSettings();
    const perSessionLimit = settings.operationLimitPerSession;
    const totalLimit = commands.totalOperationLimit(perSessionLimit);
    const activeIds = new Set();
    for (const job of jobs.values()) activeIds.add(String(job.id));
    const removeIds = new Set();
    const activePerSession = new Map();
    let activeTotal = 0;
    for (const op of opsList) {
      if (!activeIds.has(String(op.id))) continue;
      activeTotal += 1;
      const key = String(op.sessionId || "");
      activePerSession.set(key, (activePerSession.get(key) || 0) + 1);
    }
    const keptPerSession = new Map();
    for (const op of opsList) {
      const id = String(op.id);
      if (activeIds.has(id)) continue;
      const key = String(op.sessionId || "");
      const activeCount = activePerSession.get(key) || 0;
      const quota = Math.max(0, perSessionLimit - activeCount);
      const kept = keptPerSession.get(key) || 0;
      if (kept >= quota) {
        removeIds.add(id);
        continue;
      }
      keptPerSession.set(key, kept + 1);
    }
    const globalQuota = Math.max(0, totalLimit - activeTotal);
    let keptTotal = 0;
    for (const op of opsList) {
      const id = String(op.id);
      if (activeIds.has(id) || removeIds.has(id)) continue;
      if (keptTotal >= globalQuota) {
        removeIds.add(id);
        continue;
      }
      keptTotal += 1;
    }
    if (removeIds.size) {
      opsList = opsList.filter((op) => !removeIds.has(String(op.id)));
    }
  }

  function createOp(req, conn, rawSummary, commandText, sessionId) {
    const now = System.Now();
    const readOnlyOp =
      req.meta && typeof req.meta.readOnly === "boolean" ? req.meta.readOnly : !req.needsConfirm;
    const op = {
      id: String(req.id),
      ts: now,
      sessionId: typeof sessionId === "string" ? sessionId.trim() : "",
      connectionId: conn ? conn.id : String(req.connectionId || ""),
      connectionName: conn ? conn.name : t("errors.unknownConnection"),
      kind: conn ? conn.kind : "",
      tool: String(req.action || ""),
      summary: redactSecrets(rawSummary).slice(0, 200),
      command: String(commandText || ""),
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
      if (job.sessionId) entry.sessionId = String(job.sessionId);
      if (job.approvalApprover) entry.approvalApprover = job.approvalApprover;
      if (job.approvalScope) entry.approvalScope = job.approvalScope;
      if (job.approval && job.approval.source) {
        entry.approvalSource = job.approval.source;
        entry.approvalDecision = job.approval.decision;
        if (job.approval.reason) {
          entry.approvalReason = redactSecrets(String(job.approval.reason)).slice(0, 300);
        }
      }
      if (job.autoReview && job.autoReview.decision) {
        entry.autoReviewDecision = job.autoReview.decision;
        if (job.autoReview.reason) {
          entry.autoReviewReason = redactSecrets(String(job.autoReview.reason)).slice(0, 300);
        }
      }
      if (settings.saveOutputSummary) {
        const output = combinedOutput(job.op.stdout, job.op.stderr);
        if (output) entry.outputSummary = makeOutputSummary(output, SUMMARY_MAX_CHARS);
      }
      auditStore.Set(pushAudit(readAudit(), entry, settings.auditLimit));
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
      trimOperations();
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

  async function finalizeCancelled(job, sql, stats) {
    const op = job.op;
    const reason = job.cancelReason || t("errors.cancelled");
    const durationMs = op.startedAt > 0 ? Math.max(0, System.Now() - op.startedAt) : 0;
    const errorForResult = job.cancelDefault === true ? "" : reason;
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
    } else if (job.action === "ssh_upload" || job.action === "ssh_download") {
      const payload = job.payload && typeof job.payload === "object" ? job.payload : {};
      await finalizeJob(job, {
        status: "cancelled",
        exitCode: null,
        error: reason,
        result: {
          action: job.action,
          localPath: String(payload.localPath || ""),
          remotePath: String(payload.remotePath || ""),
          exitCode: null,
          stdout: op.stdout,
          stderr: op.stderr,
          durationMs,
          timedOut: false,
          cancelled: true,
          error: errorForResult,
        },
      });
    } else if (job.action === "redis_command") {
      await finalizeJob(job, {
        status: "cancelled",
        exitCode: null,
        error: reason,
        result: redisErrorResult(job, errorForResult, null, op, { cancelled: true }),
      });
    } else if (job.action.startsWith("s3_")) {
      await finalizeJob(job, {
        status: "cancelled",
        exitCode: null,
        error: reason,
        result: s3ErrorResult(job, errorForResult, null, op, { cancelled: true }),
      });
    } else if (job.action === "db_export" || job.action === "db_import") {
      const extra =
        stats && typeof stats === "object"
          ? { ...stats, cancelled: true }
          : { cancelled: true };
      await finalizeJob(job, {
        status: "cancelled",
        exitCode: null,
        error: reason,
        result: sqlFileErrorResult(job, errorForResult, extra),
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

  function sqlFileErrorResult(job, message, extra) {
    const ex = extra || {};
    const payload = job && job.payload && typeof job.payload === "object" ? job.payload : {};
    return {
      action: job ? job.action : "",
      localPath: String(payload.localPath || ""),
      bytes: 0,
      tables: 0,
      rows: 0,
      statements: 0,
      executed: 0,
      failedStatement: 0,
      failedLine: 0,
      affectedRows: 0,
      exitCode: null,
      cancelled: false,
      timedOut: false,
      error: message || "",
      ...ex,
    };
  }

  function redisErrorResult(job, message, exitCode, op, extra) {
    const ex = extra || {};
    const payload = job && job.payload && typeof job.payload === "object" ? job.payload : {};
    const args = Array.isArray(payload.args) ? payload.args.map((item) => String(item)) : [];
    return {
      command: args,
      resultText: "",
      exitCode: exitCode === undefined ? null : exitCode,
      stderr: op ? op.stderr : "",
      timedOut: ex.timedOut === true,
      cancelled: ex.cancelled === true,
      error: message || "",
    };
  }

  function s3ActionName(job) {
    const action = job && typeof job.action === "string" ? job.action : "";
    return action.startsWith("s3_") ? action.slice(3) : "";
  }

  function s3ErrorResult(job, message, exitCode, op, extra) {
    const ex = extra || {};
    return {
      action: s3ActionName(job),
      resultText: "",
      exitCode: exitCode === undefined ? null : exitCode,
      stderr: op ? op.stderr : "",
      timedOut: ex.timedOut === true,
      cancelled: ex.cancelled === true,
      error: message || "",
    };
  }

  function normalizePermissionContext(raw) {
    if (!raw || typeof raw !== "object") return null;
    const sessionID = typeof raw.sessionID === "string" ? raw.sessionID.trim() : "";
    if (!sessionID) return null;
    const out = { sessionID };
    if (typeof raw.agent === "string" && raw.agent.trim()) out.agent = raw.agent.trim();
    const source = raw.source;
    if (
      source &&
      typeof source === "object" &&
      source.type === "tool" &&
      typeof source.messageID === "string" &&
      source.messageID &&
      typeof source.id === "string" &&
      source.id
    ) {
      out.source = { type: "tool", messageID: source.messageID, id: source.id };
    }
    return out;
  }

  function addConnectionTarget(payload) {
    try {
      return commands.connectionTarget(buildConnectionMeta(payload || {}, "pending", 0));
    } catch (e) {
      return "";
    }
  }

  function clearAddConnectionSecrets(payload) {
    if (!payload || typeof payload !== "object") return;
    for (const field of ADD_CONNECTION_ALL_SECRET_FIELDS) {
      delete payload[field];
    }
  }

  function scrubAddConnectionSecrets(text, payload) {
    let out = String(text === undefined || text === null ? "" : text);
    const p = payload && typeof payload === "object" ? payload : {};
    for (const field of ADD_CONNECTION_ALL_SECRET_FIELDS) {
      const value = typeof p[field] === "string" ? p[field] : "";
      if (value) out = out.split(value).join("[REDACTED]");
    }
    return redactSecrets(out);
  }

  function mergeAddConnectionSecrets(target, source) {
    if (!target || typeof target !== "object" || !source || typeof source !== "object") return target;
    for (const field of ADD_CONNECTION_SECRET_FIELDS) {
      if (
        String(target[field] ?? "") === "" &&
        typeof source[field] === "string" &&
        source[field]
      ) {
        target[field] = source[field];
      }
    }
    return target;
  }

  function buildAddConnectionPrefill(payload, id) {
    const p = payload && typeof payload === "object" ? payload : {};
    const kind =
      p.kind === "mysql" || p.kind === "postgres" || p.kind === "redis" || p.kind === "s3"
        ? p.kind
        : "ssh";
    const base = {
      ...(id ? { id: String(id) } : {}),
      name: String(p.name || ""),
      kind,
      readOnly: p.readOnly === true,
      approvalScope: commands.normalizeConnectionApprovalScope(p.approvalScope, "inherit"),
      tags: Array.isArray(p.tags) ? p.tags.map((item) => String(item)) : [],
    };
    if (kind === "ssh") {
      return {
        ...base,
        host: String(p.host || ""),
        port: Number(p.port || 22),
        username: String(p.username || ""),
        auth: p.auth === "password" ? "password" : "key",
      };
    }
    if (kind === "s3") {
      return {
        ...base,
        s3Endpoint: String(p.s3Endpoint || ""),
        s3Region: String(p.s3Region || "us-east-1"),
        s3Bucket: String(p.s3Bucket || ""),
        s3AccessKeyId: String(p.s3AccessKeyId || ""),
        s3VirtualHostedStyle: p.s3VirtualHostedStyle === true,
      };
    }
    return {
      ...base,
      dbHost: String(p.dbHost || ""),
      dbPort: Number(p.dbPort || (kind === "postgres" ? 5432 : kind === "redis" ? 6379 : 3306)),
      dbName: String(p.dbName || (kind === "redis" ? "0" : "")),
      dbUser: String(p.dbUser || ""),
      sshTunnel: String(p.sshTunnel || ""),
    };
  }

  function addConnectionSecretRequirement(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    const kind = p.kind;
    if (kind === "ssh") {
      const auth = p.auth === "password" ? "password" : "key";
      if (auth === "password") {
        if (!p.sshPassword) {
          return { mode: "prompt", secretKind: "sshPassword", allowEmpty: false };
        }
        return null;
      }
      if (!String(p.sshKey || "").trim()) return { mode: "connectionForm" };
      return null;
    }
    if (kind === "s3") {
      if (!String(p.s3SecretAccessKey || "").trim()) {
        return { mode: "prompt", secretKind: "s3SecretAccessKey", allowEmpty: false };
      }
      return null;
    }
    if (kind === "redis") {
      if (typeof p.dbPassword !== "string" || p.dbPassword.length === 0) {
        return { mode: "prompt", secretKind: "dbPassword", allowEmpty: true };
      }
      return null;
    }
    if (!p.dbPassword) {
      return { mode: "prompt", secretKind: "dbPassword", allowEmpty: false };
    }
    return null;
  }

  async function hasStoredSshKey(prev) {
    if (!prev || prev.kind !== "ssh" || prev.auth !== "key") return false;
    const count = Math.max(0, Math.floor(Number(prev.sshKeyChunks) || 0));
    if (!count) return false;
    for (let i = 0; i < count; i++) {
      const value = await readSecret(sshKeyKey(prev.id, i));
      if (!value) return false;
    }
    return true;
  }

  async function updateConnectionSecretRequirement(candidate, prev) {
    const kind = candidate.kind;
    if (kind === "ssh") {
      const auth = candidate.auth === "password" ? "password" : "key";
      if (auth === "password") {
        if (candidate.sshPassword) return null;
        if (prev && prev.kind === "ssh" && prev.auth === "password") {
          const stored = await readSecret(secretKey(prev.id, "sshPassword"));
          if (stored) return null;
        }
        return { mode: "prompt", secretKind: "sshPassword", allowEmpty: false };
      }
      if (String(candidate.sshKey || "").trim()) return null;
      if (await hasStoredSshKey(prev)) return null;
      return { mode: "connectionForm" };
    }
    if (kind === "s3") {
      if (String(candidate.s3SecretAccessKey || "").trim()) return null;
      if (prev && prev.kind === "s3") {
        const stored = await readSecret(secretKey(prev.id, "s3SecretAccessKey"));
        if (stored) return null;
      }
      return { mode: "prompt", secretKind: "s3SecretAccessKey", allowEmpty: false };
    }
    if (kind === "redis") return null;
    if (candidate.dbPassword) return null;
    if (prev && prev.kind === kind) {
      const stored = await readSecret(secretKey(prev.id, "dbPassword"));
      if (stored) return null;
    }
    return { mode: "prompt", secretKind: "dbPassword", allowEmpty: false };
  }

  function mapUpdateConnectionPatch(payload, prev) {
    const p = payload && typeof payload === "object" ? payload : {};
    const has = (field) => Object.prototype.hasOwnProperty.call(p, field);
    const candidate = commands.sanitizeConnection(prev);
    for (const field of [
      "name",
      "tags",
      "readOnly",
      "approvalScope",
      "host",
      "port",
      "username",
      "auth",
      "dbHost",
      "dbPort",
      "dbName",
      "dbUser",
      "sshTunnel",
      "s3Endpoint",
      "s3Region",
      "s3Bucket",
      "s3AccessKeyId",
      "s3VirtualHostedStyle",
    ]) {
      if (has(field)) candidate[field] = p[field];
    }
    const providedSecrets = {};
    const kind = candidate.kind;
    if (kind === "ssh") {
      const effAuth = candidate.auth === "password" ? "password" : "key";
      if (has("password")) {
        if (effAuth !== "password") {
          return { ok: false, error: t("errors.sshSecretAuthMismatch") };
        }
        providedSecrets.sshPassword = String(p.password ?? "");
        candidate.sshPassword = providedSecrets.sshPassword;
      }
      if (has("privateKey")) {
        if (effAuth !== "key") {
          return { ok: false, error: t("errors.sshSecretAuthMismatch") };
        }
        providedSecrets.sshKey = String(p.privateKey ?? "");
        candidate.sshKey = providedSecrets.sshKey;
      }
      if (has("passphrase")) {
        if (effAuth !== "key") {
          return { ok: false, error: t("errors.sshSecretAuthMismatch") };
        }
        providedSecrets.sshPassphrase = String(p.passphrase ?? "");
        candidate.sshPassphrase = providedSecrets.sshPassphrase;
      }
    } else if (kind === "s3") {
      if (has("secretAccessKey")) {
        providedSecrets.s3SecretAccessKey = String(p.secretAccessKey ?? "");
        candidate.s3SecretAccessKey = providedSecrets.s3SecretAccessKey;
      }
      if (has("sessionToken")) {
        providedSecrets.s3SessionToken = String(p.sessionToken ?? "");
        candidate.s3SessionToken = providedSecrets.s3SessionToken;
      }
    } else if (has("password")) {
      providedSecrets.dbPassword = String(p.password ?? "");
      candidate.dbPassword = providedSecrets.dbPassword;
    }
    return { ok: true, candidate, providedSecrets };
  }

  function buildPendingSecretList() {
    const out = [];
    for (const entry of pendingSecrets.values()) {
      const item = {
        id: entry.id,
        mode: entry.mode,
        jobId: entry.jobId,
        connectionName: entry.connectionName,
        kind: entry.kind,
        target: entry.target,
      };
      if (entry.mode === "prompt") {
        item.secretKind = entry.secretKind;
        item.allowEmpty = entry.allowEmpty === true;
      } else {
        item.prefill = entry.prefill ? { ...entry.prefill } : {};
      }
      out.push(item);
    }
    return out;
  }

  function requestAddConnectionInput(job, data) {
    return new Promise((resolve) => {
      const id = "secret-" + job.id;
      let settled = false;
      let timeoutHandle = null;
      const entry = {
        id,
        jobId: job.id,
        mode: data.mode,
        secretKind: data.secretKind || "",
        allowEmpty: data.allowEmpty === true,
        connectionName: String(data.connectionName || ""),
        kind: String(data.kind || ""),
        target: String(data.target || ""),
        prefill: data.prefill || null,
        resolve: null,
      };
      const done = (result) => {
        if (settled) return;
        settled = true;
        if (timeoutHandle && typeof timeoutHandle.cancel === "function") timeoutHandle.cancel();
        timeoutHandle = null;
        if (pendingSecrets.get(id) === entry) pendingSecrets.delete(id);
        if (job.addConnection) {
          if (job.addConnection.pendingSecretId === id) job.addConnection.pendingSecretId = "";
          if (job.addConnection.waitResolve === done) job.addConnection.waitResolve = null;
        }
        if (!disposed) bump(true);
        resolve(result);
      };
      entry.resolve = done;
      pendingSecrets.set(id, entry);
      job.addConnection =
        job.addConnection && typeof job.addConnection === "object" ? job.addConnection : {};
      job.addConnection.pendingSecretId = id;
      job.addConnection.waitResolve = done;
      timeoutHandle = task.delay(ADD_CONNECTION_INPUT_TIMEOUT_SEC, () => {
        if (pendingSecrets.get(id) === entry) done({ timedOut: true });
      });
      bump(true);
    });
  }

  function handleProvideSecret(payload) {
    const id = String(payload && payload.id ? payload.id : "");
    const entry = pendingSecrets.get(id);
    if (!entry || entry.mode !== "prompt" || typeof entry.resolve !== "function") return;
    const raw = payload ? payload.value : null;
    const cancelled = raw === null || raw === undefined;
    const value = typeof raw === "string" ? raw : "";
    const error = payload && typeof payload.error === "string" ? payload.error : "";
    entry.resolve({ cancelled, value, error });
  }

  function handleCancelAddConnection(payload) {
    const jobId = String(payload && payload.jobId ? payload.jobId : "");
    const job = jobs.get(jobId);
    if (
      !job ||
      (job.action !== "add_connection" && job.action !== "update_connection") ||
      !job.addConnection
    ) {
      return;
    }
    if (typeof job.addConnection.waitResolve === "function") {
      job.addConnection.waitResolve({
        cancelled: true,
        error: t("errors.addConnectionCancelled"),
      });
    }
  }

  function findAddConnectionFormJob(jobId) {
    const job = jobs.get(String(jobId || ""));
    if (
      !job ||
      (job.action !== "add_connection" && job.action !== "update_connection") ||
      !job.addConnection
    ) {
      return null;
    }
    if (typeof job.addConnection.waitResolve !== "function") return null;
    return job;
  }

  function settleAddConnectionFormJob(job, result) {
    if (!job || !job.addConnection || typeof job.addConnection.waitResolve !== "function") return;
    job.addConnection.waitResolve(result);
  }

  function handleSaveConnectionRequest(req, dir) {
    const id = String(req.id);
    if (jobs.has(id)) return;
    const isUpdate = req.action === "update_connection";
    const action = isUpdate ? "update_connection" : "add_connection";
    const payload = req.payload && typeof req.payload === "object" ? { ...req.payload } : {};
    const connectionId = isUpdate
      ? String(payload.connectionId || req.connectionId || "").trim()
      : "";
    const prev = isUpdate ? readConnections().find((c) => c.id === connectionId) || null : null;
    const name = String(payload.name || (prev ? prev.name : "") || "").trim();
    const kind = String(payload.kind || (prev ? prev.kind : "") || "").trim();
    let summaryPayload = payload;
    if (isUpdate) {
      const preview = prev ? commands.sanitizeConnection(prev) : { kind };
      if (kind) preview.kind = kind;
      for (const field of [
        "name",
        "host",
        "port",
        "username",
        "dbHost",
        "dbPort",
        "dbName",
        "dbUser",
        "s3Endpoint",
        "s3Region",
        "s3Bucket",
        "s3AccessKeyId",
        "sshTunnel",
      ]) {
        if (Object.prototype.hasOwnProperty.call(payload, field)) preview[field] = payload[field];
      }
      summaryPayload = preview;
    }
    const rawSummary = makeSummaryRaw(action, summaryPayload);
    const commandText = makeCommandText(action, summaryPayload);
    const permission = normalizePermissionContext(req.meta && req.meta.permission);
    const sessionId = permission ? permission.sessionID : "";
    const op = createOp(
      { ...req, meta: { ...(req.meta || {}), readOnly: false } },
      { id: connectionId, name: name || t("errors.unknownConnection"), kind },
      rawSummary,
      commandText,
      sessionId
    );
    const job = {
      id,
      action,
      connectionId: isUpdate ? connectionId : "",
      connectionName: name || t("errors.unknownConnection"),
      kind,
      tool: action,
      payload,
      needsConfirm: false,
      readOnly: false,
      write: true,
      summary: op.summary,
      confirmSummary: rawSummary.slice(0, 300),
      permission,
      sessionId,
      dir: dir || null,
      op,
      phase: "running",
      handle: null,
      cancelRequested: false,
      cancelReason: "",
      cancelDefault: false,
      finished: false,
      sql: "",
      builtinRequestId: "",
      builtinKind: "",
      builtinCancelSent: false,
      addConnection: {},
    };
    jobs.set(id, job);
    trimOperations();
    op.status = "running";
    op.startedAt = System.Now();
    bump(true);
    task.spawn(() => (isUpdate ? runUpdateConnectionJob(job) : runAddConnectionJob(job)));
  }

  async function runAddConnectionJob(job) {
    const payload = job.payload;
    const connName = job.connectionName;
    const kind = job.kind;
    const target = addConnectionTarget(payload);
    const finishError = (status, error, extra) =>
      finalizeJob(job, {
        status,
        exitCode: null,
        error,
        result: { ok: false, error, ...(extra || {}) },
      });
    const finishCancelled = (message) => {
      const error = message || t("errors.addConnectionCancelled");
      return finalizeJob(job, {
        status: "cancelled",
        exitCode: null,
        error,
        result: { ok: false, cancelled: true, error },
      });
    };
    try {
      const validation = commands.validateConnectionInput(payload, null, {
        requireSecrets: false,
      });
      if (!validation.ok) {
        await finishError(
          "error",
          t("errors.invalidConnection", {
            errors: validation.errors.join(t("common.listSeparator")),
          })
        );
        return;
      }
      const duplicate = commands.findDuplicateConnectionName(readConnections(), payload, "");
      if (duplicate) {
        await finishError(
          "error",
          t("errors.duplicateName", {
            name: duplicate.name || duplicate.id,
            kind: duplicate.kind,
          })
        );
        return;
      }
      if (!secretsAvailable()) {
        await finishError("error", t("errors.keychainRetry"));
        return;
      }
      if (kind !== "ssh" && kind !== "s3") {
        const tunnelId = String(payload.sshTunnel || "").trim();
        if (tunnelId) {
          const tunnelConn = readConnections().find((c) => c.id === tunnelId);
          if (!tunnelConn || tunnelConn.kind !== "ssh") {
            await finishError("error", t("errors.tunnelMissing"));
            return;
          }
        }
      }
      if (job.cancelRequested) {
        await finishCancelled(job.cancelReason);
        return;
      }

      const requirement = addConnectionSecretRequirement(payload);
      if (requirement) {
        if (requirement.mode === "connectionForm") {
          const prefill = buildAddConnectionPrefill(payload);
          const result = await requestAddConnectionInput(job, {
            mode: "connectionForm",
            connectionName: connName,
            kind,
            target,
            prefill,
          });
          if (job.cancelRequested || (result && result.cancelled)) {
            await finishCancelled((result && result.error) || job.cancelReason);
            return;
          }
          if (result && result.timedOut) {
            await finishError("timeout", t("errors.addConnectionInputTimeout"), {
              timedOut: true,
            });
            return;
          }
          if (result && result.error) {
            await finishError("error", String(result.error));
            return;
          }
          if (result && result.saved && result.meta) {
            const meta = result.meta;
            job.connectionId = meta.id;
            job.connectionName = meta.name;
            job.kind = meta.kind;
            job.op.connectionId = meta.id;
            job.op.connectionName = meta.name;
            job.op.kind = meta.kind;
            await finalizeJob(job, {
              status: "ok",
              exitCode: null,
              error: "",
              result: {
                ok: true,
                connection: commands.sanitizeConnection(meta),
                target: commands.connectionTarget(meta),
              },
            });
            return;
          }
          await finishError("error", t("errors.unsupportedOperation"));
          return;
        }

        const result = await requestAddConnectionInput(job, {
          mode: "prompt",
          secretKind: requirement.secretKind,
          allowEmpty: requirement.allowEmpty === true,
          connectionName: connName,
          kind,
          target,
        });
        if (job.cancelRequested || (result && result.cancelled && !result.error)) {
          await finishCancelled((result && result.error) || job.cancelReason);
          return;
        }
        if (result && result.timedOut) {
          await finishError("timeout", t("errors.addConnectionInputTimeout"), {
            timedOut: true,
          });
          return;
        }
        if (result && result.error) {
          await finishError("error", String(result.error));
          return;
        }
        const value = result && typeof result.value === "string" ? result.value : "";
        if (!requirement.allowEmpty && value.length === 0) {
          await finishError("error", t("errors.addConnectionSecretEmpty"));
          return;
        }
        payload[requirement.secretKind] = value;
      }
      if (job.cancelRequested) {
        await finishCancelled(job.cancelReason);
        return;
      }

      const fullValidation = commands.validateConnectionInput(payload, null);
      if (!fullValidation.ok) {
        await finishError(
          "error",
          t("errors.invalidConnection", {
            errors: fullValidation.errors.join(t("common.listSeparator")),
          })
        );
        return;
      }

      const testState = createTestState(job.id);
      job.addConnection.testState = testState;
      job.phase = "testing";
      bump(true);
      let testError = "";
      try {
        await runConnectionTest(payload, null, testState);
      } catch (e) {
        testError = scrubAddConnectionSecrets(errorText(e), payload).slice(0, 600);
      } finally {
        stopTestTunnel(testState);
        testState.secrets = null;
        if (job.addConnection.testState === testState) job.addConnection.testState = null;
      }
      if (job.cancelRequested || testState.cancelled) {
        await finishCancelled(job.cancelReason);
        return;
      }
      if (testError) {
        await finishError(
          "error",
          t("errors.addConnectionTestFailed", { detail: testError })
        );
        return;
      }

      const duplicateAfterProbe = commands.findDuplicateConnectionName(
        readConnections(),
        payload,
        ""
      );
      if (duplicateAfterProbe) {
        await finishError(
          "error",
          t("errors.duplicateName", {
            name: duplicateAfterProbe.name || duplicateAfterProbe.id,
            kind: duplicateAfterProbe.kind,
          })
        );
        return;
      }
      if (!secretsAvailable()) {
        await finishError("error", t("errors.keychainRetry"));
        return;
      }

      let meta;
      try {
        meta = await persistConnection(payload, null);
      } catch (e) {
        const detail = scrubAddConnectionSecrets(errorText(e), payload).slice(0, 600);
        await finishError("error", t("errors.saveConnectionFailed", { detail }));
        return;
      }
      job.connectionId = meta.id;
      job.connectionName = meta.name;
      job.kind = meta.kind;
      job.op.connectionId = meta.id;
      job.op.connectionName = meta.name;
      job.op.kind = meta.kind;
      await finalizeJob(job, {
        status: "ok",
        exitCode: null,
        error: "",
        result: {
          ok: true,
          connection: commands.sanitizeConnection(meta),
          target: commands.connectionTarget(meta),
        },
      });
    } catch (e) {
      const detail = scrubAddConnectionSecrets(errorText(e), payload).slice(0, 600);
      await finishError("error", detail);
    } finally {
      const add = job.addConnection;
      if (add) {
        if (add.testState) {
          try {
            add.testState.cancel();
          } catch (e) {
            // ignore
          }
          add.testState = null;
        }
        if (typeof add.waitResolve === "function") {
          add.waitResolve({ cancelled: true, error: t("errors.addConnectionCancelled") });
        } else if (add.pendingSecretId) {
          pendingSecrets.delete(add.pendingSecretId);
        }
      }
      clearAddConnectionSecrets(payload);
    }
  }

  async function runUpdateConnectionJob(job) {
    const payload = job.payload;
    let candidate = null;
    const finishError = (status, error, extra) =>
      finalizeJob(job, {
        status,
        exitCode: null,
        error,
        result: { ok: false, error, ...(extra || {}) },
      });
    const finishCancelled = (message) => {
      const error = message || t("errors.addConnectionCancelled");
      return finalizeJob(job, {
        status: "cancelled",
        exitCode: null,
        error,
        result: { ok: false, cancelled: true, error },
      });
    };
    let scrubbedSecrets = {};
    const scrub = (text) =>
      scrubAddConnectionSecrets(
        scrubAddConnectionSecrets(
          scrubAddConnectionSecrets(text, payload),
          candidate || {}
        ),
        scrubbedSecrets
      );
    const finishSavedMeta = async (meta) => {
      job.connectionId = meta.id;
      job.connectionName = meta.name;
      job.kind = meta.kind;
      job.op.connectionId = meta.id;
      job.op.connectionName = meta.name;
      job.op.kind = meta.kind;
      await finalizeJob(job, {
        status: "ok",
        exitCode: null,
        error: "",
        result: {
          ok: true,
          connection: commands.sanitizeConnection(meta),
          target: commands.connectionTarget(meta),
        },
      });
    };
    try {
      const connectionId = String(payload.connectionId || job.connectionId || "").trim();
      const kind = String(payload.kind || "").trim();
      const prev = readConnections().find((c) => c.id === connectionId) || null;
      if (!prev) {
        await finishError("error", t("errors.editMissingApp"));
        return;
      }
      if (prev.kind !== kind) {
        await finishError("error", t("errors.kindImmutable"));
        return;
      }
      const mapped = mapUpdateConnectionPatch(payload, prev);
      if (!mapped.ok) {
        await finishError("error", mapped.error);
        return;
      }
      candidate = mapped.candidate;
      job.addConnection.providedSecrets = mapped.providedSecrets;
      const finalName = String(candidate.name || "").trim() || prev.name || prev.id;
      const target = addConnectionTarget(candidate);
      job.connectionId = prev.id;
      job.connectionName = finalName;
      job.kind = candidate.kind;
      job.op.connectionId = prev.id;
      job.op.connectionName = finalName;
      job.op.kind = candidate.kind;
      const finalSummary = makeSummaryRaw("update_connection", candidate);
      job.op.summary = redactSecrets(finalSummary).slice(0, 200);
      job.summary = job.op.summary;
      job.confirmSummary = finalSummary.slice(0, 300);
      job.op.command = makeCommandText("update_connection", candidate);

      const validation = commands.validateConnectionInput(candidate, prev, {
        requireSecrets: false,
      });
      if (!validation.ok) {
        await finishError(
          "error",
          t("errors.invalidConnection", {
            errors: validation.errors.join(t("common.listSeparator")),
          })
        );
        return;
      }
      const duplicate = commands.findDuplicateConnectionName(
        readConnections(),
        candidate,
        prev.id
      );
      if (duplicate) {
        await finishError(
          "error",
          t("errors.duplicateName", {
            name: duplicate.name || duplicate.id,
            kind: duplicate.kind,
          })
        );
        return;
      }
      if (!secretsAvailable()) {
        await finishError("error", t("errors.keychainRetry"));
        return;
      }
      if (candidate.kind !== "ssh" && candidate.kind !== "s3") {
        const tunnelId = String(candidate.sshTunnel || "").trim();
        if (tunnelId) {
          const tunnelConn = readConnections().find((c) => c.id === tunnelId);
          if (!tunnelConn || tunnelConn.kind !== "ssh") {
            await finishError("error", t("errors.tunnelMissing"));
            return;
          }
        }
      }
      if (job.cancelRequested) {
        await finishCancelled(job.cancelReason);
        return;
      }
      const requirement = await updateConnectionSecretRequirement(candidate, prev);
      if (requirement) {
        if (requirement.mode === "connectionForm") {
          const prefill = buildAddConnectionPrefill(candidate, prev.id);
          const result = await requestAddConnectionInput(job, {
            mode: "connectionForm",
            connectionName: job.connectionName,
            kind: candidate.kind,
            target,
            prefill,
          });
          if (job.cancelRequested || (result && result.cancelled)) {
            await finishCancelled((result && result.error) || job.cancelReason);
            return;
          }
          if (result && result.timedOut) {
            await finishError("timeout", t("errors.addConnectionInputTimeout"), {
              timedOut: true,
            });
            return;
          }
          if (result && result.error) {
            await finishError("error", String(result.error));
            return;
          }
          if (result && result.saved && result.meta) {
            await finishSavedMeta(result.meta);
            return;
          }
          await finishError("error", t("errors.unsupportedOperation"));
          return;
        }
        const result = await requestAddConnectionInput(job, {
          mode: "prompt",
          secretKind: requirement.secretKind,
          allowEmpty: requirement.allowEmpty === true,
          connectionName: job.connectionName,
          kind: candidate.kind,
          target,
        });
        if (job.cancelRequested || (result && result.cancelled && !result.error)) {
          await finishCancelled((result && result.error) || job.cancelReason);
          return;
        }
        if (result && result.timedOut) {
          await finishError("timeout", t("errors.addConnectionInputTimeout"), {
            timedOut: true,
          });
          return;
        }
        if (result && result.error) {
          await finishError("error", String(result.error));
          return;
        }
        const value = result && typeof result.value === "string" ? result.value : "";
        if (!requirement.allowEmpty && value.length === 0) {
          await finishError("error", t("errors.addConnectionSecretEmpty"));
          return;
        }
        candidate[requirement.secretKind] = value;
        if (job.addConnection.providedSecrets) {
          job.addConnection.providedSecrets[requirement.secretKind] = value;
        }
      }
      if (job.cancelRequested) {
        await finishCancelled(job.cancelReason);
        return;
      }
      const fullValidation = commands.validateConnectionInput(candidate, prev);
      if (!fullValidation.ok) {
        await finishError(
          "error",
          t("errors.invalidConnection", {
            errors: fullValidation.errors.join(t("common.listSeparator")),
          })
        );
        return;
      }
      const testState = createTestState(job.id);
      job.addConnection.testState = testState;
      job.phase = "testing";
      bump(true);
      let testError = "";
      try {
        await runConnectionTest(candidate, prev, testState);
      } catch (e) {
        if (testState.secrets && typeof testState.secrets === "object") {
          scrubbedSecrets = { ...scrubbedSecrets, ...testState.secrets };
        }
        testError = scrub(errorText(e)).slice(0, 600);
      } finally {
        stopTestTunnel(testState);
        if (testState.secrets && typeof testState.secrets === "object") {
          scrubbedSecrets = { ...scrubbedSecrets, ...testState.secrets };
        }
        testState.secrets = null;
        if (job.addConnection.testState === testState) job.addConnection.testState = null;
      }
      if (job.cancelRequested || testState.cancelled) {
        await finishCancelled(job.cancelReason);
        return;
      }
      if (testError) {
        await finishError(
          "error",
          t("errors.addConnectionTestFailed", { detail: testError })
        );
        return;
      }
      const duplicateAfterProbe = commands.findDuplicateConnectionName(
        readConnections(),
        candidate,
        prev.id
      );
      if (duplicateAfterProbe) {
        await finishError(
          "error",
          t("errors.duplicateName", {
            name: duplicateAfterProbe.name || duplicateAfterProbe.id,
            kind: duplicateAfterProbe.kind,
          })
        );
        return;
      }
      if (!secretsAvailable()) {
        await finishError("error", t("errors.keychainRetry"));
        return;
      }
      const rt = runtime.get(prev.id);
      if (rt && (rt.status === "connected" || rt.status === "connecting")) {
        disconnectConnection(prev.id, "disconnected", "", job.id);
        bump(true);
      }
      let meta;
      try {
        meta = await persistConnection(candidate, prev);
      } catch (e) {
        const detail = scrub(errorText(e)).slice(0, 600);
        await finishError("error", t("errors.saveConnectionFailed", { detail }));
        return;
      }
      await finishSavedMeta(meta);
    } catch (e) {
      const detail = scrub(errorText(e)).slice(0, 600);
      await finishError("error", detail);
    } finally {
      const add = job.addConnection;
      if (add) {
        if (add.testState) {
          try {
            add.testState.cancel();
          } catch (e) {
            // ignore
          }
          add.testState = null;
        }
        if (typeof add.waitResolve === "function") {
          add.waitResolve({ cancelled: true, error: t("errors.addConnectionCancelled") });
        } else if (add.pendingSecretId) {
          pendingSecrets.delete(add.pendingSecretId);
        }
        add.providedSecrets = null;
      }
      clearAddConnectionSecrets(payload);
      if (candidate) clearAddConnectionSecrets(candidate);
    }
  }

  function handleIncomingRequest(req, dir) {
    const id = String(req.id);
    const action = String(req.action || "");
    if (action === "list_connections") {
      finishRemoteJob({ id, dir: dir || null, finished: false }, { connections: snapshotConnectionList() });
      return;
    }
    if (action === "add_connection" || action === "update_connection") {
      handleSaveConnectionRequest(req, dir || null);
      return;
    }
    if (jobs.has(id)) return;
    const payload = req.payload && typeof req.payload === "object" ? { ...req.payload } : {};
    const sqlPathError =
      action === "db_export" || action === "db_import"
        ? prepareSqlFilePath(action, payload, dir || "")
        : "";
    if ((action === "ssh_upload" || action === "ssh_download") && payload.localPath !== undefined) {
      const resolved = resolveTransferLocalPath(payload.localPath, dir || "");
      if (resolved) payload.localPath = resolved;
    }
    const conn = readConnections().find((c) => c.id === String(req.connectionId || ""));
    const rawSummary = makeSummaryRaw(action, payload);
    const commandText = makeCommandText(action, payload);
    const permission = normalizePermissionContext(req.meta && req.meta.permission);
    const sessionId = permission ? permission.sessionID : "";
    const op = createOp(req, conn, rawSummary, commandText, sessionId);
    const readOnlyOp =
      req.meta && typeof req.meta.readOnly === "boolean" ? req.meta.readOnly : !req.needsConfirm;
    const job = {
      id,
      action,
      connectionId: conn ? conn.id : String(req.connectionId || ""),
      connectionName: conn ? conn.name : t("errors.unknownConnection"),
      kind: conn ? conn.kind : "",
      tool: action,
      payload,
      needsConfirm: req.needsConfirm === true,
      readOnly: readOnlyOp === true,
      write: readOnlyOp !== true,
      summary: op.summary,
      confirmSummary: rawSummary.slice(0, 300),
      permission,
      sessionId,
      dir: dir || null,
      op,
      phase: "queued",
      handle: null,
      cancelRequested: false,
      cancelReason: "",
      cancelDefault: false,
      finished: false,
      sql: "",
      builtinRequestId: "",
      builtinKind: "",
      builtinCancelSent: false,
      forceManual:
        action === "db_import" || !!(req.meta && req.meta.forceManual === true),
      importScan: null,
    };
    jobs.set(id, job);
    trimOperations();

    if (!conn) {
      op.status = "error";
      op.error = t("errors.connectionDeletedShort");
      finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: op.error,
        result: {
          error: t("errors.connectionDeletedCreate", { id: job.connectionId }),
        },
      });
      return;
    }
    if (job.action === "ssh_exec" && conn.kind !== "ssh") {
      const msg = t("errors.kindMismatchSsh", { kind: conn.kind });
      op.status = "error";
      op.error = msg;
      finalizeJob(job, { status: "error", exitCode: null, error: msg, result: { error: msg } });
      return;
    }
    if ((job.action === "ssh_upload" || job.action === "ssh_download") && conn.kind !== "ssh") {
      const msg = t("errors.kindMismatchSshAction", {
        action: job.action,
        kind: conn.kind,
      });
      op.status = "error";
      op.error = msg;
      finalizeJob(job, { status: "error", exitCode: null, error: msg, result: { error: msg } });
      return;
    }
    if (
      (job.action === "db_query" ||
        job.action === "db_schema" ||
        job.action === "db_export" ||
        job.action === "db_import") &&
      conn.kind !== "mysql" &&
      conn.kind !== "postgres"
    ) {
      const msg = t("errors.kindMismatchDb", { kind: conn.kind });
      op.status = "error";
      op.error = msg;
      finalizeJob(job, { status: "error", exitCode: null, error: msg, result: { error: msg } });
      return;
    }
    if (job.action === "redis_command" && conn.kind !== "redis") {
      const msg = t("errors.kindMismatchRedis", { kind: conn.kind });
      op.status = "error";
      op.error = msg;
      finalizeJob(job, { status: "error", exitCode: null, error: msg, result: { error: msg } });
      return;
    }
    if (job.action.startsWith("s3_") && conn.kind !== "s3") {
      const msg = t("errors.kindMismatchS3", {
        action: job.action,
        kind: conn.kind,
      });
      op.status = "error";
      op.error = msg;
      finalizeJob(job, { status: "error", exitCode: null, error: msg, result: { error: msg } });
      return;
    }
    if (sqlPathError) {
      op.status = "error";
      op.error = sqlPathError;
      finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: sqlPathError,
        result: sqlFileErrorResult(job, sqlPathError),
      });
      return;
    }
    const settings = readSettings();
    job.approvalApprover = commands.normalizeApprovalApprover(
      settings.approvalApprover,
      "human"
    );
    job.approvalScope = commands.effectiveApprovalScope(
      settings.approvalScope,
      conn.approvalScope
    );
    job.approvalMemoryMode = commands.normalizeApprovalMemoryMode(
      settings.approvalMemoryMode,
      "host"
    );
    const policy = commands.approvalPolicy(
      settings.approvalApprover,
      settings.approvalScope,
      conn.approvalScope,
      job.needsConfirm
    );
    if (job.needsConfirm && conn.readOnly === true && job.write === true) {
      op.status = "denied";
      op.error = t("errors.readOnlyDenied");
      finalizeJob(job, {
        status: "denied",
        exitCode: null,
        error: t("errors.readOnlyDenied"),
        result: { denied: true, error: t("errors.readOnlyDeniedResult") },
      });
      return;
    }
    if (job.forceManual) {
      job.phase = "preflight";
      op.status = "running";
      bump(true);
      task.spawn(async () => {
        const timeoutSec = Math.max(1, Number(payload.timeoutSec) || 600);
        const requestId = "dbscan-" + job.id + "-" + safeRandomId().slice(0, 8);
        let res;
        try {
          res = await rpcLongOperation(
            "dbImportScan",
            {
              requestId,
              kind: conn.kind,
              path: String(job.payload.localPath || ""),
            },
            job.dir,
            timeoutSec
          );
        } catch (e) {
          if (job.finished || job.cancelRequested) return;
          const msg = redactSecrets(errorText(e));
          await finalizeJob(job, {
            status: "error",
            exitCode: null,
            error: msg,
            result: sqlFileErrorResult(job, msg),
          });
          return;
        }
        if (job.finished || job.cancelRequested) return;
        if (!res || typeof res !== "object" || res.ok !== true) {
          const msg = redactSecrets(
            String((res && res.error) || "").trim() || t("errors.unknown")
          );
          await finalizeJob(job, {
            status: "error",
            exitCode: null,
            error: msg,
            result: sqlFileErrorResult(job, msg),
          });
          return;
        }
        const rawCounts = res.counts && typeof res.counts === "object" ? res.counts : {};
        const counts = {
          create: Number(rawCounts.create) || 0,
          insert: Number(rawCounts.insert) || 0,
          alter: Number(rawCounts.alter) || 0,
          drop: Number(rawCounts.drop) || 0,
          truncate: Number(rawCounts.truncate) || 0,
          delete: Number(rawCounts.delete) || 0,
          update: Number(rawCounts.update) || 0,
          select: Number(rawCounts.select) || 0,
          other: Number(rawCounts.other) || 0,
        };
        const bytes = Number(res.bytes) || 0;
        const statements = Number(res.statements) || 0;
        const destructive = res.destructive === true;
        const risky = counts.drop + counts.truncate + counts.delete + counts.alter;
        const detail = t("summary.dbImportDetail", {
          ...counts,
          statements,
          size: formatByteSize(bytes),
          risky,
        });
        const path = String(job.payload.localPath || "");
        const shortSummary = t("summary.dbImport", { path: collapse(path, 180) });
        const fullSummary = t("summary.dbImport", { path });
        job.importScan = { bytes, statements, counts, destructive };
        job.summary = redactSecrets(`${fullSummary} ${detail}`).slice(0, 300);
        job.confirmSummary = job.summary;
        job.op.summary = redactSecrets(shortSummary).slice(0, 200);
        job.op.command = redactSecrets(`${fullSummary}\n${detail}`).slice(0, 65536);
        runApprovalFlow(
          job,
          settings,
          conn,
          policy === "ai" ? "human" : policy,
          t("confirm.reasonImportManual")
        );
      });
      return;
    }
    runApprovalFlow(job, settings, conn, policy, "");
  }

  function runApprovalFlow(job, settings, conn, policy, reason) {
    if (job.finished || job.cancelRequested) return;
    if (policy === "none") {
      startRunning(job);
      return;
    }
    const scopeKey = jobApprovalScopeKey(job);
    if (
      job.approvalMemoryMode === "session" &&
      job.permission &&
      typeof job.permission.sessionID === "string" &&
      job.permission.sessionID &&
      scopeKey
    ) {
      job.phase = "approving";
      job.op.status = "approving";
      bump(true);
      task.spawn(async () => {
        let allowed = false;
        try {
          const res = await rpcCall(
            "permissionSessionCheck",
            { sessionID: job.permission.sessionID, resources: [scopeKey] },
            job.dir || null
          );
          allowed = !!(res && res.ok === true && res.allowed === true);
        } catch (e) {
          logWarn("[remote-ops] permissionSessionCheck failed (" + job.id + "): " + errorText(e));
          allowed = false;
        }
        if (job.finished || job.cancelRequested) return;
        if (allowed) {
          job.approval = {
            source: "session",
            decision: "approve",
            reason: t("confirm.reasonSession"),
          };
          startRunning(job);
          return;
        }
        continueApprovalAfterMemory(job, settings, conn, policy, reason);
      });
      return;
    }
    continueApprovalAfterMemory(job, settings, conn, policy, reason);
  }

  function continueApprovalAfterMemory(job, settings, conn, policy, reason) {
    if (job.finished || job.cancelRequested) return;
    if (policy === "human") {
      beginHumanApproval(job, reason || "");
      return;
    }
    if (policy === "ai") {
      job.phase = "approving";
      job.op.status = "approving";
      bump(true);
      task.spawn(() => runAutoApproval(job, settings, conn));
      return;
    }
    startRunning(job);
  }

  function enterConfirmation(job, reason) {
    job.phase = "confirm";
    job.confirmReason = String(reason || "").trim().slice(0, 500);
    job.op.status = "waiting_confirm";
    pendingConfirms.set(job.id, job);
    bump(true);
  }

  function buildHostPermissionRequest(job) {
    const permission = job && job.permission;
    if (!permission || typeof permission.sessionID !== "string" || !permission.sessionID) {
      return null;
    }
    const connectionId = String(job.connectionId || "").trim() || "unknown";
    const connectionName = String(job.connectionName || "").trim();
    const command = String(job.op && job.op.command ? job.op.command : "").slice(0, 4000);
    const summary = String(job.summary || "").slice(0, 300);
    const metadata = {
      tool: job.action,
      connectionId,
      connectionName: job.connectionName || "",
      connectionKind: job.kind || "",
      readOnly: job.readOnly === true,
      write: job.write === true,
      summary,
      command,
      reason: String(job.confirmReason || t("confirm.reasonManual")).slice(0, 500),
      approvalMemoryMode: job.approvalMemoryMode === "session" ? "session" : "host",
      forceManual: job.forceManual === true,
    };
    const scopeKey = jobApprovalScopeKey(job);
    const payload = {
      requestId: "perm-" + job.id + "-" + safeRandomId().slice(0, 8),
      sessionID: permission.sessionID,
      action: HOST_PERMISSION_ACTION,
      resources: [scopeKey || connectionId],
      metadata,
    };
    if (scopeKey) payload.save = [scopeKey];
    if (permission.agent) payload.agent = permission.agent;
    if (permission.source) payload.source = { ...permission.source };
    return payload;
  }

  async function requestHostPermission(job, payload, confirmReason) {
    let res = null;
    try {
      res = await rpcLongOperation(
        "permissionAssert",
        payload,
        job.dir || null,
        HOST_PERMISSION_TIMEOUT_SEC
      );
    } catch (e) {
      if (job.finished || job.cancelRequested) return;
      logWarn("[remote-ops] host permission request failed (" + job.id + "): " + errorText(e));
      if (job.phase === "permission") enterConfirmation(job, confirmReason);
      return;
    }
    if (job.finished || job.cancelRequested) return;
    if (res && res.ok === true) {
      job.approval = { source: "human", decision: "approve", reason: confirmReason };
      startRunning(job);
      return;
    }
    if (res && res.denied === true) {
      const msg = String(res.error || "").trim() || t("errors.userDenied");
      job.approval = { source: "human", decision: "deny", reason: msg.slice(0, 300) };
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
    if (job.phase === "permission") enterConfirmation(job, confirmReason);
  }

  function beginHumanApproval(job, reason) {
    if (job.finished || job.cancelRequested) return;
    const confirmReason = String(reason || "").trim().slice(0, 500);
    job.confirmReason = confirmReason;
    const payload = buildHostPermissionRequest(job);
    if (!payload) {
      enterConfirmation(job, confirmReason);
      return;
    }
    job.phase = "permission";
    job.op.status = "waiting_confirm";
    bump(true);
    task.spawn(() => requestHostPermission(job, payload, confirmReason));
  }

  function startRunning(job) {
    job.phase = "running";
    job.op.status = "running";
    job.op.startedAt = System.Now();
    bump(true);
    startJobExecution(job);
  }

  async function runAutoApproval(job, settings, conn) {
    if (job.finished || job.cancelRequested) return;
    const model = settings && settings.approvalModel;
    if (!model) {
      const reason = t("confirm.reasonNoModel");
      job.autoReview = { decision: "unavailable", reason };
      beginHumanApproval(job, reason);
      return;
    }
    let result = null;
    let rpcError = "";
    try {
      const payload = {
        model: { providerId: model.providerId, modelId: model.modelId },
        action: job.action,
        connectionKind: conn.kind,
        connectionName: conn.name || "",
        connectionReadOnly: conn.readOnly === true,
        readOnly: job.readOnly === true,
        write: job.write === true,
        locale: currentLocaleTag(),
        summary: String(job.summary || ""),
        command: String(job.op.command || ""),
      };
      const extraPrompt = commands.normalizeApprovalExtraPrompt(settings.approvalExtraPrompt);
      if (extraPrompt) payload.extraPrompt = extraPrompt;
      result = await rpcCall(
        "approveOperation",
        payload,
        job.dir || null,
        APPROVAL_RPC_TIMEOUT_SEC
      );
    } catch (e) {
      rpcError = errorText(e);
      if (!job.finished && !job.cancelRequested) {
        logWarn(
          "[remote-ops] approveOperation failed (" +
            job.id +
            "): " +
            rpcError.slice(0, 200)
        );
      }
      result = null;
    }
    if (job.finished || job.cancelRequested) return;
    if (result && result.ok === true && result.decision === "approve") {
      job.approval = { source: "ai", decision: "approve", reason: String(result.reason || "") };
      startRunning(job);
      return;
    }
    if (result && result.ok === true && result.decision === "confirm") {
      const modelReason = String(result.reason || "").trim().slice(0, 300);
      const reason = modelReason || t("confirm.reasonHighRisk");
      job.autoReview = { decision: "confirm", reason };
      beginHumanApproval(job, reason);
      return;
    }
    // Auto-approval may approve automatically, but it must never reject on the user's behalf.
    // Missing model, RPC error, malformed result or timeout escalates to a human with a reason.
    const detail = String(
      (result && result.ok === false && result.error) || rpcError || ""
    ).trim();
    const reason = t("confirm.reasonUnavailable", {
      detail: redactSecrets(detail || t("confirm.reasonUnknownError")).slice(0, 200),
    });
    job.autoReview = { decision: "unavailable", reason };
    beginHumanApproval(job, reason);
  }

  async function ensureConnectionReady(job) {
    const connectionId = job.connectionId;
    const deadline = System.Now() + AUTO_CONNECT_TIMEOUT_MS;
    let connectStarted = false;
    while (!disposed) {
      if (job.cancelRequested) return "__cancelled__";
      const conn = readConnections().find((c) => c.id === connectionId);
      if (!conn) return t("errors.connectionDeletedShort");
      const rt = runtime.get(connectionId);
      const status = rt ? rt.status : "disconnected";
      if (status === "connected") return "";
      if (status === "connecting") {
        if (System.Now() > deadline) return t("errors.autoConnectTimeout");
        await task.wait(0.12);
        continue;
      }
      if (connectStarted) {
        if (status === "error" && rt && rt.error) return rt.error;
        return t("errors.autoConnectFailed");
      }
      connectStarted = true;
      connectConnection(connectionId);
      await task.wait(0.05);
    }
    return t("errors.pluginUnloaded");
  }

  function startJobExecution(job) {
    task.spawn(async () => {
      try {
        if (job.action === "ssh_exec") await executeSshJob(job);
        else if (job.action === "ssh_upload" || job.action === "ssh_download") {
          await executeSshTransferJob(job);
        } else if (job.action === "redis_command") await executeRedisJob(job);
        else if (job.action.startsWith("s3_")) await executeS3Job(job);
        else if (job.action === "db_query" || job.action === "db_schema") await executeDbJob(job);
        else if (job.action === "db_export") await executeDbExportJob(job);
        else if (job.action === "db_import") await executeDbImportJob(job);
        else {
          const msg = t("errors.unsupportedOperation");
          await finalizeJob(job, {
            status: "error",
            exitCode: null,
            error: msg,
            result: { error: msg },
          });
        }
      } catch (e) {
        if (job.finished) return;
        const msg = errorText(e);
        const cancelled = job.cancelRequested === true;
        const sshErrorBase = {
          exitCode: null,
          stdout: job.op.stdout,
          stderr: job.op.stderr,
          durationMs: job.op.startedAt > 0 ? Math.max(0, System.Now() - job.op.startedAt) : 0,
          timedOut: false,
          cancelled,
          error: msg,
        };
        if (job.action === "ssh_upload" || job.action === "ssh_download") {
          const payload = job.payload && typeof job.payload === "object" ? job.payload : {};
          sshErrorBase.action = job.action;
          sshErrorBase.localPath = String(payload.localPath || "");
          sshErrorBase.remotePath = String(payload.remotePath || "");
        }
        const result =
          job.action === "ssh_exec" || job.action === "ssh_upload" || job.action === "ssh_download"
            ? sshErrorBase
            : job.action === "redis_command"
              ? redisErrorResult(job, msg, null, job.op, { cancelled })
              : job.action.startsWith("s3_")
                ? s3ErrorResult(job, msg, null, job.op, { cancelled })
                : job.action === "db_export" || job.action === "db_import"
                  ? sqlFileErrorResult(job, msg, { cancelled })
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
      const msg = t("errors.connectionDeletedGeneric");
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
    if (!rt || rt.status !== "connected" || !rt.secrets) {
      const msg = t("errors.connectionNotOpenReconnect");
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
    const timeoutSec = Math.max(1, Number(job.payload.timeoutSec) || 60);
    const requestId = "ssh-" + job.id + "-" + safeRandomId().slice(0, 8);
    job.builtinRequestId = requestId;
    job.builtinKind = "ssh";
    let res;
    try {
      res = await rpcLongOperation(
        "sshExec",
        {
          requestId,
          ...sshSessionInput(conn, rt.secrets),
          knownHosts: await readKnownHostsText(),
          command: String(job.payload.command || ""),
          timeoutSec,
        },
        job.dir,
        timeoutSec
      );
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
      return;
    } finally {
      if (job.builtinRequestId === requestId) {
        job.builtinRequestId = "";
        job.builtinKind = "";
      }
    }
    if (job.cancelRequested || (res && res.cancelled === true)) {
      await finalizeCancelled(job);
      return;
    }
    if (res && res.hostKeyLine) await persistKnownHostsLine(res.hostKeyLine);
    const r = res && typeof res === "object" ? res : {};
    const timedOut = r.timedOut === true;
    const stdout = typeof r.stdout === "string" ? r.stdout : "";
    const stderr = typeof r.stderr === "string" ? r.stderr : "";
    op.stdout = appendCapped("", stdout);
    op.stderr = appendCapped("", stderr);
    const exitCode = Number.isInteger(r.exitCode) ? r.exitCode : null;
    const errorMsg = timedOut ? "" : typeof r.error === "string" ? r.error : "";
    let status;
    if (timedOut) status = "timeout";
    else if (errorMsg) status = "error";
    else if (exitCode === 0) status = "ok";
    else status = "error";
    const durationMs = Math.max(0, System.Now() - op.startedAt);
    const auditError =
      errorMsg ||
      (status === "error" ? (stderr.trim() ? stderr.trim().slice(0, 500) : "") : "");
    await finalizeJob(job, {
      status,
      exitCode: errorMsg ? null : exitCode,
      error: auditError,
      result: {
        exitCode: errorMsg ? null : exitCode,
        stdout,
        stderr,
        durationMs,
        timedOut,
        cancelled: false,
        error: errorMsg,
      },
    });
  }

  async function executeSshTransferJob(job) {
    const op = job.op;
    const payload = job.payload && typeof job.payload === "object" ? job.payload : {};
    const localRaw = String(payload.localPath ?? "");
    const remotePath = String(payload.remotePath ?? "");
    const localPath = resolveTransferLocalPath(localRaw, job.dir || "");
    const duration = () =>
      op.startedAt > 0 ? Math.max(0, System.Now() - op.startedAt) : 0;
    const resultBase = (extra) => ({
      action: job.action,
      localPath: localPath || localRaw,
      remotePath,
      exitCode: null,
      stdout: op.stdout,
      stderr: op.stderr,
      durationMs: duration(),
      timedOut: false,
      cancelled: false,
      error: "",
      ...(extra || {}),
    });
    const failEarly = async (msg) => {
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: resultBase({ error: msg }),
      });
    };

    const localError = commands.validateLocalPath(localRaw);
    if (localError) {
      await failEarly(localError);
      return;
    }
    const remoteError = commands.validateRemotePath(remotePath);
    if (remoteError) {
      await failEarly(remoteError);
      return;
    }
    if (!localPath) {
      await failEarly(t("errors.localPathWorkspaceRequired"));
      return;
    }

    const conn = readConnections().find((c) => c.id === job.connectionId);
    if (!conn) {
      await failEarly(t("errors.connectionDeletedGeneric"));
      return;
    }
    const ready = await ensureConnectionReady(job);
    if (job.cancelRequested || ready === "__cancelled__") {
      await finalizeCancelled(job);
      return;
    }
    if (ready) {
      await failEarly(ready);
      return;
    }
    const rt = runtime.get(job.connectionId);
    if (!rt || rt.status !== "connected" || !rt.secrets) {
      await failEarly(t("errors.connectionNotOpenReconnect"));
      return;
    }
    if (job.cancelRequested) {
      await finalizeCancelled(job);
      return;
    }

    const timeoutSec = Math.max(1, Number(payload.timeoutSec) || 300);
    const requestId = "ssh-" + job.id + "-" + safeRandomId().slice(0, 8);
    job.builtinRequestId = requestId;
    job.builtinKind = "ssh";
    let res;
    try {
      res = await rpcLongOperation(
        "sshTransfer",
        {
          requestId,
          direction: job.action === "ssh_upload" ? "upload" : "download",
          ...sshSessionInput(conn, rt.secrets),
          knownHosts: await readKnownHostsText(),
          localPath,
          remotePath,
          timeoutSec,
        },
        job.dir,
        timeoutSec
      );
    } catch (e) {
      if (job.cancelRequested) {
        await finalizeCancelled(job);
      } else {
        await failEarly(errorText(e));
      }
      return;
    } finally {
      if (job.builtinRequestId === requestId) {
        job.builtinRequestId = "";
        job.builtinKind = "";
      }
    }
    if (job.cancelRequested || (res && res.cancelled === true)) {
      await finalizeCancelled(job);
      return;
    }
    if (res && res.hostKeyLine) await persistKnownHostsLine(res.hostKeyLine);
    const r = res && typeof res === "object" ? res : {};
    if (r.timedOut === true) {
      await finalizeJob(job, {
        status: "timeout",
        exitCode: null,
        error: "",
        result: resultBase({
          exitCode: null,
          timedOut: true,
          cancelled: false,
          error: "",
        }),
      });
      return;
    }
    const err = typeof r.error === "string" ? r.error : "";
    if (err) {
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: err,
        result: resultBase({ exitCode: null, error: err }),
      });
      return;
    }
    await finalizeJob(job, {
      status: "ok",
      exitCode: 0,
      error: "",
      result: resultBase({ exitCode: 0, error: "" }),
    });
  }

  async function executeDbJob(job) {
    const op = job.op;
    const conn = readConnections().find((c) => c.id === job.connectionId);
    if (!conn) {
      const msg = t("errors.connectionDeletedGeneric");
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
      const msg = t("errors.connectionNotOpen");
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
    let effective = conn;
    if (conn.sshTunnel) {
      if (!rt.tunnel || !rt.tunnelPort) {
        const msg = t("errors.sshTunnelNotRunning");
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
    job.builtinKind = "db";
    let res;
    try {
      res = await rpcLongOperation(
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
        timeoutSec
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
      if (job.builtinRequestId === requestId) {
        job.builtinRequestId = "";
        job.builtinKind = "";
      }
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
  }

  async function executeDbExportJob(job) {
    const op = job.op;
    const payload = job.payload && typeof job.payload === "object" ? job.payload : {};
    const localPath = String(payload.localPath || "");
    const failEarly = async (msg) => {
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: sqlFileErrorResult(job, msg),
      });
    };
    const conn = readConnections().find((c) => c.id === job.connectionId);
    if (!conn) {
      await failEarly(t("errors.connectionDeletedGeneric"));
      return;
    }
    if (job.cancelRequested) {
      await finalizeCancelled(job);
      return;
    }
    const ready = await ensureConnectionReady(job);
    if (job.cancelRequested || ready === "__cancelled__") {
      await finalizeCancelled(job);
      return;
    }
    if (ready) {
      await failEarly(ready);
      return;
    }
    const rt = runtime.get(job.connectionId);
    if (!rt || rt.status !== "connected" || !rt.secrets) {
      await failEarly(t("errors.connectionNotOpen"));
      return;
    }
    if (job.cancelRequested) {
      await finalizeCancelled(job);
      return;
    }
    const timeoutSec = Math.max(1, Number(payload.timeoutSec) || 600);
    let effective = conn;
    if (conn.sshTunnel) {
      if (!rt.tunnel || !rt.tunnelPort) {
        await failEarly(t("errors.sshTunnelNotRunning"));
        return;
      }
      effective = { ...conn, dbHost: "127.0.0.1", dbPort: rt.tunnelPort };
    }
    const requestId = "db-" + job.id + "-" + safeRandomId().slice(0, 8);
    job.builtinKind = "db";
    job.builtinRequestId = requestId;
    let res;
    try {
      res = await rpcLongOperation(
        "dbExportRun",
        {
          requestId,
          kind: conn.kind,
          host: effective.dbHost,
          port: Number(effective.dbPort || (conn.kind === "postgres" ? 5432 : 3306)),
          username: conn.dbUser,
          password: rt.secrets.dbPassword || "",
          database: conn.dbName,
          localPath,
          tables: Array.isArray(payload.tables) ? payload.tables : [],
          includeSchema: payload.includeSchema !== false,
          includeData: payload.includeData !== false,
          timeoutSec,
        },
        job.dir,
        timeoutSec
      );
    } catch (e) {
      if (job.cancelRequested) {
        await finalizeCancelled(job);
      } else {
        await failEarly(errorText(e));
      }
      return;
    } finally {
      if (job.builtinRequestId === requestId) {
        job.builtinRequestId = "";
        job.builtinKind = "";
      }
    }
    const r = res && typeof res === "object" ? res : {};
    const stats = {
      bytes: Number(r.bytes) || 0,
      tables: Number(r.tables) || 0,
      rows: Number(r.rows) || 0,
      statements: Number(r.statements) || 0,
    };
    if (job.cancelRequested || (res && res.cancelled === true)) {
      await finalizeCancelled(job, "", stats);
      return;
    }
    if (r.timedOut === true) {
      await finalizeJob(job, {
        status: "timeout",
        exitCode: null,
        error: "",
        result: sqlFileErrorResult(job, "", { ...stats, timedOut: true }),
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
        result: sqlFileErrorResult(job, msg, stats),
      });
      return;
    }
    const result = {
      action: "db_export",
      localPath,
      bytes: stats.bytes,
      tables: stats.tables,
      rows: stats.rows,
      statements: stats.statements,
      exitCode: 0,
      cancelled: false,
      timedOut: false,
      error: "",
    };
    op.stdout = appendCapped(
      "",
      t("op.dbExportResult", {
        tables: stats.tables,
        rows: stats.rows,
        bytes: formatByteSize(stats.bytes),
        path: localPath,
      })
    );
    await finalizeJob(job, {
      status: "ok",
      exitCode: 0,
      error: "",
      result,
    });
  }

  async function executeDbImportJob(job) {
    const op = job.op;
    const payload = job.payload && typeof job.payload === "object" ? job.payload : {};
    const localPath = String(payload.localPath || "");
    const failEarly = async (msg) => {
      const safe = redactSecrets(String(msg || ""));
      op.status = "error";
      op.error = safe;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: safe,
        result: sqlFileErrorResult(job, safe),
      });
    };
    const conn = readConnections().find((c) => c.id === job.connectionId);
    if (!conn) {
      await failEarly(t("errors.connectionDeletedGeneric"));
      return;
    }
    if (job.cancelRequested) {
      await finalizeCancelled(job);
      return;
    }
    const ready = await ensureConnectionReady(job);
    if (job.cancelRequested || ready === "__cancelled__") {
      await finalizeCancelled(job);
      return;
    }
    if (ready) {
      await failEarly(ready);
      return;
    }
    const rt = runtime.get(job.connectionId);
    if (!rt || rt.status !== "connected" || !rt.secrets) {
      await failEarly(t("errors.connectionNotOpen"));
      return;
    }
    if (job.cancelRequested) {
      await finalizeCancelled(job);
      return;
    }
    const timeoutSec = Math.max(1, Number(payload.timeoutSec) || 600);
    let effective = conn;
    if (conn.sshTunnel) {
      if (!rt.tunnel || !rt.tunnelPort) {
        await failEarly(t("errors.sshTunnelNotRunning"));
        return;
      }
      effective = { ...conn, dbHost: "127.0.0.1", dbPort: rt.tunnelPort };
    }
    const requestId = "db-" + job.id + "-" + safeRandomId().slice(0, 8);
    job.builtinKind = "db";
    job.builtinRequestId = requestId;
    let res;
    try {
      res = await rpcLongOperation(
        "dbImportRun",
        {
          requestId,
          kind: conn.kind,
          host: effective.dbHost,
          port: Number(effective.dbPort || (conn.kind === "postgres" ? 5432 : 3306)),
          username: conn.dbUser,
          password: rt.secrets.dbPassword || "",
          database: conn.dbName,
          localPath,
          timeoutSec,
        },
        job.dir,
        timeoutSec
      );
    } catch (e) {
      if (job.cancelRequested) {
        await finalizeCancelled(job);
      } else {
        await failEarly(errorText(e));
      }
      return;
    } finally {
      if (job.builtinRequestId === requestId) {
        job.builtinRequestId = "";
        job.builtinKind = "";
      }
    }
    const r = res && typeof res === "object" ? res : {};
    const stats = {
      bytes: Number(r.bytes) || 0,
      statements: Number(r.statements) || 0,
      executed: Number(r.executed) || 0,
      failedStatement: Number(r.failedStatement) || 0,
      failedLine: Number(r.failedLine) || 0,
      affectedRows: Number(r.affectedRows) || 0,
    };
    if (job.cancelRequested || (res && res.cancelled === true)) {
      await finalizeCancelled(job, "", stats);
      return;
    }
    if (r.timedOut === true) {
      await finalizeJob(job, {
        status: "timeout",
        exitCode: null,
        error: "",
        result: sqlFileErrorResult(job, "", { ...stats, timedOut: true }),
      });
      return;
    }
    if (r.error || r.ok === false) {
      const msg = redactSecrets(String(r.error || t("errors.unknown")));
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: sqlFileErrorResult(job, msg, stats),
      });
      return;
    }
    const result = {
      action: "db_import",
      localPath,
      bytes: stats.bytes,
      statements: stats.statements,
      executed: stats.executed,
      affectedRows: stats.affectedRows,
      failedStatement: 0,
      failedLine: 0,
      exitCode: 0,
      cancelled: false,
      timedOut: false,
      error: "",
    };
    op.stdout = appendCapped(
      "",
      t("op.dbImportResult", {
        executed: stats.executed,
        statements: stats.statements,
        affectedRows: stats.affectedRows,
      })
    );
    await finalizeJob(job, {
      status: "ok",
      exitCode: 0,
      error: "",
      result,
    });
  }

  async function executeRedisJob(job) {
    const op = job.op;
    const conn = readConnections().find((c) => c.id === job.connectionId);
    if (!conn) {
      const msg = t("errors.connectionDeletedGeneric");
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: redisErrorResult(job, msg, null, op),
      });
      return;
    }
    const args = Array.isArray(job.payload.args)
      ? job.payload.args.map((item) => String(item))
      : [];
    if (!args.length) {
      const msg = t("errors.redisCommandEmpty");
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: redisErrorResult(job, msg, null, op),
      });
      return;
    }
    if (job.cancelRequested) {
      await finalizeCancelled(job);
      return;
    }
    const ready = await ensureConnectionReady(job);
    if (job.cancelRequested || ready === "__cancelled__") {
      await finalizeCancelled(job);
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
        result: redisErrorResult(job, msg, null, op),
      });
      return;
    }
    const rt = runtime.get(job.connectionId);
    if (!rt || rt.status !== "connected" || !rt.secrets) {
      const msg = t("errors.connectionNotOpen");
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: redisErrorResult(job, msg, null, op),
      });
      return;
    }
    const timeoutSec = Math.max(1, Number(job.payload.timeoutSec) || 60);
    let effective = conn;
    if (conn.sshTunnel) {
      if (!rt.tunnel || !rt.tunnelPort) {
        const msg = t("errors.sshTunnelNotRunning");
        op.status = "error";
        op.error = msg;
        await finalizeJob(job, {
          status: "error",
          exitCode: null,
          error: msg,
          result: redisErrorResult(job, msg, null, op),
        });
        return;
      }
      effective = { ...conn, dbHost: "127.0.0.1", dbPort: rt.tunnelPort };
    }
    const requestId = "redis-" + job.id + "-" + safeRandomId().slice(0, 8);
    job.builtinRequestId = requestId;
    job.builtinKind = "redis";
    let res;
    try {
      res = await rpcLongOperation(
        "redisRun",
        {
          requestId,
          host: effective.dbHost,
          port: Number(effective.dbPort || 6379),
          username: conn.dbUser || "",
          password: rt.secrets.dbPassword || "",
          database: conn.dbName || "0",
          args,
          timeoutSec,
        },
        job.dir,
        timeoutSec
      );
    } catch (e) {
      if (job.cancelRequested) {
        await finalizeCancelled(job);
      } else {
        const msg = errorText(e);
        op.status = "error";
        op.error = msg;
        await finalizeJob(job, {
          status: "error",
          exitCode: null,
          error: msg,
          result: redisErrorResult(job, msg, null, op),
        });
      }
      return;
    } finally {
      if (job.builtinRequestId === requestId) {
        job.builtinRequestId = "";
        job.builtinKind = "";
      }
    }
    if (job.cancelRequested || (res && res.cancelled === true)) {
      await finalizeCancelled(job);
      return;
    }
    const r = res && typeof res === "object" ? res : {};
    if (r.timedOut === true) {
      await finalizeJob(job, {
        status: "timeout",
        exitCode: null,
        error: "",
        result: {
          command: args,
          resultText: "",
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
          command: args,
          resultText: "",
          exitCode: null,
          stderr: "",
          timedOut: false,
          cancelled: false,
          error: msg,
        },
      });
      return;
    }
    const resultText = typeof r.resultText === "string" ? r.resultText : "";
    op.stdout = appendCapped("", resultText);
    await finalizeJob(job, {
      status: "ok",
      exitCode: 0,
      error: "",
      result: {
        command: args,
        resultText,
        exitCode: 0,
        stderr: "",
        timedOut: false,
        cancelled: false,
        error: "",
        ...(r.truncated === true ? { truncated: true } : {}),
      },
    });
  }

  const S3_ACTION_PARAMS = {
    list: ["prefix", "maxKeys", "startAfter"],
    stat: ["key"],
    read: ["key", "offset", "maxBytes"],
    write: ["key", "content", "contentType"],
    delete: ["key"],
    presign: ["key", "method", "expiresIn"],
  };

  function s3PayloadFields(action) {
    return Object.prototype.hasOwnProperty.call(S3_ACTION_PARAMS, action)
      ? S3_ACTION_PARAMS[action]
      : null;
  }

  function buildS3RunInput(job, conn, secrets, requestId, timeoutSec) {
    const action = s3ActionName(job);
    const payload = job.payload && typeof job.payload === "object" ? job.payload : {};
    const input = {
      requestId,
      action,
      endpoint: conn.s3Endpoint || "",
      region: conn.s3Region || "us-east-1",
      bucket: conn.s3Bucket || "",
      accessKeyId: conn.s3AccessKeyId || "",
      secretAccessKey: secrets.s3SecretAccessKey || "",
      sessionToken: secrets.s3SessionToken || "",
      virtualHostedStyle: conn.s3VirtualHostedStyle === true,
      timeoutSec,
    };
    const allowed = s3PayloadFields(action) || [];
    for (const field of allowed) {
      if (Object.prototype.hasOwnProperty.call(payload, field) && payload[field] !== undefined) {
        input[field] = payload[field];
      }
    }
    return input;
  }

  async function executeS3Job(job) {
    const op = job.op;
    const action = s3ActionName(job);
    const conn = readConnections().find((c) => c.id === job.connectionId);
    if (!conn) {
      const msg = t("errors.connectionDeletedGeneric");
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: s3ErrorResult(job, msg, null, op),
      });
      return;
    }
    if (!s3PayloadFields(action)) {
      const msg = t("errors.unsupportedS3Action");
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: s3ErrorResult(job, msg, null, op),
      });
      return;
    }
    if (job.cancelRequested) {
      await finalizeCancelled(job);
      return;
    }
    const ready = await ensureConnectionReady(job);
    if (job.cancelRequested || ready === "__cancelled__") {
      await finalizeCancelled(job);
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
        result: s3ErrorResult(job, msg, null, op),
      });
      return;
    }
    const rt = runtime.get(job.connectionId);
    if (!rt || rt.status !== "connected" || !rt.secrets) {
      const msg = t("errors.connectionNotOpen");
      op.status = "error";
      op.error = msg;
      await finalizeJob(job, {
        status: "error",
        exitCode: null,
        error: msg,
        result: s3ErrorResult(job, msg, null, op),
      });
      return;
    }
    const timeoutSec = Math.max(1, Number(job.payload.timeoutSec) || 60);
    const requestId = "s3-" + job.id + "-" + safeRandomId().slice(0, 8);
    job.builtinRequestId = requestId;
    job.builtinKind = "s3";
    let res;
    try {
      res = await rpcLongOperation(
        "s3Run",
        buildS3RunInput(job, conn, rt.secrets, requestId, timeoutSec),
        job.dir,
        timeoutSec
      );
    } catch (e) {
      if (job.cancelRequested) {
        await finalizeCancelled(job);
      } else {
        const msg = errorText(e);
        op.status = "error";
        op.error = msg;
        await finalizeJob(job, {
          status: "error",
          exitCode: null,
          error: msg,
          result: s3ErrorResult(job, msg, null, op),
        });
      }
      return;
    } finally {
      if (job.builtinRequestId === requestId) {
        job.builtinRequestId = "";
        job.builtinKind = "";
      }
    }
    if (job.cancelRequested || (res && res.cancelled === true)) {
      await finalizeCancelled(job);
      return;
    }
    const r = res && typeof res === "object" ? res : {};
    if (r.timedOut === true) {
      await finalizeJob(job, {
        status: "timeout",
        exitCode: null,
        error: "",
        result: {
          action,
          resultText: "",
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
          action,
          resultText: "",
          exitCode: null,
          stderr: "",
          timedOut: false,
          cancelled: false,
          error: msg,
        },
      });
      return;
    }
    const resultText = typeof r.resultText === "string" ? r.resultText : "";
    op.stdout = appendCapped("", resultText);
    await finalizeJob(job, {
      status: "ok",
      exitCode: 0,
      error: "",
      result: {
        action,
        resultText,
        exitCode: 0,
        stderr: "",
        timedOut: false,
        cancelled: false,
        error: "",
        ...(r.truncated === true ? { truncated: true } : {}),
      },
    });
  }

  function cancelJob(id, reason) {
    const job = jobs.get(String(id));
    if (!job || job.finished) return;
    job.cancelRequested = true;
    job.cancelDefault = !reason;
    job.cancelReason = reason || t("errors.cancelled");
    if (job.action === "add_connection" || job.action === "update_connection") {
      const add = job.addConnection;
      if (add) {
        if (add.testState && typeof add.testState.cancel === "function") add.testState.cancel();
        if (typeof add.waitResolve === "function") {
          add.waitResolve({ cancelled: true, error: job.cancelReason });
        }
      }
      return;
    }
    if (job.phase === "preflight") {
      finalizeCancelled(job);
      return;
    }
    if (job.phase === "confirm" || job.phase === "approving" || job.phase === "permission") {
      pendingConfirms.delete(job.id);
      finalizeCancelled(job);
      return;
    }
    if (job.builtinRequestId && job.phase === "running") {
      if (!job.builtinCancelSent) {
        job.builtinCancelSent = true;
        const cancelMethod =
          job.builtinKind === "redis"
            ? "redisCancel"
            : job.builtinKind === "s3"
              ? "s3Cancel"
              : job.builtinKind === "ssh"
                ? "sshCancel"
                : "dbCancel";
        rpcCall(cancelMethod, { requestId: job.builtinRequestId }, job.dir).catch((e) => {
          logWarn("[remote-ops] " + cancelMethod + " failed (" + job.id + "): " + errorText(e));
        });
      }
      return;
    }
    if (job.phase === "queued") {
      finalizeCancelled(job);
    }
  }

  function cancelJobsForConnection(connectionId, reason, excludeJobId) {
    const list = [];
    for (const job of jobs.values()) {
      if (excludeJobId && job.id === excludeJobId) continue;
      if (job.connectionId === connectionId) list.push(job);
    }
    for (const job of list) {
      cancelJob(job.id, reason);
    }
  }

  function handleConfirm(payload) {
    const jobId = String((payload && payload.jobId) || "");
    const job = jobs.get(jobId);
    if (!job || job.finished || job.phase !== "confirm" || job.confirmResolved) return;
    job.confirmResolved = true;
    pendingConfirms.delete(jobId);
    let decision = "";
    if (payload && typeof payload.decision === "string") {
      const value = payload.decision.trim();
      if (value === "once" || value === "always" || value === "reject") decision = value;
    }
    if (!decision) {
      if (payload && payload.allow === true) decision = "once";
      else decision = "reject";
    }
    if (decision === "reject") {
      const msg = t("errors.userDenied");
      job.approval = { source: "human", decision: "deny", reason: "" };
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
    if (decision === "always" && canRememberSessionApproval(job)) {
      const sessionID = job.permission.sessionID;
      const resource = jobApprovalScopeKey(job);
      task.spawn(async () => {
        try {
          const res = await rpcCall(
            "permissionSessionRemember",
            { sessionID, resource },
            job.dir || null
          );
          if (!res || res.ok !== true) {
            logWarn("[remote-ops] permissionSessionRemember failed (" + job.id + ")");
          }
        } catch (e) {
          logWarn(
            "[remote-ops] permissionSessionRemember failed (" + job.id + "): " + errorText(e)
          );
        }
        if (job.finished || job.cancelRequested) return;
        job.approval = { source: "human", decision: "approve", reason: "" };
        startRunning(job);
      });
      return;
    }
    job.approval = { source: "human", decision: "approve", reason: "" };
    startRunning(job);
  }

  // -------------------------------------------------------------- requests

  function handleTestConnection(payload) {
    const testId = String((payload && payload.testId) || "");
    const testPayload =
      payload && payload.payload && typeof payload.payload === "object"
        ? { ...payload.payload }
        : {};
    const testAddJobId = payload && payload.addJobId ? String(payload.addJobId) : "";
    const testAddJob = testAddJobId ? findAddConnectionFormJob(testAddJobId) : null;
    if (testAddJob) {
      const provided =
        testAddJob.addConnection && testAddJob.addConnection.providedSecrets;
      mergeAddConnectionSecrets(testPayload, provided || testAddJob.payload);
    }
    if (!testId) return;
    if (activeConnectionTest) {
      const previous = activeConnectionTest;
      activeConnectionTest = null;
      previous.cancel();
    }
    const fail = (message) => {
      connectionTest = {
        id: testId,
        status: "error",
        message: redactSecrets(String(message || t("errors.connectFailed"))).slice(0, 600),
      };
      bump(true);
    };
    const existingId = testPayload.id ? String(testPayload.id) : "";
    const prev = existingId ? readConnections().find((c) => c.id === existingId) || null : null;
    if (existingId && !prev) {
      fail(t("errors.editMissingApp"));
      return;
    }
    if (prev && testPayload.kind !== prev.kind) {
      fail(t("errors.kindImmutable"));
      return;
    }
    const validation = commands.validateConnectionInput(testPayload, prev);
    if (!validation.ok) {
      fail(
        t("errors.invalidConnection", {
          errors: validation.errors.join(t("common.listSeparator")),
        })
      );
      return;
    }
    if (!secretsAvailable()) {
      fail(t("errors.keychainRetry"));
      return;
    }
    if (testPayload.kind !== "ssh" && testPayload.kind !== "s3") {
      const tunnelId = String(testPayload.sshTunnel || "").trim();
      if (tunnelId) {
        const tunnelConn = readConnections().find((c) => c.id === tunnelId);
        if (!tunnelConn || tunnelConn.kind !== "ssh") {
          fail(t("errors.tunnelMissing"));
          return;
        }
      }
    }
    const testState = createTestState(testId);
    connectionTest = { id: testId, status: "testing", message: "" };
    activeConnectionTest = testState;
    bump(true);
    task.spawn(async () => {
      try {
        await runConnectionTest(testPayload, prev, testState);
        if (!testState.cancelled && connectionTest && connectionTest.id === testId) {
          connectionTest = { id: testId, status: "ok", message: t("form.testSuccess") };
        }
      } catch (e) {
        if (!testState.cancelled && connectionTest && connectionTest.id === testId) {
          connectionTest = {
            id: testId,
            status: "error",
            message: redactTestSecrets(errorText(e), testState.secrets).slice(0, 600),
          };
        }
      } finally {
        stopTestTunnel(testState);
        testState.secrets = null;
        if (activeConnectionTest === testState) activeConnectionTest = null;
        bump(true);
      }
    });
  }

  function handleClearConnectionTest(payload) {
    const testId = String((payload && payload.testId) || "");
    if (activeConnectionTest && (!testId || activeConnectionTest.id === testId)) {
      const active = activeConnectionTest;
      activeConnectionTest = null;
      active.cancel();
    }
    if (connectionTest && (!testId || connectionTest.id === testId)) {
      connectionTest = null;
      bump(true);
    }
  }

  function handleSaveConnection(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    const rawAddJobId = p.addJobId ? String(p.addJobId) : "";
    const addJob = rawAddJobId ? findAddConnectionFormJob(rawAddJobId) : null;
    const fail = (message) => {
      setNotice("error", message);
      settleAddConnectionFormJob(addJob, { error: message });
    };
    if (rawAddJobId && !addJob) {
      fail(t("errors.addConnectionFormStale"));
      return;
    }
    const candidate = { ...p };
    delete candidate.addJobId;
    if (addJob) {
      const provided = addJob.addConnection && addJob.addConnection.providedSecrets;
      mergeAddConnectionSecrets(candidate, provided || addJob.payload);
    }
    const existingId = candidate.id ? String(candidate.id) : "";
    const prev = existingId
      ? readConnections().find((c) => c.id === existingId) || null
      : null;
    if (existingId && !prev) {
      fail(t("errors.editMissingApp"));
      return;
    }
    if (prev && candidate.kind !== prev.kind) {
      fail(t("errors.kindImmutable"));
      return;
    }
    const validation = commands.validateConnectionInput(candidate, prev);
    if (!validation.ok) {
      fail(
        t("errors.invalidConnection", {
          errors: validation.errors.join(t("common.listSeparator")),
        })
      );
      return;
    }
    const duplicate = commands.findDuplicateConnectionName(
      readConnections(),
      candidate,
      existingId
    );
    if (duplicate) {
      fail(
        t("errors.duplicateName", {
          name: duplicate.name || duplicate.id,
          kind: duplicate.kind,
        })
      );
      return;
    }
    if (!secretsAvailable()) {
      fail(t("errors.keychainRetry"));
      return;
    }
    if (candidate.kind !== "ssh" && candidate.kind !== "s3") {
      const tunnelId = String(candidate.sshTunnel || "").trim();
      if (tunnelId) {
        const tunnelConn = readConnections().find((c) => c.id === tunnelId);
        if (!tunnelConn || tunnelConn.kind !== "ssh") {
          fail(t("errors.tunnelMissing"));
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
    task.spawn(async () => {
      try {
        const meta = await persistConnection(candidate, prev);
        notice = null;
        settleAddConnectionFormJob(addJob, { saved: true, meta });
        bump(true);
      } catch (e) {
        const message = t("errors.saveConnectionFailed", { detail: errorText(e) });
        setNotice("error", message);
        settleAddConnectionFormJob(addJob, { error: message });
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

  function handleUpdateSettings(payload) {
    const current = readSettings();
    const p = payload && typeof payload === "object" ? payload : {};
    const next = { ...current };
    if (Object.prototype.hasOwnProperty.call(p, "saveOutputSummary")) {
      next.saveOutputSummary = p.saveOutputSummary === true;
    }
    if (Object.prototype.hasOwnProperty.call(p, "approvalApprover")) {
      next.approvalApprover = commands.normalizeApprovalApprover(
        p.approvalApprover,
        current.approvalApprover
      );
    }
    if (Object.prototype.hasOwnProperty.call(p, "approvalScope")) {
      next.approvalScope = commands.normalizeApprovalScope(
        p.approvalScope,
        current.approvalScope
      );
    }
    if (Object.prototype.hasOwnProperty.call(p, "approvalMemoryMode")) {
      next.approvalMemoryMode = commands.normalizeApprovalMemoryMode(
        p.approvalMemoryMode,
        current.approvalMemoryMode
      );
    }
    if (Object.prototype.hasOwnProperty.call(p, "approvalModel")) {
      next.approvalModel = commands.normalizeApprovalModel(p.approvalModel);
    }
    if (Object.prototype.hasOwnProperty.call(p, "approvalExtraPrompt")) {
      next.approvalExtraPrompt = commands.normalizeApprovalExtraPrompt(p.approvalExtraPrompt);
    }
    if (Object.prototype.hasOwnProperty.call(p, "operationLimitPerSession")) {
      next.operationLimitPerSession = commands.normalizeOperationLimitPerSession(
        p.operationLimitPerSession,
        current.operationLimitPerSession
      );
    }
    if (Object.prototype.hasOwnProperty.call(p, "auditLimit")) {
      next.auditLimit = commands.normalizeAuditLimit(p.auditLimit, current.auditLimit);
    }
    const limitsChanged =
      next.operationLimitPerSession !== current.operationLimitPerSession ||
      next.auditLimit !== current.auditLimit;
    settingsStore.Set(next);
    if (limitsChanged) {
      trimOperations();
      const audit = readAudit();
      if (audit.length > next.auditLimit) {
        auditStore.Set(audit.slice(audit.length - next.auditLimit));
      }
    }
    bump(true);
  }

  function clearDisplayScope(payload) {
    const p = payload && typeof payload === "object" ? payload : {};
    const scope = new Set();
    if (Array.isArray(p.sessionIds)) {
      for (const item of p.sessionIds) {
        const id = typeof item === "string" ? item.trim() : "";
        if (id) scope.add(id);
      }
    }
    const single = typeof p.sessionId === "string" ? p.sessionId.trim() : "";
    if (single) scope.add(single);
    return scope;
  }

  function handleClearDisplay(payload) {
    const scope = clearDisplayScope(payload);
    const activeIds = new Set();
    for (const job of jobs.values()) activeIds.add(String(job.id));
    opsList = opsList.filter((op) => {
      if (activeIds.has(String(op.id))) return true;
      if (scope.size) return !scope.has(String(op.sessionId || ""));
      return false;
    });
    bump(true);
  }

  function showToast(kind, message) {
    const title = t("toast.title");
    const text = String(message || "");
    try {
      if (!Toast) return;
      if (kind === "error") {
        if (typeof Toast.Error === "function") Toast.Error(title, text);
      } else if (typeof Toast.Success === "function") {
        Toast.Success(title, text);
      } else if (typeof Toast.Info === "function") {
        Toast.Info(title, text);
      }
    } catch (e) {
      logWarn("[remote-ops] toast failed: " + errorText(e));
    }
  }

  async function handleExportAudit() {
    const entries = readAudit();
    if (!entries.length) {
      showToast("error", t("errors.auditExportEmpty"));
      return;
    }
    if (!Workspace || typeof Workspace.SaveDownloadAsync !== "function") {
      showToast("error", t("errors.auditExportUnavailable"));
      return;
    }
    try {
      const now = System.Now();
      const content = buildAuditExport(entries, now);
      const name = auditExportFileName(now);
      const res = await Workspace.SaveDownloadAsync(name, content);
      if (res && res.error) {
        showToast("error", t("errors.auditExportFailed", { detail: String(res.error) }));
        return;
      }
      const path = res && res.path ? String(res.path) : name;
      showToast("success", t("toast.auditExported", { path }));
    } catch (e) {
      showToast("error", t("errors.auditExportFailed", { detail: errorText(e) }));
    }
  }

  function vaultErrorText(code) {
    if (code === "BAD_FORMAT") return t("errors.vaultBadFormat");
    if (code === "BAD_PASSPHRASE") return t("errors.vaultBadPassphrase");
    if (code === "FILE_TOO_LARGE") return t("errors.vaultFileTooLarge");
    if (code === "READ_FAILED") return t("errors.vaultReadFailed");
    if (code === "TOO_LARGE") return t("errors.vaultTooLarge");
    return t("errors.vaultFailed");
  }

  function vaultBuildErrorText(built) {
    if (built && built.code === "TOO_MANY") {
      return t("vault.errorTooMany", {
        max: built.limit || vaultLib.MAX_VAULT_CONNECTIONS,
      });
    }
    if (built && built.code === "SECRET_TOO_LONG") {
      const names = Array.isArray(built.names)
        ? built.names.join(t("common.listSeparator"))
        : "";
      return t("vault.errorSecretTooLong", {
        max: built.limit || vaultLib.MAX_VAULT_SECRET_CHARS,
        names,
      });
    }
    if (built && built.code === "TOO_LARGE") return t("vault.errorPayloadTooLarge");
    return t("errors.vaultFailed");
  }

  function handleVaultExport(payload) {
    const p =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    if (vaultBusy) {
      showToast("error", t("errors.vaultBusy"));
      return;
    }
    const passphrase = typeof p.passphrase === "string" ? p.passphrase : "";
    if (passphrase.length < vaultLib.MIN_VAULT_PASSPHRASE_CHARS) {
      showToast("error", t("errors.vaultPassphraseTooShort", { min: vaultLib.MIN_VAULT_PASSPHRASE_CHARS }));
      return;
    }
    if (passphrase.length > vaultLib.MAX_VAULT_PASSPHRASE_CHARS) {
      showToast("error", t("errors.vaultPassphraseTooLong", { max: vaultLib.MAX_VAULT_PASSPHRASE_CHARS }));
      return;
    }
    if (!isSameMachineServer()) {
      showToast("error", t("errors.vaultSameMachineRequired"));
      return;
    }
    if (!secretsAvailable()) {
      showToast("error", t("errors.secretsUnavailable"));
      return;
    }
    const conns = readConnections();
    const selectedIdsInput = Array.isArray(p.selectedIds)
      ? p.selectedIds.filter((id) => typeof id === "string")
      : [];
    const selection = vaultLib.resolveExportSelection(conns, selectedIdsInput);
    if (!selection.selectedIds.length) {
      showToast("error", t("errors.vaultExportEmpty"));
      return;
    }
    if (!Workspace || typeof Workspace.SaveDownloadAsync !== "function") {
      showToast("error", t("errors.vaultExportUnavailable"));
      return;
    }
    const byId = new Map(conns.map((conn) => [String(conn.id), conn]));
    const selected = selection.selectedIds
      .map((id) => byId.get(id))
      .filter(Boolean);
    if (!selected.length) {
      showToast("error", t("errors.vaultExportEmpty"));
      return;
    }
    vaultBusy = true;
    bump(true);
    task.spawn(async () => {
      try {
        const secretsById = {};
        const failures = [];
        for (const conn of selected) {
          try {
            secretsById[conn.id] = await loadSecrets(conn);
          } catch (e) {
            failures.push(
              t("vault.importFailedItem", {
                name: conn.name || conn.id,
                reason: errorText(e),
              })
            );
          }
        }
        if (failures.length) {
          showToast(
            "error",
            t("errors.vaultExportSecrets", {
              detail: redactSecrets(failures.join(t("common.listSeparator"))),
            })
          );
          return;
        }
        const built = vaultLib.buildExportPayload(selected, secretsById, System.Now());
        if (!built || built.ok !== true) {
          showToast("error", vaultBuildErrorText(built));
          return;
        }
        let out;
        try {
          out = await rpcCall(
            "vaultSeal",
            { payload: built.payloadJson, passphrase },
            null,
            30
          );
        } catch (e) {
          showToast(
            "error",
            t("errors.vaultExportFailed", { detail: redactSecrets(errorText(e)) })
          );
          return;
        }
        if (!out || out.ok !== true) {
          showToast("error", vaultErrorText(out && out.code));
          return;
        }
        const fileName = vaultLib.vaultExportFileName(System.Now());
        let res;
        try {
          res = await Workspace.SaveDownloadAsync(fileName, String(out.envelope || ""));
        } catch (e) {
          showToast(
            "error",
            t("errors.vaultExportFailed", { detail: redactSecrets(errorText(e)) })
          );
          return;
        }
        if (res && res.error) {
          showToast(
            "error",
            t("errors.vaultExportFailed", { detail: redactSecrets(String(res.error)) })
          );
          return;
        }
        const path = res && res.path ? String(res.path) : fileName;
        showToast("success", t("toast.vaultExported", { count: selected.length, path }));
      } catch (e) {
        showToast(
          "error",
          t("errors.vaultExportFailed", { detail: redactSecrets(errorText(e)) })
        );
      } finally {
        if (!disposed) {
          vaultBusy = false;
          bump(true);
        }
      }
    });
  }

  function handleVaultImportDecrypt(payload) {
    const p =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    if (vaultBusy) {
      showToast("error", t("errors.vaultBusy"));
      return;
    }
    const path = typeof p.path === "string" ? p.path : "";
    const passphrase = typeof p.passphrase === "string" ? p.passphrase : "";
    const windowId = typeof p.windowId === "string" ? p.windowId.slice(0, 128) : "";
    if (!vaultLib.isValidVaultPassphrase(passphrase)) {
      showToast("error", t("errors.vaultBadPassphrase"));
      return;
    }
    if (!path) {
      showToast("error", t("errors.vaultReadFailed"));
      return;
    }
    if (!isSameMachineServer()) {
      showToast("error", t("errors.vaultSameMachineRequired"));
      return;
    }
    if (!secretsAvailable()) {
      showToast("error", t("errors.secretsUnavailable"));
      return;
    }
    vaultImportCandidate = null;
    vaultImport = null;
    vaultBusy = true;
    bump(true);
    task.spawn(async () => {
      try {
        let out;
        try {
          out = await rpcCall("vaultOpen", { path, passphrase }, null, 30);
        } catch (e) {
          showToast(
            "error",
            t("errors.vaultImportFailed", { detail: redactSecrets(errorText(e)) })
          );
          return;
        }
        if (!out || out.ok !== true) {
          showToast("error", vaultErrorText(out && out.code));
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(String(out.payload || ""));
        } catch (e) {
          showToast("error", t("errors.vaultPayloadInvalid"));
          return;
        }
        const preview = vaultLib.buildImportPreview(parsed, readConnections(), t);
        if (!preview || preview.ok !== true) {
          showToast("error", t("errors.vaultPayloadInvalid"));
          return;
        }
        const id = "vault-import-" + ++vaultImportSeq;
        vaultImportCandidate = { id, payload: parsed };
        vaultImport = {
          id,
          windowId,
          entries: preview.entries,
          counts: preview.counts,
        };
      } catch (e) {
        showToast(
          "error",
          t("errors.vaultImportFailed", { detail: redactSecrets(errorText(e)) })
        );
      } finally {
        if (!disposed) {
          vaultBusy = false;
          bump(true);
        }
      }
    });
  }

  function handleVaultImportApply(payload) {
    const p =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    const id = typeof p.id === "string" ? p.id : "";
    const windowId = typeof p.windowId === "string" ? p.windowId.slice(0, 128) : "";
    const policy = p.policy === "overwrite" ? "overwrite" : "skip";
    if (
      !vaultImport ||
      !vaultImportCandidate ||
      vaultImport.id !== id ||
      vaultImportCandidate.id !== id ||
      vaultImport.windowId !== windowId
    ) {
      return;
    }
    if (vaultBusy) {
      showToast("error", t("errors.vaultBusy"));
      return;
    }
    vaultBusy = true;
    bump(true);
    task.spawn(async () => {
      const candidate = vaultImportCandidate;
      const counts = { added: 0, overwritten: 0, skipped: 0, failed: 0 };
      const failures = [];
      let fatal = "";
      try {
        const conns = readConnections();
        const preview = vaultLib.buildImportPreview(candidate.payload, conns, t);
        if (!preview || preview.ok !== true) {
          fatal = t("errors.vaultPayloadInvalid");
          return;
        }
        const plan = vaultLib.planImportApply(preview, conns, policy, (used) =>
          generateConnectionId(used)
        );
        if (!plan || plan.ok !== true) {
          fatal = t("errors.vaultPayloadInvalid");
          return;
        }
        const failedExportedIds = new Set();
        for (const failure of plan.failures) {
          counts.failed += 1;
          failures.push({
            name: failure.name || "",
            kind: failure.kind || "",
            reason: failure.reason || "",
          });
          const failedCandidate =
            preview.candidates && preview.candidates[failure.index];
          if (failedCandidate && failedCandidate.exportedId) {
            failedExportedIds.add(failedCandidate.exportedId);
          }
        }
        for (const action of plan.actions) {
          if (action.action === "skip") {
            counts.skipped += 1;
            continue;
          }
          if (action.action === "fail") {
            counts.failed += 1;
            failures.push({
              name: action.name || "",
              kind: action.kind || "",
              reason:
                action.reasonCode === "tunnelMissing"
                  ? t("errors.tunnelMissing")
                  : t("errors.vaultFailed"),
            });
            if (action.exportedId) failedExportedIds.add(action.exportedId);
            continue;
          }
          if (
            action.tunnelTargetExportId &&
            failedExportedIds.has(action.tunnelTargetExportId)
          ) {
            counts.failed += 1;
            failures.push({
              name: action.name || "",
              kind: action.kind || "",
              reason: t("vault.tunnelTargetFailed"),
            });
            if (action.exportedId) failedExportedIds.add(action.exportedId);
            continue;
          }
          try {
            if (action.action === "overwrite") {
              const prev = readConnections().find((c) => c.id === action.targetId) || null;
              if (!prev) throw new Error(t("vault.overwriteMissing"));
              const rt = runtime.get(prev.id);
              if (rt && (rt.status === "connected" || rt.status === "connecting")) {
                disconnectConnection(prev.id, "disconnected", "");
              }
              await persistConnection(action.payload, prev, { replaceSecrets: true });
              counts.overwritten += 1;
            } else {
              await persistConnection(action.payload, null, { id: action.targetId });
              counts.added += 1;
            }
          } catch (e) {
            counts.failed += 1;
            failures.push({
              name: action.name || "",
              kind: action.kind || "",
              reason: redactSecrets(errorText(e)).slice(0, 200),
            });
            if (action.exportedId) failedExportedIds.add(action.exportedId);
          }
        }
      } catch (e) {
        counts.failed += 1;
        failures.push({
          name: "",
          kind: "",
          reason: redactSecrets(errorText(e)).slice(0, 200),
        });
      } finally {
        if (vaultImport && vaultImport.id === id) vaultImport = null;
        if (vaultImportCandidate && vaultImportCandidate.id === id) {
          vaultImportCandidate = null;
        }
        vaultBusy = false;
        if (fatal) {
          setNotice("error", fatal);
          showToast("error", fatal);
        } else {
          const summary = t("vault.importResult", counts);
          if (counts.failed > 0) {
            const detail = failures
              .map((failure) =>
                t("vault.importFailedItem", {
                  name: failure.name || t("common.unnamed"),
                  reason: failure.reason || t("errors.vaultFailed"),
                })
              )
              .join(t("common.listSeparator"));
            setNotice("error", t("vault.importFailedNotice", { summary, detail }));
            showToast("error", summary);
          } else {
            showToast("success", summary);
          }
        }
        if (!disposed) bump(true);
      }
    });
  }

  function handleVaultImportCancel(payload) {
    const p =
      payload && typeof payload === "object" && !Array.isArray(payload) ? payload : {};
    const id = typeof p.id === "string" ? p.id : "";
    const windowId = typeof p.windowId === "string" ? p.windowId.slice(0, 128) : "";
    if (!vaultImport || !vaultImportCandidate) return;
    if (vaultBusy) return;
    if (
      vaultImport.id !== id ||
      vaultImportCandidate.id !== id ||
      vaultImport.windowId !== windowId
    ) {
      return;
    }
    vaultImport = null;
    vaultImportCandidate = null;
    bump(true);
  }

  function request(kind, payload) {
    const id = ++requestSeq;
    try {
      const p = payload && typeof payload === "object" ? payload : {};
      if (kind === "saveConnection") handleSaveConnection(p);
      else if (kind === "testConnection") handleTestConnection(p);
      else if (kind === "clearConnectionTest") handleClearConnectionTest(p);
      else if (kind === "deleteConnection") handleDeleteConnection(p);
      else if (kind === "connect") {
        if (p.id) connectConnection(String(p.id));
      } else if (kind === "disconnect") {
        if (p.id) handleDisconnect(String(p.id));
      } else if (kind === "confirm") handleConfirm(p);
      else if (kind === "provideSecret") handleProvideSecret(p);
      else if (kind === "cancelAddConnection") handleCancelAddConnection(p);
      else if (kind === "cancelOperation") {
        const jobId = typeof p.id === "string" ? p.id.trim() : "";
        if (jobId) cancelJob(jobId, t("errors.cancelledByUser"));
      } else if (kind === "reportLocale") {
        const locale = typeof p.locale === "string" ? p.locale.trim().slice(0, 64) : "";
        if (locale) reportedLocale = locale;
      } else if (kind === "clearDisplay") handleClearDisplay(p);
      else if (kind === "updateSettings") handleUpdateSettings(p);
      else if (kind === "clearAudit") {
        auditStore.Set([]);
        bump(true);
      } else if (kind === "exportAudit") {
        task.spawn(async () => {
          await handleExportAudit();
        });
      } else if (kind === "vaultExport") {
        handleVaultExport(p);
      } else if (kind === "vaultImportDecrypt") {
        handleVaultImportDecrypt(p);
      } else if (kind === "vaultImportApply") {
        handleVaultImportApply(p);
      } else if (kind === "vaultImportCancel") {
        handleVaultImportCancel(p);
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
      } else {
        logWarn("[remote-ops] unknown contract request: " + String(kind));
      }
    } catch (e) {
      setNotice("error", t("errors.requestFailed", { detail: errorText(e) }));
    }
    return id;
  }

  // ------------------------------------------------------------------- RPC

  function unwrapRpc(res) {
    if (!res) throw new Error(t("errors.rpcNoResponse"));
    if (res.ok === false) {
      throw new Error(
        res.error || t("errors.rpcFailed", { status: res.status || 0 })
      );
    }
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

  function cancelMethodForOperation(method) {
    if (method === "sshExec" || method === "sshTransfer") return "sshCancel";
    if (method === "dbRun" || method === "dbExportRun" || method === "dbImportRun") {
      return "dbCancel";
    }
    if (method === "redisRun") return "redisCancel";
    if (method === "s3Run") return "s3Cancel";
    return "";
  }

  async function rpcLongOperation(method, input, dir, timeoutSec) {
    const requestId = String((input && input.requestId) || "");
    const started = await rpcCall(
      "operationStart",
      { requestId, method, payload: input },
      dir,
      15
    );
    if (!started || started.ok !== true) {
      throw new Error((started && started.error) || t("errors.operationStartFailed"));
    }
    const deadline = System.Now() + (Math.max(1, Number(timeoutSec) || 60) + 60) * 1000;
    while (!disposed) {
      const polled = await rpcCall(
        "operationPoll",
        { requestId, waitSec: 10 },
        dir,
        15
      );
      if (polled && polled.done === true) {
        let out = null;
        try {
          out = JSON.parse(String(polled.result || "{}"));
        } catch (e) {
          out = null;
        }
        if (!out || typeof out !== "object" || Array.isArray(out)) {
          throw new Error(t("errors.operationResultInvalid"));
        }
        return out;
      }
      if (System.Now() >= deadline) {
        const cancelMethod = cancelMethodForOperation(method);
        if (cancelMethod) rpcCall(cancelMethod, { requestId }, dir).catch(() => {});
        throw new Error(t("errors.operationPollTimeout"));
      }
      await task.wait(0.1);
    }
    throw new Error(t("errors.pluginUnloaded"));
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
        for (const jobId of cancelled) cancelJob(String(jobId));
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

  let tunnelCheckAt = 0;
  let tunnelCheckInflight = false;

  async function checkTunnels() {
    if (tunnelCheckInflight || disposed) return;
    const entries = [];
    for (const [connId, rt] of runtime.entries()) {
      if (rt && rt.tunnel && rt.tunnel.tunnelId) entries.push({ connId, rt, tunnelId: rt.tunnel.tunnelId });
    }
    if (!entries.length) return;
    tunnelCheckInflight = true;
    try {
      for (const entry of entries) {
        if (disposed) break;
        let res;
        try {
          res = await rpcCall("sshTunnelStatus", { tunnelId: entry.tunnelId }, null);
        } catch (e) {
          continue;
        }
        if (disposed || !runtimeIsCurrent(entry.rt, entry.rt.token)) continue;
        if (!entry.rt.tunnel || entry.rt.tunnel.tunnelId !== entry.tunnelId) continue;
        const status = res && typeof res.status === "string" ? res.status : "closed";
        if (status === "open") continue;
        rpcCall("sshTunnelStop", { tunnelId: entry.tunnelId }, null).catch(() => {});
        const reason = redactSecrets(
          (res && res.error) || t("errors.sshTunnelClosed")
        ).slice(0, 600);
        entry.rt.tunnel = null;
        entry.rt.tunnelPort = 0;
        entry.rt.status = "error";
        entry.rt.error = reason;
        entry.rt.secrets = null;
        cancelJobsForConnection(entry.connId, t("errors.sshTunnelClosed"));
        bump(true);
      }
    } finally {
      tunnelCheckInflight = false;
    }
  }

  function pollAll() {
    if (disposed) return;
    const targets = [null].concat(Array.from(watchedDirs));
    for (const dir of targets) pollTarget(dir);
    if (System.Now() - tunnelCheckAt >= 250) {
      tunnelCheckAt = System.Now();
      checkTunnels().catch(() => {});
    }
  }

  // --------------------------------------------------------------- cleanup

  function cleanupAll() {
    if (activeConnectionTest) {
      const active = activeConnectionTest;
      activeConnectionTest = null;
      active.cancel();
    }
    connectionTest = null;
    for (const job of jobs.values()) {
      job.cancelRequested = true;
      job.cancelReason = t("errors.pluginUnloaded");
      pendingConfirms.delete(job.id);
      if (
        (job.action === "add_connection" || job.action === "update_connection") &&
        job.addConnection &&
        job.addConnection.testState &&
        typeof job.addConnection.testState.cancel === "function"
      ) {
        job.addConnection.testState.cancel();
      }
      if (job.builtinRequestId && !job.builtinCancelSent) {
        job.builtinCancelSent = true;
        const cancelMethod =
          job.builtinKind === "redis"
            ? "redisCancel"
            : job.builtinKind === "s3"
              ? "s3Cancel"
              : job.builtinKind === "ssh"
                ? "sshCancel"
                : "dbCancel";
        rpcCall(cancelMethod, { requestId: job.builtinRequestId }, job.dir).catch(() => {});
      }
    }
    for (const rt of runtime.values()) {
      rt.token = ++attemptSeq;
      cancelRuntimeProbe(rt);
      if (rt.tunnelStartRequestId) {
        const requestId = rt.tunnelStartRequestId;
        rt.tunnelStartRequestId = "";
        rpcCall("sshCancel", { requestId }, null).catch(() => {});
      }
      stopTunnelRuntime(rt);
      rt.secrets = null;
      rt.status = "disconnected";
      rt.error = "";
    }
    pendingConfirms.clear();
    pendingSecrets.clear();
    vaultBusy = false;
    vaultImport = null;
    vaultImportCandidate = null;
  }

  // ------------------------------------------------------------------ boot

  knownHostsReady = ensureKnownHosts();
  publishNow();
  ensureDriverStatus();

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
