// Pure builders/validators for SSH command lines and connection metadata.

const { msg } = require("./messages.js");

function programFor(base, platform) {
  return platform === "windows" ? `${base}.exe` : base;
}

function validatePort(value, label = msg("fields.port", "端口")) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) {
    return msg("validation.port.integer", "{{label}}必须是 1..65535 的整数", { label });
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return msg("validation.port.integer", "{{label}}必须是 1..65535 的整数", { label });
  }
  return "";
}

function validateToken(value, label) {
  const raw = String(value ?? "");
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return msg("validation.token.control", "{{label}}不能包含空白或控制字符", { label });
  }
  const text = raw.trim();
  if (!text) return msg("validation.token.required", "{{label}}必填", { label });
  if (text.startsWith("-")) {
    return msg("validation.token.leadingDash", "{{label}}不能以 - 开头", { label });
  }
  if (/\s/.test(text)) {
    return msg("validation.token.control", "{{label}}不能包含空白或控制字符", { label });
  }
  return "";
}

function validateHost(value, label = msg("fields.host", "主机")) {
  return validateToken(value, label);
}

function validateUser(value, label = msg("fields.username", "用户名")) {
  return validateToken(value, label);
}

function validateName(value) {
  const raw = String(value ?? "");
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return msg("validation.name.control", "名称不能包含控制字符");
  }
  const text = raw.trim();
  if (!text) return msg("validation.name.required", "名称必填");
  if (text.length > 100) {
    return msg("validation.name.tooLong", "名称不能超过 100 个字符");
  }
  return "";
}

const MAX_CONNECTION_TAGS = 12;
const MAX_CONNECTION_TAG_CHARS = 32;
const MAX_APPROVAL_EXTRA_PROMPT_CHARS = 4000;
const APPROVAL_APPROVERS = ["human", "auto"];
const APPROVAL_SCOPES = ["writes", "all"];
const CONNECTION_APPROVAL_SCOPES = ["inherit", "writes", "all"];
const LEGACY_APPROVAL_MODES = ["auto", "writes", "all"];
const OPERATION_LIMIT_OPTIONS = [100, 200, 500, 1000];
const AUDIT_LIMIT_OPTIONS = [200, 500, 1000, 2000];
const DEFAULT_OPERATION_LIMIT_PER_SESSION = 200;
const DEFAULT_AUDIT_LIMIT = 500;
const MAX_OPERATION_HISTORY_TOTAL = 5000;

function normalizeOptionNumber(value, options, fallback, defaultValue) {
  const num = Number(value);
  if (Number.isInteger(num) && options.includes(num)) return num;
  const fb = Number(fallback);
  if (Number.isInteger(fb) && options.includes(fb)) return fb;
  return defaultValue;
}

function normalizeOperationLimitPerSession(value, fallback = DEFAULT_OPERATION_LIMIT_PER_SESSION) {
  return normalizeOptionNumber(
    value,
    OPERATION_LIMIT_OPTIONS,
    fallback,
    DEFAULT_OPERATION_LIMIT_PER_SESSION
  );
}

function normalizeAuditLimit(value, fallback = DEFAULT_AUDIT_LIMIT) {
  return normalizeOptionNumber(value, AUDIT_LIMIT_OPTIONS, fallback, DEFAULT_AUDIT_LIMIT);
}

// The global operation cap follows the per-session setting so a session's own
// history is never squeezed out by an unrelated fixed global limit.
function totalOperationLimit(perSession) {
  const per = normalizeOperationLimitPerSession(perSession);
  return Math.min(MAX_OPERATION_HISTORY_TOTAL, Math.max(1000, per * 5));
}

function normalizeApprovalApprover(value, fallback = "human") {
  const fb = APPROVAL_APPROVERS.indexOf(fallback) >= 0 ? fallback : "human";
  return APPROVAL_APPROVERS.indexOf(value) >= 0 ? value : fb;
}

