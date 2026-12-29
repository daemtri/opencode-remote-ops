// Server-side built-in database driver backed by Bun.SQL. Runs in the
// OpenCode server process (Bun). The Bun-specific API is isolated here so the
// module can be imported and tested under Node with an injected sqlFactory.

import { createWriteStream } from "node:fs";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import {
  EXPORT_PAGE_ROWS,
  buildInsertStatements,
  exportFileHeaderComment,
  mysqlCellLiteral,
  mysqlExportFooterStatements,
  mysqlExportHeaderStatements,
  mysqlSelectExpression,
  mysqlStringLiteral,
  postgresExportFooterStatements,
  postgresExportHeaderStatements,
  postgresSelectExpression,
  quoteIdentifier,
  stripMysqlDefiner,
  wrapMysqlDelimiter,
} from "./sql-dump.js";
import {
  MAX_SQL_FILE_BYTES,
  SqlFileError,
  createStatementSplitter,
  iterateSqlFileText,
} from "./sql-file.js";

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

// Export rows must round-trip losslessly, so unlike query result cells they
// are never truncated (large JSON/object values serialize in full).
function normalizeExportCell(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (value instanceof Uint8Array) {
    let hex = "0x";
    for (let i = 0; i < value.length; i++) {
      hex += value[i].toString(16).padStart(2, "0");
    }
    return hex;
  }
  if (value instanceof ArrayBuffer) {
    return normalizeExportCell(new Uint8Array(value));
  }
  if (typeof value === "object") {
    try {
      const text = JSON.stringify(value);
      if (typeof text === "string") return text;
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

function normalizeResultWith(result, normalize) {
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
        columns.map((col) => normalize(row && typeof row === "object" ? row[col] : undefined))
      );
      return { columns, rows, affectedRows };
    }
    if (Array.isArray(first)) {
      const rows = result.map((row) =>
        Array.isArray(row) ? row.map((cell) => normalize(cell)) : [normalize(row)]
      );
      return { columns: metaColumns, rows, affectedRows };
    }
    return {
      columns: metaColumns,
      rows: result.map((row) => [normalize(row)]),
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
          columns.map((col) => normalize(row && typeof row === "object" ? row[col] : undefined))
        );
        return { columns, rows, affectedRows };
      }
      if (Array.isArray(first)) {
        const rows = rowsIn.map((row) =>
          Array.isArray(row) ? row.map((cell) => normalize(cell)) : [normalize(row)]
        );
        return { columns: metaColumns, rows, affectedRows };
      }
    }
    return { columns: [], rows: [], affectedRows };
  }
  return { columns: [], rows: [], affectedRows: 0 };
}

function normalizeResult(result) {
  return normalizeResultWith(result, normalizeCell);
}

function normalizeExportResult(result) {
  return normalizeResultWith(result, normalizeExportCell);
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

const EXPORT_TOO_LARGE_MESSAGE = "导出文件超过大小上限（1 GiB）";

function emptyExportResult(overrides) {
  return {
    ok: false,
    localPath: "",
    bytes: 0,
    tables: 0,
    rows: 0,
    statements: 0,
    error: "",
    cancelled: false,
    timedOut: false,
    ...(overrides || {}),
  };
}

const IMPORT_EMPTY_FILE_MESSAGE = "SQL 文件不包含可执行语句";
const IMPORT_SCAN_FAILED_MESSAGE = "扫描 SQL 文件失败";
const IMPORT_FILE_ERROR_MESSAGES = new Map([
  ["READ_FAILED", "读取 SQL 文件失败：文件不存在或不是常规文件"],
  ["FILE_TOO_LARGE", "SQL 文件超过大小上限（1 GiB）"],
  ["INVALID_ENCODING", "SQL 文件必须是合法的 UTF-8 文本且不能包含 NUL 字符"],
]);
const IMPORT_SPLITTER_ERROR_CODES = new Set([
  "UNSUPPORTED_COPY",
  "UNSUPPORTED_META",
  "STATEMENT_TOO_LARGE",
]);

function emptyImportResult(overrides) {
  return {
    ok: false,
    localPath: "",
    bytes: 0,
    statements: 0,
    executed: 0,
    failedStatement: 0,
    failedLine: 0,
    affectedRows: 0,
    error: "",
    cancelled: false,
    timedOut: false,
    ...(overrides || {}),
  };
}

function importFileErrorMessage(error) {
  if (!(error instanceof SqlFileError)) return null;
  const fixed = IMPORT_FILE_ERROR_MESSAGES.get(error.code);
  let base;
  if (fixed !== undefined) base = fixed;
  else if (IMPORT_SPLITTER_ERROR_CODES.has(error.code)) base = error.message || IMPORT_SCAN_FAILED_MESSAGE;
  else if (error.code === "EMPTY_FILE") base = IMPORT_EMPTY_FILE_MESSAGE;
  else base = IMPORT_SCAN_FAILED_MESSAGE;
  const line = Number(error.line);
  return Number.isFinite(line) && line > 0 ? `${base}（第 ${line} 行）` : base;
}

function resultAffectedRows(result) {
  if (!result || typeof result !== "object") return 0;
  if (result.affectedRows !== undefined) return toAffectedRows(result.affectedRows);
  if (result.rowCount !== undefined) return toAffectedRows(result.rowCount);
  if (result.count !== undefined) return toAffectedRows(result.count);
  return 0;
}

function columnIndex(columns, candidates, fallback) {
  if (Array.isArray(columns)) {
    for (const candidate of candidates) {
      const target = String(candidate).toLowerCase();
      const index = columns.findIndex(
        (column) => String(column ?? "").trim().toLowerCase() === target
      );
      if (index >= 0) return index;
    }
  }
  return fallback;
}

function pickShowCreateSql(normalized, candidates) {
  const columns = normalized && Array.isArray(normalized.columns) ? normalized.columns : [];
  const rows = normalized && Array.isArray(normalized.rows) ? normalized.rows : [];
  if (rows.length === 0) return "";
  const row = rows[0];
  if (!Array.isArray(row)) return String(row ?? "");
  for (const candidate of candidates) {
    const target = String(candidate).toLowerCase();
    const index = columns.findIndex((column) =>
      String(column ?? "").toLowerCase().includes(target)
    );
    if (index >= 0) {
      const value = row[index];
      if (value !== null && value !== undefined && String(value).trim().length > 0) {
        return String(value);
      }
    }
  }
  for (const cell of row) {
    if (typeof cell === "string" && /\bcreate\b/i.test(cell)) return cell;
  }
  const first = row.find((cell) => typeof cell === "string" && cell.trim().length > 0);
  return first === undefined ? "" : first;
}

function terminateSqlStatement(sql) {
  const body = String(sql ?? "").replace(/[\s;]+$/u, "");
  return `${body};`;
}

function postgresSqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function toPgBool(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value === null || value === undefined) return false;
  const text = String(value).trim().toLowerCase();
  return text === "t" || text === "true" || text === "1" || text === "yes" || text === "on";
}

