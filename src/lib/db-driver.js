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
  quoteIdentifier,
  stripMysqlDefiner,
  wrapMysqlDelimiter,
} from "./sql-dump.js";
import { MAX_SQL_FILE_BYTES } from "./sql-file.js";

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
    if (kind !== "mysql") {
      return emptyExportResult({ localPath, error: "暂不支持导出该数据库类型" });
    }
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

    async function execSql(sql) {
      throwIfAborted();
      if (!client) throw new Error("数据库驱动客户端无效");
      const query = client.unsafe(sql);
      currentQuery = query;
      try {
        const result = await query;
        throwIfAborted();
        return normalizeExportResult(result);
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
        if (extra.toUpperCase().includes("GENERATED")) continue;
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

  return { status, runQuery, runExport, cancelQuery, cancelAll };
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