function normalizeApprovalScope(value, fallback = "writes") {
  const fb = APPROVAL_SCOPES.indexOf(fallback) >= 0 ? fallback : "writes";
  return APPROVAL_SCOPES.indexOf(value) >= 0 ? value : fb;
}

function normalizeApprovalMemoryMode(value, fallback = "host") {
  const fb = fallback === "session" ? "session" : "host";
  return value === "host" || value === "session" ? value : fb;
}

function normalizeConnectionApprovalScope(value, fallback = "inherit") {
  const fb = CONNECTION_APPROVAL_SCOPES.indexOf(fallback) >= 0 ? fallback : "inherit";
  return CONNECTION_APPROVAL_SCOPES.indexOf(value) >= 0 ? value : fb;
}

function normalizeApprovalModel(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const providerId = String(value.providerId ?? "").trim();
  const modelId = String(value.modelId ?? "").trim();
  if (!providerId || !modelId) return null;
  if (providerId.length > 256 || modelId.length > 256) return null;
  return { providerId, modelId };
}

function normalizeApprovalExtraPrompt(value) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, MAX_APPROVAL_EXTRA_PROMPT_CHARS);
}

const MAX_APPROVAL_SCOPE_CONNECTION_CHARS = 128;
const MAX_APPROVAL_SCOPE_TOOL_CHARS = 64;
const MAX_REMEMBERED_APPROVALS = 200;

function approvalScopeKey(connectionId, tool, write) {
  if (typeof connectionId !== "string" || typeof tool !== "string") return "";
  if (typeof write !== "boolean") return "";
  if (/[|\x00-\x1f\x7f]/.test(connectionId)) return "";
  if (/[|\x00-\x1f\x7f]/.test(tool)) return "";
  const connection = connectionId.trim();
  const toolName = tool.trim();
  if (!connection || connection.length > MAX_APPROVAL_SCOPE_CONNECTION_CHARS) return "";
  if (!toolName || toolName.length > MAX_APPROVAL_SCOPE_TOOL_CHARS) return "";
  return `${connection}|${toolName}|${write ? "write" : "read"}`;
}

function normalizeRememberedApprovals(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const key = approvalScopeKey(raw.connectionId, raw.tool, raw.write);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const createdAt =
      typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) && raw.createdAt > 0
        ? raw.createdAt
        : 0;
    out.push({
      key,
      connectionId: String(raw.connectionId ?? "").trim(),
      tool: String(raw.tool ?? "").trim(),
      write: raw.write,
      createdAt,
    });
    if (out.length >= MAX_REMEMBERED_APPROVALS) break;
  }
  return out;
}

function modelDisplayLabel(model) {
  if (!model || typeof model !== "object") return "";
  const provider = String(model.providerName || model.providerId || "").trim();
  const name = String(model.name || model.modelId || "").trim();
  if (provider && name) return provider + "/" + name;
  return provider || name;
}

function filterApprovalModels(models, query) {
  const list = Array.isArray(models) ? models : [];
  const q = String(query ?? "").trim().toLowerCase();
  const valid = list.filter(
    (m) => m && typeof m === "object" && m.providerId && m.modelId
  );
  if (!q) return valid;
  return valid.filter((m) =>
    [m.providerId, m.modelId, m.name, m.providerName, modelDisplayLabel(m)]
      .filter(Boolean)
      .join(" ")
      .toLowerCase()
      .includes(q)
  );
}

function stricterApprovalScope(a, b) {
  const left = normalizeApprovalScope(a, "writes");
  const right = normalizeApprovalScope(b, "writes");
  return left === "all" || right === "all" ? "all" : "writes";
}

function effectiveApprovalScope(globalScope, connectionScope) {
  const global = normalizeApprovalScope(globalScope, "writes");
  const connection = normalizeConnectionApprovalScope(connectionScope, "inherit");
  if (connection === "inherit") return global;
  return stricterApprovalScope(global, connection);
}