function compareText(a, b) {
  const left = String(a ?? "");
  const right = String(b ?? "");
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function stripPostgresSchemaPrefix(definition, schema) {
  const text = String(definition ?? "");
  const schemaText = String(schema ?? "");
  if (!schemaText) return text;
  const quoted = `${quoteIdentifier("postgres", schemaText)}.`;
  const plain = `${schemaText}.`;
  const stripPrefix = (value) => {
    if (value.startsWith(quoted)) return value.slice(quoted.length);
    if (value.startsWith(plain)) return value.slice(plain.length);
    return value;
  };
  let out = stripPrefix(text);
  const match = /\bON\s+/i.exec(out);
  if (match) {
    const start = match.index + match[0].length;
    const rest = out.slice(start);
    const stripped = stripPrefix(rest);
    if (stripped !== rest) out = out.slice(0, start) + stripped;
  }
  return out;
}

function sortViewsByDependency(viewNames, edges) {
  const names = Array.from(
    new Set((Array.isArray(viewNames) ? viewNames : []).filter((name) => typeof name === "string" && name.length > 0))
  );
  const nameSet = new Set(names);
  const deps = new Map(names.map((name) => [name, new Set()]));
  for (const pair of Array.isArray(edges) ? edges : []) {
    if (!Array.isArray(pair)) continue;
    const view = String(pair[0] ?? "");
    const dependency = String(pair[1] ?? "");
    if (!nameSet.has(view) || !nameSet.has(dependency) || view === dependency) continue;
    deps.get(view).add(dependency);
  }
  const emitted = new Set();
  const ordered = [];
  while (ordered.length < names.length) {
    let next = names.find(
      (name) => !emitted.has(name) && Array.from(deps.get(name)).every((dep) => emitted.has(dep))
    );
    if (!next) {
      next = names.find((name) => !emitted.has(name));
    }
    emitted.add(next);
    ordered.push(next);
  }
  return ordered;
}

function validateExportInput(input) {
  const req = input && typeof input === "object" ? input : {};
  const localPath = typeof req.localPath === "string" ? req.localPath : String(req.localPath ?? "");
  const requestId = String(req.requestId ?? "").trim();
  if (!requestId) return { error: "参数无效：requestId 不能为空", localPath };
  if (!localPath.trim()) return { error: "参数无效：localPath 不能为空", localPath };
  const timeoutSec = Number(req.timeoutSec);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    return { error: "参数无效：timeoutSec 必须是 1..3600 的整数", localPath };
  }
  if (req.kind !== "mysql" && req.kind !== "postgres") {
    return { error: "参数无效：不支持的数据库类型", localPath };
  }
  let includeSchema = true;
  if (req.includeSchema !== undefined) {
    if (typeof req.includeSchema !== "boolean") {
      return { error: "参数无效：includeSchema 必须是布尔值", localPath };
    }
    includeSchema = req.includeSchema;
  }
  let includeData = true;
  if (req.includeData !== undefined) {
    if (typeof req.includeData !== "boolean") {
      return { error: "参数无效：includeData 必须是布尔值", localPath };
    }
    includeData = req.includeData;
  }
  if (!includeSchema && !includeData) {
    return { error: "参数无效：includeSchema 和 includeData 不能同时为 false", localPath };
  }
  let tables = [];
  if (req.tables !== undefined) {
    if (!Array.isArray(req.tables)) {
      return { error: "参数无效：tables 必须是数组", localPath };
    }
    tables = [];
    for (const item of req.tables) {
      if (typeof item !== "string" || item.trim().length === 0) {
        return { error: "参数无效：tables 必须是非空字符串数组", localPath };
      }
      tables.push(item);
    }
  }
  let url;
  try {
    url = buildSqlUrl(req);
  } catch (e) {
    return { error: "参数无效：" + errorMessage(e), localPath };
  }
  const password = String(req.password ?? "");
  const connection = {
    kind: req.kind,
    host: String(req.host ?? "").trim(),
    port: Number(req.port),
    username: String(req.username ?? "").trim(),
    password,
    database: String(req.database ?? "").trim(),
  };
  return {
    requestId,
    kind: req.kind,
    localPath,
    tables,
    includeSchema,
    includeData,
    timeoutSec,
    password,
    url,
    connection,
  };
}

