// Pure builders/validators for client command lines and connection metadata.

function programFor(base, platform) {
  return platform === "windows" ? `${base}.exe` : base;
}

function validatePort(value, label = "端口") {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return `${label}必须是 1..65535 的整数`;
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return `${label}必须是 1..65535 的整数`;
  }
  return "";
}

function validateToken(value, label) {
  const raw = String(value ?? "");
  if (/[\x00-\x1f\x7f]/.test(raw)) return `${label}不能包含空白或控制字符`;
  const text = raw.trim();
  if (!text) return `${label}必填`;
  if (text.startsWith("-")) return `${label}不能以 - 开头`;
  if (/\s/.test(text)) return `${label}不能包含空白或控制字符`;
  return "";
}

function validateHost(value, label = "主机") {
  return validateToken(value, label);
}

function validateUser(value, label = "用户名") {
  return validateToken(value, label);
}

function validateName(value) {
  const raw = String(value ?? "");
  if (/[\x00-\x1f\x7f]/.test(raw)) return "名称不能包含控制字符";
  const text = raw.trim();
  if (!text) return "名称必填";
  if (text.length > 100) return "名称不能超过 100 个字符";
  return "";
}

function resolvePort(value, fallback, label = "端口") {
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
  if (kind === "mysql") return 3306;
  return 22;
}

function resolveSshPort(conn) {
  return resolvePort(conn.port, 22, "端口");
}

function sshCommonArgs(conn, opts = {}) {
  const hostError = validateHost(conn.host, "主机");
  if (hostError) throw new Error(hostError);
  const userError = validateUser(conn.username, "用户名");
  if (userError) throw new Error(userError);
  const port = resolveSshPort(conn);
  const knownHostsPath = String(opts.knownHostsPath ?? "").trim();
  if (!knownHostsPath) throw new Error("缺少 known_hosts 路径");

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
    if (!keyPath) throw new Error("缺少私钥文件路径");
    args.push("-o", "IdentitiesOnly=yes", "-i", keyPath);
    if (!opts.hasPassphrase) args.push("-o", "BatchMode=yes");
  }

  args.push("-p", port, "-l", String(conn.username).trim());
  return args;
}

function buildSshExecArgs(conn, command, opts = {}) {
  const cmd = String(command ?? "");
  if (!cmd.trim()) throw new Error("命令不能为空");
  const args = sshCommonArgs(conn, opts);
  args.push(String(conn.host).trim(), cmd);
  return args;
}

