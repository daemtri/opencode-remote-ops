import test from "node:test";
import assert from "node:assert/strict";
import guiSchema from "../gui/lib/schema.js";
import guiParse from "../gui/lib/parse.js";
import { buildSchemaSql as serverBuildSchemaSql } from "../src/lib/schema-sql.js";
import { parseMysqlBatch as serverParseMysql, parsePsqlCsv as serverParsePsql } from "../src/lib/parse.js";

test("gui buildSchemaSql matches the server implementation", () => {
  for (const kind of ["mysql", "postgres"]) {
    for (const table of [undefined, "", "users", "it's", "x\\'; DROP TABLE t; -- "]) {
      assert.equal(guiSchema.buildSchemaSql(kind, table), serverBuildSchemaSql(kind, table));
    }
  }
  assert.throws(() => guiSchema.buildSchemaSql("oracle"), /Unsupported/);
});

test("gui mysql and psql parsers match the server implementation", () => {
  const mysqlOut = "id\tname\tnote\n1\talice\t\n2\tbob\thello\n";
  assert.deepEqual(guiParse.parseMysqlBatch(mysqlOut), serverParseMysql(mysqlOut));
  assert.deepEqual(guiParse.parseMysqlBatch(""), { columns: [], rows: [] });

  const psqlOut = 'id,name,note\n1,"alice, a","line1\nline2"\n2,bob,"say ""hi"""\n';
  assert.deepEqual(guiParse.parsePsqlCsv(psqlOut), serverParsePsql(psqlOut));
  assert.deepEqual(guiParse.parsePsqlCsv(""), { columns: [], rows: [] });
});

test("gui formatDbRows renders tab-separated operation output", () => {
  assert.equal(
    guiParse.formatDbRows(["id", "name"], [["1", "alice"], [null, "bob"]]),
    "id\tname\n1\talice\nNULL\tbob\n"
  );
  assert.equal(guiParse.formatDbRows([], []), "");
  assert.equal(guiParse.formatDbRows(["a"], []), "a\n");
});
