// Server-side plugin logic: registers the four remote tools and the RPC bridge
// the desktop GUI half polls. Kept free of "@opencode/plugin" imports so it can
// be unit-tested with a mock context.

import { classifyCommand, classifySql, classifyRedisCommand } from "./lib/classify.js";
import { createDbDriver, redactError } from "./lib/db-driver.js";
import { createJobStore, UNCONNECTED_GRACE_MS } from "./lib/jobs.js";
import { formatDbResult, formatExecResult, formatRedisResult } from "./lib/parse.js";
import { createRedisDriver, redactRedisError } from "./lib/redis-driver.js";

const DEFAULT_SSH_TIMEOUT_SEC = 60;
const MAX_SSH_TIMEOUT_SEC = 3600;
const DEFAULT_DB_TIMEOUT_SEC = 60;
const TOOL_TIMEOUT_MARGIN_MS = 30000;
const DEFAULT_DB_MAX_ROWS = 200;
const MAX_OUTPUT_CHARS = 65536;
const MAX_DB_REQUEST_ID_CHARS = 128;
const MAX_DB_HOST_CHARS = 255;
const MAX_DB_IDENT_CHARS = 128;
const MAX_DB_SQL_CHARS = 512 * 1024;
const MAX_REDIS_ARGS = 256;
const MAX_REDIS_ARGS_CHARS = 64 * 1024;

export const rpcDefinition = {
  id: "remoteops",
  methods: {
    poll: {
      input: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          running: { type: "array", items: { type: "string" } },
          connected: { type: "array", items: { type: "string" } },
        },
        required: ["clientId", "running", "connected"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          requests: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                action: { type: "string" },
                connectionId: { type: "string" },
                payload: { type: "object", additionalProperties: true },
                needsConfirm: { type: "boolean" },
                meta: { type: "object", additionalProperties: true },
              },
              required: ["id", "action", "connectionId", "payload", "needsConfirm"],
              additionalProperties: true,
            },
          },
          cancelled: { type: "array", items: { type: "string" } },
        },
        required: ["requests", "cancelled"],
        additionalProperties: false,
      },
    },
    finish: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          result: { type: "object", additionalProperties: true },
        },
        required: ["id", "result"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    driverStatus: {
      input: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          builtin: { type: "boolean" },
          mysql: { type: "boolean" },
          postgres: { type: "boolean" },
          redis: { type: "boolean" },
          runtime: { type: "string" },
          version: { type: "string" },
        },
        required: ["builtin", "mysql", "postgres", "redis", "runtime", "version"],
        additionalProperties: false,
      },
    },
    dbRun: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          kind: { type: "string" },
          host: { type: "string" },
          port: { type: "integer" },
          username: { type: "string" },
          password: { type: "string" },
          database: { type: "string" },
          sql: { type: "string" },
          timeoutSec: { type: "integer" },
          maxRows: { type: "integer" },
        },
        required: [
          "requestId",
          "kind",
          "host",
          "port",
          "username",
          "password",
          "database",
          "sql",
          "timeoutSec",
        ],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          columns: { type: "array", items: { type: "string" } },
          rows: { type: "array", items: { type: "array" } },
          affectedRows: { type: "integer" },
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
          truncated: { type: "boolean" },
        },
        required: ["columns", "rows", "affectedRows", "error", "cancelled", "timedOut"],
        additionalProperties: false,
      },
    },
    dbCancel: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
        },
        required: ["requestId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    redisRun: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          host: { type: "string" },
          port: { type: "integer" },
          username: { type: "string" },
          password: { type: "string" },
          database: { type: "string" },
          args: { type: "array", items: { type: "string" } },
          timeoutSec: { type: "integer" },
        },
        required: [
          "requestId",
          "host",
          "port",
          "username",
          "password",
          "database",
          "args",
          "timeoutSec",
        ],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          resultText: { type: "string" },
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
          truncated: { type: "boolean" },
        },
        required: ["resultText", "error", "cancelled", "timedOut"],
        additionalProperties: false,
      },
    },
    redisCancel: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
        },
        required: ["requestId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
        required: ["reason"],
        additionalProperties: true,
      },
    },
  },
};

