import test from "node:test";
import assert from "node:assert/strict";
import guiSchema from "../gui/lib/schema.js";
import guiParse from "../gui/lib/parse.js";
import { buildSchemaSql as serverBuildSchemaSql } from "../src/lib/schema-sql.js";

test("gui buildSchemaSql matches the server implementation", () => {
  for (const kind of ["mysql", "postgres"]) {
    for (const table of [undefined, "", "users", "it's", "x\\'; DROP TABLE t; -- "]) {
      assert.equal(guiSchema.buildSchemaSql(kind, table), serverBuildSchemaSql(kind, table));
    }
  }
  assert.throws(() => guiSchema.buildSchemaSql("oracle"), /不支持的数据库类型：oracle/);
});

test("gui formatDbRows renders tab-separated operation output", () => {
  assert.equal(
    guiParse.formatDbRows(["id", "name"], [["1", "alice"], [null, "bob"]]),
    "id\tname\n1\talice\nNULL\tbob\n"
  );
  assert.equal(guiParse.formatDbRows([], []), "");
  assert.equal(guiParse.formatDbRows(["a"], []), "a\n");
});
