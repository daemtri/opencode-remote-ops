// Server-side built-in Redis driver backed by Bun.RedisClient. Runs in the
// OpenCode server process (Bun). Bun-specific API use is isolated here so the
// module can be imported and tested under Node with an injected clientFactory.

const MAX_RESULT_CHARS = 256 * 1024;
const MAX_BINARY_BYTES = 64;

function errorMessage(error) {
  if (error && typeof error.message === "string" && error.message) return error.message;
  if (error && typeof error === "object" && error.code !== undefined) return String(error.code);
  return String(error === undefined || error === null ? "Redis 命令执行失败" : error);
}

function redactRedisError(message, password) {
  let text = message && typeof message.message === "string" ? message.message : String(message ?? "");
  const secret = password === undefined || password === null ? "" : String(password);
  if (secret) {
    const candidates = new Set([secret]);
    try {
      candidates.add(encodeURIComponent(secret));
    } catch {
      // ignore encoding edge cases
    }
    for (const candidate of candidates) {
      if (candidate) text = text.split(candidate).join("[REDACTED]");
    }
  }
  text = text.replace(/(\/\/)[^/\s@]*@/g, "$1[REDACTED]@");
  text = text.replace(/(\bpassword\s*=\s*)[^\s,;]+/gi, "$1[REDACTED]");
  return text;
}

function buildRedisUrl(input) {
  const c = input && typeof input === "object" ? input : {};
  const hostRaw = String(c.host ?? "").trim();
  if (!hostRaw) throw new Error("Redis 主机不能为空");
  const port = Number(c.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Redis 端口无效");
  const databaseRaw = c.database === undefined || c.database === null ? "" : String(c.database).trim();
  const databaseText = databaseRaw || "0";
  if (!/^\d+$/.test(databaseText)) throw new Error("Redis 数据库编号必须是 0..65535 的整数");
  const database = Number(databaseText);
  if (!Number.isInteger(database) || database < 0 || database > 65535) {
    throw new Error("Redis 数据库编号必须是 0..65535 的整数");
  }
  const username = String(c.username ?? "").trim();
  const password = String(c.password ?? "");
  const host = hostRaw.includes(":") && !hostRaw.startsWith("[") ? `[${hostRaw}]` : hostRaw;
  let auth = "";
  if (username || password) {
    auth = username ? encodeURIComponent(username) : "";
    if (password) auth += ":" + encodeURIComponent(password);
    auth += "@";
  }
  return `redis://${auth}${host}:${port}/${database}`;
}

function buildRedisClientOptions(timeoutSec) {
  const seconds = Number(timeoutSec);
  const safeSeconds = Number.isFinite(seconds) && seconds > 0 ? seconds : 1;
  return {
    connectionTimeout: Math.max(1, Math.floor(safeSeconds * 1000)),
    autoReconnect: false,
    enableOfflineQueue: false,
    enableAutoPipelining: false,
  };
}

function binaryHex(value) {
  const bytes = value.length > MAX_BINARY_BYTES ? value.slice(0, MAX_BINARY_BYTES) : value;
  let hex = "0x";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return value.length > MAX_BINARY_BYTES ? hex + "…" : hex;
}

function normalizeBytes(value) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value);
  } catch {
    return binaryHex(value);
  }
}