function invalidDbResult(detail) {
  return {
    columns: [],
    rows: [],
    affectedRows: 0,
    error: "参数无效：" + detail,
    cancelled: false,
    timedOut: false,
  };
}

function invalidRedisResult(detail) {
  return {
    resultText: "",
    error: "参数无效：" + detail,
    cancelled: false,
    timedOut: false,
  };
}

function validateRedisRunInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
  if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) {
    return { ok: false, error: "requestId 不能为空且不能超过 128 个字符" };
  }
  const host = typeof data.host === "string" ? data.host.trim() : "";
  if (!host || host.length > MAX_DB_HOST_CHARS) {
    return { ok: false, error: "host 不能为空且不能超过 255 个字符" };
  }
  const port = data.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: "port 必须是 1..65535 的整数" };
  }
  const username = typeof data.username === "string" ? data.username.trim() : "";
  if (username.length > MAX_DB_IDENT_CHARS) {
    return { ok: false, error: "username 不能超过 128 个字符" };
  }
  if (/[\x00-\x1f\x7f]/.test(username)) {
    return { ok: false, error: "username 不能包含控制字符" };
  }
  if (typeof data.password !== "string") {
    return { ok: false, error: "password 必须是字符串" };
  }
  const databaseRaw = typeof data.database === "string" ? data.database.trim() : "";
  const database = databaseRaw || "0";
  if (!/^\d+$/.test(database) || Number(database) < 0 || Number(database) > 65535) {
    return { ok: false, error: "database 必须是 0..65535 的十进制整数字符串" };
  }
  if (!Array.isArray(data.args) || data.args.length < 1 || data.args.length > MAX_REDIS_ARGS) {
    return { ok: false, error: `args 必须包含 1..${MAX_REDIS_ARGS} 项` };
  }
  if (!data.args.every((item) => typeof item === "string")) {
    return { ok: false, error: "args 每一项都必须是字符串" };
  }
  const command = data.args[0].trim();
  if (!command) return { ok: false, error: "命令名不能为空" };
  if (/[\x00-\x20\x7f]/.test(command)) {
    return { ok: false, error: "命令名不能包含空白或控制字符" };
  }
  let totalChars = 0;
  for (const item of data.args) totalChars += item.length;
  if (totalChars > MAX_REDIS_ARGS_CHARS) {
    return { ok: false, error: "args 总长度不能超过 64K 字符" };
  }
  const timeoutSec = data.timeoutSec;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    return { ok: false, error: "timeoutSec 必须是 1..3600 的整数" };
  }
  return {
    ok: true,
    value: {
      requestId,
      host,
      port,
      username,
      password: data.password,
      database,
      args: data.args.slice(),
      timeoutSec,
    },
  };
}

function validateDbRunInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
  if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) {
    return { ok: false, error: "requestId 不能为空且不能超过 128 个字符" };
  }
  const kind = data.kind;
  if (kind !== "mysql" && kind !== "postgres") {
    return { ok: false, error: "kind 必须是 mysql 或 postgres" };
  }
  const host = typeof data.host === "string" ? data.host.trim() : "";
  if (!host || host.length > MAX_DB_HOST_CHARS) {
    return { ok: false, error: "host 不能为空且不能超过 255 个字符" };
  }
  const port = data.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: "port 必须是 1..65535 的整数" };
  }
  const username = typeof data.username === "string" ? data.username.trim() : "";
  if (!username || username.length > MAX_DB_IDENT_CHARS) {
    return { ok: false, error: "username 不能为空且不能超过 128 个字符" };
  }
  if (typeof data.password !== "string") {
    return { ok: false, error: "password 必须是字符串" };
  }
  const database = typeof data.database === "string" ? data.database.trim() : "";
  if (!database || database.length > MAX_DB_IDENT_CHARS) {
    return { ok: false, error: "database 不能为空且不能超过 128 个字符" };
  }
  if (typeof data.sql !== "string" || !data.sql.trim()) {
    return { ok: false, error: "sql 不能为空" };
  }
  if (data.sql.length > MAX_DB_SQL_CHARS) {
    return { ok: false, error: "sql 过长" };
  }
  const timeoutSec = data.timeoutSec;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    return { ok: false, error: "timeoutSec 必须是 1..3600 的整数" };
  }
  let maxRows;
  if (data.maxRows !== undefined) {
    if (!Number.isInteger(data.maxRows) || data.maxRows < 1 || data.maxRows > DEFAULT_DB_MAX_ROWS) {
      return { ok: false, error: "maxRows 必须是 1..200 的整数" };
    }
    maxRows = data.maxRows;
  }
  const value = {
    requestId,
    kind,
    host,
    port,
    username,
    password: data.password,
    database,
    sql: data.sql,
    timeoutSec,
  };
  if (maxRows !== undefined) value.maxRows = maxRows;
  return { ok: true, value };
}

