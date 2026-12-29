import test from "node:test";
import assert from "node:assert/strict";
import {
  EXPORT_PAGE_ROWS,
  EXPORT_INSERT_MAX_ROWS,
  EXPORT_INSERT_MAX_CHARS,
  quoteIdentifier,
  mysqlStringLiteral,
  mysqlSelectExpression,
  mysqlCellLiteral,
  postgresSelectExpression,
  buildInsertStatements,
  mysqlExportHeaderStatements,
  mysqlExportFooterStatements,
  postgresExportHeaderStatements,
  postgresExportFooterStatements,
  exportFileHeaderComment,
  stripMysqlDefiner,
  wrapMysqlDelimiter,
} from "../src/lib/sql-dump.js";

test("identifier quoting and MySQL string escaping", () => {
  assert.equal(quoteIdentifier("mysql", "a`b"), "`a``b`");
  assert.equal(quoteIdentifier("postgres", 'a"b'), '"a""b"');
  assert.equal(mysqlStringLiteral("a'b\"c\\d\n\r\0\x1a"), "'a\\'b\\\"c\\\\d\\n\\r\\0\\Z'");
  assert.equal(stripMysqlDefiner("CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW `v` AS select 1"), "CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v` AS select 1");
  assert.equal(stripMysqlDefiner("CREATE DEFINER=user@host TRIGGER trg BEFORE INSERT ON t FOR EACH ROW SET @a=1"), "CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW SET @a=1");
  assert.equal(wrapMysqlDelimiter("CREATE PROCEDURE p() BEGIN SELECT 1; END"), "DELIMITER ;;\nCREATE PROCEDURE p() BEGIN SELECT 1; END;;\nDELIMITER ;\n");
});

test("MySQL select expressions and cell literals cover all supported types", () => {
  assert.equal(mysqlSelectExpression("b", "blob"), "HEX(`b`)");
  assert.equal(mysqlSelectExpression("f", "bit"), "CAST(CAST(`f` AS UNSIGNED) AS CHAR)");
  assert.equal(mysqlSelectExpression("id", "bigint"), "CAST(`id` AS CHAR)");
  assert.equal(mysqlSelectExpression("d", "datetime"), "CAST(`d` AS CHAR)");
  assert.equal(mysqlSelectExpression("j", "json"), "`j`");
  assert.throws(() => mysqlSelectExpression("g", "geometry"), /不支持导出的列类型：g \(geometry\)/);
  assert.equal(mysqlCellLiteral(null, "int"), "NULL");
  assert.equal(mysqlCellLiteral("00ff", "blob"), "X'00ff'");
  assert.equal(mysqlCellLiteral("42", "bigint"), "42");
  assert.equal(mysqlCellLiteral("not a number", "int"), "'not a number'");
  assert.equal(mysqlCellLiteral("2026-01-01 00:00:00", "datetime"), "'2026-01-01 00:00:00'");
  assert.equal(mysqlCellLiteral({ a: 1 }, "json"), "'{\\\"a\\\":1}'");
  assert.equal(postgresSelectExpression("na\"me"), 'quote_literal("na""me"::text)');
});

test("INSERT batching and export header/footer statements", () => {
  const rows = Array.from({ length: 201 }, (_, i) => [String(i), `'n${i}'`]);
  const stmts = buildInsertStatements("mysql", "t", ["id", "name"], rows);
  assert.equal(stmts.length, 2);
  assert.match(stmts[0], /^INSERT INTO `t` \(`id`, `name`\) VALUES \(0, 'n0'\),/);
  assert.equal(stmts[1].match(/VALUES/g).length, 1);
  assert.match(buildInsertStatements("postgres", "t", ["id"], [["1"]], { overridingSystemValue: true })[0], /^INSERT INTO "t" \("id"\) OVERRIDING SYSTEM VALUE VALUES \(1\);$/);
  assert.equal(mysqlExportHeaderStatements().length, 7);
  assert.deepEqual(mysqlExportFooterStatements(), ["SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS;", "SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS;", "SET SQL_MODE=@OLD_SQL_MODE;"]);
  assert.deepEqual(postgresExportHeaderStatements().slice(-1), ["BEGIN;"]);
  assert.equal(exportFileHeaderComment("mysql", "2026-12-29T00:00:00.000Z"), "-- Remote Ops SQL export\n-- exportedAt: 2026-12-29T00:00:00.000Z\n-- kind: mysql\n");
});

