// Server-side built-in database driver backed by Bun.SQL. Runs in the
// OpenCode server process (Bun). The Bun-specific API is isolated here so the
// module can be imported and tested under Node with an injected sqlFactory.

function detectBuiltin(env = globalThis) {
  const bun = env && env.Bun;
  const builtin = !!(bun && typeof bun.SQL === "function");
  const redis = !!(bun && typeof bun.RedisClient === "function");
  const s3 = !!(bun && typeof bun.S3Client === "function");
  return {
    builtin,
    mysql: builtin,
    postgres: builtin,
    redis,
    s3,
    runtime: bun ? "bun" : "node",
    version: bun && bun.version !== undefined && bun.version !== null ? String(bun.version) : "",
  };
}

function buildSqlUrl(input) {
  const c = input && typeof input === "object" ? input : {};
  const kind = c.kind === "mysql" || c.kind === "postgres" ? c.kind : "";
  if (!kind) throw new Error("不支持的数据库类型");
  const hostRaw = String(c.host ?? "").trim();
  if (!hostRaw) throw new Error("数据库主机不能为空");
  const port = Number(c.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("数据库端口无效");
  const username = String(c.username ?? "").trim();
  if (!username) throw new Error("数据库用户名不能为空");
  const database = String(c.database ?? "").trim();
  if (!database) throw new Error("数据库名不能为空");
  const password = String(c.password ?? "");
  const host = hostRaw.includes(":") && !hostRaw.startsWith("[") ? `[${hostRaw}]` : hostRaw;
  return (
    `${kind}://${encodeURIComponent(username)}:${encodeURIComponent(password)}@${host}:${port}/` +
    encodeURIComponent(database)
  );
}

function normalizeCell(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (value instanceof Uint8Array) {
    const bytes = value.length > 64 ? value.slice(0, 64) : value;
    let hex = "0x";
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    return value.length > 64 ? hex + "…" : hex;
  }
  if (value instanceof ArrayBuffer) {
    return normalizeCell(new Uint8Array(value));
  }
  if (typeof value === "object") {
    try {
      const text = JSON.stringify(value);
      if (typeof text === "string") return text.length > 2000 ? text.slice(0, 2000) + "…" : text;
    } catch {
      // fall through to String
    }
  }
  return String(value);
}

function toAffectedRows(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function normalizeColumnMeta(meta) {
  if (!Array.isArray(meta)) return [];
  return meta.map((col) => {
    if (typeof col === "string") return col;
    if (col && typeof col === "object") {
      if (typeof col.name === "string") return col.name;
      if (typeof col.columnName === "string") return col.columnName;
    }
    return String(col ?? "");
  });
}

function normalizeResult(result) {
  if (Array.isArray(result)) {
    const metaColumns = normalizeColumnMeta(result.columns);
    const affectedRows = toAffectedRows(
      result.affectedRows !== undefined ? result.affectedRows : result.rowCount
    );
    if (!result.length) return { columns: metaColumns, rows: [], affectedRows };
    const first = result[0];
    if (first && typeof first === "object" && !Array.isArray(first) && !(first instanceof Uint8Array)) {
      const columns = metaColumns.length ? metaColumns : Object.keys(first);
      const rows = result.map((row) =>
        columns.map((col) => normalizeCell(row && typeof row === "object" ? row[col] : undefined))
      );
      return { columns, rows, affectedRows };
    }
    if (Array.isArray(first)) {
      const rows = result.map((row) =>
        Array.isArray(row) ? row.map((cell) => normalizeCell(cell)) : [normalizeCell(row)]
      );
      return { columns: metaColumns, rows, affectedRows };
    }
    return {
      columns: metaColumns,
      rows: result.map((row) => [normalizeCell(row)]),
      affectedRows,
    };
  }
  if (result && typeof result === "object") {
    const affectedRows = toAffectedRows(
      result.affectedRows !== undefined
        ? result.affectedRows
        : result.rowCount !== undefined
          ? result.rowCount
          : result.count
    );
    if (Array.isArray(result.rows)) {
      const rowsIn = result.rows;
      const metaColumns = normalizeColumnMeta(result.columns);
      if (!rowsIn.length) {
        return { columns: metaColumns, rows: [], affectedRows };
      }
      const first = rowsIn[0];
      if (first && typeof first === "object" && !Array.isArray(first) && !(first instanceof Uint8Array)) {
        const columns = metaColumns.length ? metaColumns : Object.keys(first);
        const rows = rowsIn.map((row) =>
          columns.map((col) => normalizeCell(row && typeof row === "object" ? row[col] : undefined))
        );
        return { columns, rows, affectedRows };
      }
      if (Array.isArray(first)) {
        const rows = rowsIn.map((row) =>
          Array.isArray(row) ? row.map((cell) => normalizeCell(cell)) : [normalizeCell(row)]
        );
        return { columns: metaColumns, rows, affectedRows };
      }
    }
    return { columns: [], rows: [], affectedRows };
  }
  return { columns: [], rows: [], affectedRows: 0 };
}

function redactError(message, password) {
  let text = message && typeof message.message === "string" ? message.message : String(message ?? "");
  const secret = password === undefined || password === null ? "" : String(password);
  if (secret) {
    text = text.split(secret).join("[REDACTED]");
  }
  text = text.replace(/(\/\/[^:\s/?#]+:)[^/\s]*@/g, "$1[REDACTED]@");
  return text;
}

function errorMessage(error) {
  if (error && typeof error.message === "string" && error.message) return error.message;
  if (error && typeof error === "object" && error.code !== undefined) return String(error.code);
  return String(error === undefined || error === null ? "数据库查询失败" : error);
}

const DEFAULT_MAX_ROWS = 200;
const MAX_RESULT_CHARS = 256 * 1024;
const MAX_CELL_CHARS = 64 * 1024;

function isLoopbackHost(host) {
  const h = String(host ?? "").trim().replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || h === "::1" || /^127(?:\.\d{1,3}){3}$/.test(h);
}

function buildSqlClientOptions(url, connection, timeoutSec) {
  const c = connection && typeof connection === "object" ? connection : {};
  const kind = c.kind === "postgres" ? "postgres" : "mysql";
  const hostname = String(c.host ?? "").trim().replace(/^\[|\]$/g, "");
  const options = {
    url,
    adapter: kind,
    hostname,
    port: Number(c.port),
    username: String(c.username ?? ""),
    password: String(c.password ?? ""),
    database: String(c.database ?? ""),
    max: 1,
  };
  if (Number.isInteger(timeoutSec) && timeoutSec > 0) options.connectionTimeout = timeoutSec;
  if (kind === "mysql" && isLoopbackHost(hostname)) {
    options.allowPublicKeyRetrieval = true;
  }
  return options;
}

function defaultSqlFactory(url, connection, timeoutSec) {
  const bun = globalThis.Bun;
  if (!bun || typeof bun.SQL !== "function") {
    throw new Error("内置数据库驱动不可用：当前运行时不支持 Bun.SQL");
  }
  return new bun.SQL(buildSqlClientOptions(url, connection, timeoutSec));
}

function boundResult(normalized, maxRows, maxChars) {
  const columns = Array.isArray(normalized.columns) ? normalized.columns : [];
  const allRows = Array.isArray(normalized.rows) ? normalized.rows : [];
  const rowLimit = Math.min(allRows.length, Math.max(1, Number(maxRows) || DEFAULT_MAX_ROWS) + 1);
  const rows = [];
  let used = columns.join("").length;
  let truncated = allRows.length > rowLimit;
  for (let i = 0; i < rowLimit; i++) {
    const source = allRows[i];
    const cells = Array.isArray(source) ? source : [source];
    const outRow = [];
    let rowChars = 0;
    let fits = true;
    for (const raw of cells) {
      if (raw === null || raw === undefined) {
        if (used + rowChars + 4 > maxChars) {
          fits = false;
          break;
        }
        outRow.push(null);
        rowChars += 4;
        continue;
      }
      let text = String(raw);
      if (text.length > MAX_CELL_CHARS) {
        text = text.slice(0, MAX_CELL_CHARS) + "…";
        truncated = true;
      }
      if (used + rowChars + text.length > maxChars) {
        fits = false;
        break;
      }
      outRow.push(text);
      rowChars += text.length;
    }
    if (!fits) {
      truncated = true;
      break;
    }
    used += rowChars;
    rows.push(outRow);
  }
  return { columns, rows, affectedRows: normalized.affectedRows || 0, truncated };
}

function emptyResult(overrides) {
  return {
    columns: [],
    rows: [],
    affectedRows: 0,
    error: "",
    cancelled: false,
    timedOut: false,
    ...(overrides || {}),
  };
}

function createDbDriver(options = {}) {
  const sqlFactory = typeof options.sqlFactory === "function" ? options.sqlFactory : defaultSqlFactory;
  const active = new Map();

  function status() {
    return detectBuiltin();
  }

  function validateInput(input) {
    const req = input && typeof input === "object" ? input : {};
    const requestId = String(req.requestId ?? "").trim();
    if (!requestId) return { error: "参数无效：requestId 不能为空" };
    if (!String(req.sql ?? "").trim()) return { error: "参数无效：SQL 不能为空" };
    const timeoutSec = Number(req.timeoutSec);
    if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
      return { error: "参数无效：timeoutSec 必须是 1..3600 的整数" };
    }
    let maxRows = DEFAULT_MAX_ROWS;
    if (req.maxRows !== undefined) {
      maxRows = Number(req.maxRows);
      if (!Number.isInteger(maxRows) || maxRows < 1 || maxRows > DEFAULT_MAX_ROWS) {
        return { error: "参数无效：maxRows 必须是 1..200 的整数" };
      }
    }
    let url;
    try {
      url = buildSqlUrl(req);
    } catch (e) {
      return { error: "参数无效：" + errorMessage(e) };
    }
    const password = String(req.password ?? "");
    const connection = {
      kind: req.kind === "postgres" ? "postgres" : "mysql",
      host: String(req.host ?? "").trim(),
      port: Number(req.port),
      username: String(req.username ?? "").trim(),
      password,
      database: String(req.database ?? "").trim(),
    };
    return {
      requestId,
      sql: String(req.sql),
      timeoutSec,
      password,
      url,
      connection,
      maxRows,
    };
  }

  async function runQuery(input) {
    const checked = validateInput(input);
    if (checked.error) return emptyResult({ error: checked.error });
    const { requestId, sql, timeoutSec, password, url, connection, maxRows } = checked;
    if (active.has(requestId)) return emptyResult({ error: "requestId 正在执行中" });

    let client = null;
    let query = null;
    let timer = null;
    let settled = false;
    let cancelled = false;
    let timedOut = false;
    let resolveDone = null;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });

    function closeClientQuietly(force) {
      if (!client || typeof client.close !== "function") return;
      try {
        const result = force ? client.close({ timeout: 0 }) : client.close();
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch {
        if (force) {
          try {
            const result = client.close();
            if (result && typeof result.catch === "function") result.catch(() => {});
          } catch {
            // Best-effort cleanup; the query outcome is already known.
          }
        }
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
      if (query && typeof query.cancel === "function") {
        try {
          query.cancel();
        } catch {
          // ignore
        }
      }
      closeClientQuietly(true);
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

    try {
      client = sqlFactory(url, connection, timeoutSec);
      if (!client || typeof client.unsafe !== "function") {
        throw new Error("数据库驱动客户端无效");
      }
      query = client.unsafe(sql);
    } catch (e) {
      active.delete(requestId);
      return emptyResult({ error: redactError(errorMessage(e), password) });
    }

    const timeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(Number(options.timeoutMs))
        ? Math.max(1, Number(options.timeoutMs))
        : timeoutSec * 1000;
    timer = setTimeout(() => {
      abort(true);
    }, timeoutMs);

    Promise.resolve(query).then(
      (result) => {
        if (settled) return;
        closeClientQuietly();
        const normalized = boundResult(normalizeResult(result), maxRows, MAX_RESULT_CHARS);
        const output = emptyResult({ ...normalized, error: "" });
        if (!normalized.truncated) delete output.truncated;
        finish(output);
      },
      (error) => {
        if (settled) return;
        closeClientQuietly();
        finish(emptyResult({ error: redactError(errorMessage(error), password) }));
      }
    );

    return done;
  }

  function cancelQuery(requestId) {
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

  return { status, runQuery, cancelQuery, cancelAll };
}

export {
  detectBuiltin,
  buildSqlUrl,
  buildSqlClientOptions,
  normalizeCell,
  normalizeResult,
  redactError,
  createDbDriver,
};