function safeProgress(progress, update) {
  if (typeof progress !== "function") return;
  try {
    const result = progress(update);
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // Progress is best-effort; never fail the tool call over it.
  }
}

function formatExecOutcome(outcome) {
  const o = outcome || {};
  if (o.error) return formatExecResult({ error: o.error }).text;
  if (o.cancelled) return formatExecResult({ cancelled: true }).text;
  if (o.timedOut) return formatExecResult({ timedOut: true }).text;
  if (!o.result || typeof o.result !== "object") {
    return formatExecResult({ error: "GUI 返回了无效结果" }).text;
  }
  return formatExecResult(o.result, { maxChars: MAX_OUTPUT_CHARS }).text;
}

function formatDbOutcome(outcome, { sql, maxRows }) {
  const o = outcome || {};
  if (o.error) return `error: ${o.error}`;
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  const r = o.result && typeof o.result === "object" ? o.result : {};
  if (r.error) {
    const parts = [`error: ${r.error}`];
    if (r.exitCode !== undefined && r.exitCode !== null) parts.push(`exitCode: ${r.exitCode}`);
    if (r.stderr) parts.push(`stderr:\n${String(r.stderr).replace(/\s+$/, "")}`);
    return parts.join("\n").slice(0, MAX_OUTPUT_CHARS);
  }
  if (r.cancelled) return "status: cancelled";
  if (r.timedOut) return "status: timed out";
  if (r.exitCode !== undefined && r.exitCode !== null && r.exitCode !== 0) {
    const detail = r.stderr ? String(r.stderr).replace(/\s+$/, "") : "数据库命令执行失败";
    return `error: ${detail}\nexitCode: ${r.exitCode}`.slice(0, MAX_OUTPUT_CHARS);
  }
  const effectiveSql = typeof r.sql === "string" && r.sql ? r.sql : sql;
  const formatted = formatDbResult({
    sql: effectiveSql,
    columns: r.columns,
    rows: r.rows,
    maxRows,
    maxChars: MAX_OUTPUT_CHARS,
    truncated: r.truncated === true,
  });
  return formatted.text;
}

function formatRedisOutcome(outcome, { args }) {
  const o = outcome || {};
  if (o.error) return `error: ${o.error}`;
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  const r = o.result && typeof o.result === "object" ? o.result : {};
  if (r.error) return `error: ${r.error}`;
  if (r.cancelled) return "status: cancelled";
  if (r.timedOut) return "status: timed out";
  const command = Array.isArray(r.command) ? r.command : args;
  const formatted = formatRedisResult({
    args: command,
    resultText: r.resultText,
    truncated: r.truncated === true,
    maxChars: MAX_OUTPUT_CHARS,
  });
  return formatted.text;
}

