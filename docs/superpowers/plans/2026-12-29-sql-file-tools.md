# SQL 文件导出/导入工具（db_export / db_import）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 AI 新增 `db_export`（MySQL/PostgreSQL 整库或指定表导出为流式 `.sql` 文件）与 `db_import`（流式切分并逐条执行 `.sql` 文件，每次强制人工审核）两个工具，复用现有 server 工具 → GUI 任务队列 → 本机 RPC → `Bun.SQL` 驱动链路。

**Architecture:** 纯逻辑放 `src/lib/sql-file.js`（流式切分/分类/扫描）与 `src/lib/sql-dump.js`（方言引用/字面量/INSERT/头部尾部）；`src/lib/db-driver.js` 增加 `runExport` / `runImport`（共享 active 表、超时/取消/脱敏）；`src/server.js` 注册工具与 3 个本地 RPC（`dbImportScan`/`dbExportRun`/`dbImportRun`）；`gui/app.js` 负责路径解析、预检、`forceManual` 人工确认门禁与执行；`gui/init.js` 回退确认弹窗对 `forceManual` 隐藏「始终允许」。

**Tech Stack:** Node >= 20（开发/测试）、`node:test`、ESM（server/src）、CommonJS（gui）；server 运行在 Bun 上用 `Bun.SQL`（测试注入 `sqlFactory` fake）；无新增 npm 依赖。

**Spec:** `docs/superpowers/specs/2026-12-29-sql-file-tools-design.md`

## Global Constraints

- 只改本地 commit，不执行 `git push`（项目约定）。
- 文件大小上限 `MAX_SQL_FILE_BYTES = 1024 * 1024 * 1024`（1 GiB）；单语句上限 `MAX_SQL_STATEMENT_CHARS = 64 * 1024 * 1024`（64M 字符）。
- 导出分页 `EXPORT_PAGE_ROWS = 500`；INSERT 批量上限 `EXPORT_INSERT_MAX_ROWS = 200`、`EXPORT_INSERT_MAX_CHARS = 512 * 1024`。
- `timeoutSec` 工具参数 1..3600，默认 `DEFAULT_SQL_FILE_TIMEOUT_SEC = 600`；工具超时 = `timeoutSec * 1000 + TOOL_TIMEOUT_MARGIN_MS`。
- `tables` 最多 200 项，每项 trim 后 1..128 字符、无控制字符；`db_import` 只支持 `mysql`/`postgres`。
- 导入强制人工审核：`forceManual` 跳过 remembered approval、跳过 AI 审批、不传宿主 `save`、不写 `rememberApproval`、回退弹窗不显示「始终允许」。
- SQL 文件内容（语句文本/数据行）不得进入工具结果、快照、操作流 `summary`/`command`/`stdout`/`stderr`、审计（含 `outputSummary`）、通知或错误文本；只含路径、字节数、统计、语句序号/行号与脱敏错误。
- 8 份 `gui/locales/*.json` 键与占位符必须完全一致；8 份 README + HANDOFF 同步更新。
- 现有 385 个测试必须保持通过；每个任务先写失败测试，再实现，单独 commit。

## Review Focus

1. **只含 psql 元命令或 `COPY ... FROM stdin` 的文件**：预检必须在弹确认框、连接数据库之前失败并给出明确 code/行号，且错误文本不含数据行（Task 1/2/11）。
2. **跨 chunk 边界的多字节 UTF-8 / CRLF / 末尾无分号 / BOM**：切分与扫描结果必须与整块输入一致，不能截断或乱码（Task 1/2/6）。
3. **确认后文件被删除、变超大或变成非法编码**：执行阶段重新校验文件，安全失败、返回明确错误且不崩溃（Task 6）。
4. **`db_import` 遇全局自动审批 + 已存在 `connectionId|db_import|write` 记忆 + 宿主返回 `always`**：仍必须人工确认、不新增记忆、回退弹窗无「始终允许」（Task 11/12）。
5. **含引号、反斜杠、换行、NUL/控制字符、二进制与 JSON 的单元格**：导出字面量必须可被数据库重新解析，不能截断或静默失真（Task 3/4/5）。

---

### Task 1: SQL 流式切分器与语句分类（`src/lib/sql-file.js`）

**Files:**
- Create: `src/lib/sql-file.js`
- Test: `test/sql-file.test.js`

**Interfaces:**
- Produces:
  - `MAX_SQL_FILE_BYTES = 1024 * 1024 * 1024`, `MAX_SQL_STATEMENT_CHARS = 64 * 1024 * 1024`
  - `SqlFileError extends Error`：`new SqlFileError(code, message, line = 0)`，实例带 `code: string`、`line: number`（1 起始，未知为 0）
  - `createStatementSplitter(kind, options = {})`：`kind` 为 `"mysql" | "postgres"`（否则抛 `TypeError`）；`options.maxStatementChars` 默认 `MAX_SQL_STATEMENT_CHARS`；返回 `{ push(chunk: string): Statement[], end(): Statement[] }`，`Statement = { text: string, line: number }`
  - `classifySqlStatement(text: string): "create"|"alter"|"drop"|"truncate"|"delete"|"update"|"insert"|"select"|"other"`

行为要点（与 spec「语句切分器（流式）」一致，plan 中已定死）：
- 新语句开始时跳过前导空白与前导注释，`line` = 首个有效字符所在行（1 起始）；片段内后续注释保留；末尾空白裁剪；纯注释/空白片段丢弃；末尾无分隔符的非空片段在 `end()` 输出。
- MySQL：`'...'`/`"..."` 反斜杠转义 + 重复引号；反引号 `` `...` ``（`` `` `` 转义）；`-- `（后随空白/行尾）与 `#` 行注释；`/* */` 块注释；`/*!...*/` 作为 SQL 保留（不按注释丢弃、内部不切分）；行首（缓冲为空）`DELIMITER <token>` 指令改变分隔符且本身不产生语句；`\r\n` 兼容。
- PostgreSQL：`'...'` 仅 `''` 转义；`E'...'`/`e'...'` 反斜杠转义；`$tag$...$tag$`；`"..."` 双引号标识符；`--`；`/* */` 可嵌套；行首反斜杠行 → `SqlFileError("UNSUPPORTED_META", "不支持 psql 元命令", line)`；语句结束为以 `COPY` 开头且匹配 `\bFROM\s+stdin\b`（忽略大小写）→ `SqlFileError("UNSUPPORTED_COPY", "不支持 PostgreSQL COPY ... FROM stdin 数据块，请使用 INSERT 格式导出（如 pg_dump --inserts）", startLine)`。
- 语句长度超过 `maxStatementChars` → `SqlFileError("STATEMENT_TOO_LARGE", "SQL 语句超过单条大小上限（64M 字符）", startLine)`。
- `classifySqlStatement`：跳过空白与 `/*!digits ... */` 前缀取首个字母关键字大写；`CREATE→create`、`ALTER→alter`、`DROP→drop`、`TRUNCATE→truncate`、`DELETE→delete`、`UPDATE→update`、`INSERT`/`REPLACE→insert`、`SELECT`/`SHOW`/`DESCRIBE`/`DESC`/`EXPLAIN`/`WITH`/`TABLE`/`VALUES→select`，其余（含空串）`→other`。

- [ ] **Step 1: Write failing tests** in `test/sql-file.test.js`:

```js
import test from "node:test";
import assert from "node:assert/strict";
import { createStatementSplitter, classifySqlStatement, SqlFileError } from "../src/lib/sql-file.js";

test("MySQL splitter handles quotes, comments, executable comments and DELIMITER", () => {
  const splitter = createStatementSplitter("mysql");
  const out = [];
  out.push(...splitter.push("-- lead\nSELECT 'a;b', \"c\\\"d\", `e;f` FROM t;\n"));
  out.push(...splitter.push("/*!40101 SET NAMES utf8mb4 */;\n# hash\nDELIMITER $$\n"));
  out.push(...splitter.push("CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND$$\n"));
  out.push(...splitter.push("DELIMITER ;\nSELECT 2"));
  out.push(...splitter.end());
  assert.deepEqual(out.map((s) => s.text), [
    "SELECT 'a;b', \"c\\\"d\", `e;f` FROM t",
    "/*!40101 SET NAMES utf8mb4 */",
    "CREATE PROCEDURE p()\nBEGIN\n  SELECT 1;\nEND",
    "SELECT 2",
  ]);
  assert.deepEqual(out.map((s) => s.line), [2, 3, 6, 11]);
  assert.equal(classifySqlStatement(out[1].text), "other");
  assert.equal(classifySqlStatement("insert into t values (1)"), "insert");
  assert.equal(classifySqlStatement("WITH x AS (SELECT 1) SELECT * FROM x"), "select");
  assert.equal(classifySqlStatement("REPLACE INTO t VALUES (1)"), "insert");
});

test("PostgreSQL splitter handles nested comments, E-strings, dollar quotes and rejects COPY/meta", () => {
  const splitter = createStatementSplitter("postgres");
  const a = splitter.push("/* outer /* inner */ */\nE'a\\'b'::text;\n");
  const b = splitter.push("CREATE FUNCTION f() RETURNS int AS $fn$ SELECT 1; $fn$ LANGUAGE sql;\n");
  const c = splitter.push("/* only comment */\n-- tail\n");
  const d = splitter.end();
  assert.deepEqual([...a, ...b, ...c, ...d].map((s) => s.text), [
    "E'a\\'b'::text",
    "CREATE FUNCTION f() RETURNS int AS $fn$ SELECT 1; $fn$ LANGUAGE sql",
  ]);
  assert.throws(() => createStatementSplitter("postgres").push("COPY public.t (a) FROM stdin;\n"), (e) => e instanceof SqlFileError && e.code === "UNSUPPORTED_COPY" && e.line === 1);
  assert.throws(() => createStatementSplitter("postgres").push("\\connect db\nSELECT 1;"), (e) => e instanceof SqlFileError && e.code === "UNSUPPORTED_META" && e.line === 1);
  assert.throws(() => createStatementSplitter("oracle"), TypeError);
});

test("splitter is invariant across arbitrary chunk boundaries and enforces statement size", () => {
  const sql = "CREATE TABLE t (id INT);\r\nINSERT INTO t VALUES ('a;b''c');\r\nSELECT 2;\r\n";
  const whole = createStatementSplitter("mysql").push(sql);
  const splitter = createStatementSplitter("mysql");
  const parts = [];
  for (let i = 0; i < sql.length; i += 3) parts.push(...splitter.push(sql.slice(i, i + 3)));
  parts.push(...splitter.end());
  assert.deepEqual(parts, whole);
  assert.throws(
    () => createStatementSplitter("mysql", { maxStatementChars: 5 }).push("SELECT 123456;"),
    (e) => e instanceof SqlFileError && e.code === "STATEMENT_TOO_LARGE" && e.line === 1
  );
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/sql-file.test.js`
Expected: FAIL（`sql-file.js` 不存在 / 导出未定义）。

