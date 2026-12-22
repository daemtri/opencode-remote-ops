import test from "node:test";
import assert from "node:assert/strict";
import { buildSchemaSql } from "../src/lib/schema-sql.js";

test("buildSchemaSql lists MySQL tables", () => {
  const sql = buildSchemaSql("mysql", "");
  assert.match(sql, /information_schema\.tables/);
  assert.match(sql, /DATABASE\(\)/);
});

test("buildSchemaSql lists PostgreSQL tables and skips system schemas", () => {
  const sql = buildSchemaSql("postgres", "");
  assert.match(sql, /information_schema\.tables/);
  assert.match(sql, /pg_catalog/);
});

test("buildSchemaSql escapes quotes in table names", () => {
  const sql = buildSchemaSql("postgres", "users'; DROP TABLE x; --");
  assert.ok(sql.includes("table_name = 'users''; DROP TABLE x; --'"));
  assert.equal((sql.match(/DROP TABLE/g) || []).length, 1);
});

test("buildSchemaSql escapes MySQL backslashes and quotes against injection", () => {
  const sql = buildSchemaSql("mysql", "x\\'; DROP TABLE t; -- ");
  const expected = "table_name = 'x" + "\\\\" + "''; DROP TABLE t; --'";
  assert.ok(sql.includes(expected), sql);
  assert.equal((sql.match(/DROP TABLE/g) || []).length, 1);
  assert.throws(() => buildSchemaSql("mysql", "users\nDROP TABLE t"), /控制字符/);
  assert.throws(() => buildSchemaSql("postgres", "users\0"), /控制字符/);
});

test("buildSchemaSql rejects unsupported kinds", () => {
  assert.throws(() => buildSchemaSql("oracle", ""), /unsupported/i);
});