function formatConnectionList(result) {
  const list = Array.isArray(result.connections) ? result.connections : [];
  if (!list.length) {
    return "没有已保存的连接。请让用户在右侧面板「远程操作」中新建连接（AI 调用工具时会自动连接）。";
  }
  const lines = [
    `已保存连接（共 ${list.length} 个）。直接用 connectionId 操作即可：未连接时插件会自动连接；只读连接会拒绝写操作，写操作会请求用户确认。`,
  ];
  for (const raw of list) {
    const c = raw || {};
    const id = String(c.id ?? "");
    const name = String(c.name ?? "");
    const kind = String(c.kind ?? "");
    const connected = c.connected === true;
    const errorNote = !connected && c.error ? `（${String(c.error)}）` : "";
    const status = connected ? "已连接" : `未连接${errorNote}`;
    const access = c.readOnly === true ? "只读" : "可写";
    let target = String(c.target ?? "");
    if (!target) {
      if (kind === "ssh") {
        const port = Number(c.port) > 0 ? Number(c.port) : 22;
        target = `${String(c.username ?? "")}@${String(c.host ?? "")}:${port}`;
      } else {
        const defaultPort = kind === "postgres" ? 5432 : kind === "redis" ? 6379 : 3306;
        const port = Number(c.dbPort) > 0 ? Number(c.dbPort) : defaultPort;
        const user = String(c.dbUser ?? "");
        const host = String(c.dbHost ?? "");
        const dbName = String(c.dbName ?? "") || (kind === "redis" ? "0" : "");
        const prefix = kind === "redis" && !user ? host : `${user}@${host}`;
        target = `${prefix}:${port}/${dbName}`;
      }
    }
    lines.push(`- ${name || "(未命名)"} | id=${id} | ${kind} | ${status} | ${access} | ${target}`);
  }
  return lines.join("\n");
}

function formatListOutcome(outcome) {
  const o = outcome || {};
  if (o.error) return `error: ${o.error}`;
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  const r = o.result && typeof o.result === "object" ? o.result : {};
  if (r.error) return `error: ${r.error}`;
  return formatConnectionList(r);
}

function waitForJob(store, job, { signal, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    function finish(outcome) {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    }
    function onAbort() {
      store.cancel(job.id, "已取消");
      finish({ cancelled: true });
    }
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      store.cancel(job.id, "操作超时");
      finish({ timedOut: true });
    }, Math.max(0, Number(timeoutMs) || 0));
    job.promise.then(
      (result) => finish({ result }),
      (error) => finish({ error: error && error.message ? error.message : String(error) })
    );
  });
}