- [ ] **Step 3: Implement `src/lib/sql-file.js`** state-machine splitter + classifier **（仅实现以上导出；`iterateSqlFileText`/`scanSqlFile` 在 Task 2 添加）**。按行为要点逐字符解析，不使用正则回溯解析整段 SQL；缓冲只保留当前语句与当前 chunk。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/sql-file.test.js`
Expected: PASS（3 tests）。

- [ ] **Step 5: Commit**

```bash
git add src/lib/sql-file.js test/sql-file.test.js
git commit -m "feat: add streaming SQL statement splitter"
```

---

### Task 2: SQL 文件流式读取与预检扫描（`iterateSqlFileText` / `scanSqlFile`）

**Files:**
- Modify: `src/lib/sql-file.js`
- Test: `test/sql-file.test.js`

**Interfaces:**
- Produces:
  - `async function* iterateSqlFileText(filePath: string, options = {})`：`options.maxBytes` 默认 `MAX_SQL_FILE_BYTES`。校验常规文件、大小、严格 UTF-8（`TextDecoder("utf-8", { fatal: true })` 流式）、拒绝 NUL、去除开头 BOM；按 64 KiB 块 yield 解码后的字符串。失败抛 `SqlFileError`：`READ_FAILED`（不存在/目录/读取失败）、`FILE_TOO_LARGE`、`INVALID_ENCODING`。
  - `async function scanSqlFile(filePath: string, kind: string, options = {})`：产出 `{ ok: true, bytes, statements, counts: { create, alter, drop, truncate, delete, update, insert, select, other }, destructive }` 或 `{ ok: false, code, error }`；`options` 可透传 `{ maxBytes, maxStatementChars }`。`destructive = (drop + truncate + delete + alter) > 0`。
- 固定中文错误文案（错误对象与 scan 返回一致，不得含 SQL 内容）：
  - `READ_FAILED`: `"读取 SQL 文件失败：文件不存在或不是常规文件"`
  - `FILE_TOO_LARGE`: `"SQL 文件超过大小上限（1 GiB）"`
  - `INVALID_ENCODING`: `"SQL 文件必须是合法的 UTF-8 文本且不能包含 NUL 字符"`
  - `EMPTY_FILE`: `"SQL 文件不包含可执行语句"`
  - `BAD_INPUT`: `"SQL 文件参数无效"`
  - `INTERNAL`: `"扫描 SQL 文件失败"`
  - 其余使用 splitter 的 `SqlFileError` 文案。

- [ ] **Step 1: Write failing tests**（追加到 `test/sql-file.test.js`，用 `mkdtemp`/`writeFile`/`rm` 临时文件）：

```js
test("scanSqlFile summarizes counts, destructive flags and BOM/CRLF files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-sql-"));
  try {
    const file = join(dir, "dump.sql");
    const text = "\uFEFFCREATE TABLE t (id INT);\r\nINSERT INTO t VALUES (1),(2);\r\n-- c\r\nSELECT * FROM t;";
    await writeFile(file, text, "utf8");
    const scanned = await scanSqlFile(file, "mysql");
    assert.deepEqual(scanned, {
      ok: true,
      bytes: Buffer.byteLength(text, "utf8"),
      statements: 3,
      counts: { create: 1, alter: 0, drop: 0, truncate: 0, delete: 0, update: 0, insert: 1, select: 1, other: 0 },
      destructive: false,
    });
    const destructive = join(dir, "d.sql");
    await writeFile(destructive, "DROP TABLE t;\nDELETE FROM t;\n", "utf8");
    const d = await scanSqlFile(destructive, "mysql");
    assert.equal(d.destructive, true);
    assert.equal(d.counts.drop, 1);
    assert.equal(d.counts.delete, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("scanSqlFile reports fixed error codes without leaking SQL text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "remote-ops-sql-"));
  try {
    const missing = await scanSqlFile(join(dir, "nope.sql"), "mysql");
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "READ_FAILED");
    const empty = join(dir, "empty.sql");
    await writeFile(empty, "-- only comment\n\n", "utf8");
    assert.equal((await scanSqlFile(empty, "mysql")).code, "EMPTY_FILE");
    const bad = join(dir, "bad.sql");
    await writeFile(bad, Buffer.from([0x53, 0x45, 0x4c, 0x45, 0x43, 0x54, 0x20, 0xc3, 0x28]));
    assert.equal((await scanSqlFile(bad, "mysql")).code, "INVALID_ENCODING");
    const nul = join(dir, "nul.sql");
    await writeFile(nul, Buffer.from("SELECT 1;\u0000", "utf8"));
    assert.equal((await scanSqlFile(nul, "mysql")).code, "INVALID_ENCODING");
    const copy = join(dir, "copy.sql");
    await writeFile(copy, "COPY public.t (a) FROM stdin;\nsecret_data_row\n\\.\n", "utf8");
    const copied = await scanSqlFile(copy, "postgres");
    assert.equal(copied.ok, false);
    assert.equal(copied.code, "UNSUPPORTED_COPY");
    assert.ok(!copied.error.includes("secret_data_row"));
    const bigPath = join(dir, "big.sql");
    await writeFile(bigPath, "SELECT 1;\n" + "x".repeat(20), "utf8");
    const big = await scanSqlFile(bigPath, "mysql", { maxBytes: 10 });
    assert.equal(big.code, "FILE_TOO_LARGE");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/sql-file.test.js`
Expected: FAIL（`scanSqlFile`/`iterateSqlFileText` 未导出）。

- [ ] **Step 3: Implement `iterateSqlFileText` 与 `scanSqlFile`**（`node:fs/promises` `stat`、`node:fs` `createReadStream`；逐块 `TextDecoder(..., { fatal: true }).decode(chunk, { stream: true })`；BOM 仅首块去除；累计 `bytes` 并校验 `maxBytes`；NUL 检查；splitter 计数并累积 counts；错误统一返回 `{ ok:false, code, error }`，不把 SQL 片段拼进 error）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/sql-file.test.js`
Expected: PASS（5 tests）。

- [ ] **Step 5: Commit**

```bash
git add src/lib/sql-file.js test/sql-file.test.js
git commit -m "feat: add streaming SQL file scanner"
```

---

### Task 3: SQL dump 纯函数（`src/lib/sql-dump.js`）

**Files:**
- Create: `src/lib/sql-dump.js`
- Test: `test/sql-dump.test.js`

**Interfaces:**
- Produces:
  - `EXPORT_PAGE_ROWS = 500`, `EXPORT_INSERT_MAX_ROWS = 200`, `EXPORT_INSERT_MAX_CHARS = 512 * 1024`
  - `quoteIdentifier(kind, name): string`（mysql 反引号 + `` ` `` 双写；postgres 双引号 + `"` 双写）
  - `mysqlStringLiteral(value: string): string`（转义顺序：`\`→`\\`、`\0`→`\\0`、`\n`→`\\n`、`\r`→`\\r`、`'`→`\'`、`"`→`\"`、`\x1a`→`\\Z`，外包单引号）
  - `mysqlSelectExpression(columnName: string, dataType: string): string`：
    - binary 集合 `binary,varbinary,tinyblob,blob,mediumblob,longblob` → `HEX(\`c\`)`
    - `bit` → `CAST(CAST(\`c\` AS UNSIGNED) AS CHAR)`
    - 数值集合 `tinyint,smallint,mediumint,int,integer,bigint,decimal,numeric,float,double,real,year` → `CAST(\`c\` AS CHAR)`
    - 日期集合 `date,datetime,timestamp,time` → `CAST(\`c\` AS CHAR)`
    - 文本集合 `char,varchar,tinytext,text,mediumtext,longtext,enum,set,json` → `\`c\``
    - 空间类型 `geometry,point,linestring,polygon,multipoint,multilinestring,multipolygon,geometrycollection` 或未知 → 抛 `Error("不支持导出的列类型：<columnName> (<dataType>)")`
  - `mysqlCellLiteral(value, dataType: string): string`：`null/undefined → "NULL"`；binary 类型（值应为 HEX 字符串）→ `X'<hex>'`（大小写保留/小写均可，空串 `X''`）；bit/数值 → `String(value)`（若数值不匹配 `/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/` 则按 `mysqlStringLiteral(String(value))`）；日期/文本 → `mysqlStringLiteral(value 为对象时 JSON.stringify(value) 否则 String(value))`。
  - `postgresSelectExpression(columnName: string): string` → `` `quote_literal(${quoteIdentifier("postgres", columnName)}::text)` ``
  - `buildInsertStatements(kind, table, columns: string[], rows: string[][], options = {}): string[]`：`rows` 每格已是 SQL 字面量字符串；每批 ≤200 行且 ≤512*1024 字符（按生成语句长度计；单行超限仍单独成句）；MySQL：`INSERT INTO \`t\` (\`c1\`, \`c2\`) VALUES (...),(...);`；PG：`options.overridingSystemValue === true` 时在列清单后加 ` OVERRIDING SYSTEM VALUE`；标识符经 `quoteIdentifier`。
  - `mysqlExportHeaderStatements(): string[]` → 7 条精确语句：`SET NAMES utf8mb4;`、`SET @OLD_SQL_MODE=@@SQL_MODE;`、`SET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';`、`SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS;`、`SET FOREIGN_KEY_CHECKS=0;`、`SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS;`、`SET UNIQUE_CHECKS=0;`
  - `mysqlExportFooterStatements(): string[]` → `SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS;`、`SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS;`、`SET SQL_MODE=@OLD_SQL_MODE;`
  - `postgresExportHeaderStatements(): string[]` → `SET statement_timeout = 0;`、`SET lock_timeout = 0;`、`SET standard_conforming_strings = on;`、`SET check_function_bodies = false;`、`BEGIN;`；`postgresExportFooterStatements()` → `["COMMIT;"]`
  - `exportFileHeaderComment(kind, exportedAtIso: string): string` → `"-- Remote Ops SQL export\n-- exportedAt: " + exportedAtIso + "\n-- kind: " + kind + "\n"`
  - `stripMysqlDefiner(sql: string): string`：移除 `DEFINER=<user>@<host>`（反引号形式 `DEFINER=\`u\`@\`h\`` 与非反引号 `DEFINER=u@h`，连同其前导空格/尾随空格规范化，不破坏 `SQL SECURITY` 等后续 token）
  - `wrapMysqlDelimiter(statement: string): string`：`DELIMITER ;;\n` + 去尾分号后的语句 + `;;\nDELIMITER ;\n`

- [ ] **Step 1: Write failing tests** in `test/sql-dump.test.js`（关键断言）：

```js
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
```

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/sql-dump.test.js`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: Implement `src/lib/sql-dump.js`**（纯函数；类型名统一 `String(dataType).trim().toLowerCase()`；`stripMysqlDefiner` 需同时匹配反引号与非反引号且保留其余空白规范）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/sql-dump.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/lib/sql-dump.js test/sql-dump.test.js
git commit -m "feat: add SQL dump literal and batching helpers"
```

---

### Task 4: `dbDriver.runExport` — 共享骨架 + MySQL 导出（`src/lib/db-driver.js`）

**Files:**
- Modify: `src/lib/db-driver.js`
- Test: `test/db-export.test.js`

**Interfaces:**
- Consumes: Task 3 helpers（`quoteIdentifier`, `mysqlSelectExpression`, `mysqlCellLiteral`, `buildInsertStatements`, `mysqlExportHeaderStatements/Footer`, `exportFileHeaderComment`, `stripMysqlDefiner`, `wrapMysqlDelimiter`, `EXPORT_PAGE_ROWS`）；`defaultSqlFactory`, `buildSqlUrl`, `normalizeResult`, `redactError`, `errorMessage`（同文件既有）。
- Produces: `createDbDriver(options).runExport(input)`，`input = { requestId, kind: "mysql"|"postgres", host, port, username, password, database, localPath, tables: string[] (可为 []), includeSchema: boolean, includeData: boolean, timeoutSec }`；返回：
  `{ ok: boolean, localPath: string, bytes: number, tables: number, rows: number, statements: number, error: string, cancelled: boolean, timedOut: boolean }`
- 驱动内部共享 `active` 表（与 `runQuery` 同表）：`requestId` 重复 → 立即返回 `ok:false,error:"requestId 正在执行中"`；`cancelQuery(requestId)` / `cancelAll()` 可取消导出；超时用 `options.timeoutMs`（若提供，同 `runQuery`）否则 `timeoutSec * 1000`。取消/超时立即 resolve 返回 `cancelled:true`/`timedOut:true`（统计为当前已产出值），后台关闭客户端并清理临时文件。

MySQL 导出流程（与 spec 一致）：
1. 目标已存在（`fs.stat` 成功即可访问）→ 失败 `"目标文件已存在：<localPath>"`（不触碰文件）；`mkdir(dirname, { recursive: true })`；临时文件 `<localPath>.tmp-<8位随机十六进制>`；`createWriteStream(temp, { encoding: "utf8" })`，写函数维护 `bytes`（`Buffer.byteLength(text)`）并在超过 `MAX_SQL_FILE_BYTES` 时失败 `"导出文件超过大小上限（1 GiB）"`；遵守 `drain` 背压。
2. `sqlFactory(url, connection, timeoutSec)` 建客户端（`unsafe` 必须存在）；会话执行但不写入文件/不计 statements：`SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ`、`START TRANSACTION READ ONLY`。
3. 写 `exportFileHeaderComment("mysql", new Date().toISOString())` 空行 + 7 条 header 语句（每条 `;` 结尾 + `\n`，计入 statements）。**无论子集/仅结构/仅数据都写 header/footer**。
4. 表清单：`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME`（用 `normalizeResult` 取列/行；表名取第 0 列）。`tables` 非空时逐名校验：不在 base 清单时再查 `information_schema.TABLES` 是否有该名 → 有则错误 `"不是基础表：<name>"`，无则 `"表不存在：<name>"`；校验通过的表按给定顺序导出，否则按表名排序。整库/子集判定：`tables.length === 0` 为整库。
5. 每表：
   - `includeSchema`：`DROP TABLE IF EXISTS \`t\`;`；`SHOW CREATE TABLE \`t\`` 取 create SQL（结果列名含 `Create Table` 的单元格，去尾分号，确保 `;`）写出（statements+1 each）。
   - `includeData`：查列元数据 `SELECT COLUMN_NAME, DATA_TYPE, EXTRA FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = <mysqlStringLiteral(t)> ORDER BY ORDINAL_POSITION`；`INSERT` 列 = 排除 `EXTRA.toUpperCase().includes("GENERATED")` 的列（保留顺序）；生成 select 表达式 `mysqlSelectExpression(col, dataType)`；主键列查 `SELECT COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = <lit> AND INDEX_NAME = 'PRIMARY' ORDER BY SEQ_IN_INDEX`。分页：有主键 → keyset（首页 `SELECT <exprs> FROM \`t\` ORDER BY <pk> LIMIT 500`；后续 `WHERE (<pkcols>) > (<上一页末行主键字面量>) ORDER BY ... LIMIT 500`，主键字面量用 `mysqlCellLiteral` 按主键列 dataType 生成）；无主键 → `LIMIT 500 OFFSET <n>`。每页行用 `mysqlCellLiteral` 转字面量 → `buildInsertStatements("mysql", table, insertColumns, literals)` 逐条写出（计入 statements）；`rows += page.length`；直到空页或不足一页结束（不足一页直接停止）。
   - 空表无 INSERT。
6. 整库且 `includeSchema`：依次写视图（`SELECT TABLE_NAME FROM information_schema.VIEWS WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME`，按 `information_schema.VIEW_TABLE_USAGE` 的视图→视图依赖拓扑排序，`DROP VIEW IF EXISTS` + `SHOW CREATE VIEW` 去 DEFINER）；例程（`SELECT ROUTINE_TYPE, ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_TYPE, ROUTINE_NAME`；`SHOW CREATE PROCEDURE/FUNCTION` 去 DEFINER，`DROP PROCEDURE/FUNCTION IF EXISTS` + `wrapMysqlDelimiter`）；触发器（`information_schema.TRIGGERS` 当前库按名，`SHOW CREATE TRIGGER` 去 DEFINER，`DROP TRIGGER IF EXISTS` + `wrapMysqlDelimiter`）；事件（`information_schema.EVENTS` 当前库按名，`SHOW CREATE EVENT` 去 DEFINER，`DROP EVENT IF EXISTS` + `wrapMysqlDelimiter`）。每条 DDL/Drop 计 1 statement；`DELIMITER` 行不计。
7. 执行 `COMMIT`（不写入文件）；写 3 条 footer 语句；end stream 等 finish；`rename(temp, localPath)`；返回统计与 `ok:true`。任何失败/取消/超时：destroy stream、unlink temp（catch 忽略）、强关客户端（`close({ timeout: 0 })` 回退 `close()`）、`error = redactError(msg, password).slice(0, 1000)`、保留已累计统计、`ok:false`。

- [ ] **Step 1: Write failing tests** in `test/db-export.test.js`：用 `createDbDriver({ sqlFactory, timeoutMs? })` + 临时目录；fake client `{ unsafe(sql) {...}, close() {...} }` 按 SQL 内容返回 `{ columns, rows }`。测试名与关键断言：

```js
test("exports MySQL schema, data, views, routines, triggers and events atomically", async () => {
  // fixture: table users(id int PK, name varchar) rows [["1","a'b\\c"],["2","bob"]]
  // view v_users (DEFINER=`root`@`localhost`), procedure p_clean (DEFINER), trigger trg_u, event ev_clean
  const res = await driver.runExport({ requestId: "e1", kind: "mysql", host: "h", port: 3306,
    username: "u", password: "pw-secret", database: "app", localPath, tables: [],
    includeSchema: true, includeData: true, timeoutSec: 30 });
  assert.equal(res.ok, true);
  assert.equal(res.tables, 1);
  assert.equal(res.rows, 2);
  assert.equal(res.statements, 21); // 7 header + (drop+create+1 insert) + view(2) + proc(2) + trigger(2) + event(2) + 3 footer
  assert.equal(res.bytes, Buffer.byteLength(await readFile(localPath, "utf8")));
  const text = await readFile(localPath, "utf8");
  assert.match(text, /^-- Remote Ops SQL export\n-- exportedAt: .+\n-- kind: mysql\n/);
  assert.match(text, /SET NAMES utf8mb4;\n/);
  assert.match(text, /DROP TABLE IF EXISTS `users`;\nCREATE TABLE `users`/);
  assert.match(text, /INSERT INTO `users` \(`id`, `name`\) VALUES \('1', 'a\\'b\\\\c'\),\('2', 'bob'\);/);
  assert.match(text, /DROP VIEW IF EXISTS `v_users`;/);
  assert.match(text, /CREATE ALGORITHM=UNDEFINED SQL SECURITY DEFINER VIEW `v_users`/);
  assert.ok(!text.includes("DEFINER="));
  assert.match(text, /DELIMITER ;;\nCREATE PROCEDURE `p_clean`/);
  assert.match(text, /SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS;\n$/);
  assert.ok(!text.includes("pw-secret"));
  const calls = fake.calls.map((c) => c.sql);
  assert.ok(calls.includes("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ"));
  assert.ok(calls.includes("START TRANSACTION READ ONLY"));
  assert.deepEqual((await readdir(dirname(localPath))).filter((n) => n.includes(".tmp-")), []);
  assert.ok(!JSON.stringify(res).includes("pw-secret"));
});
```

另需覆盖（同文件其它 test 或子断言）：
- `MySQL export honors tables subset, includeSchema/includeData combinations and pagination`：`tables:["users"]` 不输出视图/例程/触发器/事件；`includeData:false` 无 `INSERT` 且仍含 header/footer + DROP/CREATE；`includeSchema:false` 无 DROP/CREATE 但有 header/footer + INSERT；第七表列 `b blob` 值 `00ff` → `X'00ff'`、JSON 对象 → 转义字面量；`id int, name varchar` 两页（fake 首页 500 行、次页 1 行）断言第二页 SELECT 含 `WHERE (` 与 `ORDER BY`，无主键表断言第二页 `LIMIT 500 OFFSET 500`。
- `MySQL export rejects existing target, bad tables, spatial columns and cleans up on errors`：目标文件已存在 → `error` 含 `目标文件已存在` 且原内容不变；`tables:["ghost"]` → `表不存在：ghost`；`tables:["v_users"]`（视图）→ `不是基础表：v_users`；列 `g geometry` 且 `includeData:true` → `error` 含 `不支持导出的列类型：users.g (geometry)`，目标文件不存在且目录无 `.tmp-` 残留；`includeData:false` 时 geometry 表成功；fake 抛 `Error("boom pw-secret")` → `error` 含 `[REDACTED]` 不含 `pw-secret` 且清理临时文件。
- `MySQL export supports cancellation, timeout and rejects duplicate requestId`：fake 对某一页返回未决 Promise；`driver.cancelQuery("e2") === true`，结果 `cancelled:true` 且 `close` 被调用、临时文件清理；`createDbDriver({ sqlFactory, timeoutMs: 10 })` 永不 resolve → `timedOut:true`；同一 `requestId` 运行中第二次 `runExport` 返回 `requestId 正在执行中`；`cancelAll()` 覆盖。

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/db-export.test.js`
Expected: FAIL（`runExport` 未定义）。

- [ ] **Step 3: Implement export scaffolding + MySQL branch in `src/lib/db-driver.js`**。复用 `runQuery` 的 active/超时/取消模式；写文件 helper 统一检查字节上限与背压；`normalizeResult` 结果取列名（`result.columns`）与行；`SHOW CREATE ...` 用列名候选（`Create Table`/`Create View`/`Create Procedure`/`Create Function`/`SQL Original Statement`/`Create Event`，大小写不敏感 contains 匹配）容错取值。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/db-export.test.js`
Expected: PASS；并跑 `node --test test/db-driver.test.js` 确认原有测试全绿。

- [ ] **Step 5: Commit**

```bash
git add src/lib/db-driver.js test/db-export.test.js
git commit -m "feat: add MySQL SQL export driver"
```

---

### Task 5: `dbDriver.runExport` — PostgreSQL 导出

**Files:**
- Modify: `src/lib/db-driver.js`
- Test: `test/db-export.test.js`

**Interfaces:**
- Consumes: Task 3（`quoteIdentifier`, `postgresSelectExpression`, `buildInsertStatements`, `postgresExportHeaderStatements/Footer`, `exportFileHeaderComment`, `EXPORT_PAGE_ROWS`）、Task 4 导出骨架（active/超时/取消/临时文件/目标存在检查/字节上限/统计）。
- Produces: 同一 `runExport` 的 `kind === "postgres"` 分支；输出符合 spec「PostgreSQL」顺序（Header → Drop 段 → Enum → 无表依赖函数 → 序列 → 表 → 数据 → 表相关函数 → 约束/索引 → 序列 OWNED BY/setval → 视图/物化视图 → 触发器 → Footer）。

PostgreSQL 具体行为（与 spec 逐条一致，plan 定死以下细节）：
- `schema`：先查 `SELECT current_schema()`；所有系统目录查询按该 schema 过滤（使用 `'...'` 单引号转义后的 schema 名作字符串字面量）。
- 标识符全部 `quoteIdentifier("postgres", name)`（无 schema 前缀）。
- 整库/子集判定同 MySQL；子集 `tables` 非空时逐名查 `pg_class`：不存在 → `表不存在：<name>`；`relkind === "p"` 或 `relispartition` → `不支持导出分区表：<name>`；`relkind !== "r"` → `不是基础表：<name>`；整库表清单 = 当前 schema `relkind='r' AND NOT relispartition` 且非扩展成员（`NOT EXISTS (SELECT 1 FROM pg_depend WHERE objid = c.oid AND deptype = 'e')`），按名排序；整库若存在分区表则跳过（不入清单），不报错。
- 用户自定义列类型：当 `includeSchema=true`，列类型位于 `pg_catalog` 之外且不在本 schema 已导出的 enum（或 enum 数组）中 → 错误 `"不支持的用户定义类型：<table>.<column>"`；`includeSchema=false` 不做此检查。
- 生成 SQL 顺序：
  1. 注释行 + 5 条 PG header（计入 statements）。
  2. Drop 段（仅 `includeSchema`）：整库先 `DROP VIEW IF EXISTS ... CASCADE;` / `DROP MATERIALIZED VIEW IF EXISTS ... CASCADE;`（按依赖逆序/名称），再 `DROP FUNCTION/PROCEDURE IF EXISTS "name"(<identity_args>) CASCADE;`（仅整库），然后每表 `DROP TABLE IF EXISTS "t" CASCADE;`（子集只做本子集表），再 `DROP SEQUENCE IF EXISTS "seq" CASCADE;`（整库所有非 identity 序列；子集为子集表拥有序列；已被表级联删掉也无害），整库最后 `DROP TYPE IF EXISTS "name" CASCADE;`（子集不 DROP enum）。所有 drop 计 1 statement。
  3. Enum 类型（`includeSchema`）：整库当前 schema 全部 enum；子集为子集表列使用到的 enum（含数组元素类型）；`CREATE TYPE "name" AS ENUM (...)`（label 用 `'`→`''` 且反斜杠经 quote_literal 语义？label 采用与 PG 字面量一致：`'a''b'`，并因 header 设置 `standard_conforming_strings=on` 反斜杠原样）。计 1 statement。
  4. 序列（`includeSchema` 或 `includeData=false` 时按 spec：结构/数据均需 setval？仅当 `includeSchema=true` 或 `includeData=true` 都导出；规则：整库所有非 identity 序列，子集为子集表拥有（`pg_depend` deptype `'a'`/`'i'`）；identity 序列不 `CREATE` 只记录状态；每个查询 `SELECT last_value, is_called FROM "seq"` 记状态。`CREATE SEQUENCE "seq" AS <type> INCREMENT BY <n> MINVALUE <min> MAXVALUE <max> START WITH <start> CACHE <cache>` + `CYCLE`（若 cycle）`;`。计 1 statement。
  5. 非表依赖函数/过程（仅整库 + `includeSchema`）：当前 schema `pg_proc.prokind IN ('f','p')` 且非扩展成员；用 `pg_depend` 判断是否依赖表/视图（refobjid 指向 `pg_class` 里该 schema 的表/视图 oid，objid 为该函数 oid 或函数所属 pg_type? 简化规则：`EXISTS (SELECT 1 FROM pg_depend d JOIN pg_class c ON c.oid = d.refobjid WHERE d.objid = p.oid AND d.deptype IN ('n','a') AND c.relkind IN ('r','v','m','p'))` → 表相关函数）；无依赖的先写 `pg_get_functiondef(oid)`（去尾空白确保 `;`），依赖表的在步骤 8 写；均按 oid 排序。
  6. 表（`includeSchema`）：每表列定义来自 `pg_attribute` + `format_type` + `pg_get_expr` + attnotnull/attidentity/attgenerated/attcollation；`CREATE TABLE "t" (...);`；表注释 `COMMENT ON TABLE "t" IS <quote_literal 文本>;`；列注释同理 `COMMENT ON COLUMN "t"."c" IS ...;`。计 statements。
  7. 数据（`includeData`）：列清单 = `attgenerated = ''` 的非生成列（含 identity 列，按 attnum 顺序）；SELECT 表达式 = `postgresSelectExpression(col)` 即 `quote_literal("c"::text)`；若表存在 `attidentity='a'` 列则 INSERT 加 `OVERRIDING SYSTEM VALUE`；有主键（`pg_constraint.contype='p'`，`conkey` 顺序）走 keyset：`WHERE ("pk1","pk2") > (<上一页末行主键字面量>, ...) ORDER BY "pk1","pk2" LIMIT 500`（主键列的 select 也返回 quote_literal 文本，可直接放入 WHERE 行构造器）；无主键 `LIMIT 500 OFFSET <n>`；字面量单元格 `null` → `"NULL"`，否则原样字符串；`buildInsertStatements("postgres", table, columns, rows, { overridingSystemValue })` 写出，统计 rows。
  8. 表相关函数/过程（同步骤 5 延后集合）写出，按 oid 排序。
  9. 约束/索引（`includeSchema`）：先非外键约束（`contype IN ('p','u','c')`）`ALTER TABLE "t" ADD CONSTRAINT "name" <pg_get_constraintdef(oid, true)>;`，再非约束索引 `pg_get_indexdef(indexrelid)` 去掉已知 schema 前缀（`"schema".` 或 `schema.`，仅开头精确匹配）后加 `;`，再外键（`contype='f'`）`ALTER TABLE ... ADD CONSTRAINT ...`；均排除扩展/继承（`conislocal AND conparentid = 0`，索引排除 constraint 的 conindid）。计 statements。
  10. serial 序列（`deptype='a'`）`ALTER SEQUENCE "seq" OWNED BY "t"."col";`，然后每个记录序列输出 `SELECT pg_catalog.setval('"seq"', <last_value>, <is_called>);`（第一参数用无 schema 的带双引号标识符字面量，与对象同当前 schema）。计 statements。
  11. 视图/物化视图（整库 + `includeSchema`）：按 `pg_rewrite`/`pg_depend` 依赖拓扑排序（失败回退名称顺序）；`CREATE VIEW "v" AS <pg_get_viewdef(oid, true) 去尾分号/分号>;`；物化视图 `CREATE MATERIALIZED VIEW "m" AS <def> WITH NO DATA;`。计 statements。
  12. 触发器（整库 + `includeSchema`）：当前 schema 非内部触发器，`DROP TRIGGER IF EXISTS "tg" ON "t";` + `pg_get_triggerdef(oid)` + `;`，按名称排序。计 statements。
  13. 4 条 PG footer 中的 `COMMIT;`（计入 statements）；执行 `COMMIT` 不写文件（可省或执行），关闭流、rename。
- `includeSchema=false`：无 Drop 段、无 enum/序列/函数/表 DDL/约束/索引/视图/触发器/注释，只有 header + 数据 INSERT 段（仍含表数据流）+ footer。`includeData=false`：无数据段，其余结构照常。

- [ ] **Step 1: Write failing tests**（追加 `test/db-export.test.js`，fake client 按 SQL 子串分发 fixture）：

```js
test("exports PostgreSQL schema, sequences, identity data and objects in order", async () => {
  // fixture: schema public; enum mood ('happy','sad'); table users(id integer default nextval('users_id_seq'::regclass) NOT NULL,
  //   name text, mood mood, meta jsonb, tags text[]); PK users_pkey(id); FK users_group_fkey after PK; index users_name_idx;
  //   sequence users_id_seq owned 'a' last_value 42 is_called true; table events(id integer GENERATED ALWAYS AS IDENTITY, note text) PK;
  //   function f_before(); table-dependent function f_after(); view v_users; matview mv_users; trigger trg_users; table comment "Users table".
  const base = { host: "h", port: 5432, username: "u", password: "pw-secret", database: "app" };
  const res = await driver.runExport({ requestId: "p1", kind: "postgres", ...base, localPath, tables: [],
    includeSchema: true, includeData: true, timeoutSec: 30 });
  assert.equal(res.ok, true);
  const text = await readFile(localPath, "utf8");
  assert.match(text, /^-- Remote Ops SQL export/);
  assert.ok(text.indexOf("BEGIN;") < text.indexOf('DROP TABLE IF EXISTS "users" CASCADE;'));
  assert.ok(text.indexOf('CREATE TYPE "mood" AS ENUM (\'happy\', \'sad\');') < text.indexOf('CREATE TABLE "users"'));
  assert.ok(text.indexOf('CREATE SEQUENCE "users_id_seq"') < text.indexOf('CREATE TABLE "users"'));
  assert.match(text, /CREATE TABLE "users" \(\n  "id" integer DEFAULT nextval\('users_id_seq'::regclass\) NOT NULL,\n  "name" text/);
  assert.match(text, /CREATE TABLE "events" \(\n  "id" integer GENERATED ALWAYS AS IDENTITY/);
  assert.match(text, /INSERT INTO "users" \("id", "name", "mood", "meta", "tags"\) VALUES \(/);
  assert.match(text, /'alice'/);
  assert.match(text, /INSERT INTO "events" \("id", "note"\) OVERRIDING SYSTEM VALUE VALUES/);
  assert.match(text, /ALTER TABLE "users" ADD CONSTRAINT "users_pkey" PRIMARY KEY \("id"\);/);
  assert.ok(text.indexOf('ADD CONSTRAINT "users_pkey"') < text.indexOf('ADD CONSTRAINT "users_group_fkey"'));
  assert.match(text, /ALTER SEQUENCE "users_id_seq" OWNED BY "users"\."id";/);
  assert.match(text, /SELECT pg_catalog\.setval\('"users_id_seq"', 42, true\);/);
  assert.ok(text.indexOf('CREATE OR REPLACE FUNCTION "f_before"') < text.indexOf('CREATE TABLE "users"'));
  assert.ok(text.indexOf('CREATE OR REPLACE FUNCTION "f_after"') > text.indexOf('CREATE TABLE "users"'));
  assert.match(text, /CREATE VIEW "v_users" AS SELECT/);
  assert.match(text, /CREATE MATERIALIZED VIEW "mv_users" AS SELECT .* WITH NO DATA;/);
  assert.match(text, /DROP TRIGGER IF EXISTS "trg_users" ON "users";/);
  assert.match(text, /COMMENT ON TABLE "users" IS 'Users table';/);
  assert.match(text, /COMMIT;\n$/);
  assert.ok(!text.includes("DEFINER"));
});
```

另需覆盖：
- `PostgreSQL export handles subsets, schema-only, data-only, pagination and unsupported types`：`tables:["users"]` 不含函数/视图/触发器，仅该表序列/enum；`includeSchema:false` 无 `CREATE TABLE`/`BEGIN`? **仍有 PG header 与 `BEGIN;`/`COMMIT;`**（header/footer 始终输出），但无 DROP/CREATE/enum/序列/约束；`includeData:false` 无 INSERT 但有表结构/约束/索引；两页数据断言第二页 `WHERE (` keyset；无主键表断言 `LIMIT 500 OFFSET 500`；列类型 `public.my_domain` 且 `includeSchema:true` → `error` 含 `不支持的用户定义类型：users.col`，`includeSchema:false` 数据导出成功；`tables:["part"]` 且 relkind `p` → `不支持导出分区表：part`；未知表 → `表不存在：ghost`；视图名 → `不是基础表：v_users`。

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/db-export.test.js`
Expected: FAIL（PostgreSQL 分支未实现）。

- [ ] **Step 3: Implement PostgreSQL branch in `src/lib/db-driver.js`**（按上述流程；目录查询用 `normalizeResult` 取值；含辅助函数：拓扑排序视图、函数依赖判定、约束/索引 DDL 规范化）。 

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/db-export.test.js`
Expected: PASS（MySQL + PostgreSQL 全绿）。

- [ ] **Step 5: Commit**

```bash
git add src/lib/db-driver.js test/db-export.test.js
git commit -m "feat: add PostgreSQL SQL export driver"
```

---

### Task 6: `dbDriver.runImport` — 流式导入执行

**Files:**
- Modify: `src/lib/db-driver.js`
- Test: `test/db-import.test.js`

**Interfaces:**
- Consumes: `iterateSqlFileText`, `createStatementSplitter`, `SqlFileError`, `MAX_SQL_FILE_BYTES`（Task 2）；`buildSqlUrl`、`defaultSqlFactory`、`redactError`、`errorMessage`（同文件）。
- Produces: `createDbDriver(options).runImport(input)`，`input = { requestId, kind, host, port, username, password, database, localPath, timeoutSec }`；返回：
  `{ ok, localPath, bytes, statements, executed, failedStatement, failedLine, affectedRows, error, cancelled, timedOut }`
  - `statements`：解析到的语句总数（失败/取消时为已解析数）；`executed`：成功执行条数；`failedStatement`：1 起始失败序号（无则 0）；`failedLine`：失败语句行号（无则 0）；`affectedRows`：各语句结果 `affectedRows`/`rowCount`/`count` 数值求和（非负整数）。
- 行为：
  - 与 `runQuery`/`runExport` 共享 active 表、`requestId 正在执行中` 拒绝、`cancelQuery`/`cancelAll`、`options.timeoutMs` 或 `timeoutSec * 1000` 超时；取消/超时立即 resolve `cancelled:true`/`timedOut:true`（统计保留已执行值），后台强关客户端停止读取。
  - `sqlFactory(url, connection, timeoutSec)` 客户端需 `unsafe`；逐条 `await client.unsafe(statement.text)`；不自行包事务；遇错即停（不执行后续语句）；错误 `redactError(errorMessage(err), password).slice(0, 1000)`，**不拼接语句文本**。
  - 文件校验在执行时重新进行（`iterateSqlFileText`：常规文件/大小/UTF-8/NUL）；文件错误返回 `ok:false, error:<固定文案>, statements:0...`；空文件/纯注释 → `error:"SQL 文件不包含可执行语句"`；`COPY FROM stdin`/psql 元命令 → splitter 抛错返回对应固定文案。
  - 正常结束：执行 `client.close()`（容错），返回 `ok:true` 与统计；`finally` 中清理计时器/active 表/关闭客户端（仅一次）。
- 固定错误文案复用 Task 2 + splitter；`requestId 正在执行中` 同 `runQuery`。

- [ ] **Step 1: Write failing tests** in `test/db-import.test.js`：

```js
test("runImport executes statements in order and sums affected rows", async () => {
  const file = join(dir, "ok.sql");
  await writeFile(file, "CREATE TABLE t (id INT);\nINSERT INTO t VALUES (1),(2);\nUPDATE t SET id = 3;\n", "utf8");
  const affected = [0, 2, 1];
  let i = 0;
  const fake = makeFakeClient((sql) => ({ affectedRows: affected[i++], error: "" }));
  const res = await createDbDriver({ sqlFactory: () => fake }).runImport({
    requestId: "i1", kind: "mysql", host: "h", port: 3306, username: "u", password: "pw",
    database: "app", localPath: file, timeoutSec: 30,
  });
  assert.deepEqual(res, {
    ok: true, localPath: file, bytes: Buffer.byteLength(await readFile(file)), statements: 3,
    executed: 3, failedStatement: 0, failedLine: 0, affectedRows: 3, error: "", cancelled: false, timedOut: false,
  });
  assert.deepEqual(fake.executed, [
    "CREATE TABLE t (id INT)",
    "INSERT INTO t VALUES (1),(2)",
    "UPDATE t SET id = 3",
  ]);
  assert.equal(fake.closed, 1);
});

test("runImport handles DELIMITER and dollar quotes as single statements", async () => {
  // MySQL file with DELIMITER $$ procedure body; assert fake.executed contains whole CREATE PROCEDURE ... END without DELIMITER lines.
  // PostgreSQL file with $fn$ function + SELECT; assert 2 statements.
});

test("runImport stops on first error with index/line and redacts password", async () => {
  // statements on lines 1,3,5; third throws Error("denied for pw-secret"); assert
  // ok:false, statements:3, executed:2, failedStatement:3, failedLine:5,
  // error includes "[REDACTED]" and not "pw-secret"; fourth statement never executed; closed === 1.
});

test("runImport supports cancel, timeout, cancelAll, duplicate requestId and file errors", async () => {
  // statement 2 returns never-resolving promise; second runImport same requestId while running -> error "requestId 正在执行中";
  // driver.cancelQuery(requestId) -> { cancelled:true, executed:1, ... }; close called.
  // createDbDriver({ sqlFactory, timeoutMs: 15 }) with never-resolving statement -> timedOut:true.
  // cancelAll cancels active import.
  // missing file -> ok:false, error includes "读取 SQL 文件失败"; invalid UTF-8 file -> ok:false, error includes "UTF-8";
  // empty file -> ok:false, error "SQL 文件不包含可执行语句"; PG COPY file -> ok:false, error includes "COPY ... FROM stdin".
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/db-import.test.js`
Expected: FAIL（`runImport` 未定义）。

- [ ] **Step 3: Implement `runImport` in `src/lib/db-driver.js`**（复用 active 表注册/abort/finish 模式；`for await (const chunk of iterateSqlFileText(...))` + splitter.push 逐语句 `await` 执行并检查 aborted；字节数累计统计；splitter.end() 处理末尾；错误/取消/超时清理）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/db-import.test.js` 与 `node --test test/db-driver.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/lib/db-driver.js test/db-import.test.js
git commit -m "feat: add streaming SQL import driver"
```

---

### Task 7: Server RPC（`dbImportScan` / `dbExportRun` / `dbImportRun`）与 `formatSqlFileOutcome`

**Files:**
- Modify: `src/server.js`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: `scanSqlFile`（`src/lib/sql-file.js`）；`dbDriver.runExport`/`runImport`；现有 `validateDbRunInput` 的字段规则（kind/host/port/username/password/database/timeoutSec）。
- Produces（`rpcDefinition.methods` + `rpcHandlers`，`operationStart` 允许方法列表加入三者）：
  - `dbImportScan` input `{ requestId, kind, path }`（required 全部，additionalProperties false）→ output `{ ok, bytes, statements, counts, destructive, code, error }`（required 全部，additionalProperties false；`counts` 为 `{ type:"object", additionalProperties:true }`）。校验：requestId 非空 ≤128；kind mysql/postgres；path 非空 ≤4096 无控制字符且 `path.isAbsolute(path)`（`node:path`）。成功/失败字段同 spec；异常归 `{ ok:false, bytes:0, statements:0, counts:{}, destructive:false, code:"INTERNAL", error:"扫描 SQL 文件失败" }`。
  - `dbExportRun` input `{ requestId, kind, host, port, username, password, database, localPath, tables?, includeSchema?, includeData?, timeoutSec }` → output `{ ok, localPath, bytes, tables, rows, statements, error, cancelled, timedOut }`（required 全部，additionalProperties false）。校验：连接/超时同 `validateDbRunInput`；`localPath` 绝对路径规则；`tables` 规则（≤200、trim 1..128 无控制字符、去重）；`includeSchema`/`includeData` 默认 true 布尔且不可同时 false；校验失败返回全零 + `error`（`localPath` 为 `""`）。调用 `dbDriver.runExport(value)` 并归一化结果字段类型；异常 → `ok:false,error:"SQL 导出失败："+redactError(msg,password)` 等固定形态。
  - `dbImportRun` input `{ requestId, kind, host, port, username, password, database, localPath, timeoutSec }` → output `{ ok, localPath, bytes, statements, executed, failedStatement, failedLine, affectedRows, error, cancelled, timedOut }`（required 全部，additionalProperties false）。校验/归一化/异常形态同上（`"SQL 导入失败：..."`）。
  - `formatSqlFileOutcome(outcome, { action, localPath })`（server.js 内或 `src/lib/parse.js`？**放 `src/server.js` 模块内不导出**，测试通过工具 execute 断言）：
    - `outcome.error` → `error: <error>`（若有 `file` 输出 `\nfile: <path>`；取消/超时分别 `status: cancelled` / `status: timed out`）。
    - 导出成功：`status: ok\nfile: <path>\nbytes: <n>\ntables: <n>\nrows: <n>\nstatements: <n>`
    - 导入成功：`status: ok\nfile: <path>\nbytes: <n>\nstatements: <n>\nexecuted: <n>\naffectedRows: <n>`
    - 导入失败（result.error）：`error: <msg>\nfile: <path>\nstatement: <n>\nline: <n>\nexecuted: <n>`
    - 输出截断到 `MAX_OUTPUT_CHARS`。

- [ ] **Step 1: Write failing tests**（追加 `test/server.test.js`）：

```js
test("dbExportRun and dbImportRun validate inputs, normalize driver results and redact failures", async () => {
  const { ctx, rpc } = createMockCtx();
  const calls = [];
  const fake = {
    status: () => ({}),
    runQuery: async () => ({}),
    cancelQuery: () => false,
    cancelAll: () => 0,
    runExport: async (input) => {
      calls.push(["export", input]);
      if (input.localPath.includes("throw")) throw new Error("boom pw-secret");
      return { ok: true, localPath: input.localPath, bytes: 12, tables: 1, rows: 2, statements: 3, error: "", cancelled: false, timedOut: false };
    },
    runImport: async (input) => {
      calls.push(["import", input]);
      return { ok: false, localPath: input.localPath, bytes: 5, statements: 2, executed: 1, failedStatement: 2, failedLine: 3, affectedRows: 1, error: "syntax err", cancelled: false, timedOut: false };
    },
  };
  const cleanup = await createRemoteOps(ctx, { dbDriver: fake });
  const base = { requestId: "r1", kind: "mysql", host: "h", port: 3306, username: "u", password: "pw-secret", database: "app", timeoutSec: 10 };
  const exp = await rpc.handlers.dbExportRun({ ...base, localPath: "/tmp/out.sql", tables: ["users"], includeSchema: true, includeData: false }, {});
  assert.equal(exp.ok, true);
  assert.equal(exp.localPath, "/tmp/out.sql");
  assert.equal(calls[0][1].tables[0], "users");
  const bad = await rpc.handlers.dbExportRun({ ...base, localPath: "out.sql" }, {});
  assert.equal(bad.ok, false);
  assert.match(bad.error, /绝对路径/);
  const thrown = await rpc.handlers.dbExportRun({ ...base, localPath: "/tmp/throw.sql" }, {});
  assert.equal(thrown.ok, false);
  assert.match(thrown.error, /SQL 导出失败/);
  assert.ok(!thrown.error.includes("pw-secret"));
  const imp = await rpc.handlers.dbImportRun({ ...base, localPath: "/tmp/in.sql" }, {});
  assert.equal(imp.failedStatement, 2);
  assert.equal(imp.failedLine, 3);
  assert.ok(Object.keys(imp).sort().every((k) => ["ok","localPath","bytes","statements","executed","failedStatement","failedLine","affectedRows","error","cancelled","timedOut"].includes(k)));
  await cleanup();
});

test("dbImportScan validates path/kind and reports scan results", async () => {
  // temp file valid SQL -> { ok:true, statements:2, counts:{...}, destructive:false, code:"", error:"" }
  // relative path -> ok:false code BAD_INPUT; missing file -> code READ_FAILED; COPY file -> code UNSUPPORTED_COPY
  // operationStart allows dbImportScan and operationPoll returns result
});
```

同时更新现有测试（本任务只加 RPC 方法，不加工具）：
- `setup registers fourteen tools and the remoteops RPC` 保持名称与 14 个工具列表不变，但 RPC methods 断言列表加 `"dbExportRun"`（`dbCancel` 后）、`"dbImportRun"`、`"dbImportScan"`（`dbRun` 前按字母序：dbCancel, dbExportRun, dbImportRun, dbImportScan, dbRun），共 25 个（既有 22 + 新增 3）。
- 在 `operationStart` 测试中确认新方法被允许（上面的 `dbImportScan` 测试覆盖）。

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test --test-name-pattern="dbExportRun|dbImportScan|fourteen tools" test/server.test.js`
Expected: FAIL（方法/schema 未注册）。

- [ ] **Step 3: Implement** in `src/server.js`：import `scanSqlFile`、`node:path` `isAbsolute`（命名 `isAbsolutePath` 避免冲突）；新增常量 `DEFAULT_SQL_FILE_TIMEOUT_SEC = 600`、`MAX_SQL_TABLES = 200`、`MAX_SQL_TABLE_NAME_CHARS = 128`；实现校验函数 `validateSqlFilePathValue(value)`（返回错误串或 `""`，绝对路径要求用参数控制）、`validateSqlExportRunInput`、`validateSqlImportRunInput`、`validateSqlImportScanInput`；添加到 `rpcDefinition.methods` 与 `rpcHandlers`；`operationStart` allowed 加三者；实现 `formatSqlFileOutcome`（供 Task 8 用）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test --test-name-pattern="dbExportRun|dbImportScan|fourteen tools" test/server.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: add SQL file RPC methods"
```

---

### Task 8: Server 工具 `db_export` / `db_import`、jobs ACTIONS、skill 文案

**Files:**
- Modify: `src/server.js`, `src/lib/jobs.js`, `test/server.test.js`, `test/jobs.test.js`

**Interfaces:**
- Consumes: Task 7 的 `formatSqlFileOutcome` / 校验函数 / `DEFAULT_SQL_FILE_TIMEOUT_SEC`。
- Produces：注册到 `ctx.tool.transform` 的工具：
  - `db_export`：input schema 与 spec 完全一致（属性 connectionId/localPath/tables/includeSchema/includeData/timeoutSec；required `["connectionId"]`；additionalProperties false）。execute：校验失败返回 `{ content: "error: ..." }`；成功排队 `action:"db_export"`, `payload:{ localPath, tables, includeSchema, includeData, timeoutSec }`（localPath 空串/默认名省略时传 `""`；tables 省略传 `[]`），`needsConfirm:true`, `meta:{ readOnly:true, reason:"sql export" }`, `timeoutMs: timeoutSec*1000 + toolTimeoutMarginMs`, `format: (outcome) => formatSqlFileOutcome(outcome, { action:"db_export", localPath })`。
  - 关键错误文案：connectionId 空 → 现有固定文案；`tables` 非数组/超 200/项非法 → `"error: tables 必须是最多 200 项的非空字符串数组（每项不超过 128 字符且不含控制字符）。"`；include 标志非布尔或都为 false → `"error: includeSchema 与 includeData 至少一个为 true。"`；timeoutSec 非 1..3600 整数 → `"error: timeoutSec 必须是 1..3600 的整数。"`；localPath 非字符串/非法 → `validateTransferPath` 的 `error: ...`。
  - `db_import`：input schema 与 spec 一致（connectionId/localPath/timeoutSec；required `["connectionId","localPath"]`）；排队 `action:"db_import"`, `payload:{ localPath, timeoutSec }`, `needsConfirm:true`, `meta:{ readOnly:false, forceManual:true, reason:"sql import" }`。工具描述必须包含「人工审核」「COPY ... FROM stdin」「1 GiB」等关键词（测试正则）：`db_export` 描述含 `MySQL / PostgreSQL`、`tables`、`1 GiB`、`db-export-`? pin：含 `/MySQL.*PostgreSQL/`、`/tables/`、`/1 GiB/`、`/工作区/`；`db_import` 描述含 `/人工审核/`、`/COPY/`、`/1 GiB/`、`/遇错即停|停止/`、`/mysql|MySQL/`。
  - `src/lib/jobs.js`：`ACTIONS` 添加 `"db_export"`、`"db_import"`；`GLOBAL_ACTIONS` 不变。
  - `REMOTE_OPS_SKILL_CONTENT` 第 2 条工具列表补 `` `db_export` / `db_import` `` 并写明导入需人工审核。

- [ ] **Step 1: Write failing tests**：
  - `test/jobs.test.js` 追加 test `db_export and db_import are supported actions`（`store.add({action:"db_export",...})`/`db_import`，poll 返回对应 action，`complete` 正常）。
  - `test/server.test.js`：
    - 更新注册测试：名称改为 `registers sixteen tools and the remoteops RPC`；tools 列表加 `"db_export"`、`"db_import"`（排序后位于 db_query 前）；methods 保持 Task 7 已更新的 25 个。
    - 追加 `db_export tool validates inputs, queues a read-only confirmed job and formats export results`：
      - `makeToolContext()`；调用 `tools.get("db_export").execute({ connectionId:"c1", tables:["users","users"], localPath:"/tmp/x.sql", includeSchema:true, includeData:true, timeoutSec:30 }, context)`；poll 取 `req`：`req.action === "db_export"`、`req.connectionId === "c1"`、`req.needsConfirm === true`、`req.meta.readOnly === true`、`req.payload` 为 `{ localPath:"/tmp/x.sql", tables:["users"], includeSchema:true, includeData:true, timeoutSec:30 }`；finish 返回 `{ action:"db_export", localPath:"/tmp/x.sql", bytes:34, tables:1, rows:2, statements:3, error:"", cancelled:false, timedOut:false }`；content 精确匹配 `"status: ok\nfile: /tmp/x.sql\nbytes: 34\ntables: 1\nrows: 2\nstatements: 3"`。
      - 默认值：`{ connectionId:"c1" }` → payload `{ localPath:"", tables:[], includeSchema:true, includeData:true, timeoutSec:600 }`。
      - 错误输入列表（connectionId 空、tables 非数组/201 项/含控制字符/空串、includeSchema:false+includeData:false、includeSchema 非布尔、timeoutSec 0/3601/1.5、localPath 含控制字符）全部返回 `/^error:/` 且不产生排队（poll 后 requests 为空）。
      - 失败结果：finish `{ error:"目标文件已存在：/tmp/x.sql", cancelled:false, timedOut:false }` → content 以 `error: 目标文件已存在` 开头且含 `file: /tmp/x.sql`；取消/超时分别返回 `status: cancelled`/`status: timed out`。
    - 追加 `db_import tool queues a force-manual job and formats import results`：
      - 调用 `{ connectionId:"c1", localPath:"/tmp/x.sql", timeoutSec:60 }` → req action `db_import`, `needsConfirm:true`, `meta.readOnly === false`, `meta.forceManual === true`, payload `{ localPath:"/tmp/x.sql", timeoutSec:60 }`；默认 timeoutSec 600。
      - 错误输入：缺 localPath/空/控制字符/超 4096、timeoutSec 非法、connectionId 空 → `/^error:/`。
      - 成功 finish `{ action:"db_import", localPath:"/tmp/x.sql", bytes:99, statements:5, executed:5, affectedRows:7, failedStatement:0, failedLine:0, error:"", cancelled:false, timedOut:false }` → content 精确 `"status: ok\nfile: /tmp/x.sql\nbytes: 99\nstatements: 5\nexecuted: 5\naffectedRows: 7"`。
      - 失败 finish `{ ..., statements:5, executed:2, failedStatement:3, failedLine:8, error:"syntax error" }` → content 精确 `"error: syntax error\nfile: /tmp/x.sql\nstatement: 3\nline: 8\nexecuted: 2"`。
      - skill 测试追加 `assert.match(skill.content, /db_export/)` 与 `/db_import/`。
      - 工具描述断言关键词。

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test --test-name-pattern="db_export|db_import|sixteen tools" test/server.test.js test/jobs.test.js`
Expected: FAIL。

- [ ] **Step 3: Implement** 工具注册（`db_schema` 之后）、`source` skill 文本更新、jobs ACTIONS 更新。工具入参先校验再 `executeJob`；`executeJob` 的 `context.progress` 等沿用现有。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/server.test.js test/jobs.test.js`
Expected: PASS（全部既有 + 新增）。

- [ ] **Step 5: Commit**

```bash
git add src/server.js src/lib/jobs.js test/server.test.js test/jobs.test.js
git commit -m "feat: register db_export and db_import tools"
```

---

### Task 9: 8 语言文案 key 与默认导出文件名 helper

**Files:**
- Modify: `gui/locales/zh.json`, `zht.json`, `en.json`, `ja.json`, `ko.json`, `de.json`, `es.json`, `fr.json`
- Modify: `gui/lib/commands.js`
- Test: `test/gui-commands.test.js`, `test/gui-locales.test.js`（既有文件；必要时只追加断言）

**Interfaces:**
- 新增 locales key（zh 参考文案逐字；其余 7 语言翻译，占位符一致）：
  - `summary.dbExport`: `"sql 导出 {{path}}（{{scope}}，{{mode}}）"`
  - `summary.dbExportScopeAll`: `"整库"`
  - `summary.dbExportScopeTables`: `"表 {{names}}"`
  - `summary.dbExportModeBoth`: `"结构+数据"`
  - `summary.dbExportModeSchema`: `"仅结构"`
  - `summary.dbExportModeData`: `"仅数据"`
  - `summary.dbImport`: `"sql 导入 {{path}}"`
  - `summary.dbImportDetail`: `"{{statements}} 条语句（CREATE {{create}}，INSERT {{insert}}，ALTER {{alter}}，DROP {{drop}}，TRUNCATE {{truncate}}，DELETE {{delete}}，UPDATE {{update}}，SELECT {{select}}，其他 {{other}}）；{{size}}；破坏性语句 {{risky}} 条"`
  - `confirm.importTitle`: `"确认导入 SQL 文件"`
  - `confirm.importBody`: `"连接「{{name}}」（{{kind}}）请求导入 SQL 文件，必须人工审核确认：\n\n{{summary}}"`
  - `confirm.reasonImportManual`: `"SQL 文件导入必须由人工审核确认"`
  - `op.dbExportResult`: `"已导出 {{tables}} 张表 / {{rows}} 行 / {{bytes}} 到 {{path}}"`
  - `op.dbImportResult`: `"已执行 {{executed}}/{{statements}} 条语句，影响 {{affectedRows}} 行"`
- `gui/lib/commands.js` 新增导出 `defaultSqlExportFileName(nowMs = Date.now(), randomHex = "0000"): string`：UTC 时间戳 `db-export-YYYYMMDD-HHMMSS-<4位小写十六进制>.sql`；`randomHex` 过滤非 `[0-9a-fA-F]`、截前 4、不足补 `0`、转小写；非法/空 → `"0000"`；非法 `nowMs` 回退 `Date.now()`（同 `auditExportFileName` 风格）。

- [ ] **Step 1: Write failing tests**：
  - `test/gui-locales.test.js` 追加断言：所有 8 份文案包含上述 13 个 key；`summary.dbExport` 占位符为 `path,scope,mode`；`summary.dbImportDetail` 占位符包含 `statements,create,insert,alter,drop,truncate,delete,update,select,other,size,risky`（既有 parity 测试可能已覆盖，确保显式断言）。
  - `test/gui-commands.test.js` 追加：`defaultSqlExportFileName(Date.UTC(2026, 11, 29, 8, 15, 30), "A1b2") === "db-export-20261229-081530-a1b2.sql"`；`defaultSqlExportFileName(0, "") === "db-export-19700101-000000-0000.sql"`；`defaultSqlExportFileName(0, "xyz") === "db-export-19700101-000000-0000.sql"`（过滤后补 0）。

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test test/gui-locales.test.js test/gui-commands.test.js`
Expected: FAIL。

- [ ] **Step 3: Implement**：向 8 个 locale JSON 的合适位置添加全部 key（注意逗号合法、占位符一致）；在 `gui/lib/commands.js` 实现并导出 `defaultSqlExportFileName`（复用/内联 UTC pad2 逻辑）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/gui-locales.test.js test/gui-commands.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add gui/locales/*.json gui/lib/commands.js test/gui-commands.test.js test/gui-locales.test.js
git commit -m "feat: add SQL file locales and export filename helper"
```

---

### Task 10: GUI app 半边 — `db_export` 路径解析、确认、执行与结果

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Consumes：`commands.defaultSqlExportFileName`、`commands.validateLocalPath`、`resolveTransferLocalPath`/`joinPath`/`collapse`/`makeSummaryRaw`/`makeCommandText`/`rpcLongOperation`/`finalizeJob`/`finalizeCancelled`/`buildHostPermissionRequest`/`requestHostPermission`/`handleConfirm`（同文件既有）；RPC `dbExportRun`（Task 7）；locale keys（Task 9）。
- Produces（app.js 内部行为，对测试/后续任务的契约）：
  - `prepareSqlFilePath(action, payload, dir)` 式解析（可在 handleIncomingRequest 内联）：`db_export`：
    - `raw = typeof payload.localPath === "string" ? payload.localPath : ""`；若 raw 非空：`commands.validateLocalPath(raw)` 出错 → 记 `pathError`；否则 `resolved = resolveTransferLocalPath(raw, dir || "")`，为空 → `pathError = t("errors.localPathWorkspaceRequired")`；raw 为空/未提供：`dir` 为空 → `pathError = t("errors.localPathWorkspaceRequired")`；否则 `resolved = joinPath(String(dir), commands.defaultSqlExportFileName(System.Now(), randomHex4()))`；解析成功后把绝对路径写回 `payload.localPath`（供 summary/确认/RPC）。
  - `db_import`：`raw = String(payload.localPath ?? "")`；`commands.validateLocalPath(raw)` 错误或解析为空 → `pathError`（相对路径缺 dir 用 `errors.localPathWorkspaceRequired`）；解析成功写回 `payload.localPath`。
  - `makeSummaryRaw("db_export", p)`：`const tables = Array.isArray(p.tables) ? p.tables : []`；scope = tables.length ? `t("summary.dbExportScopeTables", { names })`（前 5 个用 `t("common.listSeparator")` 连接，>5 追加 `…`）: `t("summary.dbExportScopeAll")`；mode 按 `p.includeSchema !== false`/`p.includeData !== false` 取 `summary.dbExportModeBoth|Schema|Data`；返回 `t("summary.dbExport", { path: collapse(p.localPath, 180), scope, mode })`。
  - `makeCommandText` 对 db_export 回退到 `makeSummaryRaw`。
  - job 对象新增字段 `forceManual: false`、`importScan: null`。
  - `kindMismatchDb` 检查扩展为 action ∈ `db_query|db_schema|db_export|db_import`。
  - 路径错误任务：在创建 job、conn/kind 校验后、审批/预检前 `finalizeJob(job,{status:"error",exitCode:null,error:pathError,result:sqlFileErrorResult(job,pathError)})` 并 return（不弹确认、不调 RPC）。
  - `sqlFileErrorResult(job, message, extra = {})`：返回
    ```
    { action: job.action, localPath: String(job.payload.localPath || ""), bytes: 0, tables: 0, rows: 0,
      statements: 0, executed: 0, failedStatement: 0, failedLine: 0, affectedRows: 0,
      exitCode: null, cancelled: false, timedOut: false, error: message || "", ...extra }
    ```
  - `executeDbExportJob(job)`（`startJobExecution` 分发；`ensureConnectionReady` + 隧道 effective host/port 逻辑与 `executeDbJob` 相同；`job.builtinKind = "db"`、`job.builtinRequestId = "db-" + job.id + "-" + safeRandomId().slice(0, 8)`；`rpcLongOperation("dbExportRun", { requestId, kind: conn.kind, host, port, username: conn.dbUser, password: rt.secrets.dbPassword || "", database: conn.dbName, localPath: String(payload.localPath || ""), tables: Array.isArray(payload.tables) ? payload.tables : [], includeSchema: payload.includeSchema !== false, includeData: payload.includeData !== false, timeoutSec }, job.dir, timeoutSec)`；timeoutSec = `Math.max(1, Number(payload.timeoutSec) || 600)`）。
  - 结果处理：`res.cancelled`/`job.cancelRequested` → `finalizeCancelled(job)`；`res.timedOut` → `finalizeJob(status:"timeout", error:"", result:{...sqlFileErrorResult 统计字段, timedOut:true})`；`res.error` → status error、`op.error = msg`、result 保留 localPath/统计/error；成功 → result `{ action:"db_export", localPath, bytes, tables, rows, statements, exitCode:0, cancelled:false, timedOut:false, error:"" }`，`op.stdout = appendCapped("", t("op.dbExportResult", { tables, rows, bytes: formatByteSize(bytes), path: localPath }))`，`finalizeJob(status:"ok", exitCode:0, error:"", result)`。
  - `formatByteSize(bytes)`：`< 1024` → `"<n> B"`；否则 KiB/MiB/GiB 取 1 位小数（如 `12.3 MiB`）；非法/负 → `"0 B"`。
  - `randomHex4()`：`Math.floor(Math.random() * 0x10000).toString(16).padStart(4, "0")`，供默认文件名 4 位十六进制后缀。
  - `finalizeCancelled` 新增分支 `job.action === "db_export"`：`finalizeJob({ status:"cancelled", exitCode:null, error:reason, result: sqlFileErrorResult(job, errorForResult, { cancelled:true }) })`。
  - `startJobExecution` 的 catch 对 `db_export` 使用 `sqlFileErrorResult(job, msg, { cancelled })`，status `cancelled ? "cancelled" : "error"`。
  - `rpcLongOperation` 的 `cancelMethodForOperation` 映射 `dbExportRun` → `dbCancel`、`dbImportRun` → `dbCancel`（`dbImportScan` 不映射）。
  - 审计/摘要：`op.summary`/`op.command` 仅摘要；`op.stdout` 仅统计；`writeAudit` 不改变。

- [ ] **Step 1: Write failing tests**（先扩展 `test/gui-app.test.js` 的 harness：`createHost` 的 `rpc` 对象增加 `dbExportRunHandler: null, dbImportRunHandler: null, dbImportScanHandler: null`；`Server.RpcAsync` 分发增加 `dbExportRun`/`dbImportRun`/`dbImportScan` 分支，默认返回对应错误形态；`operationStart` 已透明代理）。追加测试：

```js
test("db_export resolves paths, confirms under normal policy and executes export", async () => {
  // start with driverStatus mysql/postgres; saveConnection mysql builtin-db; connect; workspace /ws via watchDirectory.
  // push job: action "db_export", connectionId, payload { localPath: "backup/out.sql", tables: ["users"], includeSchema: true, includeData: true, timeoutSec: 45 },
  //   needsConfirm: true, meta: { readOnly: true }
  // wait pendingConfirms has job -> summary/command match /sql 导出 \/ws\/backup\/out\.sql（表 users，结构\+数据）/
  // confirm allow true -> wait finishCalls; assert dbExportRun call input: localPath "/ws/backup/out.sql", tables ["users"],
  //   includeSchema true, includeData true, timeoutSec 45, host "db.local", port 3306, username "app", password "s3cretpw",
  //   database "app", kind "mysql", requestId /^db-job-export-1-/
  // finish result: { action:"db_export", localPath:"/ws/backup/out.sql", bytes:2048, tables:1, rows:2, statements:3,
  //   exitCode:0, cancelled:false, timedOut:false, error:"" }
  // op status ok; op.output matches /已导出 1 张表 \/ 2 行 \/ 2\.0 KiB 到 \/ws\/backup\/out\.sql/;
  // audit ok; JSON.stringify(host.latest) & storeValues.audit contain no "s3cretpw"; result fields passed to finish.
});

test("db_export handles default filename, remembered approval, read-only connections and failures", async () => {
  // default localPath omitted: confirm summary path matches /\/ws\/db-export-\d{8}-\d{6}-[0-9a-f]{4}\.sql/;
  // remembered approval: storeValues.approvals = [{ key: conn.id + "|db_export|read", connectionId, tool: "db_export", write: false, createdAt: 1 }]
  //   -> job starts without pendingConfirms, calls dbExportRun.
  // readOnly true connection allows export.
  // missing workspace dir + relative path or default -> finish error with errors.localPathWorkspaceRequired, no confirm/RPC.
  // non-db conn / kind redis -> errors.kindMismatchDb error.
  // RPC result error -> op error & finish result error; timedOut -> status timeout; cancel during running (slow handler + cancelJob via server cancel? harness) -> cancelled.
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test --test-name-pattern="db_export resolves|db_export handles" test/gui-app.test.js`
Expected: FAIL（行为未实现）。

- [ ] **Step 3: Implement** Task 10 changes in `gui/app.js`（路径解析、`formatByteSize`、`randomHex4`、`sqlFileErrorResult`、summary、job 字段、kind 检查、`executeDbExportJob`、分发、finalizeCancelled、catch、cancelMethodForOperation）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test --test-name-pattern="db_export" test/gui-app.test.js` 与 `node --test test/gui-app.test.js`
Expected: PASS（含既有测试）。

- [ ] **Step 5: Commit**

```bash
git add gui/app.js test/gui-app.test.js
git commit -m "feat: add GUI export job handling"
```

---

### Task 11: GUI app 半边 — `db_import` 预检、强制人工审核与执行

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Consumes：Task 10 的 `sqlFileErrorResult`、`formatByteSize`、路径解析、job 字段、`kindMismatchDb`、`finalizeCancelled` 分支；RPC `dbImportScan` / `dbImportRun`（Task 7）；locale keys（Task 9）。
- Produces（行为契约）：
  - `job.forceManual = action === "db_import" || (req.meta && req.meta.forceManual === true)`（仅 db_import 触发；写入 job 与 `pendingConfirms` 快照项 `forceManual: job.forceManual === true`）。
  - `makeSummaryRaw("db_import", p)`：`t("summary.dbImport", { path: collapse(p.localPath, 180) })`。
  - 预检编排（在 `handleIncomingRequest`，conn/kind/path/readOnly 检查后，**位于现有 `hasRememberedApproval` / `approvalPolicy` 通用分支之前**；当 `job.forceManual === true` 时启动预检并 `return`，不再落入通用审批分支）：
    - 只读连接拒绝沿用现有 `needsConfirm && conn.readOnly && job.write` 分支（在预检前）。
    - `job.phase = "preflight"`；`op.status = "running"`（不设 `startedAt`）；`bump(true)`；`task.spawn(async () => { ... })`：
      - `const requestId = "dbscan-" + job.id + "-" + safeRandomId().slice(0, 8);`
      - `const res = await rpcLongOperation("dbImportScan", { requestId, kind: conn.kind, path: String(job.payload.localPath || "") }, job.dir, timeoutSec)`（timeoutSec 同导出默认 600）。
      - 捕获异常/`!res.ok`：若 `job.finished || job.cancelRequested` 忽略；否则 `finalizeJob(job, { status:"error", exitCode:null, error: msg, result: sqlFileErrorResult(job, msg) })`。
      - 成功：若 `job.finished || job.cancelRequested` 忽略；保存 `job.importScan = { bytes:res.bytes, statements:res.statements, counts:res.counts, destructive:res.destructive }`；`stats = { ...res.counts, statements: res.statements, size: formatByteSize(res.bytes), risky: destructiveCount }` 其中 `risky = counts.drop + counts.truncate + counts.delete + counts.alter`；`detail = t("summary.dbImportDetail", stats)`；`shortSummary = t("summary.dbImport", { path: collapse(path, 180) })`；`job.summary`/`job.confirmSummary` = `${t("summary.dbImport", { path })} ${detail}`.slice(0,300)；`job.op.summary = shortSummary.slice(0,200)`；`job.op.command = `${t("summary.dbImport", { path })}\n${detail}`.slice(0,65536)`；调用 `beginHumanApproval(job, t("confirm.reasonImportManual"))`。
    - 强制人工审批逻辑（在 `handleIncomingRequest` 中若 `job.forceManual`）：跳过 `hasRememberedApproval` 与 `approvalPolicy`/AI 分支，直接走 `beginHumanApproval`（在预检成功回调里调用；readOnly 已在前面拒绝）。
  - `buildHostPermissionRequest(job)`：当 `job.forceManual` 为真时不添加 `payload.save`（保持其余字段，metadata.reason 为 `job.confirmReason`）。
  - `requestHostPermission`：仅当 `res.ok && res.decision === "always" && !job.forceManual` 才 `rememberApproval(job)`。
  - `handleConfirm`：`decision === "always"` 时仅当 `!job.forceManual` 才 `rememberApproval(job)`。
  - `buildSnapshot().pendingConfirms` 项增加 `forceManual: job.forceManual === true`。
  - `executeDbImportJob(job)`（`startJobExecution` 分发）：连接就绪/隧道同导出；`timeoutSec = Math.max(1, Number(payload.timeoutSec) || 600)`；`requestId = "db-" + job.id + "-" + safeRandomId().slice(0,8)`；`job.builtinKind="db"`；`rpcLongOperation("dbImportRun", { requestId, kind: conn.kind, host, port, username: conn.dbUser, password: rt.secrets.dbPassword || "", database: conn.dbName, localPath: String(payload.localPath || ""), timeoutSec }, job.dir, timeoutSec)`。
    - 成功：result `{ action:"db_import", localPath, bytes, statements, executed, affectedRows, failedStatement: 0, failedLine: 0, exitCode: 0, cancelled:false, timedOut:false, error:"" }`；`op.stdout = appendCapped("", t("op.dbImportResult", { executed, statements, affectedRows }))`；status ok。
    - 失败：`r.error` → result 保留 bytes/statements/executed/failedStatement/failedLine/affectedRows；`op.error` 与 error 经 `redactSecrets`；status error。
    - 超时 → status timeout、result timedOut:true；取消 → finalizeCancelled（`finalizeCancelled` 新增 `db_import` 分支返回 `cancelled:true` 形态）。
    - catch 分支对 `db_import` 使用 `sqlFileErrorResult(job, msg, { cancelled })`。
  - `cancelJob`：phase `"preflight"` 时直接 `finalizeCancelled(job)` 并 return；预检回调因 `job.finished||job.cancelRequested` 忽略结果（`sqlFileErrorResult` 需兼容 import 的 action/localPath）。取消运行中导入走 `builtinKind === "db"` → `dbCancel`。

- [ ] **Step 1: Write failing tests**（追加 `test/gui-app.test.js`；复用 harness 中 `dbImportScanHandler`/`dbImportRunHandler`、`permissionHandler`、`rememberedApprovals` store）：

```js
test("db_import preflights, forces human approval and execs only after confirmation", async () => {
  // mysql connected conn; mock dbImportScanHandler returns { ok:true, bytes:2048, statements:3,
  //   counts:{create:1,insert:1,alter:0,drop:0,truncate:0,delete:0,update:0,select:1,other:0}, destructive:false, code:"", error:"" }
  // approval settings default human; workspace /ws.
  // push job action db_import payload { localPath:"dump.sql", timeoutSec:120 } needsConfirm:true meta:{ readOnly:false, forceManual:true }
  // 1) wait scan called with { path:"/ws/dump.sql", kind:"mysql" }; NO pendingConfirms before scan resolves? (resolve scan then wait pendingConfirms)
  // 2) pendingConfirms entry: forceManual === true, summary/command contain "sql 导入 /ws/dump.sql" and
  //    "3 条语句" / "CREATE 1" / "INSERT 1" / "SELECT 1" / "2.0 KiB" / "破坏性语句 0 条";
  //    host permission not called until human confirms? beginHumanApproval calls permissionAssert:
  //    assert permissionCalls[0].save === undefined and metadata.reason === "SQL 文件导入必须由人工审核确认";
  //    metadata.command contains summary and NOT SQL text.
  // 3) host permissionHandler returns { ok:true, denied:false, error:"", decision:"always" } -> runs;
  //    dbImportRun called with resolved localPath and password "s3cretpw"; finish result fields; audit approvalSource "human",
  //    storeValues.approvals stays [] (no remember), snapshot/audit have no SQL text/password.
});

test("db_import force manual bypasses AI approver and remembered approvals", async () => {
  // settings approvalApprover "auto" with approvalModel; dbImportScan handler returns ok; approvalHandler must NOT be called.
  // storeValues.approvals seeded with conn.id|db_import|write -> still requires human (pendingConfirms appears / permissionCalls used).
  // fallback path (no permission context): pendingConfirms entry forceManual true; request("confirm", { jobId, decision:"always" })
  //   -> executes and storeValues.approvals stays unchanged.
  // readOnly connection -> denied errors.readOnlyDenied and dbImportScan NOT called.
  // non-db conn -> errors.kindMismatchDb.
  // missing workspace dir + relative -> localPathWorkspaceRequired before scan.
});

test("db_import scan failure, execution failure, cancel and timeout are handled", async () => {
  // scan returns { ok:false, code:"UNSUPPORTED_COPY", error:"不支持 PostgreSQL COPY ... FROM stdin ..." } -> finish error result,
  //   no pendingConfirms, dbImportRun not called, op.error contains error; no SQL data in snapshot.
  // scan succeeds then confirm; dbImportRun returns { ok:false, ... failedStatement:3, failedLine:8, executed:2, statements:5,
  //   error:"syntax error", cancelled:false, timedOut:false } -> finish result fields & op status error, audit error redacted.
  // cancel during preflight (slow scan promise): cancelJob via server? push cancelled id through poll? assert finish status cancelled and scan result ignored.
  // cancel during running (never-resolve dbImportRun + host.rpc.cancelSet add job id) -> dbCancel called and finish cancelled true.
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test --test-name-pattern="db_import" test/gui-app.test.js`
Expected: FAIL。

- [ ] **Step 3: Implement** Task 11 changes in `gui/app.js`（forceManual 字段/门禁、summary、预检 phase 与取消、approval 修改、pendingConfirms 快照、`executeDbImportJob`、finalizeCancelled 分支、catch 分支）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test --test-name-pattern="db_import" test/gui-app.test.js` 与 `node --test test/gui-app.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add gui/app.js test/gui-app.test.js
git commit -m "feat: add manual-review SQL import job handling"
```

---

### Task 12: GUI window 半边 — 回退确认弹窗支持 `forceManual`

**Files:**
- Modify: `gui/init.js`
- Test: `test/gui-init.test.js`

**Interfaces:**
- Consumes：`pendingConfirms` 快照项新字段 `forceManual`（Task 11）；locale keys `confirm.importTitle`/`confirm.importBody`（Task 9）。
- Produces（`gui/init.js`）：
  - `requestWriteConfirm(item)`：当 `item.forceManual === true`（且 `item.action === "db_import"` 或仅凭 `forceManual`）：`confirmTitleKey = "confirm.importTitle"`、`confirmBodyKey = "confirm.importBody"`；`danger = true`；`icon = "circle-exclamation"`；`writeConfirm.allowRemember = false`；否则既有的 upload/download/read/write 分支不变且 `allowRemember = true`。
  - `buildWriteConfirmDialog(view)`：`current.allowRemember === false` 时**不渲染** `write-confirm-always-hint` 与 `write-confirm-always` 按钮；其余（标题、lead、reason、meta、command 卡片、copy、deny、run）沿用现有结构；`write-confirm-run` 变体 danger 由 `current.tone === "danger"` 决定。
  - `settleWriteConfirm(decision)` 不变（app 端对 forceManual 的 `always` 也按单次处理且不记忆）。

- [ ] **Step 1: Write failing tests**（追加 `test/gui-init.test.js`，参考既有 "write confirm dialog" 测试的 snapshot 构造）：

```js
test("force-manual import confirmation hides always-allow and uses import copy", async () => {
  // window started; snapshot pendingConfirms [{ jobId:"job-imp", connectionId:"c1", connectionName:"prod-db", kind:"mysql",
  //   action:"db_import", summary:"sql 导入 /ws/dump.sql 3 条语句…", command:"sql 导入 /ws/dump.sql\n3 条语句…",
  //   write:true, reason:"SQL 文件导入必须由人工审核确认", forceManual:true }]
  // Dialog opens remote-ops-write-confirm; tree: title "确认导入 SQL 文件"; lead matches /必须人工审核确认/;
  //   icon glyph "circle-exclamation", fill "status-danger-bg"; command text contains summary/command;
  //   findByKey(tree, "write-confirm-always") === null; findByKey(tree, "write-confirm-always-hint") === null;
  //   deny button rejects -> request("confirm", { jobId, decision: "reject" });
  //   second snapshot forceManual false (normal write) still renders always button & hint (regression).
});
```

- [ ] **Step 2: Run tests to verify failure**

Run: `node --test --test-name-pattern="force-manual import confirmation" test/gui-init.test.js`
Expected: FAIL。

- [ ] **Step 3: Implement** in `gui/init.js`（`requestWriteConfirm` 分支与 `buildWriteConfirmDialog` 条件渲染）。

- [ ] **Step 4: Run tests to verify pass**

Run: `node --test test/gui-init.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add gui/init.js test/gui-init.test.js
git commit -m "feat: hide always-allow for manual SQL imports"
```

---

### Task 13: 文档更新与全量验证

**Files:**
- Modify: `README.md`, `README.zh.md`, `README.zht.md`, `README.ja.md`, `README.ko.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `HANDOFF.md`

- [ ] **Step 1: Run full suite and record actual count**

Run: `npm test`
Expected: 全部通过；记录输出中的 `tests <N>` 数字用于 README/HANDOFF。

- [ ] **Step 2: Update docs**
  - 8 份 README 同步更新（各自语言）：
    - 功能特性/工具表：工具总数 14 → 16；新增 `db_export`（读/写本地文件，需确认；整库或 `tables`；`.sql` 输出；1 GiB 上限）与 `db_import`（写；**每次强制人工审核**；不支持 `COPY ... FROM stdin`/psql 元命令；1 GiB 上限；遇错即停）。
    - 使用说明新增「SQL 文件导出/导入」小节（导出参数/默认文件名/`tables`/`includeSchema`/`includeData`/`timeoutSec`；导入预检摘要、破坏性语句提示、人工确认、失败返回语句序号/行号、不回显 SQL 内容）。
    - 安全模型补充：导入强制人工审核（不走审批模型、不记忆「始终允许」、不提供 `save`）；SQL 文件内容不进入快照/操作流/审计/通知/工具结果；导出文件为明文 SQL 请自行保管；导出/导入仅同机内置驱动；预检错误不含 SQL。
    - 已知限制补充：`COPY ... FROM stdin`/psql 元命令不支持；MySQL 空间类型数据不导出、MySQL DDL 隐式提交导致失败时可能部分生效；PostgreSQL 分区表、非 enum 自定义类型、物化视图数据不导出，仅当前 schema；MySQL 无主键大表 OFFSET 分页性能差；不覆盖已有导出文件；1 GiB/64M 字符限制；需要已保存连接与工作区目录。
    - 项目结构：`src/lib/sql-file.js`、`src/lib/sql-dump.js`；测试数量更新为实际值。
  - `HANDOFF.md`：顶部状态摘要（2026-12-29：新增 db_export/db_import；导入强制人工审核；RPC `dbImportScan`/`dbExportRun`/`dbImportRun`；文件上限；测试总数），目录结构、工具/RPC 列表更新。

- [ ] **Step 3: Verify docs + code consistency**

Run: `npm test` 与 `node --check src/server.js`、`node --check src/lib/sql-file.js`、`node --check src/lib/sql-dump.js`、`node --check src/lib/db-driver.js`、`node --check gui/app.js`、`node --check gui/init.js`
Expected: 全部 `tests <N>` 全绿、无语法错误；README 中测试数字与 `npm test` 输出一致。

- [ ] **Step 4: Commit**

```bash
git add README.md README.zh.md README.zht.md README.ja.md README.ko.md README.de.md README.es.md README.fr.md HANDOFF.md
git commit -m "docs: document SQL file export and import tools"
```

---

## Self-Review 记录

- **Spec coverage**：工具接口/校验（Task 7/8）、MySQL 导出（Task 4）、PG 导出（Task 5）、切分/扫描（Task 1/2）、导入执行（Task 6）、RPC（Task 7）、强制人工审核（Task 11/12）、GUI 导出（Task 10）、locales（Task 9）、文档（Task 13）均有对应任务。
- **类型一致性**：`sqlFileErrorResult` 统一字段集合在 Task 10 定义、Task 11 复用；`dbImportScan`/`dbExportRun`/`dbImportRun` 输入输出字段在 Task 7 与 Task 10/11 一致；locale 占位符在 Task 9 与 Task 10/11 一致。
- **Review Focus**：5 项分别由 Task 1/2/11、Task 1/2/6、Task 6、Task 11/12、Task 3/4/5 的测试固定。