function validateImportInput(input) {
  const req = input && typeof input === "object" ? input : {};
  const localPath = typeof req.localPath === "string" ? req.localPath : String(req.localPath ?? "");
  const requestId = String(req.requestId ?? "").trim();
  if (!requestId) return { error: "参数无效：requestId 不能为空", localPath };
  if (!localPath.trim()) return { error: "参数无效：localPath 不能为空", localPath };
  const timeoutSec = Number(req.timeoutSec);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    return { error: "参数无效：timeoutSec 必须是 1..3600 的整数", localPath };
  }
  if (req.kind !== "mysql" && req.kind !== "postgres") {
    return { error: "参数无效：不支持的数据库类型", localPath };
  }
  let url;
  try {
    url = buildSqlUrl(req);
  } catch (e) {
    return { error: "参数无效：" + errorMessage(e), localPath };
  }
  const password = String(req.password ?? "");
  const connection = {
    kind: req.kind,
    host: String(req.host ?? "").trim(),
    port: Number(req.port),
    username: String(req.username ?? "").trim(),
    password,
    database: String(req.database ?? "").trim(),
  };
  return { requestId, kind: req.kind, localPath, timeoutSec, password, url, connection };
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

  async function runExport(input) {
    const checked = validateExportInput(input);
    if (checked.error) return emptyExportResult({ localPath: checked.localPath, error: checked.error });
    const { requestId, kind, localPath, tables, includeSchema, includeData, timeoutSec, password, url, connection } =
      checked;
    if (active.has(requestId)) return emptyExportResult({ localPath, error: "requestId 正在执行中" });

    const stats = { bytes: 0, tables: 0, rows: 0, statements: 0 };
    let client = null;
    let clientClosed = false;
    let currentQuery = null;
    let stream = null;
    let streamClosed = false;
    let streamClosePromise = Promise.resolve();
    let streamError = null;
    let pendingDrain = null;
    let tempPath = null;
    let timer = null;
    let finished = false;
    let abortError = null;
    let cancelled = false;
    let timedOut = false;
    let resolveDone = null;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });

    function closeClientQuietly(force) {
      if (!client || typeof client.close !== "function" || clientClosed) return;
      clientClosed = true;
      try {
        const result = force ? client.close({ timeout: 0 }) : client.close();
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch {
        if (force) {
          try {
            const result = client.close();
            if (result && typeof result.catch === "function") result.catch(() => {});
          } catch {
            // Best-effort cleanup; the export outcome is already known.
          }
        }
      }
    }

    function cleanupActiveAndTimer() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (active.get(requestId) === entry) active.delete(requestId);
    }

    function finish(result) {
      if (finished) return;
      finished = true;
      cleanupActiveAndTimer();
      resolveDone(result);
    }

    function resultWithStats(overrides) {
      return emptyExportResult({
        localPath,
        bytes: stats.bytes,
        tables: stats.tables,
        rows: stats.rows,
        statements: stats.statements,
        ...overrides,
      });
    }

    function throwIfAborted() {
      if (abortError) throw abortError;
    }

    async function destroyStreamAndUnlinkTemp() {
      if (pendingDrain) pendingDrain.cancel(new Error("导出已中止"));
      if (stream) {
        if (!stream.destroyed) {
          try {
            stream.destroy();
          } catch {
            // ignore
          }
        }
        try {
          await streamClosePromise;
        } catch {
          // ignore
        }
      }
      if (tempPath) {
        const target = tempPath;
        tempPath = null;
        try {
          await unlink(target);
        } catch {
          // ignore
        }
      }
    }

    function abort(asTimedOut) {
      if (finished || abortError) return false;
      if (asTimedOut) timedOut = true;
      else cancelled = true;
      abortError = new Error(cancelled ? "导出已取消" : "导出超时");
      const query = currentQuery;
      currentQuery = null;
      if (query && typeof query.cancel === "function") {
        try {
          query.cancel();
        } catch {
          // ignore
        }
      }
      closeClientQuietly(true);
      const finishAbort = () => {
        if (finished) return;
        finish(resultWithStats({ ok: false, error: "", cancelled, timedOut }));
      };
      destroyStreamAndUnlinkTemp().then(finishAbort, finishAbort);
      return true;
    }

    function waitForDrain() {
      return new Promise((resolve, reject) => {
        let done = false;
        const controller = { cancel: null };
        const cleanup = () => {
          if (pendingDrain === controller) pendingDrain = null;
          if (stream) {
            stream.removeListener("drain", onDrain);
            stream.removeListener("error", onError);
            stream.removeListener("close", onClose);
          }
        };
        const settle = (err) => {
          if (done) return;
          done = true;
          cleanup();
          if (err) reject(err);
          else resolve();
        };
        const onDrain = () => settle(null);
        const onError = (err) => settle(err);
        const onClose = () => settle(streamError || new Error("导出写入流已关闭"));
        controller.cancel = (err) => settle(err || new Error("导出已中止"));
        pendingDrain = controller;
        stream.once("drain", onDrain);
        stream.once("error", onError);
        stream.once("close", onClose);
      });
    }

    async function writeText(text) {
      throwIfAborted();
      if (streamError) throw streamError;
      if (!stream || streamClosed || stream.destroyed) {
        throw abortError || new Error("导出写入流已关闭");
      }
      const size = Buffer.byteLength(text);
      if (stats.bytes + size > MAX_SQL_FILE_BYTES) {
        throw new Error(EXPORT_TOO_LARGE_MESSAGE);
      }
      const ok = stream.write(text);
      stats.bytes += size;
      if (!ok) await waitForDrain();
    }

    function endStream() {
      return new Promise((resolve, reject) => {
        if (abortError) {
          reject(abortError);
          return;
        }
        if (!stream) {
          resolve();
          return;
        }
        if (streamError) {
          reject(streamError);
          return;
        }
        if (streamClosed) {
          resolve();
          return;
        }
        let done = false;
        let finishedWriting = false;
        const cleanup = () => {
          stream.removeListener("finish", onFinish);
          stream.removeListener("error", onError);
          stream.removeListener("close", onClose);
        };
        const onFinish = () => {
          finishedWriting = true;
        };
        const onError = (err) => {
          if (done) return;
          done = true;
          cleanup();
          reject(err);
        };
        const onClose = () => {
          if (done) return;
          done = true;
          cleanup();
          if (streamError) reject(streamError);
          else if (!finishedWriting) reject(new Error("导出写入流已关闭"));
          else resolve();
        };
        stream.once("finish", onFinish);
        stream.once("error", onError);
        stream.once("close", onClose);
        try {
          stream.end();
        } catch (e) {
          if (!done) {
            done = true;
            cleanup();
            reject(e);
          }
        }
      });
    }

    async function execSql(sql, normalize = normalizeExportResult) {
      throwIfAborted();
      if (!client) throw new Error("数据库驱动客户端无效");
      const query = client.unsafe(sql);
      currentQuery = query;
      try {
        const result = await query;
        throwIfAborted();
        return normalize(result);
      } finally {
        if (currentQuery === query) currentQuery = null;
      }
    }

    async function fileExists(pathToCheck) {
      try {
        await stat(pathToCheck);
        return true;
      } catch {
        return false;
      }
    }

    async function exportMysqlTableData(table) {
      const quotedTable = quoteIdentifier("mysql", table);
      const tableLiteral = mysqlStringLiteral(table);
      const columnsRes = await execSql(
        `SELECT COLUMN_NAME, DATA_TYPE, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableLiteral} ORDER BY ORDINAL_POSITION`
      );
      const colNameIdx = columnIndex(columnsRes.columns, ["COLUMN_NAME"], 0);
      const dataTypeIdx = columnIndex(columnsRes.columns, ["DATA_TYPE"], 1);
      const extraIdx = columnIndex(columnsRes.columns, ["EXTRA"], 2);
      const allTypes = new Map();
      const columns = [];
      for (const row of columnsRes.rows) {
        const name = String(row[colNameIdx] ?? "");
        if (!name) continue;
        const dataType = String(row[dataTypeIdx] ?? "").trim().toLowerCase();
        const extra = String(row[extraIdx] ?? "");
        allTypes.set(name, dataType);
        if (/\b(VIRTUAL|STORED)\s+GENERATED\b/i.test(extra)) continue;
        columns.push({ name, dataType });
      }
      if (columns.length === 0) return;
      const expressions = columns.map((col) => {
        try {
          return mysqlSelectExpression(col.name, col.dataType);
        } catch (e) {
          const message = errorMessage(e);
          const prefix = "不支持导出的列类型：";
          if (message.startsWith(prefix)) {
            throw new Error(`${prefix}${table}.${message.slice(prefix.length)}`);
          }
          throw e;
        }
      });
      const pkRes = await execSql(
        `SELECT COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${tableLiteral} AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX`
      );
      const pkNameIdx = columnIndex(pkRes.columns, ["COLUMN_NAME"], 0);
      const pkColumns = pkRes.rows
        .map((row) => String(row[pkNameIdx] ?? ""))
        .filter((name) => name.length > 0);
      const pkIndexes = pkColumns.map((name) => columns.findIndex((col) => col.name === name));
      const useKeyset = pkColumns.length > 0 && pkIndexes.every((idx) => idx >= 0);
      const selectList = expressions.join(", ");
      const pkIdents = pkColumns.map((name) => quoteIdentifier("mysql", name)).join(", ");
      const insertColumns = columns.map((col) => col.name);
      let offset = 0;
      let lastPkLiterals = null;
      for (;;) {
        const sql = useKeyset
          ? lastPkLiterals === null
            ? `SELECT ${selectList} FROM ${quotedTable} ORDER BY ${pkIdents} LIMIT ${EXPORT_PAGE_ROWS}`
            : `SELECT ${selectList} FROM ${quotedTable} WHERE (${pkIdents}) > (${lastPkLiterals.join(", ")}) ORDER BY ${pkIdents} LIMIT ${EXPORT_PAGE_ROWS}`
          : `SELECT ${selectList} FROM ${quotedTable} LIMIT ${EXPORT_PAGE_ROWS} OFFSET ${offset}`;
        const page = await execSql(sql);
        const rows = Array.isArray(page.rows) ? page.rows : [];
        if (rows.length === 0) break;
        const values = rows.map((row) =>
          columns.map((col, index) => {
            const raw = row && index < row.length ? row[index] : null;
            return mysqlCellLiteral(raw === undefined ? null : raw, col.dataType);
          })
        );
        const insertStatements = buildInsertStatements("mysql", table, insertColumns, values);
        for (const statement of insertStatements) {
          await writeText(`${statement}\n`);
          stats.statements += 1;
        }
        stats.rows += rows.length;
        if (rows.length < EXPORT_PAGE_ROWS) break;
        if (useKeyset) {
          const lastRow = rows[rows.length - 1];
          lastPkLiterals = pkColumns.map((name, index) => {
            const colIndex = pkIndexes[index];
            const dataType = allTypes.get(name) || "varchar";
            const raw = lastRow && colIndex < lastRow.length ? lastRow[colIndex] : null;
            return mysqlCellLiteral(raw === undefined ? null : raw, dataType);
          });
        } else {
          offset += rows.length;
        }
      }
    }

    async function exportMysqlViews() {
      const viewsRes = await execSql(
        "SELECT TABLE_NAME FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME"
      );
      const viewNameIdx = columnIndex(viewsRes.columns, ["TABLE_NAME"], 0);
      const viewNames = viewsRes.rows
        .map((row) => String(row[viewNameIdx] ?? ""))
        .filter((name) => name.length > 0);
      if (viewNames.length === 0) return;
      const usageRes = await execSql(
        "SELECT VIEW_NAME, TABLE_NAME FROM information_schema.VIEW_TABLE_USAGE WHERE VIEW_SCHEMA = DATABASE() ORDER BY VIEW_NAME, TABLE_NAME"
      );
      const usageViewIdx = columnIndex(usageRes.columns, ["VIEW_NAME"], 0);
      const usageTableIdx = columnIndex(usageRes.columns, ["TABLE_NAME"], 1);
      const edges = usageRes.rows.map((row) => [
        String(row[usageViewIdx] ?? ""),
        String(row[usageTableIdx] ?? ""),
      ]);
      const ordered = sortViewsByDependency(viewNames, edges);
      for (const view of ordered) {
        const quotedView = quoteIdentifier("mysql", view);
        await writeText(`DROP VIEW IF EXISTS ${quotedView};\n`);
        stats.statements += 1;
        const showRes = await execSql(`SHOW CREATE VIEW ${quotedView}`);
        const createSql = stripMysqlDefiner(
          pickShowCreateSql(showRes, ["Create View", "SQL Original Statement"])
        );
        await writeText(`${terminateSqlStatement(createSql)}\n`);
        stats.statements += 1;
      }
    }

    async function exportMysqlRoutines() {
      const res = await execSql(
        "SELECT ROUTINE_TYPE, ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_TYPE, ROUTINE_NAME"
      );
      const typeIdx = columnIndex(res.columns, ["ROUTINE_TYPE"], 0);
      const nameIdx = columnIndex(res.columns, ["ROUTINE_NAME"], 1);
      for (const row of res.rows) {
        const routineType =
          String(row[typeIdx] ?? "").trim().toUpperCase() === "FUNCTION" ? "FUNCTION" : "PROCEDURE";
        const name = String(row[nameIdx] ?? "");
        if (!name) continue;
        const quotedName = quoteIdentifier("mysql", name);
        await writeText(`DROP ${routineType} IF EXISTS ${quotedName};\n`);
        stats.statements += 1;
        const showRes = await execSql(`SHOW CREATE ${routineType} ${quotedName}`);
        const candidates =
          routineType === "FUNCTION"
            ? ["Create Function", "SQL Original Statement"]
            : ["Create Procedure", "SQL Original Statement"];
        const createSql = stripMysqlDefiner(pickShowCreateSql(showRes, candidates));
        await writeText(wrapMysqlDelimiter(createSql));
        stats.statements += 1;
      }
    }

    async function exportMysqlTriggers() {
      const res = await execSql(
        "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() ORDER BY TRIGGER_NAME"
      );
      const nameIdx = columnIndex(res.columns, ["TRIGGER_NAME"], 0);
      for (const row of res.rows) {
        const name = String(row[nameIdx] ?? "");
        if (!name) continue;
        const quotedName = quoteIdentifier("mysql", name);
        await writeText(`DROP TRIGGER IF EXISTS ${quotedName};\n`);
        stats.statements += 1;
        const showRes = await execSql(`SHOW CREATE TRIGGER ${quotedName}`);
        const createSql = stripMysqlDefiner(
          pickShowCreateSql(showRes, ["SQL Original Statement", "Create Trigger"])
        );
        await writeText(wrapMysqlDelimiter(createSql));
        stats.statements += 1;
      }
    }

    async function exportMysqlEvents() {
      const res = await execSql(
        "SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE() ORDER BY EVENT_NAME"
      );
      const nameIdx = columnIndex(res.columns, ["EVENT_NAME"], 0);
      for (const row of res.rows) {
        const name = String(row[nameIdx] ?? "");
        if (!name) continue;
        const quotedName = quoteIdentifier("mysql", name);
        await writeText(`DROP EVENT IF EXISTS ${quotedName};\n`);
        stats.statements += 1;
        const showRes = await execSql(`SHOW CREATE EVENT ${quotedName}`);
        const createSql = stripMysqlDefiner(
          pickShowCreateSql(showRes, ["Create Event", "SQL Original Statement"])
        );
        await writeText(wrapMysqlDelimiter(createSql));
        stats.statements += 1;
      }
    }

    async function exportPostgres() {
      await execSql("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");

      const schemaRes = await execSql("SELECT current_schema()", normalizeResult);
      const schemaName = String(schemaRes.rows[0]?.[0] ?? "").trim();
      if (!schemaName) throw new Error("无法获取当前 schema");
      const schemaLiteral = postgresSqlLiteral(schemaName);
      const wholeDb = tables.length === 0;
      const selectedTables = [];
      const selectedSet = new Set();
      const tableComments = new Map();

      if (wholeDb) {
        const res = await execSql(
          `SELECT c.relname AS name, obj_description(c.oid, 'pg_class') AS comment
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ${schemaLiteral}
  AND c.relkind = 'r'
  AND NOT c.relispartition
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
ORDER BY c.relname`,
          normalizeResult
        );
        const nameIdx = columnIndex(res.columns, ["name"], 0);
        const commentIdx = columnIndex(res.columns, ["comment"], 1);
        for (const row of res.rows) {
          const name = String(row[nameIdx] ?? "");
          if (!name) continue;
          selectedTables.push(name);
          selectedSet.add(name);
          const comment = row[commentIdx];
          if (comment !== null && comment !== undefined) {
            tableComments.set(name, String(comment));
          }
        }
      } else {
        for (const name of tables) {
          const res = await execSql(
            `SELECT c.relkind AS relkind, c.relispartition AS relispartition, obj_description(c.oid, 'pg_class') AS comment
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ${schemaLiteral}
  AND c.relname = ${postgresSqlLiteral(name)}
LIMIT 1`,
            normalizeResult
          );
          if (res.rows.length === 0) throw new Error(`表不存在：${name}`);
          const relkindIdx = columnIndex(res.columns, ["relkind"], 0);
          const isPartIdx = columnIndex(res.columns, ["relispartition"], 1);
          const commentIdx = columnIndex(res.columns, ["comment"], 2);
          const relkind = String(res.rows[0][relkindIdx] ?? "");
          const relispartition = toPgBool(res.rows[0][isPartIdx]);
          if (relkind === "p" || relispartition) {
            throw new Error(`不支持导出分区表：${name}`);
          }
          if (relkind !== "r") throw new Error(`不是基础表：${name}`);
          selectedTables.push(name);
          selectedSet.add(name);
          const comment = res.rows[0][commentIdx];
          if (comment !== null && comment !== undefined) {
            tableComments.set(name, String(comment));
          }
        }
      }

      const tableColumns = new Map();
      for (const table of selectedTables) {
        const res = await execSql(
          `SELECT a.attnum AS attnum,
       a.attname AS name,
       format_type(a.atttypid, a.atttypmod) AS data_type,
       tn.nspname AS type_schema,
       t.typname AS type_name,
       t.typtype AS type_kind,
       en.nspname AS elem_type_schema,
       et.typname AS elem_type_name,
       et.typtype AS elem_type_kind,
       a.attnotnull AS not_null,
       a.attidentity AS identity,
       a.attgenerated AS generated,
       pg_get_expr(ad.adbin, ad.adrelid) AS default_expr,
       CASE WHEN a.attcollation <> 0 AND a.attcollation <> t.typcollation THEN co.collname ELSE NULL END AS collation_name,
       col_description(c.oid, a.attnum) AS comment
FROM pg_attribute a
JOIN pg_class c ON c.oid = a.attrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_type t ON t.oid = a.atttypid
JOIN pg_namespace tn ON tn.oid = t.typnamespace
LEFT JOIN pg_type et ON et.oid = t.typelem AND t.typcategory = 'A'
LEFT JOIN pg_namespace en ON en.oid = et.typnamespace
LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
LEFT JOIN pg_collation co ON co.oid = a.attcollation
WHERE n.nspname = ${schemaLiteral}
  AND c.relname = ${postgresSqlLiteral(table)}
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY a.attnum`,
          normalizeResult
        );
        const nameIdx = columnIndex(res.columns, ["name", "attname"], 1);
        const dataTypeIdx = columnIndex(res.columns, ["data_type"], 2);
        const typeSchemaIdx = columnIndex(res.columns, ["type_schema"], 3);
        const typeNameIdx = columnIndex(res.columns, ["type_name"], 4);
        const typeKindIdx = columnIndex(res.columns, ["type_kind"], 5);
        const elemSchemaIdx = columnIndex(res.columns, ["elem_type_schema"], 6);
        const elemNameIdx = columnIndex(res.columns, ["elem_type_name"], 7);
        const elemKindIdx = columnIndex(res.columns, ["elem_type_kind"], 8);
        const notNullIdx = columnIndex(res.columns, ["not_null"], 9);
        const identityIdx = columnIndex(res.columns, ["identity"], 10);
        const generatedIdx = columnIndex(res.columns, ["generated"], 11);
        const defaultExprIdx = columnIndex(res.columns, ["default_expr"], 12);
        const collationIdx = columnIndex(res.columns, ["collation_name"], 13);
        const commentIdx = columnIndex(res.columns, ["comment"], 14);
        const columns = [];
        for (const row of res.rows) {
          const name = String(row[nameIdx] ?? "");
          if (!name) continue;
          const textOrEmpty = (value) =>
            value === null || value === undefined ? "" : String(value);
          const nullableText = (value) =>
            value === null || value === undefined ? null : String(value);
          columns.push({
            name,
            dataType: String(row[dataTypeIdx] ?? ""),
            typeSchema: textOrEmpty(row[typeSchemaIdx]),
            typeName: textOrEmpty(row[typeNameIdx]),
            typeKind: textOrEmpty(row[typeKindIdx]),
            elemTypeSchema: textOrEmpty(row[elemSchemaIdx]),
            elemTypeName: textOrEmpty(row[elemNameIdx]),
            elemTypeKind: textOrEmpty(row[elemKindIdx]),
            notNull: toPgBool(row[notNullIdx]),
            identity: textOrEmpty(row[identityIdx]),
            generated: textOrEmpty(row[generatedIdx]),
            defaultExpr: nullableText(row[defaultExprIdx]),
            collationName: textOrEmpty(row[collationIdx]),
            comment: nullableText(row[commentIdx]),
          });
        }
        tableColumns.set(table, columns);
      }

      const enumMap = new Map();
      if (includeSchema) {
        const res = await execSql(
          `SELECT t.typname AS name, e.enumlabel AS label
FROM pg_type t
JOIN pg_namespace n ON n.oid = t.typnamespace
JOIN pg_enum e ON e.enumtypid = t.oid
WHERE n.nspname = ${schemaLiteral}
  AND t.typtype = 'e'
ORDER BY t.typname, e.enumsortorder`,
          normalizeResult
        );
        const nameIdx = columnIndex(res.columns, ["name"], 0);
        const labelIdx = columnIndex(res.columns, ["label"], 1);
        for (const row of res.rows) {
          const name = String(row[nameIdx] ?? "");
          if (!name) continue;
          if (!enumMap.has(name)) enumMap.set(name, []);
          const label = row[labelIdx];
          if (label !== null && label !== undefined) enumMap.get(name).push(String(label));
        }
      }

      const usedEnumNames = new Set();
      for (const cols of tableColumns.values()) {
        for (const col of cols) {
          if (col.typeSchema === schemaName && col.typeKind === "e") {
            usedEnumNames.add(col.typeName);
          }
          if (col.elemTypeSchema === schemaName && col.elemTypeKind === "e") {
            usedEnumNames.add(col.elemTypeName);
          }
        }
      }
      const exportedEnumNames = new Set();
      if (wholeDb) {
        for (const name of enumMap.keys()) exportedEnumNames.add(name);
      } else {
        for (const name of usedEnumNames) {
          if (enumMap.has(name)) exportedEnumNames.add(name);
        }
      }
      const emittedEnums = Array.from(enumMap.entries())
        .filter(([name]) => exportedEnumNames.has(name))
        .map(([name, labels]) => ({ name, labels }));

      if (includeSchema) {
        for (const table of selectedTables) {
          for (const col of tableColumns.get(table) || []) {
            if (col.typeSchema === "pg_catalog") continue;
            const isEnum =
              col.typeSchema === schemaName &&
              col.typeKind === "e" &&
              exportedEnumNames.has(col.typeName);
            const isEnumArray =
              col.elemTypeSchema === schemaName &&
              col.elemTypeKind === "e" &&
              exportedEnumNames.has(col.elemTypeName);
            if (isEnum || isEnumArray) continue;
            throw new Error(`不支持的用户定义类型：${table}.${col.name}`);
          }
        }
      }

      const tablePk = new Map();
      if (includeData) {
        for (const table of selectedTables) {
          const res = await execSql(
            `SELECT a.attname AS name
FROM pg_constraint con
JOIN pg_class c ON c.oid = con.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY (con.conkey)
WHERE n.nspname = ${schemaLiteral}
  AND c.relname = ${postgresSqlLiteral(table)}
  AND con.contype = 'p'
ORDER BY array_position(con.conkey, a.attnum)`,
            normalizeResult
          );
          const nameIdx = columnIndex(res.columns, ["name"], 0);
          tablePk.set(
            table,
            res.rows.map((row) => String(row[nameIdx] ?? "")).filter((name) => name.length > 0)
          );
        }
      }

      const createSequences = [];
      const stateSequences = [];
      if (includeSchema) {
        const res = await execSql(
          `SELECT c.relname AS name,
       format_type(s.seqtypid, NULL) AS data_type,
       s.seqincrement AS increment_by,
       s.seqmin AS min_value,
       s.seqmax AS max_value,
       s.seqstart AS start_with,
       s.seqcache AS cache_size,
       s.seqcycle AS cycle,
       d.deptype AS depend_type,
       owner.relname AS owner_table,
       a.attname AS owner_column
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_sequence s ON s.seqrelid = c.oid
LEFT JOIN pg_depend d ON d.objid = c.oid
  AND d.classid = 'pg_class'::regclass
  AND d.refclassid = 'pg_class'::regclass
  AND d.deptype IN ('a', 'i')
LEFT JOIN pg_class owner ON owner.oid = d.refobjid
LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
WHERE n.nspname = ${schemaLiteral}
  AND c.relkind = 'S'
ORDER BY c.relname`,
          normalizeResult
        );
        const seqIdx = {
          name: columnIndex(res.columns, ["name"], 0),
          dataType: columnIndex(res.columns, ["data_type"], 1),
          incrementBy: columnIndex(res.columns, ["increment_by"], 2),
          minValue: columnIndex(res.columns, ["min_value"], 3),
          maxValue: columnIndex(res.columns, ["max_value"], 4),
          startWith: columnIndex(res.columns, ["start_with"], 5),
          cacheSize: columnIndex(res.columns, ["cache_size"], 6),
          cycle: columnIndex(res.columns, ["cycle"], 7),
          dependType: columnIndex(res.columns, ["depend_type"], 8),
          ownerTable: columnIndex(res.columns, ["owner_table"], 9),
          ownerColumn: columnIndex(res.columns, ["owner_column"], 10),
        };
        const allSequences = [];
        for (const row of res.rows) {
          const name = String(row[seqIdx.name] ?? "");
          if (!name) continue;
          allSequences.push({
            name,
            dataType: String(row[seqIdx.dataType] ?? "bigint"),
            incrementBy: String(row[seqIdx.incrementBy] ?? "1"),
            minValue: String(row[seqIdx.minValue] ?? "1"),
            maxValue: String(row[seqIdx.maxValue] ?? ""),
            startWith: String(row[seqIdx.startWith] ?? "1"),
            cacheSize: String(row[seqIdx.cacheSize] ?? "1"),
            cycle: toPgBool(row[seqIdx.cycle]),
            dependType:
              row[seqIdx.dependType] === null || row[seqIdx.dependType] === undefined
                ? ""
                : String(row[seqIdx.dependType]),
            ownerTable:
              row[seqIdx.ownerTable] === null || row[seqIdx.ownerTable] === undefined
                ? ""
                : String(row[seqIdx.ownerTable]),
            ownerColumn:
              row[seqIdx.ownerColumn] === null || row[seqIdx.ownerColumn] === undefined
                ? ""
                : String(row[seqIdx.ownerColumn]),
            lastValue: "1",
            isCalled: false,
          });
        }
        for (const seq of allSequences) {
          if (!wholeDb) {
            const owned =
              (seq.dependType === "a" || seq.dependType === "i") &&
              seq.ownerTable &&
              selectedSet.has(seq.ownerTable);
            if (!owned) continue;
          }
          stateSequences.push(seq);
          if (seq.dependType !== "i") createSequences.push(seq);
        }
        for (const seq of stateSequences) {
          const stateRes = await execSql(
            `SELECT last_value, is_called FROM ${quoteIdentifier("postgres", seq.name)}`,
            normalizeResult
          );
          if (stateRes.rows.length > 0) {
            const lastValueIdx = columnIndex(stateRes.columns, ["last_value"], 0);
            const isCalledIdx = columnIndex(stateRes.columns, ["is_called"], 1);
            const lastValue = stateRes.rows[0][lastValueIdx];
            seq.lastValue =
              lastValue === null || lastValue === undefined ? "1" : String(lastValue);
            seq.isCalled = toPgBool(stateRes.rows[0][isCalledIdx]);
          }
        }
      }

      const functions = [];
      if (wholeDb && includeSchema) {
        const res = await execSql(
          `SELECT p.oid AS oid,
       p.prokind AS prokind,
       p.proname AS name,
       pg_get_function_identity_arguments(p.oid) AS identity_args,
       pg_get_functiondef(p.oid) AS definition,
       EXISTS (
         SELECT 1 FROM pg_depend d
         WHERE d.objid = p.oid
           AND d.deptype IN ('n', 'a')
           AND (
             (
               d.refclassid = 'pg_class'::regclass
               AND EXISTS (
                 SELECT 1
                 FROM pg_class c
                 JOIN pg_namespace cn ON cn.oid = c.relnamespace
                 WHERE c.oid = d.refobjid
                   AND cn.nspname = ${schemaLiteral}
                   AND c.relkind IN ('r', 'p')
               )
             )
             OR (
               d.refclassid = 'pg_type'::regclass
               AND EXISTS (
                 SELECT 1
                 FROM pg_type t
                 JOIN pg_class c ON c.oid = t.typrelid
                 JOIN pg_namespace cn ON cn.oid = c.relnamespace
                 WHERE t.oid = d.refobjid
                   AND cn.nspname = ${schemaLiteral}
                   AND c.relkind IN ('r', 'p')
               )
             )
           )
       ) AS table_dependent,
       EXISTS (
         SELECT 1 FROM pg_depend d
         WHERE d.objid = p.oid
           AND d.deptype IN ('n', 'a')
           AND (
             (
               d.refclassid = 'pg_class'::regclass
               AND EXISTS (
                 SELECT 1
                 FROM pg_class c
                 JOIN pg_namespace cn ON cn.oid = c.relnamespace
                 WHERE c.oid = d.refobjid
                   AND cn.nspname = ${schemaLiteral}
                   AND c.relkind IN ('v', 'm')
               )
             )
             OR (
               d.refclassid = 'pg_type'::regclass
               AND EXISTS (
                 SELECT 1
                 FROM pg_type t
                 JOIN pg_class c ON c.oid = t.typrelid
                 JOIN pg_namespace cn ON cn.oid = c.relnamespace
                 WHERE t.oid = d.refobjid
                   AND cn.nspname = ${schemaLiteral}
                   AND c.relkind IN ('v', 'm')
               )
             )
           )
       ) AS view_dependent
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = ${schemaLiteral}
  AND p.prokind IN ('f', 'p')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
ORDER BY p.oid`,
          normalizeResult
        );
        const oidIdx = columnIndex(res.columns, ["oid"], 0);
        const prokindIdx = columnIndex(res.columns, ["prokind"], 1);
        const nameIdx = columnIndex(res.columns, ["name"], 2);
        const argsIdx = columnIndex(res.columns, ["identity_args"], 3);
        const defIdx = columnIndex(res.columns, ["definition"], 4);
        const depIdx = columnIndex(res.columns, ["table_dependent"], 5);
        const viewDepIdx = columnIndex(res.columns, ["view_dependent"], 6);
        for (const row of res.rows) {
          const name = String(row[nameIdx] ?? "");
          if (!name) continue;
          functions.push({
            oid: String(row[oidIdx] ?? ""),
            prokind: String(row[prokindIdx] ?? "f"),
            name,
            identityArgs: String(row[argsIdx] ?? ""),
            definition: String(row[defIdx] ?? ""),
            tableDependent: toPgBool(row[depIdx]),
            viewDependent: toPgBool(row[viewDepIdx]),
          });
        }
        functions.sort((a, b) => {
          const na = Number(a.oid);
          const nb = Number(b.oid);
          if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
          return compareText(a.oid, b.oid);
        });
      }

      const views = [];
      let orderedViews = [];
      if (wholeDb && includeSchema) {
        const res = await execSql(
          `SELECT c.oid AS oid,
       c.relname AS name,
       c.relkind AS relkind,
       pg_get_viewdef(c.oid, true) AS definition
FROM pg_class c
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ${schemaLiteral}
  AND c.relkind IN ('v', 'm')
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
ORDER BY c.relname`,
          normalizeResult
        );
        const oidIdx = columnIndex(res.columns, ["oid"], 0);
        const nameIdx = columnIndex(res.columns, ["name"], 1);
        const relkindIdx = columnIndex(res.columns, ["relkind"], 2);
        const defIdx = columnIndex(res.columns, ["definition"], 3);
        for (const row of res.rows) {
          const name = String(row[nameIdx] ?? "");
          if (!name) continue;
          views.push({
            oid: String(row[oidIdx] ?? ""),
            name,
            relkind: String(row[relkindIdx] ?? "v"),
            definition: String(row[defIdx] ?? ""),
          });
        }
        views.sort((a, b) => compareText(a.name, b.name));
        let viewEdges = [];
        if (views.length > 0) {
          try {
            const depRes = await execSql(
              `SELECT DISTINCT rv.relname AS view_name, dc.relname AS depends_on
FROM pg_rewrite r
JOIN pg_class rv ON rv.oid = r.ev_class
JOIN pg_namespace rn ON rn.oid = rv.relnamespace
JOIN pg_depend d ON d.objid = r.oid AND d.classid = 'pg_rewrite'::regclass
JOIN pg_class dc ON dc.oid = d.refobjid AND d.refclassid = 'pg_class'::regclass
JOIN pg_namespace dn ON dn.oid = dc.relnamespace
WHERE rn.nspname = ${schemaLiteral}
  AND dn.nspname = ${schemaLiteral}
  AND rv.relkind IN ('v', 'm')
  AND dc.relkind IN ('v', 'm')
  AND rv.oid <> dc.oid
ORDER BY rv.relname, dc.relname`,
              normalizeResult
            );
            const viewIdx = columnIndex(depRes.columns, ["view_name"], 0);
            const depIdx = columnIndex(depRes.columns, ["depends_on"], 1);
            viewEdges = depRes.rows.map((row) => [
              String(row[viewIdx] ?? ""),
              String(row[depIdx] ?? ""),
            ]);
          } catch (e) {
            if (abortError) throw e;
            viewEdges = [];
          }
        }
        const orderedNames = sortViewsByDependency(
          views.map((view) => view.name),
          viewEdges
        );
        const viewByName = new Map(views.map((view) => [view.name, view]));
        orderedViews = orderedNames.map((name) => viewByName.get(name)).filter(Boolean);
      }

      const triggers = [];
      if (wholeDb && includeSchema) {
        const res = await execSql(
          `SELECT t.tgname AS name,
       c.relname AS table_name,
       pg_get_triggerdef(t.oid) AS definition
FROM pg_trigger t
JOIN pg_class c ON c.oid = t.tgrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ${schemaLiteral}
  AND NOT t.tgisinternal
ORDER BY t.tgname`,
          normalizeResult
        );
        const nameIdx = columnIndex(res.columns, ["name"], 0);
        const tableIdx = columnIndex(res.columns, ["table_name"], 1);
        const defIdx = columnIndex(res.columns, ["definition"], 2);
        for (const row of res.rows) {
          const name = String(row[nameIdx] ?? "");
          const table = String(row[tableIdx] ?? "");
          if (!name || !table || !selectedSet.has(table)) continue;
          triggers.push({
            name,
            table,
            definition: String(row[defIdx] ?? ""),
          });
        }
        triggers.sort((a, b) => compareText(a.name, b.name));
      }

      const constraints = [];
      const indexes = [];
      if (includeSchema) {
        const constraintRes = await execSql(
          `SELECT c.relname AS table_name,
       con.conname AS name,
       con.contype AS contype,
       pg_get_constraintdef(con.oid, true) AS definition
FROM pg_constraint con
JOIN pg_class c ON c.oid = con.conrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ${schemaLiteral}
  AND con.contype IN ('p', 'u', 'c', 'f')
  AND con.conislocal
  AND con.conparentid = 0
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = con.oid AND d.deptype = 'e')
ORDER BY c.relname, con.conname`,
          normalizeResult
        );
        const cTableIdx = columnIndex(constraintRes.columns, ["table_name"], 0);
        const cNameIdx = columnIndex(constraintRes.columns, ["name"], 1);
        const cTypeIdx = columnIndex(constraintRes.columns, ["contype"], 2);
        const cDefIdx = columnIndex(constraintRes.columns, ["definition"], 3);
        for (const row of constraintRes.rows) {
          const table = String(row[cTableIdx] ?? "");
          const name = String(row[cNameIdx] ?? "");
          if (!table || !name || !selectedSet.has(table)) continue;
          constraints.push({
            table,
            name,
            contype: String(row[cTypeIdx] ?? ""),
            definition: String(row[cDefIdx] ?? ""),
          });
        }
        constraints.sort(
          (a, b) => compareText(a.table, b.table) || compareText(a.name, b.name)
        );
        const indexRes = await execSql(
          `SELECT c.relname AS table_name,
       ic.relname AS index_name,
       pg_get_indexdef(i.indexrelid) AS definition
FROM pg_index i
JOIN pg_class c ON c.oid = i.indrelid
JOIN pg_namespace n ON n.oid = c.relnamespace
JOIN pg_class ic ON ic.oid = i.indexrelid
WHERE n.nspname = ${schemaLiteral}
  AND NOT i.indisprimary
  AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid)
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = i.indexrelid AND d.deptype = 'e')
ORDER BY c.relname, ic.relname`,
          normalizeResult
        );
        const iTableIdx = columnIndex(indexRes.columns, ["table_name"], 0);
        const iNameIdx = columnIndex(indexRes.columns, ["index_name"], 1);
        const iDefIdx = columnIndex(indexRes.columns, ["definition"], 2);
        for (const row of indexRes.rows) {
          const table = String(row[iTableIdx] ?? "");
          const name = String(row[iNameIdx] ?? "");
          if (!table || !name || !selectedSet.has(table)) continue;
          indexes.push({
            table,
            name,
            definition: stripPostgresSchemaPrefix(row[iDefIdx], schemaName),
          });
        }
        indexes.sort((a, b) => compareText(a.table, b.table) || compareText(a.name, b.name));
      }

      await writeText(exportFileHeaderComment("postgres", new Date().toISOString()) + "\n");
      for (const statement of postgresExportHeaderStatements()) {
        await writeText(`${statement}\n`);
        stats.statements += 1;
      }

      if (includeSchema) {
        if (wholeDb) {
          for (const view of [...orderedViews].reverse()) {
            const keyword =
              view.relkind === "m"
                ? "DROP MATERIALIZED VIEW IF EXISTS"
                : "DROP VIEW IF EXISTS";
            await writeText(
              `${keyword} ${quoteIdentifier("postgres", view.name)} CASCADE;\n`
            );
            stats.statements += 1;
          }
          for (const fn of functions) {
            const keyword = fn.prokind === "p" ? "PROCEDURE" : "FUNCTION";
            await writeText(
              `DROP ${keyword} IF EXISTS ${quoteIdentifier("postgres", fn.name)}(${fn.identityArgs}) CASCADE;\n`
            );
            stats.statements += 1;
          }
        }
        for (const table of selectedTables) {
          await writeText(
            `DROP TABLE IF EXISTS ${quoteIdentifier("postgres", table)} CASCADE;\n`
          );
          stats.statements += 1;
        }
        const dropSequences = wholeDb ? createSequences : stateSequences;
        for (const seq of dropSequences) {
          await writeText(
            `DROP SEQUENCE IF EXISTS ${quoteIdentifier("postgres", seq.name)} CASCADE;\n`
          );
          stats.statements += 1;
        }
        if (wholeDb) {
          for (const enumType of emittedEnums) {
            await writeText(
              `DROP TYPE IF EXISTS ${quoteIdentifier("postgres", enumType.name)} CASCADE;\n`
            );
            stats.statements += 1;
          }
        }

        for (const enumType of emittedEnums) {
          const labels = enumType.labels.map((label) => postgresSqlLiteral(label)).join(", ");
          await writeText(
            `CREATE TYPE ${quoteIdentifier("postgres", enumType.name)} AS ENUM (${labels});\n`
          );
          stats.statements += 1;
        }

        for (const seq of createSequences) {
          const cycle = seq.cycle ? " CYCLE" : "";
          await writeText(
            `CREATE SEQUENCE ${quoteIdentifier("postgres", seq.name)} AS ${seq.dataType} INCREMENT BY ${seq.incrementBy} MINVALUE ${seq.minValue} MAXVALUE ${seq.maxValue} START WITH ${seq.startWith} CACHE ${seq.cacheSize}${cycle};\n`
          );
          stats.statements += 1;
        }

        for (const fn of functions.filter(
          (item) => !item.tableDependent && !item.viewDependent
        )) {
          await writeText(`${terminateSqlStatement(fn.definition)}\n`);
          stats.statements += 1;
        }

        for (const table of selectedTables) {
          throwIfAborted();
          stats.tables += 1;
          const cols = tableColumns.get(table) || [];
          const lines = cols.map((col) => {
            let line = `${quoteIdentifier("postgres", col.name)} ${col.dataType}`;
            if (col.collationName) {
              line += ` COLLATE ${quoteIdentifier("postgres", col.collationName)}`;
            }
            if (col.identity === "a") {
              line += " GENERATED ALWAYS AS IDENTITY";
            } else if (col.identity === "d") {
              line += " GENERATED BY DEFAULT AS IDENTITY";
            } else if (col.generated === "s") {
              line += ` GENERATED ALWAYS AS (${col.defaultExpr ?? ""}) STORED`;
            } else if (col.generated === "v") {
              line += ` GENERATED ALWAYS AS (${col.defaultExpr ?? ""}) VIRTUAL`;
            } else if (col.defaultExpr !== null) {
              line += ` DEFAULT ${col.defaultExpr}`;
            }
            if (col.notNull) line += " NOT NULL";
            return `  ${line}`;
          });
          const body = lines.length > 0 ? `\n${lines.join(",\n")}\n` : "";
          await writeText(
            `CREATE TABLE ${quoteIdentifier("postgres", table)} (${body});\n`
          );
          stats.statements += 1;
          const comment = tableComments.get(table);
          if (comment !== undefined) {
            await writeText(
              `COMMENT ON TABLE ${quoteIdentifier("postgres", table)} IS ${postgresSqlLiteral(comment)};\n`
            );
            stats.statements += 1;
          }
          for (const col of cols) {
            if (col.comment === null) continue;
            await writeText(
              `COMMENT ON COLUMN ${quoteIdentifier("postgres", table)}.${quoteIdentifier("postgres", col.name)} IS ${postgresSqlLiteral(col.comment)};\n`
            );
            stats.statements += 1;
          }
        }
      }

      if (includeData) {
        for (const table of selectedTables) {
          throwIfAborted();
          if (!includeSchema) stats.tables += 1;
          const allCols = tableColumns.get(table) || [];
          const cols = allCols.filter((col) => col.generated === "");
          if (cols.length === 0) continue;
          const selectList = cols
            .map((col) => postgresSelectExpression(col.name))
            .join(", ");
          const pkNames = tablePk.get(table) || [];
          const pkIndexes = pkNames.map((name) => cols.findIndex((col) => col.name === name));
          const useKeyset = pkNames.length > 0 && pkIndexes.every((idx) => idx >= 0);
          const quotedTable = quoteIdentifier("postgres", table);
          const pkIdents = pkNames
            .map((name) => quoteIdentifier("postgres", name))
            .join(", ");
          const overridingSystemValue = allCols.some((col) => col.identity === "a");
          const insertColumns = cols.map((col) => col.name);
          let offset = 0;
          let lastPkLiterals = null;
          for (;;) {
            throwIfAborted();
            const sql = useKeyset
              ? lastPkLiterals === null
                ? `SELECT ${selectList} FROM ${quotedTable} ORDER BY ${pkIdents} LIMIT ${EXPORT_PAGE_ROWS}`
                : `SELECT ${selectList} FROM ${quotedTable} WHERE (${pkIdents}) > (${lastPkLiterals.join(", ")}) ORDER BY ${pkIdents} LIMIT ${EXPORT_PAGE_ROWS}`
              : `SELECT ${selectList} FROM ${quotedTable} LIMIT ${EXPORT_PAGE_ROWS} OFFSET ${offset}`;
            const page = await execSql(sql);
            const rows = Array.isArray(page.rows) ? page.rows : [];
            if (rows.length === 0) break;
            const values = rows.map((row) =>
              cols.map((col, index) => {
                const raw = row && index < row.length ? row[index] : null;
                return raw === null || raw === undefined ? "NULL" : String(raw);
              })
            );
            const insertStatements = buildInsertStatements(
              "postgres",
              table,
              insertColumns,
              values,
              { overridingSystemValue }
            );
            for (const statement of insertStatements) {
              await writeText(`${statement}\n`);
              stats.statements += 1;
            }
            stats.rows += rows.length;
            if (rows.length < EXPORT_PAGE_ROWS) break;
            if (useKeyset) {
              const lastRow = rows[rows.length - 1];
              lastPkLiterals = pkNames.map((name, index) => {
                const colIdx = pkIndexes[index];
                const raw = lastRow && colIdx < lastRow.length ? lastRow[colIdx] : null;
                return raw === null || raw === undefined ? "NULL" : String(raw);
              });
            } else {
              offset += rows.length;
            }
          }
        }
      }

      if (wholeDb && includeSchema) {
        for (const fn of functions.filter(
          (item) => item.tableDependent && !item.viewDependent
        )) {
          await writeText(`${terminateSqlStatement(fn.definition)}\n`);
          stats.statements += 1;
        }
      }

      if (includeSchema) {
        for (const constraint of constraints.filter((item) =>
          ["p", "u", "c"].includes(item.contype)
        )) {
          await writeText(
            `ALTER TABLE ${quoteIdentifier("postgres", constraint.table)} ADD CONSTRAINT ${quoteIdentifier("postgres", constraint.name)} ${terminateSqlStatement(constraint.definition)}\n`
          );
          stats.statements += 1;
        }
        for (const index of indexes) {
          await writeText(
            `${String(index.definition).trim().replace(/[\s;]+$/u, "")};\n`
          );
          stats.statements += 1;
        }
        for (const constraint of constraints.filter((item) => item.contype === "f")) {
          await writeText(
            `ALTER TABLE ${quoteIdentifier("postgres", constraint.table)} ADD CONSTRAINT ${quoteIdentifier("postgres", constraint.name)} ${terminateSqlStatement(constraint.definition)}\n`
          );
          stats.statements += 1;
        }

        for (const seq of createSequences) {
          if (seq.dependType !== "a" || !seq.ownerTable || !seq.ownerColumn) continue;
          await writeText(
            `ALTER SEQUENCE ${quoteIdentifier("postgres", seq.name)} OWNED BY ${quoteIdentifier("postgres", seq.ownerTable)}.${quoteIdentifier("postgres", seq.ownerColumn)};\n`
          );
          stats.statements += 1;
        }
        for (const seq of stateSequences) {
          const seqLiteral = postgresSqlLiteral(quoteIdentifier("postgres", seq.name));
          await writeText(
            `SELECT pg_catalog.setval(${seqLiteral}, ${seq.lastValue}, ${seq.isCalled ? "true" : "false"});\n`
          );
          stats.statements += 1;
        }

        if (wholeDb) {
          for (const view of orderedViews) {
            const body = String(view.definition ?? "").trim().replace(/[\s;]+$/u, "");
            const quotedView = quoteIdentifier("postgres", view.name);
            if (view.relkind === "m") {
              await writeText(
                `CREATE MATERIALIZED VIEW ${quotedView} AS ${body} WITH NO DATA;\n`
              );
            } else {
              await writeText(`CREATE VIEW ${quotedView} AS ${body};\n`);
            }
            stats.statements += 1;
          }

          for (const fn of functions.filter((item) => item.viewDependent)) {
            await writeText(`${terminateSqlStatement(fn.definition)}\n`);
            stats.statements += 1;
          }

          for (const trigger of triggers) {
            await writeText(
              `DROP TRIGGER IF EXISTS ${quoteIdentifier("postgres", trigger.name)} ON ${quoteIdentifier("postgres", trigger.table)};\n`
            );
            stats.statements += 1;
            await writeText(`${terminateSqlStatement(trigger.definition)}\n`);
            stats.statements += 1;
          }
        }
      }

      await execSql("COMMIT");
      closeClientQuietly();
      for (const statement of postgresExportFooterStatements()) {
        await writeText(`${statement}\n`);
        stats.statements += 1;
      }
    }

    async function executeExport() {
      try {
        throwIfAborted();
        if (await fileExists(localPath)) {
          throw new Error(`目标文件已存在：${localPath}`);
        }
        throwIfAborted();
        await mkdir(dirname(localPath), { recursive: true });
        throwIfAborted();
        tempPath = `${localPath}.tmp-${randomBytes(4).toString("hex")}`;
        stream = createWriteStream(tempPath, { encoding: "utf8" });
        streamClosePromise = new Promise((resolve) => {
          stream.once("close", () => {
            streamClosed = true;
            resolve();
          });
        });
        stream.on("error", (err) => {
          streamError = err;
          if (pendingDrain) pendingDrain.cancel(err);
        });

        client = sqlFactory(url, connection, timeoutSec);
        if (!client || typeof client.unsafe !== "function") {
          throw new Error("数据库驱动客户端无效");
        }
        throwIfAborted();
        const timeoutMs =
          options.timeoutMs !== undefined && Number.isFinite(Number(options.timeoutMs))
            ? Math.max(1, Number(options.timeoutMs))
            : timeoutSec * 1000;
        timer = setTimeout(() => {
          abort(true);
        }, timeoutMs);

        if (kind === "postgres") {
          await exportPostgres();
        } else {
        await execSql("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await execSql("START TRANSACTION READ ONLY");

        await writeText(exportFileHeaderComment("mysql", new Date().toISOString()) + "\n");
        for (const statement of mysqlExportHeaderStatements()) {
          await writeText(`${statement}\n`);
          stats.statements += 1;
        }

        const tableRes = await execSql(
          "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME"
        );
        const tableNameIdx = columnIndex(tableRes.columns, ["TABLE_NAME"], 0);
        const baseTables = tableRes.rows
          .map((row) => String(row[tableNameIdx] ?? ""))
          .filter((name) => name.length > 0);
        const wholeDb = tables.length === 0;
        let selectedTables;
        if (wholeDb) {
          selectedTables = baseTables;
        } else {
          selectedTables = [];
          for (const name of tables) {
            if (!baseTables.includes(name)) {
              const existsRes = await execSql(
                `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ${mysqlStringLiteral(name)} LIMIT 1`
              );
              if (existsRes.rows.length > 0) throw new Error(`不是基础表：${name}`);
              throw new Error(`表不存在：${name}`);
            }
            selectedTables.push(name);
          }
        }

        for (const table of selectedTables) {
          throwIfAborted();
          stats.tables += 1;
          if (includeSchema) {
            await writeText(`DROP TABLE IF EXISTS ${quoteIdentifier("mysql", table)};\n`);
            stats.statements += 1;
            const showRes = await execSql(`SHOW CREATE TABLE ${quoteIdentifier("mysql", table)}`);
            const createSql = pickShowCreateSql(showRes, ["Create Table", "SQL Original Statement"]);
            await writeText(`${terminateSqlStatement(createSql)}\n`);
            stats.statements += 1;
          }
          if (includeData) {
            await exportMysqlTableData(table);
          }
        }

        if (wholeDb && includeSchema) {
          await exportMysqlViews();
          await exportMysqlRoutines();
          await exportMysqlTriggers();
          await exportMysqlEvents();
        }

        throwIfAborted();
        await execSql("COMMIT");
        closeClientQuietly();
        for (const statement of mysqlExportFooterStatements()) {
          await writeText(`${statement}\n`);
          stats.statements += 1;
        }
        }
        throwIfAborted();
        await endStream();
        throwIfAborted();
        if (await fileExists(localPath)) {
          throw new Error(`目标文件已存在：${localPath}`);
        }
        throwIfAborted();
        const completedTemp = tempPath;
        await rename(completedTemp, localPath);
        tempPath = null;
        finish(resultWithStats({ ok: true, error: "", cancelled: false, timedOut: false }));
      } catch (e) {
        if (abortError) return;
        if (finished) return;
        closeClientQuietly(true);
        await destroyStreamAndUnlinkTemp();
        if (abortError || finished) return;
        const message = redactError(errorMessage(e), password).slice(0, 1000);
        finish(resultWithStats({ ok: false, error: message, cancelled: false, timedOut: false }));
      }
    }

    const entry = {
      requestId,
      cancel() {
        if (finished || abortError) return false;
        return abort(false);
      },
    };
    active.set(requestId, entry);
    executeExport().catch((e) => {
      if (finished || abortError) return;
      const message = redactError(errorMessage(e), password).slice(0, 1000);
      finish(resultWithStats({ ok: false, error: message, cancelled: false, timedOut: false }));
    });
    return done;
  }

  async function runImport(input) {
    const checked = validateImportInput(input);
    if (checked.error) {
      return emptyImportResult({ localPath: checked.localPath, error: checked.error });
    }
    const { requestId, kind, localPath, timeoutSec, password, url, connection } = checked;
    if (active.has(requestId)) {
      return emptyImportResult({ localPath, error: "requestId 正在执行中" });
    }

    const stats = {
      bytes: 0,
      statements: 0,
      executed: 0,
      failedStatement: 0,
      failedLine: 0,
      affectedRows: 0,
    };
    let client = null;
    let clientClosed = false;
    let currentQuery = null;
    let timer = null;
    let finished = false;
    let abortError = null;
    let cancelled = false;
    let timedOut = false;
    let resolveDone = null;
    const done = new Promise((resolve) => {
      resolveDone = resolve;
    });

    function closeClientQuietly(force) {
      if (!client || typeof client.close !== "function" || clientClosed) return;
      clientClosed = true;
      try {
        const result = force ? client.close({ timeout: 0 }) : client.close();
        if (result && typeof result.catch === "function") result.catch(() => {});
      } catch {
        if (force) {
          try {
            const result = client.close();
            if (result && typeof result.catch === "function") result.catch(() => {});
          } catch {
            // Best-effort cleanup; the import outcome is already known.
          }
        }
      }
    }

    function cleanupActiveAndTimer() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (active.get(requestId) === entry) active.delete(requestId);
    }

    function finish(result) {
      if (finished) return;
      finished = true;
      cleanupActiveAndTimer();
      resolveDone(result);
    }

    function resultWithStats(overrides) {
      return emptyImportResult({
        localPath,
        bytes: stats.bytes,
        statements: stats.statements,
        executed: stats.executed,
        failedStatement: stats.failedStatement,
        failedLine: stats.failedLine,
        affectedRows: stats.affectedRows,
        ...overrides,
      });
    }

    function throwIfAborted() {
      if (abortError) throw abortError;
    }

    function abort(asTimedOut) {
      if (finished || abortError) return false;
      if (asTimedOut) timedOut = true;
      else cancelled = true;
      abortError = new Error(cancelled ? "导入已取消" : "导入超时");
      const query = currentQuery;
      currentQuery = null;
      if (query && typeof query.cancel === "function") {
        try {
          query.cancel();
        } catch {
          // ignore
        }
      }
      closeClientQuietly(true);
      finish(resultWithStats({ ok: false, error: "", cancelled, timedOut }));
      return true;
    }

    async function executeStatement(statement) {
      throwIfAborted();
      if (!client) {
        const created = sqlFactory(url, connection, timeoutSec);
        if (!created || typeof created.unsafe !== "function") {
          throw new Error("数据库驱动客户端无效");
        }
        client = created;
        throwIfAborted();
      }
      stats.statements += 1;
      const index = stats.statements;
      let result;
      let query = null;
      try {
        query = client.unsafe(statement.text);
        currentQuery = query;
        result = await query;
      } catch (e) {
        if (currentQuery === query) currentQuery = null;
        if (abortError) throw abortError;
        stats.failedStatement = index;
        stats.failedLine = statement.line;
        throw e;
      }
      if (currentQuery === query) currentQuery = null;
      throwIfAborted();
      stats.executed += 1;
      stats.affectedRows += resultAffectedRows(result);
    }

    async function executeImport() {
      let initialFileSize = null;
      try {
        const info = await stat(localPath);
        if (info && info.isFile()) initialFileSize = info.size;
      } catch {
        // iterateSqlFileText reports the fixed READ_FAILED error.
      }
      try {
        throwIfAborted();
        const splitter = createStatementSplitter(kind);
        for await (const chunk of iterateSqlFileText(localPath)) {
          throwIfAborted();
          stats.bytes += Buffer.byteLength(chunk, "utf8");
          const statements = splitter.push(chunk);
          for (const statement of statements) {
            await executeStatement(statement);
          }
          throwIfAborted();
        }
        throwIfAborted();
        const tail = splitter.end();
        for (const statement of tail) {
          await executeStatement(statement);
        }
        throwIfAborted();
        if (stats.statements === 0) {
          finish(resultWithStats({ ok: false, error: IMPORT_EMPTY_FILE_MESSAGE }));
          return;
        }
        // iterateSqlFileText strips a leading BOM, so restore the raw file size
        // once the whole file has been validated and read.
        if (initialFileSize !== null && initialFileSize > stats.bytes) {
          stats.bytes = initialFileSize;
        }
        closeClientQuietly();
        finish(resultWithStats({ ok: true, error: "", cancelled: false, timedOut: false }));
      } catch (e) {
        if (abortError || finished) return;
        closeClientQuietly(true);
        if (abortError || finished) return;
        const fileError = importFileErrorMessage(e);
        const error =
          fileError !== null ? fileError : redactError(errorMessage(e), password).slice(0, 1000);
        finish(resultWithStats({ ok: false, error, cancelled: false, timedOut: false }));
      } finally {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (active.get(requestId) === entry) active.delete(requestId);
        closeClientQuietly();
      }
    }

    const entry = {
      requestId,
      cancel() {
        if (finished || abortError) return false;
        return abort(false);
      },
    };
    active.set(requestId, entry);

    const timeoutMs =
      options.timeoutMs !== undefined && Number.isFinite(Number(options.timeoutMs))
        ? Math.max(1, Number(options.timeoutMs))
        : timeoutSec * 1000;
    timer = setTimeout(() => {
      abort(true);
    }, timeoutMs);

    executeImport().catch((e) => {
      if (finished || abortError) return;
      const error = redactError(errorMessage(e), password).slice(0, 1000);
      finish(resultWithStats({ ok: false, error, cancelled: false, timedOut: false }));
    });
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

  return { status, runQuery, runExport, runImport, cancelQuery, cancelAll };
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