function approvalPolicy(globalApprover, globalScope, connectionScope, operationNeedsApproval) {
  const approver = normalizeApprovalApprover(globalApprover, "human");
  const scope = effectiveApprovalScope(globalScope, connectionScope);
  const needsApproval = scope === "all" || operationNeedsApproval === true;
  if (!needsApproval) return "none";
  return approver === "auto" ? "ai" : "human";
}

function legacyApprovalSettings(mode, autoScope) {
  const m = LEGACY_APPROVAL_MODES.indexOf(mode) >= 0 ? mode : "writes";
  if (m === "auto") {
    return {
      approvalApprover: "auto",
      approvalScope: String(autoScope) === "all" ? "all" : "writes",
    };
  }
  if (m === "all") return { approvalApprover: "human", approvalScope: "all" };
  return { approvalApprover: "human", approvalScope: "writes" };
}

function legacyConnectionScope(mode) {
  if (mode === "all") return "all";
  if (mode === "writes") return "writes";
  return "inherit";
}

function normalizeTags(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of value) {
    if (typeof raw !== "string") continue;
    const tag = raw.trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_CONNECTION_TAGS) break;
  }
  return out;
}

function validatePathValue(value, label) {
  const raw = String(value ?? "");
  if (!raw.trim()) return msg("validation.path.required", "{{label}}必填", { label });
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return msg("validation.path.control", "{{label}}不能包含控制字符", { label });
  }
  if (raw.length > 4096) {
    return msg("validation.path.tooLong", "{{label}}不能超过 4096 个字符", { label });
  }
  return "";
}

function validateLocalPath(value) {
  return validatePathValue(value, msg("fields.localPath", "本地路径"));
}

function validateRemotePath(value) {
  return validatePathValue(value, msg("fields.remotePath", "远端路径"));
}

function normalizeS3Endpoint(value) {
  return String(value ?? "")
    .trim()
    .replace(/\/+$/, "");
}