test("export constants and dialect helpers validate inputs", () => {
  assert.equal(EXPORT_PAGE_ROWS, 500);
  assert.equal(EXPORT_INSERT_MAX_ROWS, 200);
  assert.equal(EXPORT_INSERT_MAX_CHARS, 512 * 1024);
  assert.equal(quoteIdentifier("mysql", "plain"), "`plain`");
  assert.equal(quoteIdentifier("postgres", "plain"), '"plain"');
  assert.throws(() => quoteIdentifier("oracle", "x"), TypeError);
  assert.equal(mysqlCellLiteral(undefined, "int"), "NULL");
  assert.equal(mysqlCellLiteral("", "blob"), "X''");
  assert.equal(mysqlCellLiteral("AbCd", "varbinary"), "X'AbCd'");
  assert.equal(mysqlCellLiteral("-12.5e+2", "decimal"), "-12.5e+2");
  assert.equal(mysqlCellLiteral(".5", "double"), ".5");
  assert.equal(mysqlCellLiteral("NaN", "float"), "'NaN'");
  assert.equal(mysqlCellLiteral(7, "tinyint"), "7");
  assert.equal(mysqlCellLiteral("it's", "text"), "'it\\'s'");
  assert.equal(mysqlCellLiteral("a\"b", "varchar"), "'a\\\"b'");
  assert.equal(mysqlCellLiteral([1, "x"], "json"), "'[1,\\\"x\\\"]'");
  assert.equal(mysqlCellLiteral("0", "bit"), "0");
});

test("MySQL select expressions normalize types and reject unsupported columns", () => {
  for (const type of ["binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob"]) {
    assert.equal(mysqlSelectExpression("c", ` ${type.toUpperCase()} `), "HEX(`c`)");
  }
  for (const type of ["tinyint", "smallint", "mediumint", "int", "integer", "bigint", "decimal", "numeric", "float", "double", "real", "year", "date", "datetime", "timestamp", "time"]) {
    assert.equal(mysqlSelectExpression("c", type), "CAST(`c` AS CHAR)");
  }
  for (const type of ["char", "varchar", "tinytext", "text", "mediumtext", "longtext", "enum", "set", "json"]) {
    assert.equal(mysqlSelectExpression("c", type), "`c`");
  }
  for (const type of ["geometry", "point", "linestring", "polygon", "multipoint", "multilinestring", "multipolygon", "geometrycollection", "custom_type"]) {
    assert.throws(() => mysqlSelectExpression("g", type), new RegExp(`不支持导出的列类型：g \\(${type}\\)`));
  }
});

test("INSERT batching enforces row and character caps", () => {
  const fourHundred = Array.from({ length: 400 }, (_, i) => [String(i)]);
  const split = buildInsertStatements("postgres", "t", ["id"], fourHundred);
  assert.equal(split.length, 2);
  for (const stmt of split) {
    assert.equal(stmt.match(/VALUES/g).length, 1);
    assert.ok(stmt.endsWith(";"));
  }
  assert.ok(split[0].includes("(0),(1),") && split[0].includes("(199);") && !split[0].includes("(200)"));
  assert.ok(split[1].startsWith('INSERT INTO "t" ("id") VALUES (200),') && split[1].endsWith("(399);"));

  const huge = `'${"x".repeat(EXPORT_INSERT_MAX_CHARS)}'`;
  const stmts = buildInsertStatements("mysql", "t", ["v"], [["1"], ["2"], [huge], ["3"], ["4"]]);
  assert.equal(stmts.length, 3);
  assert.match(stmts[0], /^INSERT INTO `t` \(`v`\) VALUES \(1\),\(2\);$/);
  assert.ok(stmts[1].length > EXPORT_INSERT_MAX_CHARS);
  assert.ok(stmts[1].includes(huge));
  assert.match(stmts[2], /^INSERT INTO `t` \(`v`\) VALUES \(3\),\(4\);$/);
  assert.deepEqual(buildInsertStatements("mysql", "t", ["id"], []), []);
  assert.match(
    buildInsertStatements("postgres", "t", ["id"], [["1"]], { overridingSystemValue: false })[0],
    /^INSERT INTO "t" \("id"\) VALUES \(1\);$/
  );
});

