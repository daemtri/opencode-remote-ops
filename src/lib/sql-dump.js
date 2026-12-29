// Pure SQL dump helpers: identifier/literal quoting, column expressions,
// INSERT batching and export header/footer statements for MySQL/PostgreSQL.

export const EXPORT_PAGE_ROWS = 500;
export const EXPORT_INSERT_MAX_ROWS = 200;
export const EXPORT_INSERT_MAX_CHARS = 512 * 1024;

const MYSQL_BINARY_TYPES = new Set([
  "binary",
  "varbinary",
  "tinyblob",
  "blob",
  "mediumblob",
  "longblob",
]);

const MYSQL_NUMERIC_TYPES = new Set([
  "tinyint",
  "smallint",
  "mediumint",
  "int",
  "integer",
  "bigint",
  "decimal",
  "numeric",
  "float",
  "double",
  "real",
  "year",
]);

const MYSQL_DATE_TYPES = new Set(["date", "datetime", "timestamp", "time"]);

const MYSQL_TEXT_TYPES = new Set([
  "char",
  "varchar",
  "tinytext",
  "text",
  "mediumtext",
  "longtext",
  "enum",
  "set",
  "json",
]);

const MYSQL_NUMERIC_LITERAL_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

// Matches DEFINER=<user>@<host> with backtick, single/double quoted or
// unquoted user/host, including surrounding horizontal whitespace.
const MYSQL_DEFINER_RE =
  /[ \t]*\bDEFINER[ \t]*=[ \t]*(?:`(?:[^`]|``)*`|'(?:[^']|''|\\')*'|"(?:[^"]|""|\\")*"|[^\s@;]+)[ \t]*@[ \t]*(?:`(?:[^`]|``)*`|'(?:[^']|''|\\')*'|"(?:[^"]|""|\\")*"|[^\s;,()]+)[ \t]*/gi;

function normalizeType(dataType) {
  return String(dataType).trim().toLowerCase();
}

export function quoteIdentifier(kind, name) {
  const text = String(name);
  if (kind === "mysql") return `\`${text.replace(/`/g, "``")}\``;
  if (kind === "postgres") return `"${text.replace(/"/g, '""')}"`;
  throw new TypeError(`unsupported SQL dialect: ${String(kind)}`);
}

export function mysqlStringLiteral(value) {
  const escaped = String(value)
    .replace(/\\/g, "\\\\")
    .replace(/\u0000/g, "\\0")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/\u001a/g, "\\Z");
  return `'${escaped}'`;
}

export function mysqlSelectExpression(columnName, dataType) {
  const type = normalizeType(dataType);
  const column = quoteIdentifier("mysql", columnName);
  if (MYSQL_BINARY_TYPES.has(type)) return `HEX(${column})`;
  if (type === "bit") return `CAST(CAST(${column} AS UNSIGNED) AS CHAR)`;
  if (MYSQL_NUMERIC_TYPES.has(type) || MYSQL_DATE_TYPES.has(type)) {
    return `CAST(${column} AS CHAR)`;
  }
  if (MYSQL_TEXT_TYPES.has(type)) return column;
  throw new Error(`不支持导出的列类型：${columnName} (${type})`);
}

export function mysqlCellLiteral(value, dataType) {
  if (value === null || value === undefined) return "NULL";
  const type = normalizeType(dataType);
  if (MYSQL_BINARY_TYPES.has(type)) {
    return `X'${String(value)}'`;
  }
  if (type === "bit" || MYSQL_NUMERIC_TYPES.has(type)) {
    const text = String(value);
    return MYSQL_NUMERIC_LITERAL_RE.test(text) ? text : mysqlStringLiteral(text);
  }
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return mysqlStringLiteral(text);
}

export function postgresSelectExpression(columnName) {
  return `quote_literal(${quoteIdentifier("postgres", columnName)}::text)`;
}

export function buildInsertStatements(kind, table, columns, rows, options = {}) {
  const rowList = Array.isArray(rows) ? rows : [];
  if (rowList.length === 0) return [];

  const columnList = (Array.isArray(columns) ? columns : [])
    .map((column) => quoteIdentifier(kind, column))
    .join(", ");
  const overriding =
    kind === "postgres" && options && options.overridingSystemValue === true
      ? " OVERRIDING SYSTEM VALUE"
      : "";
  const prefix = `INSERT INTO ${quoteIdentifier(kind, table)} (${columnList})${overriding} VALUES `;
  const baseLength = prefix.length + 1; // Trailing semicolon.

  const statements = [];
  let batch = [];
  let batchLength = baseLength;

  const flush = () => {
    if (batch.length === 0) return;
    statements.push(`${prefix}${batch.join(",")};`);
    batch = [];
    batchLength = baseLength;
  };

  for (const row of rowList) {
    const values = Array.isArray(row) ? row : [row];
    const tuple = `(${values.join(", ")})`;
    const addition = tuple.length + (batch.length > 0 ? 1 : 0);
    if (
      batch.length > 0 &&
      (batch.length >= EXPORT_INSERT_MAX_ROWS || batchLength + addition > EXPORT_INSERT_MAX_CHARS)
    ) {
      flush();
    }
    batch.push(tuple);
    batchLength += tuple.length + (batch.length > 1 ? 1 : 0);
  }
  flush();
  return statements;
}

export function mysqlExportHeaderStatements() {
  return [
    "SET NAMES utf8mb4;",
    "SET @OLD_SQL_MODE=@@SQL_MODE;",
    "SET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';",
    "SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS;",
    "SET FOREIGN_KEY_CHECKS=0;",
    "SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS;",
    "SET UNIQUE_CHECKS=0;",
  ];
}

export function mysqlExportFooterStatements() {
  return [
    "SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS;",
    "SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS;",
    "SET SQL_MODE=@OLD_SQL_MODE;",
  ];
}

export function postgresExportHeaderStatements() {
  return [
    "SET statement_timeout = 0;",
    "SET lock_timeout = 0;",
    "SET standard_conforming_strings = on;",
    "SET check_function_bodies = false;",
    "BEGIN;",
  ];
}

export function postgresExportFooterStatements() {
  return ["COMMIT;"];
}

export function exportFileHeaderComment(kind, exportedAtIso) {
  return `-- Remote Ops SQL export\n-- exportedAt: ${exportedAtIso}\n-- kind: ${kind}\n`;
}

export function stripMysqlDefiner(sql) {
  const input = String(sql ?? "");
  return input.replace(MYSQL_DEFINER_RE, (match, offset, whole) => {
    const before = offset > 0 ? whole[offset - 1] : undefined;
    const after = offset + match.length < whole.length ? whole[offset + match.length] : undefined;
    if (
      before === undefined ||
      before === "\n" ||
      before === "\r" ||
      before === "(" ||
      before === ","
    ) {
      return "";
    }
    if (
      after === undefined ||
      after === "\n" ||
      after === "\r" ||
      after === ")" ||
      after === ";" ||
      after === ","
    ) {
      return "";
    }
    return " ";
  });
}

export function wrapMysqlDelimiter(statement) {
  const body = String(statement ?? "").replace(/[\s;]+$/u, "");
  return `DELIMITER ;;\n${body};;\nDELIMITER ;\n`;
}