function setOwn(out, key, value) {
  Object.defineProperty(out, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function normalizeRedisValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return String(value);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (value instanceof Uint8Array) return normalizeBytes(value);
  if (value instanceof ArrayBuffer) return normalizeBytes(new Uint8Array(value));
  if (typeof value !== "object") return String(value);
  if (depth >= 20) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => normalizeRedisValue(item, depth + 1, seen));
    }
    if (value instanceof Set) {
      return Array.from(value, (item) => normalizeRedisValue(item, depth + 1, seen));
    }
    const out = {};
    if (value instanceof Map) {
      for (const [k, v] of value.entries()) {
        setOwn(out, String(k), normalizeRedisValue(v, depth + 1, seen));
      }
      return out;
    }
    for (const key of Object.keys(value)) {
      setOwn(out, key, normalizeRedisValue(value[key], depth + 1, seen));
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function defaultClientFactory(url, timeoutSec) {
  const bun = globalThis.Bun;
  if (!bun || typeof bun.RedisClient !== "function") {
    throw new Error("内置 Redis 驱动不可用：当前运行时不支持 Bun.RedisClient");
  }
  return new bun.RedisClient(url, buildRedisClientOptions(timeoutSec));
}

function emptyResult(overrides) {
  return {
    resultText: "",
    error: "",
    cancelled: false,
    timedOut: false,
    ...(overrides || {}),
  };
}

function formatResultText(value) {
  if (value === null) return { text: "(nil)", truncated: false };
  let text;
  try {
    text = JSON.stringify(value, null, 2);
  } catch {
    text = String(value);
  }
  if (typeof text !== "string") text = String(value);
  if (text.length > MAX_RESULT_CHARS) {
    return { text: text.slice(0, MAX_RESULT_CHARS) + "…", truncated: true };
  }
  return { text, truncated: false };
}

function createRedisDriver(options = {}) {
  const clientFactory = typeof options.clientFactory === "function" ? options.clientFactory : defaultClientFactory;
  const active = new Map();

  function validateInput(input) {
    const req = input && typeof input === "object" ? input : {};
    const requestId = String(req.requestId ?? "").trim();
    if (!requestId) return { error: "参数无效：requestId 不能为空" };
    if (!Array.isArray(req.args) || !req.args.length) {
      return { error: "参数无效：args 不能为空" };
    }
    if (!req.args.every((item) => typeof item === "string")) {
      return { error: "参数无效：args 每一项都必须是字符串" };
    }
    const command = req.args[0].trim();
    if (!command) return { error: "参数无效：命令名不能为空" };
    if (/[\x00-\x20\x7f]/.test(command)) {
      return { error: "参数无效：命令名不能包含空白或控制字符" };
    }
    const timeoutSec = Number(req.timeoutSec);
    if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
      return { error: "参数无效：timeoutSec 必须是 1..3600 的整数" };
    }
    let url;
    try {
      url = buildRedisUrl(req);
    } catch (e) {
      return { error: "参数无效：" + errorMessage(e) };
    }
    const password = String(req.password ?? "");
    return {
      requestId,
      command,
      commandArgs: req.args.slice(1),
      timeoutSec,
      password,
      url,
    };
  }

  async function runCommand(input) {
    const checked = validateInput(input);
    if (checked.error) return emptyResult({ error: checked.error });
    const { requestId, command, commandArgs, timeoutSec, password, url } = checked;
    if (active.has(requestId)) return emptyResult({ error: "requestId 正在执行中" });

    let client = null;
    let timer = null;
    let settled = false;
    let cancelled = false;
    let timedOut = false;
    let resolveDone = null;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });

    function closeClientQuietly() {
      if (!client || typeof client.close !== "function") return;
      try {
        const result = client.close();
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch {
        // Best-effort cleanup; the outcome is already known.
      }
    }

    function cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (active.get(requestId) === entry) active.delete(requestId);
    }

    function finish(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolveDone(result);
    }

    function abort(asTimedOut) {
      if (settled) return false;
      if (asTimedOut) timedOut = true;
      else cancelled = true;
      closeClientQuietly();
      finish(emptyResult({ cancelled, timedOut }));
      return true;
    }

    const entry = {
      requestId,
      cancel() {
        if (settled) return false;
        return abort(false);
      },
    };
    active.set(requestId, entry);

    let sendPromise;
    try {
      client = clientFactory(url, timeoutSec);
      if (!client || typeof client.send !== "function") {
        throw new Error("Redis 驱动客户端无效");
      }
      const invoke = () => {
        if (settled) return undefined;
        if (
          command === "GET" &&
          commandArgs.length === 1 &&
          typeof client.getBuffer === "function"
        ) {
          return client.getBuffer(commandArgs[0]);
        }
        return client.send(command, commandArgs, { buffer: true });
      };
      sendPromise =
        typeof client.connect === "function"
          ? Promise.resolve(client.connect()).then(invoke)
          : invoke();
    } catch (e) {
      closeClientQuietly();
      cleanup();
      return emptyResult({ error: redactRedisError(errorMessage(e), password) });
    }

    const timeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(Number(options.timeoutMs))
        ? Math.max(1, Number(options.timeoutMs))
        : timeoutSec * 1000;
    timer = setTimeout(() => {
      abort(true);
    }, timeoutMs);

    Promise.resolve(sendPromise).then(
      (value) => {
        if (settled) return;
        closeClientQuietly();
        const formatted = formatResultText(normalizeRedisValue(value));
        const output = emptyResult({ resultText: formatted.text, error: "" });
        if (formatted.truncated) output.truncated = true;
        finish(output);
      },
      (error) => {
        if (settled) return;
        closeClientQuietly();
        finish(emptyResult({ error: redactRedisError(errorMessage(error), password) }));
      }
    );

    return done;
  }

  function cancelCommand(requestId) {
    const entry = active.get(String(requestId));
    if (!entry) return false;
    return entry.cancel();
  }

  function cancelAll() {
    let count = 0;
    for (const entry of Array.from(active.values())) {
      if (entry.cancel()) count += 1;
    }
    return count;
  }

  return { runCommand, cancelCommand, cancelAll };
}

export {
  buildRedisUrl,
  buildRedisClientOptions,
  normalizeRedisValue,
  redactRedisError,
  createRedisDriver,
};