export async function createRemoteOps(ctx, options = {}) {
  const defineRpc = typeof options.defineRpc === "function" ? options.defineRpc : (definition) => definition;
  const defaultSshTimeoutSec =
    options.defaultSshTimeoutSec !== undefined ? options.defaultSshTimeoutSec : DEFAULT_SSH_TIMEOUT_SEC;
  const defaultDbTimeoutSec =
    options.defaultDbTimeoutSec !== undefined ? options.defaultDbTimeoutSec : DEFAULT_DB_TIMEOUT_SEC;
  const toolTimeoutMarginMs =
    options.toolTimeoutMarginMs !== undefined ? options.toolTimeoutMarginMs : TOOL_TIMEOUT_MARGIN_MS;
  const unclaimedTimeoutMs =
    options.unclaimedTimeoutMs !== undefined ? options.unclaimedTimeoutMs : UNCONNECTED_GRACE_MS + 100;

  const store = createJobStore();
  const dbDriver = options.dbDriver || createDbDriver();
  const redisDriver = options.redisDriver || createRedisDriver();
  const jobProgress = new Map();
  let rpcRegistration = null;
  let toolRegistration = null;
  let cleanedUp = false;

  function emitChanged(reason) {
    try {
      if (!rpcRegistration || !rpcRegistration.events) return;
      const result = rpcRegistration.events.emit("changed", { reason });
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // Wake-ups are best-effort; polling still picks jobs up.
    }
  }

  async function executeJob(spec) {
    const signal = spec.context && spec.context.signal;
    const progress = spec.context && spec.context.progress;
    if (signal && signal.aborted) {
      return { content: spec.format({ cancelled: true }) };
    }
    let job;
    try {
      job = store.add({
        action: spec.action,
        connectionId: spec.connectionId,
        payload: spec.payload,
        needsConfirm: spec.needsConfirm,
        meta: spec.meta,
      });
    } catch (error) {
      return { content: `error: ${error && error.message ? error.message : String(error)}` };
    }
    jobProgress.set(job.id, progress);
    emitChanged("queued");
    safeProgress(progress, { status: "queued", action: spec.action });
    // Even without a window polling, an unclaimed job must fail fast instead of
    // hanging until the tool timeout (useful when the GUI half is not running).
    const unclaimedTimer = setTimeout(() => {
      if (store.has(job.id) && job.claimedBy === null) {
        store.cancel(job.id, "面板未响应：请在右侧面板中确认插件已加载且连接已保存（AI 操作会自动连接）。");
      }
    }, Math.max(0, Number(unclaimedTimeoutMs) || 0));
    let outcome;
    try {
      outcome = await waitForJob(store, job, { signal, timeoutMs: spec.timeoutMs });
    } finally {
      clearTimeout(unclaimedTimer);
      jobProgress.delete(job.id);
    }
    return { content: spec.format(outcome) };
  }

  const rpcHandlers = {
    async poll(input) {
      const data = input || {};
      const result = store.poll(data.clientId, data.running, data.connected);
      for (const request of result.requests) {
        const progress = jobProgress.get(request.id);
        if (progress) {
          safeProgress(progress, {
            status: request.needsConfirm ? "waiting_confirmation" : "running",
            action: request.action,
          });
        }
      }
      return result;
    },
    async finish(input) {
      const data = input || {};
      const id = String(data.id ?? "");
      const result =
        data.result && typeof data.result === "object" && !Array.isArray(data.result) ? data.result : {};
      const ok = store.complete(id, result);
      if (ok) jobProgress.delete(id);
      return { ok };
    },
    async driverStatus() {
      return dbDriver.status();
    },
    async dbRun(input) {
      const validation = validateDbRunInput(input);
      if (!validation.ok) return invalidDbResult(validation.error);
      try {
        const result = await dbDriver.runQuery(validation.value);
        const r = result && typeof result === "object" && !Array.isArray(result) ? result : {};
        const output = {
          columns: Array.isArray(r.columns) ? r.columns.map(String) : [],
          rows: Array.isArray(r.rows) ? r.rows : [],
          affectedRows: Number.isInteger(r.affectedRows) && r.affectedRows > 0 ? r.affectedRows : 0,
          error: typeof r.error === "string" ? r.error : "",
          cancelled: r.cancelled === true,
          timedOut: r.timedOut === true,
        };
        if (r.truncated === true) output.truncated = true;
        return output;
      } catch (e) {
        const message = "数据库查询失败：" + (e && e.message ? e.message : String(e));
        return {
          columns: [],
          rows: [],
          affectedRows: 0,
          error: redactError(message, validation.value.password),
          cancelled: false,
          timedOut: false,
        };
      }
    },
    async dbCancel(input) {
      const data = input && typeof input === "object" ? input : {};
      const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
      if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) return { ok: false };
      try {
        return { ok: dbDriver.cancelQuery(requestId) === true };
      } catch {
        return { ok: false };
      }
    },
    async redisRun(input) {
      const validation = validateRedisRunInput(input);
      if (!validation.ok) return invalidRedisResult(validation.error);
      try {
        const result = await redisDriver.runCommand(validation.value);
        const r = result && typeof result === "object" && !Array.isArray(result) ? result : {};
        const rawError = typeof r.error === "string" ? r.error : "";
        const output = {
          resultText: typeof r.resultText === "string" ? r.resultText : "",
          error: rawError ? redactRedisError(rawError, validation.value.password) : "",
          cancelled: r.cancelled === true,
          timedOut: r.timedOut === true,
        };
        if (r.truncated === true) output.truncated = true;
        return output;
      } catch (e) {
        const message = "Redis 命令执行失败：" + (e && e.message ? e.message : String(e));
        return {
          resultText: "",
          error: redactRedisError(message, validation.value.password),
          cancelled: false,
          timedOut: false,
        };
      }
    },
    async redisCancel(input) {
      const data = input && typeof input === "object" ? input : {};
      const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
      if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) return { ok: false };
      try {
        return { ok: redisDriver.cancelCommand(requestId) === true };
      } catch {
        return { ok: false };
      }
    },
  };

  rpcRegistration = await ctx.rpc.register(defineRpc(rpcDefinition), rpcHandlers);

  toolRegistration = await ctx.tool.transform((editor) => {
    editor.add({
      name: "remote_list_connections",
      description:
        "列出远程操作插件中已保存的 SSH / MySQL / PostgreSQL / Redis 连接（仅安全元数据，不含密码或私钥）。" +
        "执行远程操作前先调用它获取 connectionId；调用操作工具时若连接未连接会自动连接，无需用户手动点连接。",
      input: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        return executeJob({
          action: "list_connections",
          connectionId: "",
          payload: {},
          needsConfirm: false,
          meta: { readOnly: true },
          context,
          timeoutMs: Number(defaultDbTimeoutSec) * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatListOutcome(outcome),
        });
      },
    });

    editor.add({
      name: "ssh_exec",
      description:
        "在已保存的 SSH 连接上执行命令；连接未连接时会自动连接（失败会返回连接错误）。" +
        "只读命令直接执行，写操作会弹窗请求用户确认；只读连接会直接拒绝写操作。" +
        "timeoutSec 为 1..3600 秒（默认 60）。输出上限约 64KB。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          command: { type: "string", description: "要在远端执行的 shell 命令" },
          timeoutSec: { type: "integer", minimum: 1, maximum: MAX_SSH_TIMEOUT_SEC, description: "超时秒数" },
        },
        required: ["connectionId", "command"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        const command = String(data.command ?? "");
        if (!command.trim()) return { content: "error: 命令不能为空。" };
        let timeoutSec = defaultSshTimeoutSec;
        if (data.timeoutSec !== undefined) {
          if (
            !Number.isInteger(data.timeoutSec) ||
            data.timeoutSec < 1 ||
            data.timeoutSec > MAX_SSH_TIMEOUT_SEC
          ) {
            return { content: `error: timeoutSec 必须是 1..${MAX_SSH_TIMEOUT_SEC} 的整数。` };
          }
          timeoutSec = data.timeoutSec;
        }
        const verdict = classifyCommand(command);
        const needsConfirm = !verdict.readOnly;
        return executeJob({
          action: "ssh_exec",
          connectionId,
          payload: { command, timeoutSec: Number(timeoutSec) },
          needsConfirm,
          meta: { readOnly: verdict.readOnly, reason: verdict.reason || "" },
          context,
          timeoutMs: Number(timeoutSec) * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatExecOutcome(outcome),
        });
      },
    });

    editor.add({
      name: "db_query",
      description:
        "在已保存的 MySQL / PostgreSQL 连接上执行 SQL；连接未连接时会自动连接（必要时自动连接其 SSH 隧道）。" +
        "只读查询直接执行，写操作会弹窗请求用户确认；只读连接会直接拒绝写操作。" +
        "maxRows 为 1..200（默认 200），输出上限约 64KB。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          sql: { type: "string", description: "要执行的 SQL 语句" },
          maxRows: {
            type: "integer",
            minimum: 1,
            maximum: DEFAULT_DB_MAX_ROWS,
            description: "最多返回的行数（1..200）",
          },
        },
        required: ["connectionId", "sql"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        const sql = String(data.sql ?? "");
        if (!sql.trim()) return { content: "error: SQL 不能为空。" };
        let maxRows = DEFAULT_DB_MAX_ROWS;
        if (data.maxRows !== undefined) {
          if (!Number.isInteger(data.maxRows) || data.maxRows < 1 || data.maxRows > DEFAULT_DB_MAX_ROWS) {
            return { content: `error: maxRows 必须是 1..${DEFAULT_DB_MAX_ROWS} 的整数。` };
          }
          maxRows = data.maxRows;
        }
        const verdict = classifySql(sql);
        const timeoutSec = Number(defaultDbTimeoutSec);
        return executeJob({
          action: "db_query",
          connectionId,
          payload: { sql, maxRows, timeoutSec },
          needsConfirm: !verdict.readOnly,
          meta: { readOnly: verdict.readOnly, reason: verdict.reason || "" },
          context,
          timeoutMs: timeoutSec * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatDbOutcome(outcome, { sql, maxRows }),
        });
      },
    });

    editor.add({
      name: "db_schema",
      description:
        "查看已保存的 MySQL / PostgreSQL 数据库表结构（始终只读；未连接时会自动连接）。" +
        "table 留空列出所有表；传入表名列出该表的字段。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          table: { type: "string", description: "可选：要查看字段的表名" },
        },
        required: ["connectionId"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        const table = String(data.table ?? "").trim();
        const timeoutSec = Number(defaultDbTimeoutSec);
        return executeJob({
          action: "db_schema",
          connectionId,
          payload: { table, timeoutSec },
          needsConfirm: false,
          meta: { readOnly: true, reason: "schema query" },
          context,
          timeoutMs: timeoutSec * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatDbOutcome(outcome, { sql: "", maxRows: DEFAULT_DB_MAX_ROWS }),
        });
      },
    });

    editor.add({
      name: "redis_command",
      description:
        "在已保存的 Redis 连接上执行单条 Redis 命令（Redis 7.2+）；args 是命令和参数数组，例如 [\"GET\", \"key\"]。" +
        "只读白名单命令直接执行，其余命令会弹窗请求用户确认；只读连接直接拒绝写/敏感命令。" +
        "不支持 SUBSCRIBE/MONITOR/BLPOP/MULTI 等订阅、阻塞或事务命令。" +
        "timeoutSec 为 1..3600 秒（默认 60）。输出上限约 64KB。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的 Redis 连接 ID" },
          args: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: MAX_REDIS_ARGS,
            description: "命令名与参数数组，如 [\"GET\", \"key\"]",
          },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数",
          },
        },
        required: ["connectionId", "args"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        if (
          !Array.isArray(data.args) ||
          data.args.length < 1 ||
          data.args.length > MAX_REDIS_ARGS ||
          !data.args.every((item) => typeof item === "string")
        ) {
          return {
            content: `error: args 必须是包含 1..${MAX_REDIS_ARGS} 项字符串的数组。`,
          };
        }
        const args = data.args.slice();
        const command = args[0].trim();
        if (!command) return { content: "error: 命令名不能为空。" };
        if (/[\x00-\x20\x7f]/.test(command)) {
          return { content: "error: 命令名不能包含空白或控制字符。" };
        }
        let totalChars = 0;
        for (const item of args) totalChars += item.length;
        if (totalChars > MAX_REDIS_ARGS_CHARS) {
          return { content: "error: args 总长度不能超过 64K 字符。" };
        }
        let timeoutSec = defaultDbTimeoutSec;
        if (data.timeoutSec !== undefined) {
          if (
            !Number.isInteger(data.timeoutSec) ||
            data.timeoutSec < 1 ||
            data.timeoutSec > MAX_SSH_TIMEOUT_SEC
          ) {
            return { content: `error: timeoutSec 必须是 1..${MAX_SSH_TIMEOUT_SEC} 的整数。` };
          }
          timeoutSec = data.timeoutSec;
        }
        const verdict = classifyRedisCommand(args);
        if (verdict.rejected) {
          return { content: "error: " + (verdict.reason || "不支持的 Redis 命令") + "。" };
        }
        return executeJob({
          action: "redis_command",
          connectionId,
          payload: { args, timeoutSec: Number(timeoutSec) },
          needsConfirm: !verdict.readOnly,
          meta: { readOnly: verdict.readOnly, reason: verdict.reason || "" },
          context,
          timeoutMs: Number(timeoutSec) * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatRedisOutcome(outcome, { args }),
        });
      },
    });
  });

  return async function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      dbDriver.cancelAll();
    } catch {
      // Best-effort cancellation of in-flight built-in queries.
    }
    try {
      redisDriver.cancelAll();
    } catch {
      // Best-effort cancellation of in-flight Redis commands.
    }
    try {
      if (rpcRegistration && typeof rpcRegistration.dispose === "function") {
        await rpcRegistration.dispose();
      }
    } catch {
      // Keep cleaning up the remaining registrations.
    }
    try {
      if (toolRegistration && typeof toolRegistration.dispose === "function") {
        await toolRegistration.dispose();
      }
    } catch {
      // Ignore disposal errors.
    }
    jobProgress.clear();
    store.clear();
  };
}