test("MySQL header/footer statements and export comments are exact", () => {
  assert.deepEqual(mysqlExportHeaderStatements(), [
    "SET NAMES utf8mb4;",
    "SET @OLD_SQL_MODE=@@SQL_MODE;",
    "SET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';",
    "SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS;",
    "SET FOREIGN_KEY_CHECKS=0;",
    "SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS;",
    "SET UNIQUE_CHECKS=0;",
  ]);
  assert.deepEqual(mysqlExportFooterStatements(), [
    "SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS;",
    "SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS;",
    "SET SQL_MODE=@OLD_SQL_MODE;",
  ]);
  assert.deepEqual(postgresExportHeaderStatements(), [
    "SET statement_timeout = 0;",
    "SET lock_timeout = 0;",
    "SET standard_conforming_strings = on;",
    "SET check_function_bodies = false;",
    "BEGIN;",
  ]);
  assert.deepEqual(postgresExportFooterStatements(), ["COMMIT;"]);
  assert.equal(
    exportFileHeaderComment("postgres", "2026-12-29T01:02:03.000Z"),
    "-- Remote Ops SQL export\n-- exportedAt: 2026-12-29T01:02:03.000Z\n-- kind: postgres\n"
  );
});

test("stripMysqlDefiner handles quoted/unquoted forms and wrapMysqlDelimiter normalizes trailing semicolons", () => {
  assert.equal(
    stripMysqlDefiner("CREATE DEFINER=`us``er`@`local host` PROCEDURE p() SELECT 1"),
    "CREATE PROCEDURE p() SELECT 1"
  );
  assert.equal(
    stripMysqlDefiner("CREATE definer=user@host TRIGGER trg BEFORE INSERT ON t FOR EACH ROW SET @a=1"),
    "CREATE TRIGGER trg BEFORE INSERT ON t FOR EACH ROW SET @a=1"
  );
  assert.equal(
    stripMysqlDefiner("CREATE\nDEFINER=`root`@`localhost` VIEW `v` AS SELECT 1"),
    "CREATE\nVIEW `v` AS SELECT 1"
  );
  assert.equal(
    stripMysqlDefiner("CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v` AS SELECT 1"),
    "CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v` AS SELECT 1"
  );
  assert.equal(
    stripMysqlDefiner("DEFINER=`root`@`localhost` CREATE VIEW `v` AS SELECT 1"),
    "CREATE VIEW `v` AS SELECT 1"
  );
  assert.equal(
    stripMysqlDefiner("CREATE  DEFINER=`root`@`localhost`   VIEW `v` AS SELECT 1"),
    "CREATE VIEW `v` AS SELECT 1"
  );
  assert.equal(
    wrapMysqlDelimiter("CREATE PROCEDURE p() BEGIN SELECT 1; END;"),
    "DELIMITER ;;\nCREATE PROCEDURE p() BEGIN SELECT 1; END;;\nDELIMITER ;\n"
  );
  assert.equal(
    wrapMysqlDelimiter("CREATE PROCEDURE p() BEGIN SELECT 1; END ; \n"),
    "DELIMITER ;;\nCREATE PROCEDURE p() BEGIN SELECT 1; END;;\nDELIMITER ;\n"
  );
});