function buildSshTunnelArgs(conn, tunnel, opts = {}) {
  const t = tunnel || {};
  const localPortError = validatePort(t.localPort, "本地端口");
  if (localPortError) throw new Error(localPortError);
  const dbHostError = validateHost(t.dbHost, "数据库主机");
  if (dbHostError) throw new Error(dbHostError);
  const dbPortError = validatePort(t.dbPort, "端口");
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

function buildMysqlArgs(conn, sql) {
  const hostError = validateHost(conn.dbHost, "数据库主机");
  if (hostError) throw new Error(hostError);
  const port = resolvePort(conn.dbPort, 3306, "端口");
  const userError = validateUser(conn.dbUser, "数据库用户");
  if (userError) throw new Error(userError);
  const dbError = validateUser(conn.dbName, "数据库名");
  if (dbError) throw new Error(dbError);
  const text = String(sql ?? "");
  if (!text.trim()) throw new Error("SQL 不能为空");
  return [
    "--batch",
    "--default-character-set=utf8mb4",
    "--connect-timeout=10",
    "-h",
    String(conn.dbHost).trim(),
    "-P",
    port,
    "-u",
    String(conn.dbUser).trim(),
    "-D",
    String(conn.dbName).trim(),
    "-e",
    text,
  ];
}

function buildMysqlEnv(password) {
  return { MYSQL_PWD: String(password ?? "") };
}

function buildPsqlArgs(conn, sql) {
  const hostError = validateHost(conn.dbHost, "数据库主机");
  if (hostError) throw new Error(hostError);
  const port = resolvePort(conn.dbPort, 5432, "端口");
  const userError = validateUser(conn.dbUser, "数据库用户");
  if (userError) throw new Error(userError);
  const dbError = validateUser(conn.dbName, "数据库名");
  if (dbError) throw new Error(dbError);
  const text = String(sql ?? "");
  if (!text.trim()) throw new Error("SQL 不能为空");
  return [
    "-X",
    "-q",
    "--csv",
    "-v",
    "ON_ERROR_STOP=1",
    "-h",
    String(conn.dbHost).trim(),
    "-p",
    port,
    "-U",
    String(conn.dbUser).trim(),
    "-d",
    String(conn.dbName).trim(),
    "-c",
    text,
  ];
}

function buildPsqlEnv(password) {
  return {
    PGPASSWORD: String(password ?? ""),
    PGCONNECT_TIMEOUT: "10",
    PGCLIENTENCODING: "UTF8",
  };
}

function sanitizeConnection(conn) {
  const c = conn || {};
  const kind = c.kind === "ssh" || c.kind === "mysql" || c.kind === "postgres" ? c.kind : String(c.kind ?? "");
  const isSsh = kind === "ssh";
  const isDb = kind === "mysql" || kind === "postgres";
  const port = Number(c.port);
  const dbPort = Number(c.dbPort);
  return {
    id: String(c.id ?? ""),
    name: String(c.name ?? ""),
    kind,
    readOnly: c.readOnly === true,
    host: isSsh ? String(c.host ?? "") : "",
    port: isSsh ? (Number.isInteger(port) && port > 0 ? port : 22) : 0,
    username: isSsh ? String(c.username ?? "") : "",
    auth: isSsh ? (c.auth === "password" ? "password" : "key") : "",
    sshKeyChunks: isSsh ? Math.max(0, Math.floor(Number(c.sshKeyChunks) || 0)) : 0,
    driver: c.driver === "builtin" || c.driver === "cli" ? c.driver : "auto",
    sshTunnel: isDb ? String(c.sshTunnel ?? "") : "",
    dbHost: isDb ? String(c.dbHost ?? "") : "",
    dbPort: isDb ? (Number.isInteger(dbPort) && dbPort > 0 ? dbPort : defaultPortFor(kind)) : 0,
    dbName: isDb ? String(c.dbName ?? "") : "",
    dbUser: isDb ? String(c.dbUser ?? "") : "",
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
  const port = Number(c.dbPort) > 0 ? Number(c.dbPort) : defaultPortFor(c.kind);
  return `${String(c.dbUser ?? "")}@${String(c.dbHost ?? "")}:${port}/${String(c.dbName ?? "")}`;
}

function validateConnectionInput(input, existing = null) {
  const form = input || {};
  const errors = [];
  const nameError = validateName(form.name);
  if (nameError) errors.push(nameError);

  const kind = form.kind;
  if (kind !== "ssh" && kind !== "mysql" && kind !== "postgres") {
    errors.push("连接类型必须是 ssh、mysql 或 postgres");
    return { ok: false, errors };
  }

  const prev = existing || null;

  if (kind === "ssh") {
    const hostError = validateHost(form.host, "主机");
    if (hostError) errors.push(hostError);
    const userError = validateUser(form.username, "用户名");
    if (userError) errors.push(userError);
    const port = form.port === undefined || form.port === null || form.port === "" ? 22 : form.port;
    const portError = validatePort(port, "端口");
    if (portError) errors.push(portError);

    const auth = form.auth === "password" ? "password" : "key";
    if (form.auth !== undefined && form.auth !== "key" && form.auth !== "password") {
      errors.push("认证方式必须是私钥或密码");
    }

    if (auth === "key") {
      const providedKey = String(form.sshKey ?? "").trim();
      const hasStoredKey =
        !!prev && prev.kind === "ssh" && prev.auth === "key" && Number(prev.sshKeyChunks) > 0;
      if (!providedKey && !hasStoredKey) {
        errors.push("私钥内容必填");
      } else if (providedKey && !/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(providedKey)) {
        errors.push("私钥格式无效：需要 PEM 私钥内容");
      }
    } else {
      const hasStoredPassword = !!prev && prev.kind === "ssh" && prev.auth === "password";
      if (!hasStoredPassword && !String(form.sshPassword ?? "")) {
        errors.push("SSH 密码必填");
      }
    }
  } else {
    if (
      form.driver !== undefined &&
      form.driver !== "auto" &&
      form.driver !== "builtin" &&
      form.driver !== "cli"
    ) {
      errors.push("数据库执行引擎必须是 auto、builtin 或 cli");
    }
    const hostError = validateHost(form.dbHost, "数据库主机");
    if (hostError) errors.push(hostError);
    const port =
      form.dbPort === undefined || form.dbPort === null || form.dbPort === ""
        ? defaultPortFor(kind)
        : form.dbPort;
    const portError = validatePort(port, "端口");
    if (portError) errors.push(portError);
    const dbNameError = validateUser(form.dbName, "数据库名");
    if (dbNameError) errors.push(dbNameError);
    const dbUserError = validateUser(form.dbUser, "数据库用户");
    if (dbUserError) errors.push(dbUserError);

    const hasStoredPassword = !!prev && prev.kind === kind;
    if (!hasStoredPassword && !String(form.dbPassword ?? "")) {
      errors.push("数据库密码必填");
    }
  }

  return { ok: errors.length === 0, errors };
}

module.exports = {
  programFor,
  validateHost,
  validateUser,
  validatePort,
  validateName,
  sshConfigPath,
  buildSshExecArgs,
  buildSshTunnelArgs,
  buildMysqlArgs,
  buildPsqlArgs,
  buildMysqlEnv,
  buildPsqlEnv,
  sanitizeConnection,
  findDuplicateConnectionName,
  connectionTarget,
  validateConnectionInput,
};
