// Metadata queries used by the db_schema tool (CommonJS mirror of
// src/lib/schema-sql.js for the GUI runtime).

const { msg } = require("./messages.js");

function escapeLiteral(value, backslashEscapes) {
  let text = String(value ?? "");
  if (backslashEscapes) text = text.replace(/\\/g, "\\\\");
  return text.replace(/'/g, "''");
}

function buildSchemaSql(kind, table) {
  const rawTable = String(table ?? "");
  if (/[\x00-\x1f\x7f]/.test(rawTable)) {
    throw new Error(msg("errors.tableControl", "表名不能包含控制字符"));
  }
  const tableName = rawTable.trim();

  if (kind === "mysql") {
    if (!tableName) {
      return (
        "SELECT table_name, table_type, engine, table_rows " +
        "FROM information_schema.tables " +
        "WHERE table_schema = DATABASE() " +
        "ORDER BY table_name LIMIT 200"
      );
    }
    return (
      "SELECT column_name, column_type, is_nullable, column_default, column_key, extra, column_comment " +
      "FROM information_schema.columns " +
      `WHERE table_schema = DATABASE() AND table_name = '${escapeLiteral(tableName, true)}' ` +
      "ORDER BY ordinal_position LIMIT 500"
    );
  }

  if (kind === "postgres") {
    if (!tableName) {
      return (
        "SELECT table_schema, table_name, table_type " +
        "FROM information_schema.tables " +
        "WHERE table_schema NOT IN ('pg_catalog', 'information_schema') " +
        "ORDER BY table_schema, table_name LIMIT 200"
      );
    }
    return (
      "SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default " +
      "FROM information_schema.columns " +
      `WHERE table_name = '${escapeLiteral(tableName, false)}' ` +
      "AND table_schema NOT IN ('pg_catalog', 'information_schema') " +
      "ORDER BY table_schema, ordinal_position LIMIT 500"
    );
  }

  throw new Error(
    msg("errors.unsupportedDbKind", "不支持的数据库类型：{{kind}}", { kind: String(kind) })
  );
}

module.exports = { buildSchemaSql };