function validateS3Endpoint(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (/[\x00-\x1f\x7f\s]/.test(raw)) {
    return msg(
      "validation.endpoint.whitespace",
      "Endpoint 不能包含空白或控制字符"
    );
  }
  const scheme = raw.indexOf("://");
  if (scheme < 0) {
    return msg("validation.endpoint.url", "Endpoint 必须是 http:// 或 https:// URL");
  }
  const authority = raw.slice(scheme + 3).split(/[/?#]/)[0];
  if (authority.includes("@")) {
    return msg(
      "validation.endpoint.credentials",
      "Endpoint 不能包含用户名或密码"
    );
  }
  if (raw.includes("?") || raw.includes("#")) {
    return msg("validation.endpoint.query", "Endpoint 不能包含查询参数或片段");
  }
  let url;
  try {
    url = new URL(raw);
  } catch (e) {
    return msg("validation.endpoint.url", "Endpoint 必须是 http:// 或 https:// URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return msg("validation.endpoint.url", "Endpoint 必须是 http:// 或 https:// URL");
  }
  if (!url.hostname) return msg("validation.endpoint.host", "Endpoint 必须包含主机");
  if (url.username || url.password) {
    return msg(
      "validation.endpoint.credentials",
      "Endpoint 不能包含用户名或密码"
    );
  }
  if (url.search) {
    return msg("validation.endpoint.query", "Endpoint 不能包含查询参数或片段");
  }
  if (url.hash) {
    return msg("validation.endpoint.query", "Endpoint 不能包含查询参数或片段");
  }
  return "";
}

function resolvePort(value, fallback, label = msg("fields.port", "端口")) {
  const raw = value === undefined || value === null || value === "" ? fallback : value;
  const error = validatePort(raw, label);
  if (error) throw new Error(error);
  return String(Number(raw));
}

function sshConfigPath(path) {
  const normalized = String(path ?? "").replace(/\\/g, "/");
  if (/[\s"]/.test(normalized)) {
    return `"${normalized.replace(/"/g, '\\"')}"`;
  }
  return normalized;
}

function defaultPortFor(kind) {
  if (kind === "postgres") return 5432;
  if (kind === "redis") return 6379;
  if (kind === "mysql") return 3306;
  return 22;
}

function resolveSshPort(conn) {
  return resolvePort(conn.port, 22, msg("fields.port", "端口"));
}

function sshCommonArgs(conn, opts = {}) {
  const hostError = validateHost(conn.host, msg("fields.host", "主机"));
  if (hostError) throw new Error(hostError);
  const userError = validateUser(conn.username, msg("fields.username", "用户名"));
  if (userError) throw new Error(userError);
  const port = resolveSshPort(conn);
  const knownHostsPath = String(opts.knownHostsPath ?? "").trim();
  if (!knownHostsPath) throw new Error(msg("errors.knownHostsPathMissing", "缺少 known_hosts 路径"));

  const args = [
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `UserKnownHostsFile=${sshConfigPath(knownHostsPath)}`,
    "-o",
    "ConnectTimeout=10",
  ];

  if (conn.auth === "password") {
    args.push(
      "-o",
      "PubkeyAuthentication=no",
      "-o",
      "PreferredAuthentications=password,keyboard-interactive"
    );
  } else {
    const keyPath = String(opts.keyPath ?? "").trim();
    if (!keyPath) throw new Error(msg("errors.keyPathMissing", "缺少私钥文件路径"));
    args.push("-o", "IdentitiesOnly=yes", "-i", keyPath);
    if (!opts.hasPassphrase) args.push("-o", "BatchMode=yes");
  }

  args.push("-p", port, "-l", String(conn.username).trim());
  return args;
}

function buildSshExecArgs(conn, command, opts = {}) {
  const cmd = String(command ?? "");
  if (!cmd.trim()) throw new Error(msg("errors.commandEmpty", "命令不能为空"));
  const args = sshCommonArgs(conn, opts);
  args.push(String(conn.host).trim(), cmd);
  return args;
}

function scpCommonArgs(conn, opts = {}) {
  const hostError = validateHost(conn.host, msg("fields.host", "主机"));
  if (hostError) throw new Error(hostError);
  const userError = validateUser(conn.username, msg("fields.username", "用户名"));
  if (userError) throw new Error(userError);
  const port = resolvePort(conn.port, 22, msg("fields.port", "端口"));
  const knownHostsPath = String(opts.knownHostsPath ?? "").trim();
  if (!knownHostsPath) throw new Error(msg("errors.knownHostsPathMissing", "缺少 known_hosts 路径"));

  const args = [
    "-q",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `UserKnownHostsFile=${sshConfigPath(knownHostsPath)}`,
    "-o",
    "ConnectTimeout=10",
  ];

  if (conn.auth === "password") {
    args.push(
      "-o",
      "PubkeyAuthentication=no",
      "-o",
      "PreferredAuthentications=password,keyboard-interactive"
    );
  } else {
    const keyPath = String(opts.keyPath ?? "").trim();
    if (!keyPath) throw new Error(msg("errors.keyPathMissing", "缺少私钥文件路径"));
    args.push("-o", "IdentitiesOnly=yes", "-i", keyPath);
    if (!opts.hasPassphrase) args.push("-o", "BatchMode=yes");
  }

  args.push("-P", port);
  return args;
}

function scpSafeLocalArg(localPath) {
  return localPath.startsWith("-") ? "./" + localPath : localPath;
}

function scpRemoteTarget(conn, remotePath) {
  const host = String(conn.host ?? "").trim();
  const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const safeRemote = remotePath.startsWith("-") ? "./" + remotePath : remotePath;
  return `${String(conn.username ?? "").trim()}@${bracketed}:${safeRemote}`;
}

function buildScpUploadArgs(conn, localPath, remotePath, opts = {}) {
  const local = String(localPath ?? "");
  const remote = String(remotePath ?? "");
  const localError = validateLocalPath(local);
  if (localError) throw new Error(localError);
  const remoteError = validateRemotePath(remote);
  if (remoteError) throw new Error(remoteError);
  const args = scpCommonArgs(conn, opts);
  args.push(scpSafeLocalArg(local), scpRemoteTarget(conn, remote));
  return args;
}

function buildScpDownloadArgs(conn, remotePath, localPath, opts = {}) {
  const local = String(localPath ?? "");
  const remote = String(remotePath ?? "");
  const remoteError = validateRemotePath(remote);
  if (remoteError) throw new Error(remoteError);
  const localError = validateLocalPath(local);
  if (localError) throw new Error(localError);
  const args = scpCommonArgs(conn, opts);
  args.push(scpRemoteTarget(conn, remote), scpSafeLocalArg(local));
  return args;
}

function buildSshTunnelArgs(conn, tunnel, opts = {}) {
  const t = tunnel || {};
  const localPortError = validatePort(t.localPort, msg("fields.localPort", "本地端口"));
  if (localPortError) throw new Error(localPortError);
  const dbHostError = validateHost(t.dbHost, msg("fields.dbHost", "数据库主机"));
  if (dbHostError) throw new Error(dbHostError);
  const dbPortError = validatePort(t.dbPort, msg("fields.port", "端口"));
  if (dbPortError) throw new Error(dbPortError);

  const args = sshCommonArgs(conn, opts);
  const dbHost = String(t.dbHost).trim();
  const bracketed = dbHost.includes(":") && !dbHost.startsWith("[") ? `[${dbHost}]` : dbHost;
  args.push(
    "-N",
    "-L",
    `127.0.0.1:${Number(t.localPort)}:${bracketed}:${Number(t.dbPort)}`,
    "-o",
    "ExitOnForwardFailure=yes",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    String(conn.host).trim()
  );
  return args;
}

function sanitizeConnection(conn) {
  const c = conn || {};
  const kind =
    c.kind === "ssh" ||
    c.kind === "mysql" ||
    c.kind === "postgres" ||
    c.kind === "redis" ||
    c.kind === "s3"
      ? c.kind
      : String(c.kind ?? "");
  const isSsh = kind === "ssh";
  const isDb = kind === "mysql" || kind === "postgres" || kind === "redis";
  const isS3 = kind === "s3";
  const port = Number(c.port);
  const dbPort = Number(c.dbPort);
  const dbNameRaw = isDb ? String(c.dbName ?? "") : "";
  const s3RegionRaw = isS3 ? String(c.s3Region ?? "").trim() : "";
  return {
    id: String(c.id ?? ""),
    name: String(c.name ?? ""),
    kind,
    tags: normalizeTags(c.tags),
    approvalScope:
      c.approvalScope !== undefined
        ? normalizeConnectionApprovalScope(c.approvalScope, "inherit")
        : legacyConnectionScope(c.approvalMode),
    readOnly: c.readOnly === true,
    host: isSsh ? String(c.host ?? "") : "",
    port: isSsh ? (Number.isInteger(port) && port > 0 ? port : 22) : 0,
    username: isSsh ? String(c.username ?? "") : "",
    auth: isSsh ? (c.auth === "password" ? "password" : "key") : "",
    sshKeyChunks: isSsh ? Math.max(0, Math.floor(Number(c.sshKeyChunks) || 0)) : 0,
    sshTunnel: isDb ? String(c.sshTunnel ?? "") : "",
    dbHost: isDb ? String(c.dbHost ?? "") : "",
    dbPort: isDb ? (Number.isInteger(dbPort) && dbPort > 0 ? dbPort : defaultPortFor(kind)) : 0,
    dbName: isDb ? (kind === "redis" ? dbNameRaw.trim() || "0" : dbNameRaw) : "",
    dbUser: isDb ? String(c.dbUser ?? "") : "",
    s3Endpoint: isS3 ? normalizeS3Endpoint(c.s3Endpoint) : "",
    s3Region: isS3 ? s3RegionRaw || "us-east-1" : "",
    s3Bucket: isS3 ? String(c.s3Bucket ?? "").trim() : "",
    s3AccessKeyId: isS3 ? String(c.s3AccessKeyId ?? "").trim() : "",
    s3VirtualHostedStyle: isS3 ? c.s3VirtualHostedStyle === true : false,
  };
}

function normalizeConnectionName(value) {
  return String(value ?? "").trim().toLowerCase();
}

function findDuplicateConnectionName(connections, candidate, excludeId) {
  const list = Array.isArray(connections) ? connections : [];
  const kind = candidate && candidate.kind;
  const name = normalizeConnectionName(candidate && candidate.name);
  if (!kind || !name) return null;
  const exclude = excludeId === undefined || excludeId === null ? "" : String(excludeId);
  for (const c of list) {
    if (!c || typeof c !== "object") continue;
    if (exclude && String(c.id ?? "") === exclude) continue;
    if (c.kind !== kind) continue;
    if (normalizeConnectionName(c.name) === name) return c;
  }
  return null;
}

function connectionTarget(conn) {
  const c = conn || {};
  if (c.kind === "ssh") {
    const port = Number(c.port) > 0 ? Number(c.port) : 22;
    return `${String(c.username ?? "")}@${String(c.host ?? "")}:${port}`;
  }
  if (c.kind === "s3") {
    const bucket = String(c.s3Bucket ?? "").trim();
    const endpoint = normalizeS3Endpoint(c.s3Endpoint);
    const region = String(c.s3Region ?? "").trim() || "us-east-1";
    return `${bucket} @ ${endpoint || region}`;
  }
  const port = Number(c.dbPort) > 0 ? Number(c.dbPort) : defaultPortFor(c.kind);
  const user = String(c.dbUser ?? "");
  const host = String(c.dbHost ?? "");
  const dbName = String(c.dbName ?? "") || (c.kind === "redis" ? "0" : "");
  if (c.kind === "redis" && !user) return `${host}:${port}/${dbName}`;
  return `${user}@${host}:${port}/${dbName}`;
}

function validateConnectionInput(input, existing = null, options = {}) {
  const form = input || {};
  const requireSecrets = !(options && options.requireSecrets === false);
  const errors = [];
  const nameError = validateName(form.name);
  if (nameError) errors.push(nameError);

  const kind = form.kind;
  if (
    kind !== "ssh" &&
    kind !== "mysql" &&
    kind !== "postgres" &&
    kind !== "redis" &&
    kind !== "s3"
  ) {
    errors.push(
      msg(
        "validation.kind.invalid",
        "连接类型必须是 ssh、mysql、postgres、redis 或 s3"
      )
    );
    return { ok: false, errors };
  }

  if (
    form.approvalScope !== undefined &&
    CONNECTION_APPROVAL_SCOPES.indexOf(form.approvalScope) < 0
  ) {
    errors.push(msg("validation.approvalScope.invalid", "审批范围无效"));
  }

  if (form.tags !== undefined) {
    if (!Array.isArray(form.tags)) {
      errors.push(msg("validation.tags.invalid", "标签格式无效"));
    } else {
      if (form.tags.length > MAX_CONNECTION_TAGS) {
        errors.push(
          msg(
            "validation.tags.tooMany",
            "标签不能超过 {{max}} 个",
            { max: MAX_CONNECTION_TAGS }
          )
        );
      }
      const seenTags = new Set();
      for (const raw of form.tags) {
        if (typeof raw !== "string") {
          errors.push(msg("validation.tags.invalid", "标签格式无效"));
          continue;
        }
        const tag = raw.trim();
        if (!tag) {
          errors.push(msg("validation.tags.invalid", "标签格式无效"));
          continue;
        }
        if (tag.length > MAX_CONNECTION_TAG_CHARS) {
          errors.push(
            msg(
              "validation.tags.tooLong",
              "单个标签不能超过 {{max}} 个字符",
              { max: MAX_CONNECTION_TAG_CHARS }
            )
          );
          continue;
        }
        if (/[\x00-\x1f\x7f]/.test(tag)) {
          errors.push(msg("validation.tags.control", "标签不能包含控制字符"));
          continue;
        }
        const key = tag.toLowerCase();
        if (seenTags.has(key)) {
          errors.push(msg("validation.tags.duplicate", "标签不能重复"));
          continue;
        }
        seenTags.add(key);
      }
    }
  }

  const prev = existing || null;

  if (kind === "ssh") {
    const hostError = validateHost(form.host, msg("fields.host", "主机"));
    if (hostError) errors.push(hostError);
    const userError = validateUser(form.username, msg("fields.username", "用户名"));
    if (userError) errors.push(userError);
    const port = form.port === undefined || form.port === null || form.port === "" ? 22 : form.port;
    const portError = validatePort(port, msg("fields.port", "端口"));
    if (portError) errors.push(portError);

    const auth = form.auth === "password" ? "password" : "key";
    if (form.auth !== undefined && form.auth !== "key" && form.auth !== "password") {
      errors.push(
        msg("validation.auth.invalid", "认证方式必须是私钥或密码")
      );
    }

    if (auth === "key") {
      const providedKey = String(form.sshKey ?? "").trim();
      const hasStoredKey =
        !!prev && prev.kind === "ssh" && prev.auth === "key" && Number(prev.sshKeyChunks) > 0;
      if (!providedKey) {
        if (requireSecrets && !hasStoredKey) {
          errors.push(msg("validation.key.required", "私钥内容必填"));
        }
      } else if (!/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(providedKey)) {
        errors.push(
          msg("validation.key.invalid", "私钥格式无效：需要 PEM 私钥内容")
        );
      }
    } else {
      const hasStoredPassword = !!prev && prev.kind === "ssh" && prev.auth === "password";
      if (requireSecrets && !hasStoredPassword && !String(form.sshPassword ?? "")) {
        errors.push(msg("validation.sshPassword.required", "SSH 密码必填"));
      }
    }
  } else if (kind === "s3") {
    const endpointError = validateS3Endpoint(form.s3Endpoint);
    if (endpointError) errors.push(endpointError);

    const regionRaw = String(form.s3Region ?? "").trim();
    const regionError = validateToken(
      regionRaw || "us-east-1",
      msg("fields.region", "区域")
    );
    if (regionError) errors.push(regionError);

    const bucketError = validateToken(form.s3Bucket, msg("fields.bucket", "存储桶"));
    if (bucketError) errors.push(bucketError);
    const accessKeyError = validateToken(
      form.s3AccessKeyId,
      msg("fields.accessKeyId", "访问密钥 ID")
    );
    if (accessKeyError) errors.push(accessKeyError);

    const secret = String(form.s3SecretAccessKey ?? "");
    const hasStoredSecret = !!prev && prev.kind === "s3";
    if (requireSecrets && !hasStoredSecret && !secret.trim()) {
      errors.push(msg("validation.secret.required", "Secret Access Key 必填"));
    }

    if (
      form.s3VirtualHostedStyle !== undefined &&
      typeof form.s3VirtualHostedStyle !== "boolean"
    ) {
      errors.push(
        msg("validation.vhs.boolean", "Virtual Hosted Style 必须是布尔值")
      );
    }
  } else {
    const hostError = validateHost(form.dbHost, msg("fields.dbHost", "数据库主机"));
    if (hostError) errors.push(hostError);
    const port =
      form.dbPort === undefined || form.dbPort === null || form.dbPort === ""
        ? defaultPortFor(kind)
        : form.dbPort;
    const portError = validatePort(port, msg("fields.port", "端口"));
    if (portError) errors.push(portError);

    if (kind === "redis") {
      const dbRaw = String(form.dbName ?? "").trim();
      if (dbRaw) {
        const dbNumber = Number(dbRaw);
        if (!/^\d+$/.test(dbRaw) || !Number.isInteger(dbNumber) || dbNumber < 0 || dbNumber > 65535) {
          errors.push(
            msg(
              "validation.dbIndex.integer",
              "数据库编号必须是 0..65535 的整数"
            )
          );
        }
      }
      const dbUserRaw = String(form.dbUser ?? "").trim();
      if (dbUserRaw) {
        const dbUserError = validateUser(form.dbUser, msg("fields.username", "用户名"));
        if (dbUserError) errors.push(dbUserError);
      }
    } else {
      const dbNameError = validateUser(form.dbName, msg("fields.dbName", "数据库名"));
      if (dbNameError) errors.push(dbNameError);
      const dbUserError = validateUser(form.dbUser, msg("fields.dbUser", "数据库用户"));
      if (dbUserError) errors.push(dbUserError);

      const hasStoredPassword = !!prev && prev.kind === kind;
      if (requireSecrets && !hasStoredPassword && !String(form.dbPassword ?? "")) {
        errors.push(
          msg("validation.dbPassword.required", "数据库密码必填")
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function pad2(value) {
  return String(value).padStart(2, "0");
}

function defaultSqlExportFileName(nowMs = Date.now(), randomHex = "0000") {
  const date = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const d = Number.isNaN(date.getTime()) ? new Date() : date;
  const hex = String(randomHex ?? "")
    .replace(/[^0-9a-fA-F]/g, "")
    .slice(0, 4)
    .toLowerCase()
    .padEnd(4, "0");
  return (
    "db-export-" +
    d.getUTCFullYear() +
    pad2(d.getUTCMonth() + 1) +
    pad2(d.getUTCDate()) +
    "-" +
    pad2(d.getUTCHours()) +
    pad2(d.getUTCMinutes()) +
    pad2(d.getUTCSeconds()) +
    "-" +
    (hex || "0000") +
    ".sql"
  );
}

module.exports = {
  programFor,
  validateHost,
  validateUser,
  validatePort,
  validateName,
  normalizeTags,
  MAX_CONNECTION_TAGS,
  MAX_CONNECTION_TAG_CHARS,
  normalizeApprovalApprover,
  normalizeApprovalScope,
  normalizeConnectionApprovalScope,
  normalizeApprovalModel,
  normalizeApprovalExtraPrompt,
  normalizeApprovalMemoryMode,
  approvalScopeKey,
  normalizeRememberedApprovals,
  OPERATION_LIMIT_OPTIONS,
  AUDIT_LIMIT_OPTIONS,
  DEFAULT_OPERATION_LIMIT_PER_SESSION,
  DEFAULT_AUDIT_LIMIT,
  MAX_OPERATION_HISTORY_TOTAL,
  normalizeOperationLimitPerSession,
  normalizeAuditLimit,
  totalOperationLimit,
  modelDisplayLabel,
  filterApprovalModels,
  stricterApprovalScope,
  effectiveApprovalScope,
  approvalPolicy,
  legacyApprovalSettings,
  legacyConnectionScope,
  validateLocalPath,
  validateRemotePath,
  normalizeS3Endpoint,
  validateS3Endpoint,
  sshConfigPath,
  buildSshExecArgs,
  buildScpUploadArgs,
  buildScpDownloadArgs,
  buildSshTunnelArgs,
  sanitizeConnection,
  findDuplicateConnectionName,
  connectionTarget,
  validateConnectionInput,
  defaultSqlExportFileName,
};
