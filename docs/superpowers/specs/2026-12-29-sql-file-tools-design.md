# SQL 文件导出/导入工具设计（db_export / db_import）

日期：2026-12-29

## 目标

给 AI 新增两个 MySQL / PostgreSQL 工具：

- `db_export`：把当前连接的数据库（或指定表）导出为单个 `.sql` 文本文件（结构 + 数据），流式写盘，返回文件路径与统计。
- `db_import`：把本地 `.sql` 文件流式切分并逐条执行到当前数据库，**每次都必须人工确认**（不走审批模型自动批准、不命中「始终允许」记忆、不提供/不记录「始终允许」），返回执行统计。

文件可能很大，因此解析、执行、写入全部流式处理、内存有界；文件内容（SQL 文本、数据行）不进入 AI 工具结果、操作流、审计、通知或快照。

## 范围

### 包含

- 工具：`db_export`、`db_import`（仅 `mysql` / `postgres` 连接；连接未连接时沿用现有自动连接 + SSH 隧道逻辑）。
- 服务端导出器：MySQL 8 / PostgreSQL 当前数据库（PostgreSQL 为当前 schema）的结构与数据导出；`tables` 可选子集。
- 服务端导入器：UTF-8 `.sql` 文件流式语句切分与逐条执行；默认遇错即停；整体超时与取消。
- 导入前预检（扫描文件）：文件大小/编码/语句数量/语句分类统计/破坏性语句统计/不支持语法检测，结果用于人工确认弹窗；预检失败在确认前直接失败。
- 人工确认门禁：`db_import` 强制人工确认，且不提供「始终允许」；只读连接拒绝导入。
- 新 server RPC：`dbImportScan`（预检）、`dbExportRun`、`dbImportRun`；均经现有 `operationStart` / `operationPoll` 异步轮询执行，取消复用 `dbCancel`（预检除外，见下）。
- GUI app / window 半边适配、8 语言文案、README（8 语言）、HANDOFF、测试。

### 不包含（非目标 / 已知限制，需写入文档）

- 不调用 `mysqldump` / `pg_dump` / `mysql` / `psql` CLI；只用 `Bun.SQL`。
- 不支持 PostgreSQL `COPY ... FROM stdin` 数据块与 psql 元命令（`\connect`、`\restrict` 等）：预检直接拒绝并提示改用 `pg_dump --inserts` 或本插件 `db_export` 的产物。
- 不支持 MySQL `mysqldump` 以外无法识别的客户端指令（`DELIMITER` 支持；其它客户端命令按普通 SQL 发送，由数据库报错）。
- 不导出/导入：MySQL 空间类型列（`geometry`/`point` 等，导出遇到即失败并指出表.列）；PostgreSQL 非 enum 的用户自定义类型（domain/composite/range）、扩展对象、分区表（`relkind='p'` 及其分区）、物化视图数据（只导出定义，不导出数据也不自动刷新）、聚合函数/窗口函数、大对象、角色/权限/ACL/所有权、RLS 策略、publication/subscription、外部表/FDW、tablespace、collation。
- 不提供 GUI 手动导入/导出按钮（只给 AI 工具）；不改动账号导入导出（`vault*`）。
- 不支持导出覆盖已存在的目标文件（直接报错）；不压缩、不加密导出文件（文件本身就是明文 SQL）。
- 不支持 `db_import` 的「遇错继续」模式或语句级重试（固定遇错即停）。
- 不支持多语句事务性保证：MySQL DDL 隐式提交，导入中途失败可能留下已执行的 DDL/数据；PostgreSQL 导出文件自带 `BEGIN;`/`COMMIT;`，失败时驱动关闭连接回滚未提交事务。
- 不支持 PostgreSQL 跨 schema 导出/导入：只导出 `current_schema()` 内对象，DDL 使用不带 schema 前缀的标识符，导入到连接当前 schema。

## 设计决策（已与用户确认方向）

- 方案选型：新增两个 AI 工具（方案 C），复用「server 工具 → GUI 任务队列 → 本机 RPC → Bun.SQL 驱动」；否决「AI 用 `db_query` 读文件再发 SQL」（512K 字符上限、SQL 进入 AI 上下文/审批、无法流式）。
- 导入强制人工审核：`db_import` 任务带 `forceManual` 标记，跳过「始终允许」记忆和审批模型（自动审批），不提供/不保存「始终允许」，每次都走人工确认。
- 导出为只读操作但写本地文件：`needsConfirm: true, meta.readOnly: true`（同 `ssh_download` 档位）：只读连接允许；按现有审批策略（人工/自动/已记住授权）确认；弹窗展示目标绝对路径与导出范围。
- 导出/导入默认 `timeoutSec = 600`（1..3600），工具超时 = `timeoutSec * 1000 + TOOL_TIMEOUT_MARGIN_MS`。

## 工具接口

### `db_export`

```
name: "db_export"
input: {
  type: "object",
  properties: {
    connectionId: { type: "string" },
    localPath: { type: "string", description: "可选：导出 .sql 文件路径；相对路径基于当前工作区；省略或空串时在工作区根目录生成 db-export-YYYYMMDD-HHMMSS-<4位十六进制>.sql" },
    tables: { type: "array", items: { type: "string" }, maxItems: 200, description: "可选：只导出这些表（当前数据库/当前 schema 的普通表名）；省略或空数组导出整库" },
    includeSchema: { type: "boolean", description: "可选：是否导出结构，默认 true" },
    includeData: { type: "boolean", description: "可选：是否导出数据，默认 true" },
    timeoutSec: { type: "integer", minimum: 1, maximum: 3600, description: "超时秒数，默认 600" },
  },
  required: ["connectionId"],
  additionalProperties: false,
}
```

校验（server 工具 execute 内）：
- `connectionId` 非空字符串（trim 后）；否则 `error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。`
- `localPath`：若提供必须为字符串；trim 后为空视为省略；非空按 `validateTransferPath("localPath", ...)` 规则（非空、≤4096 字符、无控制字符，**不裁剪原值中的路径空白以外的字符**——沿用现有 `validateTransferPath` 行为）。
- `tables`：若提供必须为数组，≤200 项；每项必须为字符串，trim 后非空、≤128 字符、无控制字符；保留 trim 后的值并按原顺序去重（精确大小写）。`[]` 视为省略。
- `includeSchema` / `includeData`：提供时必须是布尔；默认均 `true`；二者都为 `false` 报参数错误。
- `timeoutSec`：提供时必须为 1..3600 整数；默认 600。
- 提交任务：`action: "db_export"`，`payload: { localPath, tables, includeSchema, includeData, timeoutSec }`，`needsConfirm: true`，`meta: { readOnly: true, reason: "sql export" }`。

成功结果文本（`formatSqlFileOutcome`，≤ `MAX_OUTPUT_CHARS`）：

```
status: ok
file: <localPath>
bytes: <bytes>
tables: <tableCount>
rows: <rowCount>
statements: <statementCount>
```

失败：`error: <message>`（若有 `file` 行保留）；取消：`status: cancelled`；超时：`status: timed out`。

### `db_import`

```
name: "db_import"
input: {
  type: "object",
  properties: {
    connectionId: { type: "string" },
    localPath: { type: "string", description: "要导入的 .sql 文件路径（相对路径基于当前工作区）" },
    timeoutSec: { type: "integer", minimum: 1, maximum: 3600, description: "超时秒数，默认 600" },
  },
  required: ["connectionId", "localPath"],
  additionalProperties: false,
}
```

校验：
- `connectionId` 非空。
- `localPath` 必须满足现有 `validateTransferPath("localPath", ...)`（必填、≤4096 字符、无控制字符）。
- `timeoutSec` 同导出默认 600。
- 提交任务：`action: "db_import"`，`payload: { localPath, timeoutSec }`，`needsConfirm: true`，`meta: { readOnly: false, forceManual: true, reason: "sql import" }`。

成功结果文本：

```
status: ok
file: <localPath>
bytes: <bytes>
statements: <statements>
executed: <executed>
affectedRows: <affectedRows>
```

失败时：

```
error: <message>
file: <localPath>
statement: <failedStatement>
line: <failedLine>
executed: <executed>
```

（`failedStatement` 为 1 起始序号，0 表示与具体语句无关的错误；`line` 为失败语句起始行号，1 起始，0 表示未知。）

两条工具描述（中文）需写明：MySQL/PostgreSQL；导入必须人工审核、文件内容不进 AI 结果；`db_export` 导出整库或 `tables` 子集、输出路径语义与大小上限 1 GiB；`db_import` 不支持 COPY FROM stdin/psql 元命令、上限 1 GiB、遇错即停。

`REMOTE_OPS_SKILL_CONTENT` 第 2 条的工具列表补充 `db_export` / `db_import`（并说明导入需人工审核）。

## 导出规范（`src/lib/sql-dump.js` + `src/lib/db-driver.js`）

### 通用

- 输出单文件 UTF-8、`\n` 换行、末尾换行；临时文件 `<finalPath>.tmp-<随机>` 同目录写入，成功后 `rename` 到目标；失败/取消/超时删除临时文件；目标文件已存在（`stat` 可访问）直接报错「目标文件已存在」，不覆盖。
- 写盘前按需 `mkdir(dirname(finalPath), { recursive: true })`；路径由 GUI 解析为绝对路径后传入（见 GUI 节）。
- 流式写入，遵守写回流控（`write()` 返回 false 时等待 `drain`）；累计字节超过 `MAX_SQL_FILE_BYTES`（1 GiB）中止并报错，清理临时文件。
- 导出开始前检查目标文件是否存在；写入第二遍 `rename` 前如目标出现则失败。
- 常量：`EXPORT_PAGE_ROWS = 500`（每页从 DB 读取行数）、`EXPORT_INSERT_MAX_ROWS = 200`、`EXPORT_INSERT_MAX_CHARS = 512 * 1024`（单条 INSERT 的行数/字符上限，超过即切分）。
- 标识符引用：按方言双引号/反引号转义；所有对象名不加 schema/database 前缀（导入到连接当前库/当前 schema）。
- 文件头部包含注释行 `-- Remote Ops SQL export`、导出时间（UTC ISO）、连接类型；**不含连接名/主机/用户名/密码**。
- **Header/footer 始终输出**（无论是否 `tables` 子集、`includeSchema=false` 或 `includeData=false`）：MySQL 总是输出 `SET NAMES utf8mb4;` + `SET @OLD_*`/会话设置与恢复 footer；PostgreSQL 总是输出 `SET ...;` + `BEGIN;` 与 `COMMIT;` footer（子集/仅数据导出同样需要字符集、SQL 模式、外键/唯一检查、事务与字面量语义）。`statements` 计数包含这些 SET/BEGIN/COMMIT 语句。
- 各类报错/特性校验范围：MySQL 空间类型列只在 `includeData=true` 时报错（`includeData=false` 只导出 `SHOW CREATE TABLE`，结构可正常往返）；PostgreSQL 不支持的用户自定义列类型在 `includeSchema=true` 时一律报错（表结构 DDL 引用不存在的类型），`includeSchema=false`（仅数据）时按 `quote_literal` 往返，不做类型白名单检查。
- 导出在一致性快照中读取：
  - MySQL：`SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ; START TRANSACTION READ ONLY;`（结束 `COMMIT`；取消/超时直接关连接）。
  - PostgreSQL：`BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;`（结束 `COMMIT`）。
- 单连接串行执行；同一 `requestId` 复用 `dbDriver` 的 active 表（`requestId 正在执行中` 拒绝重复）；超时/取消行为与 `runQuery` 相同：尽力 `query.cancel()`，强制关闭客户端（`close({timeout:0})`，回退 `close()`），立即完成并返回 `cancelled: true` / `timedOut: true`，忽略迟到结果。
- 导出完成后的统计：`bytes` 实际写入字节数；`tables` 导出的基础表数量；`rows` 导出的数据行总数；`statements` 写入的 SQL 语句数（含 DDL/DML/SET 等，不含注释与空行）。

### 对象覆盖

**MySQL（默认整库；`tables` 为空/未传）**，按以下顺序写出：

1. 头部：`SET NAMES utf8mb4;`、`SET @OLD_SQL_MODE=@@SQL_MODE; SET SQL_MODE='NO_AUTO_VALUE_ON_ZERO';`、`SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS; SET FOREIGN_KEY_CHECKS=0;`、`SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS; SET UNIQUE_CHECKS=0;`（footer 逆序恢复 `@OLD_*`；`SET` 语句计入 statements）。
2. 所有基础表（`information_schema.TABLES` 中 `TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE'`，按表名排序）：
   - 结构（`includeSchema`）：`DROP TABLE IF EXISTS \`t\`;` + `SHOW CREATE TABLE` 结果（确保末尾 `;`）。
   - 数据（`includeData`）：见「MySQL 数据导出」。
3. 视图（整库导出且 `includeSchema`）：按依赖顺序（`information_schema.VIEW_TABLE_USAGE` 拓扑排序，环/无法判定时按名称排序）：`DROP VIEW IF EXISTS` + `SHOW CREATE VIEW`；去掉 `DEFINER=...` 子句（支持反引号形式 ``DEFINER=`u`@`h` `` 与非反引号形式）。
4. 存储过程/函数（整库 + `includeSchema`）：`information_schema.ROUTINES` 中 `ROUTINE_SCHEMA = DATABASE()`，逐个 `SHOW CREATE PROCEDURE/FUNCTION`，去 `DEFINER`，用 `DELIMITER ;;` 包裹并 `DROP ... IF EXISTS`；按 `(ROUTINE_TYPE, ROUTINE_NAME)` 排序。
5. 触发器（整库 + `includeSchema`）：`information_schema.TRIGGERS` 中 `TRIGGER_SCHEMA = DATABASE()`，逐个 `SHOW CREATE TRIGGER`，去 `DEFINER`，`DROP TRIGGER IF EXISTS` + `DELIMITER ;;` 包裹；按名称排序；放在数据之后（避免导入数据时触发）。
6. 事件（整库 + `includeSchema`）：`information_schema.EVENTS` 中 `EVENT_SCHEMA = DATABASE()`，`SHOW CREATE EVENT`，去 `DEFINER`，`DROP EVENT IF EXISTS` + `DELIMITER ;;` 包裹；按名称排序。
7. Footer 恢复 `@OLD_UNIQUE_CHECKS`、`@OLD_FOREIGN_KEY_CHECKS`、`@OLD_SQL_MODE`。

`tables` 非空时：只导出这些基础表（校验存在且为 BASE TABLE，否则报错「表不存在：<name>」/「不是基础表：<name>」）；只输出这些表的 `DROP/CREATE` + 数据 + 它们的索引/约束（已含在 `SHOW CREATE TABLE` 内）；不导出视图/例程/触发器/事件。`includeSchema=false` 时只写数据（不写 DROP/CREATE，不导出视图/例程/触发器/事件）；`includeData=false` 时只写结构，跳过数据段。

**MySQL 数据导出**：
- 列清单来自 `information_schema.COLUMNS`（按 `ORDINAL_POSITION`），**显式列出列名**；跳过生成列（`EXTRA` 匹配 `/\b(VIRTUAL|STORED)\s+GENERATED\b/i`，即 `VIRTUAL GENERATED`/`STORED GENERATED`）——它们不出现在 INSERT 列表里；`DEFAULT_GENERATED` 仅表示表达式默认值（如 `DEFAULT CURRENT_TIMESTAMP`），不是生成列，必须保留在列清单中。
- 分页：若表有主键（`information_schema.STATISTICS` / `SHOW KEYS` 中 `Key_name='PRIMARY'` 按 `Seq_in_index`），按主键列做 keyset 分页：`SELECT <exprs> FROM \`t\` WHERE (<pk...>) > (<上一页最后一行 pk 字面量>) ORDER BY <pk...> LIMIT <EXPORT_PAGE_ROWS>`（首页无 WHERE）；无主键表退回 `ORDER BY` 无（保持服务器自然顺序）`LIMIT/OFFSET` 分页（文档注明无主键大表性能较差/并发下顺序不保证；导出在 RR 只读事务中执行）。
- 列表达式选择（避免驱动二进制/精度/时区损失）：
  - 二进制类型（`binary`,`varbinary`,`tinyblob`,`blob`,`mediumblob`,`longblob`）：`HEX(\`c\`)` → 字面量 `X'<hex>'`（空串 `X''`）。
  - `bit`：`CAST(CAST(\`c\` AS UNSIGNED) AS CHAR)` → 十进制数字字面量。
  - 数值类型（`tinyint`,`smallint`,`mediumint`,`int`,`integer`,`bigint`,`decimal`,`numeric`,`float`,`double`,`real`,`year`）：`CAST(\`c\` AS CHAR)` → 原样数字字面量（校验匹配 `/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/` 否则按字符串加引号保底）。
  - 日期时间类型（`date`,`datetime`,`timestamp`,`time`）：`CAST(\`c\` AS CHAR)` → 字符串字面量。
  - 字符串/文本/枚举/集合/JSON（`char`,`varchar`,`tinytext`,`text`,`mediumtext`,`longtext`,`enum`,`set`,`json`）：直接选列（连接 UTF-8），Bun 返回非字符串（如 JSON 对象）时 `JSON.stringify` → 字符串字面量。
  - 空间类型（`geometry`,`point`,`linestring`,`polygon`,`multipoint`,`multilinestring`,`multipolygon`,`geometrycollection`）或未知类型：仅在需要导出数据（`includeData=true`）时导出失败，错误信息包含表名与列名（不含数据）；`includeData=false` 时结构通过 `SHOW CREATE TABLE` 正常导出。
- MySQL 字符串转义：依次替换 `\`→`\\`、`\0`→`\\0`、`\n`→`\\n`、`\r`→`\\r`、`'`→`\'`、`"`→`\"`、Ctrl-Z (`\x1a`)→`\\Z`，再整体包 `'...'`；`NULL` → `NULL`。
- 每条 INSERT：`INSERT INTO \`t\` (\`c1\`, \`c2\`) VALUES (...),(...);`，同一页内按 `EXPORT_INSERT_MAX_ROWS` 与 `EXPORT_INSERT_MAX_CHARS` 切分；页与页之间不重复切分已有完整语句。

**PostgreSQL（只导出 `current_schema()` 内对象）**：

整库（`tables` 为空/未传）按以下顺序：

1. Header：`SET statement_timeout = 0;`、`SET lock_timeout = 0;`、`SET standard_conforming_strings = on;`、`SET check_function_bodies = false;`、`BEGIN;`。
2. **Drop 段**（仅 `includeSchema=true`；按依赖逆序，便于重复导入到同一数据库）：
   - 视图/物化视图（整库）：`DROP VIEW IF EXISTS "v" CASCADE;` / `DROP MATERIALIZED VIEW IF EXISTS "v" CASCADE;`。
   - 函数/过程（整库）：`DROP FUNCTION/PROCEDURE IF EXISTS "name"(<pg_get_function_identity_arguments(oid)>) CASCADE;`。
   - 基础表：每张 `DROP TABLE IF EXISTS "t" CASCADE;`（CASCADE 会带走其拥有的序列、触发器、外键与依赖视图/函数由 CASCADE 处理；因为有 DROP VIEW/FUNCTION 在前，正常依赖已清理）。
   - 序列：`DROP SEQUENCE IF EXISTS "seq" CASCADE;`（整库为当前 schema 全部非 identity 序列；子集为所选表拥有的序列；已被表 CASCADE 删除时 `IF EXISTS` 无害）。
   - Enum 类型（整库）：`DROP TYPE IF EXISTS "name" CASCADE;`。
   - 子集导出：只对本子集表执行 `DROP TABLE IF EXISTS "t" CASCADE;` 与所属序列 `DROP SEQUENCE IF EXISTS ...`；**不 DROP enum 类型**（避免 CASCADE 删除其它未导出表的列）；enum 创建时若目标库已存在会失败，文档注明子集导入到已有同名 enum 的库时需先手动处理。
3. Enum 类型（整库：当前 schema `pg_type.typtype='e'` 且非隐式数组类型；子集：只含所选表列使用到的 enum 类型；按名称）：`CREATE TYPE "name" AS ENUM ('label', ...);`（label 字符串转义）。
4. 函数/过程（仅整库 + `includeSchema`）：当前 schema 内 `pg_proc.prokind IN ('f','p')` 且非扩展成员（`NOT EXISTS pg_depend.deptype='e'`）。按 `pg_depend` 判断是否依赖稍后创建的关系：同时检查 `refclassid = 'pg_class'::regclass` 且关系 `relkind IN ('r','p','v','m')`，以及 `refclassid = 'pg_type'::regclass` 且 `pg_type.typrelid` 指向这些关系（表/视图行类型依赖）；无依赖的（按 oid 排序）在表之前输出 `pg_get_functiondef(oid)`（确保结尾 `;`）；依赖表/分区表的函数延后到表创建之后（步骤 8）；依赖视图/物化视图（含其行类型）的函数延后到视图创建之后（步骤 11 之后、触发器之前）。
5. 序列（整库：当前 schema 全部非 identity 序列；子集：仅所选表拥有的序列）：`CREATE SEQUENCE "seq" AS <format_type(seqtypid)> INCREMENT BY ... MINVALUE ... MAXVALUE ... START WITH ... CACHE ... [CYCLE];`（参数取自 `pg_sequence` 目录；必须可往返）。导出时读取 `SELECT last_value, is_called FROM "seq"` 记录状态。identity 列拥有（`pg_depend.deptype='i'`）的序列不单独 `CREATE`（由 identity 自动创建），只记录状态用于末尾 `setval`。
6. 基础表（整库：当前 schema 下 `pg_class.relkind='r'` 且非分区、非扩展成员；子集：给定名存在且为普通表，否则报错），按名称排序：
   - 列定义（`pg_attribute.attnum > 0 AND NOT attisdropped`）：`format_type(atttypid, atttypmod)`；`NOT NULL`；`GENERATED ALWAYS/BY DEFAULT AS IDENTITY`（`attidentity`）；生成列 `GENERATED ALWAYS AS (<pg_get_expr(adbin, adrelid)>) STORED`（`attgenerated='s'`）或 `GENERATED ALWAYS AS (<pg_get_expr(adbin, adrelid)>) VIRTUAL`（`attgenerated='v'`，PostgreSQL 18）；非生成列默认值 `DEFAULT <pg_get_expr(adbin, adrelid)>`；非默认 collation 时追加 `COLLATE "..."`；列注释导出为 `COMMENT ON COLUMN`；零列的表输出 `CREATE TABLE "t" ();`。
   - 用户自定义列类型检测：列类型位于 `pg_catalog` 之外且不是本 schema 已导出的 enum（含 enum 数组）→ 报错「不支持的用户定义类型: <table>.<column>」。
   - 表注释导出为 `COMMENT ON TABLE`。
   - 表只有列定义（主键/唯一/检查/外键/索引之后添加，见顺序）。
   - `CREATE TABLE "t" (...);`（前面 `DROP TABLE IF EXISTS "t" CASCADE;`）。
7. 数据（`includeData`）：每表一个流式数据段。
   - 列清单 = 非生成列（`attgenerated = ''`，含 identity 列），显式列名。
   - 每列表达式统一为 `quote_literal("c"::text)`（`quote_literal` 对 NULL 返回 NULL → 输出 `NULL`）；该表达式让数据库自己生成可往返所有内置类型的字面量（数值、布尔、日期时间、bytea(`\x..`)、数组、json/jsonb、uuid、inet、enum 等通过输出/输入函数对称往返）。
   - 若表有 `attidentity='a'`（GENERATED ALWAYS AS IDENTITY）列，INSERT 加 `OVERRIDING SYSTEM VALUE`（仅此时加）。
   - 分页同 MySQL：有主键（`pg_constraint.contype='p'`，列顺序按 `conkey`）用 keyset：`WHERE ("pk1","pk2") > (..., ...) ORDER BY "pk1","pk2" LIMIT EXPORT_PAGE_ROWS`；主键列也用 `quote_literal` 表达式取回字面量用于下一页条件；无主键表 `LIMIT/OFFSET`。
   - 语句：`INSERT INTO "t" ("c1", ...) [OVERRIDING SYSTEM VALUE] VALUES (...),(...);`，批次上限同 MySQL。
8. 表相关函数/过程（步骤 4 延后的、仅依赖表/分区表（含其行类型）的函数，按 oid 排序）：`pg_get_functiondef(oid)`。
9. 约束与索引（`includeSchema`）：
   - 主键、唯一、CHECK、外键：来自 `pg_constraint`（`contype IN ('p','u','c','f')`，排除扩展成员/继承约束 `conislocal AND conparentid = 0`），按类型顺序执行：先非外键（p/u/c），后外键（f）；每条 `ALTER TABLE "t" ADD CONSTRAINT "name" <pg_get_constraintdef(oid, true)>;`。
   - 非约束索引：`pg_index` 中非 `indisprimary` 且不被任何约束作为 `conindid` 引用的索引，`pg_get_indexdef(indexrelid)`（去掉已知 schema 前缀使对象在当前 schema 创建）+ `;`。
   -（若 `includeData=false` 也在建表后添加约束/索引。）
10. 序列归属与状态：serial 序列（`deptype='a'`）输出 `ALTER SEQUENCE "seq" OWNED BY "t"."col";`；对步骤 5 记录的每个序列输出 `SELECT pg_catalog.setval('"seq"', <last_value>, <is_called>);`。
11. 视图/物化视图（整库 + `includeSchema`）：当前 schema `pg_class.relkind IN ('v','m')` 非扩展成员，按依赖拓扑排序（`pg_rewrite`/`pg_depend` 推导被引用对象；环/不确定时按名称）；`CREATE VIEW "v" AS <pg_get_viewdef(oid, true)>;` / `CREATE MATERIALIZED VIEW "v" AS <pg_get_viewdef(oid, true)> WITH NO DATA;`（物化视图只导出定义，不导出数据）；随后输出依赖视图/物化视图（含其行类型）的函数/过程（按 oid 排序）。
12. 触发器（整库 + `includeSchema`）：`pg_trigger` 中当前 schema 表上的非内部触发器（`NOT tgisinternal`），`DROP TRIGGER IF EXISTS ... ON ...` + `pg_get_triggerdef(oid)` + `;`，按名称排序；放在数据/函数/视图之后。
13. Footer：`COMMIT;`。

`tables` 非空时：只导出这些表的 enum 依赖/所属序列/建表/数据/约束/索引/序列状态；不导出函数、视图、触发器；`includeSchema=false` 时无 Drop 段、无结构 DDL，只写数据段；`includeData=false` 时无数据段、其余结构仍导出。

**PostgreSQL 字符/标识符**：标识符双引号 + `""` 转义；对象名不加 schema 前缀；`quote_literal` 返回的字符串原样作为值字面量；表/列注释用 `COMMENT ON ... IS <quote_literal(...)>;`（用数据库 `quote_literal` 生成或 JS 字符串转义 `'`→`''`，并保证 `standard_conforming_strings=on`）。

## 导入规范（`src/lib/sql-file.js` + `src/lib/db-driver.js`）

### 文件预检与限制

- 支持的连接类型：`mysql` / `postgres`（由 `kind` 决定词法规则）。
- 文件必须是常规文件（`stat.isFile()`），大小 ≤ `MAX_SQL_FILE_BYTES`（1 GiB）；读取失败/不存在 → `READ_FAILED`。
- 严格 UTF-8 解码（`TextDecoder("utf-8", { fatal: true })` 流式解码）；开头 UTF-8 BOM（`\uFEFF`）忽略；非法 UTF-8 或包含 NUL (`\u0000`) → `INVALID_ENCODING`。
- 单条语句文本 ≤ `MAX_SQL_STATEMENT_CHARS`（64M 字符，按 UTF-16 代码单元计）→ 超过报 `STATEMENT_TOO_LARGE`。
- 空文件/只有注释或空白 → `EMPTY_FILE`。
- 预检 `scanSqlFile(path, kind)` 流式读取并切分，返回：
  ```
  { ok: true, bytes, statements, counts: { create, alter, drop, truncate, delete, update, insert, select, other }, destructive }
  ```
  或 `{ ok: false, code, error }`（`error` 为固定中文说明，包含行号但不包含 SQL 文本/数据）。`destructive = (counts.drop + counts.truncate + counts.delete + counts.alter) > 0`。
- 分类：取语句首个关键字（跳过空白、注释、MySQL `/*!version ... */` 包装）大写：
  - `CREATE` → create；`ALTER` → alter；`DROP` → drop；`TRUNCATE` → truncate；`DELETE` → delete；`UPDATE` → update；`INSERT`/`REPLACE` → insert；`SELECT`/`SHOW`/`DESCRIBE`/`DESC`/`EXPLAIN`/`WITH`/`TABLE`/`VALUES` → select；其余 → other（`SET`/`BEGIN`/`COMMIT`/`START`/`GRANT`/`REVOKE`/`CALL` 等）。空语句/纯注释不计数。
- 预检错误码：`BAD_INPUT`、`READ_FAILED`、`FILE_TOO_LARGE`、`INVALID_ENCODING`、`UNSUPPORTED_COPY`、`UNSUPPORTED_META`、`STATEMENT_TOO_LARGE`、`EMPTY_FILE`、`INTERNAL`。

### 语句切分器（流式）

`createStatementSplitter(kind)` 返回 `{ push(textChunk) -> Statement[], end() -> Statement[] }`，`Statement = { text, line }`；`line` 为该语句第一个非空白 token 的 1 起始行号；结果语句文本为原始片段 trim 后的内容（保留语句内注释；纯注释/空白片段丢弃）。错误抛 `SqlFileError { code, line? }`。

词法规则（`kind === "mysql"`）：

- 单引号 `'...'` 与双引号 `"..."` 字符串均支持反斜杠转义（`\'`、`\"`、`\\`、`\0`、`\n` 等）与重复引号（`''`/`""`）；反引号标识符 `` `...` `` 支持 ` `` ` 转义；三者内部的分隔符不切分。
- `-- `（`--` 后为空白或行尾）与 `#` 行注释；`/* ... */` 块注释（不嵌套）。
- 可执行条件注释 `/*!...*/`（含 `/*!40101 ... */`）：**作为 SQL 保留原样**，内部不切分且不按注释丢弃；若片段仅由此类注释组成，仍视为一条语句（分类时跳过 `/*!digits` 前缀取内部首个关键字）。
- `DELIMITER <token>` 指令：仅在当前语句缓冲为空时、行首（忽略前导水平空白）识别 `DELIMITER` + 空白 + 非空白 token（trim 行尾 `\r`）→ 改变当前分隔符为该 token（可为多字符如 `$$`、`//`、`;;`），该行本身不产生语句；`DELIMITER ;` 恢复分号。自定义分隔符在引号/注释之外匹配时结束当前语句并消费分隔符。
- 默认分隔符 `;`；文件末尾有未以分隔符结束的非空片段时作为最后一条语句输出（`end()`）。
- 兼容 `\r\n` 行尾。

词法规则（`kind === "postgres"`）：

- 单引号字符串 `'...'`：`''` 为转义；不把反斜杠当转义（`standard_conforming_strings=on` 语义）。
- 转义字符串 `E'...'`/`e'...'`：支持反斜杠转义与 `''`。
- 美元引用 `$tag$...$tag$`（tag 为空 `$$` 或 `[A-Za-z_\x80-\xff][A-Za-z0-9_\x80-\xff]*`）：内部不切分。
- 双引号标识符 `"..."` 支持 `""` 转义；内部不切分。
- `--` 行注释；`/* ... */` 块注释支持**嵌套**。
- psql 元命令：语句缓冲为空时，行首（忽略前导水平空白）出现 `\` 的行（如 `\connect`、`\restrict`、`\unrestrict`、`\.`）→ 抛出 `UNSUPPORTED_META`（带行号）。
- `COPY ... FROM stdin` 块：检测语句首个关键字为 `COPY` 且包含 `FROM stdin`（大小写不敏感，忽略注释/空白变化）→ 在该语句结束（`;`）时抛 `UNSUPPORTED_COPY`（带语句起始行号），提示改用 INSERT 格式（如 `pg_dump --inserts`）。
- 默认分隔符 `;`；`end()` 输出末尾未结束的非空语句。

### 执行语义

- 逐条执行：对每条 `{ text, line }` 调 `await client.unsafe(text)`（与 `runQuery` 同一调用形式），串行等待完成；不自行包装事务，文件中的 `BEGIN`/`COMMIT`/`SET` 等语句原样执行（PostgreSQL 导出文件自带事务；MySQL 导出文件靠 `FOREIGN_KEY_CHECKS=0`）。
- 遇错即停：任一语句抛错 → 立即停止，关闭客户端（若事务未提交则连接关闭回滚），返回失败统计：`failedStatement`（1 起始序号）、`failedLine`（该语句 `line`）、`executed`（此前成功条数）、`statements`（已解析到的语句总数）；错误信息取数据库错误（`errorMessage`），经 `redactError(msg, password)` 脱敏并截断 ≤1000 字符；**不返回 SQL 文本**。
- 成功统计：`bytes`（文件字节数）、`statements`（总语句数）、`executed`（成功执行条数）、`affectedRows`（各语句结果中 `affectedRows`/`rowCount`/`count` 的数值求和，无则 0）。
- 跳过/忽略：不执行空语句；`DELIMITER` 指令已在切分阶段消费。
- 超时/取消：整体超时按 `timeoutSec` 计时；取消（`dbCancel`）与超时都立即关闭客户端并返回 `{ cancelled: true }` / `{ timedOut: true }`，统计为已成功执行的条数；取消/超时后忽略迟到结果。
- 文件大小：执行时同样检查常规文件、≤1 GiB、UTF-8（与预检一致；文件可能在确认后被替换，执行时重新校验）。

## 人工审核与审批门禁（`gui/app.js` / `gui/init.js`）

### `db_import` 强制人工审核

- `handleIncomingRequest` 对 `action === "db_import"` 设置 `job.forceManual = true`（同时兼容 `req.meta.forceManual === true`；其余动作不得被 `forceManual` 绕过常规策略以外的行为，但实现上只对 `db_import` 或显式 `meta.forceManual` 生效）。
- 只读连接：现有检查 `needsConfirm && conn.readOnly && job.write` 直接拒绝（`errors.readOnlyDenied`），在预检之前完成。
- 预检阶段：`job.phase = "preflight"`，`op.status = "running"`（不设置 `startedAt`），调用 `rpcLongOperation("dbImportScan", { requestId: "scan-" + job.id + "-" + random, kind: conn.kind, path: resolvedLocalPath }, job.dir, timeoutSec)`；`cancelJob` 在该阶段直接 `finalizeCancelled(job, "")`，预检返回后若 `job.finished || job.cancelRequested` 则忽略结果。
  - 预检失败：`finalizeJob` status `"error"`，`op.error` = 预检错误信息（含行号等，不含 SQL 文本），result 为 `sqlFileErrorResult` 形态（含 `error`、`cancelled:false`、`timedOut:false`、`localPath` 等），工具返回 `error: ...`。
  - 预检成功：把统计写入 `job.importScan`，更新 `job.summary` / `job.confirmSummary` / `job.op.summary` / `job.op.command`（本地化摘要：文件路径、大小（如 MiB/KiB，1 位小数）、语句总数、分类计数、破坏性语句数量；不包含 SQL 文本）；调用 `beginHumanApproval(job, t("confirm.reasonImportManual"))`。
- 强制人工：跳过 remembered approval（`hasRememberedApproval` 不适用）、跳过自动审批（`approvalPolicy` 即使为 `"ai"` 也走 `beginHumanApproval`）。`job.approvalApprover` / `job.approvalScope` 仍按现有方式记录到审计，但 `job.approval.source` 为 `"human"`。
- 宿主权限弹窗（`buildHostPermissionRequest`）：`forceManual` 任务**不传 `payload.save`**（宿主不提供/不保存「始终允许」）；`metadata.reason` 为人工审核原因，`metadata.command` 为导入摘要文本（非 SQL 内容）。
- 宿主返回 `decision === "always"`：`requestHostPermission` 中仅当 `!job.forceManual` 才 `rememberApproval(job)`；其余按单次批准处理。
- 回退确认弹窗（`pendingConfirms` 快照项新增 `forceManual: boolean`；`buildSnapshot` 填充 `job.forceManual === true`）：`init.js` 的 `requestWriteConfirm(item)` 当 `item.forceManual === true` 时：
  - 标题用 `confirm.importTitle`（「确认导入 SQL 文件」），正文用 `confirm.importBody`（「连接「{{name}}」（{{kind}}）请求导入 SQL 文件，必须人工审核确认：\n\n{{summary}}」）；
  - 危险样式（`write: true`, `tone: "danger"`, 图标 `circle-exclamation`）；
  - 本地弹窗状态 `allowRemember = false`：**隐藏** `confirm.alwaysHint` 与「始终允许」按钮（`write-confirm-always`），只保留复制摘要、拒绝、「执行」。
  - `confirm` 请求回传的 `decision` 若为 `"always"`，`handleConfirm` 对 `forceManual` 任务**不调用 `rememberApproval`**，按单次批准执行。
- 执行阶段与导出一致：通过 `rpcLongOperation("dbImportRun", ...)`；`job.builtinRequestId` / `builtinKind = "db"`（取消走 `dbCancel`）。`rpcLongOperation` 的 `cancelMethodForOperation` 增加 `dbExportRun`/`dbImportRun` → `dbCancel`（超时兜底取消）；`dbImportScan` 不映射取消（由 job 取消忽略结果）。
- 结果处理：成功后 `op.stdout` 为本地化统计摘要文本（不含 SQL）；失败保留 `failedStatement`/`failedLine` 到工具结果与操作流错误（错误信息经 `redactSecrets`，≤1000 字符）；审计条目只有常规字段 + 摘要/输出摘要（输出摘要仅统计）。

### `db_export` 确认

- `needsConfirm: true`、`meta.readOnly: true` → `job.write = false`：只读连接允许导出；按现有审批策略（人工 / 自动审批模型 / 已记住授权）确认。
- 确认弹窗展示导出摘要（`summary.dbExport`：连接 + 目标路径 + 导出范围/是否含结构/数据）；command 文本为摘要（非 SQL）。回退弹窗沿用 `confirm.operationTitle/Body`（`write:false`，允许「始终允许」按现有逻辑）。

## GUI 路径与任务处理

- `handleIncomingRequest` 在构造 summary 之前解析路径（复用 `resolveTransferLocalPath(raw, dir)` 规则；`dir` 为本次 poll 的工作区目录）：
  - `db_import`：`payload.localPath` 相对路径基于 `dir` 解析；若相对路径且 `dir` 为空 → 任务直接失败（`errors.localPathWorkspaceRequired`，`sqlFileErrorResult`），不进入预检/确认。
  - `db_export`：`payload.localPath` 非空则解析（同上，相对路径缺 `dir` → 失败）；为空/省略则在 `dir` 根目录生成默认文件名 `db-export-<YYYYMMDD-HHMMSS UTC>-<4位随机小写十六进制>.sql`；`dir` 为空则任务直接失败（`errors.localPathWorkspaceRequired`）。解析后的绝对路径写回 `payload.localPath`，摘要/确认显示该路径。
  - 路径校验：沿用 `commands.validateLocalPath`（非空、≤4096、无控制字符）；对 `db_export` 仅在提供了非空路径时校验，默认生成路径不需用户输入校验。
- 连接类型检查：`db_export`/`db_import` 仅允许 `mysql`/`postgres`，否则 `errors.kindMismatchDb` 立即失败（在审批/预检前）。
- 新增 `ACTIONS`：`src/lib/jobs.js` 的 `ACTIONS` 集合加入 `"db_export"`、`"db_import"`。
- 摘要/命令文本：
  - `makeSummaryRaw("db_export", p)` → `t("summary.dbExport", { path: collapse(p.localPath, 180), scope: t(tables.length ? "summary.dbExportScopeTables" : "summary.dbExportScopeAll", { names: collapsedFirst5Tables }), mode: t(modeKey) })`；`modeKey` 按 `includeSchema`/`includeData` 取 `summary.dbExportModeBoth` / `summary.dbExportModeSchema` / `summary.dbExportModeData`；`names` 为前 5 个表名（`common.listSeparator` 连接，超出追加 `…`）；导出确认摘要与操作流摘要使用同一文案。
  - `makeSummaryRaw("db_import", p)` → `t("summary.dbImport", { path: collapse(p.localPath, 180) })`；预检成功后 `job.op.summary` 保持简短路径摘要，`job.summary`/`job.confirmSummary` = `t("summary.dbImport", { path }) + " " + t("summary.dbImportDetail", stats)`（截断 300 字符）；`job.op.command` = `t("summary.dbImport", { path }) + "\n" + t("summary.dbImportDetail", stats)`（完整路径 + 统计明细）；`summary.dbImportDetail` 的 `other` 只取 `counts.other`，`select` 单独用 `{{select}}` 占位符展示（各分类之和等于 `statements`）。
  - `makeCommandText` 对这两个动作回退到 `makeSummaryRaw`（`db_import` 预检后命令文本见上），**绝不包含 SQL 文件内容**。
- 执行函数 `executeDbExportJob(job)` / `executeDbImportJob(job)`（或在 `executeDbJob` 内按 action 分支；`startJobExecution` 增加分发）：复用 `ensureConnectionReady`、运行时密钥、SSH 隧道 `effective = { ...conn, dbHost: "127.0.0.1", dbPort: rt.tunnelPort }`、`rpcLongOperation`、`job.dir`。
- 结果对象（GUI `finish` 回传）：
  - 导出成功：`{ action: "db_export", localPath, bytes, tables, rows, statements, exitCode: 0, cancelled: false, timedOut: false, error: "" }`；失败/取消/超时保留 `localPath` 与已有统计字段（0/已产出值）及 `error`。
  - 导入成功：`{ action: "db_import", localPath, bytes, statements, executed, affectedRows, failedStatement: 0, failedLine: 0, exitCode: 0, cancelled: false, timedOut: false, error: "" }`；失败带 `failedStatement`、`failedLine`、`executed`、`statements`、`error`；取消/超时 `cancelled:true`/`timedOut:true`。
  - 新增 `sqlFileErrorResult(job, message, extra)` 生成上述错误形态（含 `action`、`localPath`、统计默认值、`error`）。
  - `finalizeCancelled` 增加 `db_export` / `db_import` 分支返回对应形态（`cancelled: true`、`error` 使用 cancel reason 规则同现有）；`startJobExecution` 的 catch 分支对这两个 action 使用 `sqlFileErrorResult`。
- 快照/操作流/审计：`pendingConfirms` 项增加 `forceManual`；操作流 summary/command 只用摘要；`op.stdout` 只用统计摘要；`writeAudit` 的 `outputSummary` 因而只含统计；工具结果由 server 的 `formatSqlFileOutcome` 生成，不含 SQL 内容/数据行。
- 并发：`db_export` / `db_import` 与其他 DB 作业一样可并发（没有额外互斥锁）；每个任务独立 `requestId`；同一文件的并发导出由「目标存在」与临时文件随机名隔离（后者最后 rename 时若目标存在报错）。

## Server RPC 接口

新增到 `rpcDefinition.methods`（`src/server.js`），并加入 `operationStart` 的 `allowed` 方法列表：

### `dbImportScan`

- input：`{ requestId: string, kind: "mysql"|"postgres", path: string }`，`additionalProperties: false`，required 三者。
- 校验：`requestId` 非空 ≤128；`kind` 合法；`path` 非空 ≤4096 无控制字符且必须为绝对路径（`path.isAbsolute` 通过，使用 `node:path`）。
- output：
  ```
  { ok: boolean, bytes: integer, statements: integer,
    counts: { type: "object", additionalProperties: true },
    destructive: boolean, code: string, error: string }
  ```
  required 全部字段，`additionalProperties: false`。
- 行为：调用 `scanSqlFile(path, kind)`；成功 `{ ok:true, bytes, statements, counts, destructive, code:"", error:"" }`；失败 `{ ok:false, bytes:0, statements:0, counts:{}, destructive:false, code, error }`。不读凭据、不访问数据库。错误 `error` 固定中文且不含 SQL 文本；捕获所有异常（`INTERNAL`）。
- 通过 `rpcLongOperation("dbImportScan", ...)` 调用；取消不跟踪（job 取消后忽略返回）。

### `dbExportRun`

- input：`{ requestId, kind, host, port, username, password, database, localPath, tables?, includeSchema?, includeData?, timeoutSec }`，`additionalProperties: false`，required 除 `tables`/`includeSchema`/`includeData` 外全部。
- output：`{ ok: boolean, localPath: string, bytes: integer, tables: integer, rows: integer, statements: integer, error: string, cancelled: boolean, timedOut: boolean }`（required 全部，additionalProperties false）。
- 校验：复用 `validateDbRunInput` 的连接/口令/超时规则（`localPath` 必须为绝对路径 ≤4096 无控制字符；`tables` 规则同工具；`includeSchema`/`includeData` 布尔且默认 true，不可同时 false；`timeoutSec` 1..3600）；校验失败返回固定全零/`error` 形态（`ok:false`）。
- 行为：调用 `dbDriver.runExport(validation.value)`；结果字段逐项归一化为固定类型；异常捕获返回 `ok:false,error:"SQL 导出失败：<脱敏信息>"`（不得含密码；`redactError`）。

### `dbImportRun`

- input：`{ requestId, kind, host, port, username, password, database, localPath, timeoutSec }`，`additionalProperties: false`，required 全部。
- output：`{ ok: boolean, localPath: string, bytes: integer, statements: integer, executed: integer, failedStatement: integer, failedLine: integer, affectedRows: integer, error: string, cancelled: boolean, timedOut: boolean }`（required 全部，additionalProperties false）。
- 校验：连接/口令/超时同 `validateDbRunInput`；`localPath` 绝对路径规则同上；`timeoutSec` 1..3600。
- 行为：调用 `dbDriver.runImport(validation.value)`；异常/校验失败归一化为固定形态；错误脱敏不含密码与 SQL 文本。

### `dbCancel`

- 复用现有 `dbCancel`；`dbDriver.cancelQuery(requestId)` 同时取消运行中的 query / export / import（共享 active 表）。

### 驱动接口（`src/lib/db-driver.js`）

- `createDbDriver` 返回增加：`runExport(input)`、`runImport(input)`（保留 `status`、`runQuery`、`cancelQuery`、`cancelAll`）。
- 两者入参为已校验值（含明文 `password` 仅内存使用，不落盘/不写错误）；返回上述 `dbExportRun` / `dbImportRun` 结果对象（驱动层 `ok` 字段也一致）。
- 错误消息统一 `redactError(msg, password)` + 截断（≤1000 字符）；导出/导入临时文件清理在 finally。
- `cancelAll()` / `cleanupAll` 行为保持不变，覆盖所有 active 操作。

## 安全边界

- 凭据：与现有 DB 驱动一致，明文密码只经 GUI app 半边内存与本地 RPC 瞬时传递，仅同机 server 调用；不进入任务 payload 快照/Store/日志/审计。
- SQL 内容：导入文件与导出内容只在 server 进程内存（流式缓冲）与磁盘文件之间流动；**工具结果、快照、操作流 `summary`/`command`/`stdout`/`stderr`、审计（含 outputSummary）、通知、错误信息**均不得包含导入文件 SQL 文本、数据行或导出内容；只含路径、字节数、语句/行数/分类统计、错误消息（脱敏且 `failedLine`/`failedStatement`）。
- 路径：GUI 侧按工作区解析相对路径；确认弹窗展示解析后的绝对路径与摘要（导入含大小/语句统计/破坏性计数提示）；导入确认由人工执行，不能由审批模型或记忆授权代替。导出目标拒绝覆盖已有文件；临时文件写完原子 rename。
- 文件大小：导出与导入上限 1 GiB；单语句上限 64M 字符；超限中止并清理。
- 解析器：不使用 `eval`/动态正则回溯危险模式；切分器逐字符状态机，内存只保留当前语句 + 当前块。

## 错误与边界情况

- 预检文件不存在/不是常规文件/读取失败 → `READ_FAILED`（确认前失败，不弹确认框）。
- 文件超 1 GiB → `FILE_TOO_LARGE`；非法 UTF-8 / 含 NUL → `INVALID_ENCODING`；空文件/仅注释 → `EMPTY_FILE`；单语句超 64M 字符 → `STATEMENT_TOO_LARGE`。
- PG `COPY ... FROM stdin` → `UNSUPPORTED_COPY`（提示 `pg_dump --inserts` 或本工具导出）；psql 元命令（`\connect`/`\restrict`/`\unrestrict`/`\.` 等）→ `UNSUPPORTED_META`。
- 导入执行中 DB 报错 → 停止、关闭连接（PG 未提交事务回滚）、返回 `failedStatement`/`failedLine`、已执行统计与脱敏错误；错误信息不含 SQL 文本。
- 导入文件在确认后变更：执行时重新校验常规文件/大小/编码（不重做全量预检亦可；若语句解析出错按执行失败返回）。
- 导出：目标已存在 → 报错不覆盖；父目录不可创建/不可写 → 报错并清理临时文件；写入超 1 GiB → 报错清理；表不存在/是视图/空间类型列/不支持的用户定义类型/分区表 → 明确报错（中文），不产生半成品目标文件；`includeSchema=false && includeData=false` 参数错误；`tables` 超过 200/非法名 → 参数错误。
- 导出/导入取消或超时：尽早中止、关闭客户端、清理临时文件，返回对应状态；已执行导入语句不回滚（除非文件自带事务且连接关闭回滚）。
- 只读连接：`db_import` 在预检前拒绝（`errors.readOnlyDenied`）；`db_export` 允许。
- 无工作区目录且使用相对/默认导出路径或相对导入路径 → `errors.localPathWorkspaceRequired`（确认前失败）。
- 审批：`db_import` 即使全局审批方式为自动、已有同工具「总是允许」记忆、宿主返回 always，也每次都弹人工确认且不写入新记忆；回退弹窗不显示「始终允许」。
- 多窗口/切换语言：确认文本与操作摘要按当前 app locale 生成；预检后切换语言不影响已生成的 `confirmSummary`（与现有 `vaultImport` 行为一致）。
- 连接在执行前被删除/连接失败/SSH 隧道未运行：沿用现有 DB 任务的 `errors.connectionDeleted*` / 自动连接错误 / 隧道错误处理，返回 `sqlFileErrorResult`。
- 同一 `requestId` 并发/重复：驱动返回「requestId 正在执行中」错误；`operationStart` 重复 requestId 返回「requestId 重复」（沿用）。
- 大表无主键：导出使用 LIMIT/OFFSET 分页（正确性优先，性能较差）；文档注明。
- 导出并发一致性：MySQL 需 InnoDB 才有一致性快照；MyISAM 等不保证，文档注明。

## 本地化、文档与测试

### 本地化（8 份 `gui/locales/*.json` 同步，占位符一致）

新增 key（zh 参考文案，其余 7 语言翻译，占位符一致）：
- `summary.dbExport`: `"sql 导出 {{path}}（{{scope}}，{{mode}}）"`
- `summary.dbExportScopeAll`: `"整库"`
- `summary.dbExportScopeTables`: `"表 {{names}}"`
- `summary.dbExportModeBoth`: `"结构+数据"`
- `summary.dbExportModeSchema`: `"仅结构"`
- `summary.dbExportModeData`: `"仅数据"`
- `summary.dbImport`: `"sql 导入 {{path}}"`
- `summary.dbImportDetail`: `"{{statements}} 条语句（CREATE {{create}}，INSERT {{insert}}，ALTER {{alter}}，DROP {{drop}}，TRUNCATE {{truncate}}，DELETE {{delete}}，UPDATE {{update}}，SELECT {{select}}，其他 {{other}}）；{{size}}；破坏性语句 {{risky}} 条"`（用于 app 生成确认/操作流摘要；`size` 为格式化大小字符串，如 `12.3 MiB`；各分类计数之和等于 `statements`）
- `confirm.importTitle`: `"确认导入 SQL 文件"`
- `confirm.importBody`: `"连接「{{name}}」（{{kind}}）请求导入 SQL 文件，必须人工审核确认：\n\n{{summary}}"`
- `confirm.reasonImportManual`: `"SQL 文件导入必须由人工审核确认"`
- `op.dbExportResult`: `"已导出 {{tables}} 张表 / {{rows}} 行 / {{bytes}} 到 {{path}}"`
- `op.dbImportResult`: `"已执行 {{executed}}/{{statements}} 条语句，影响 {{affectedRows}} 行"`
- 复用现有 `errors.localPathWorkspaceRequired`、`errors.kindMismatchDb`、`errors.readOnlyDenied`、`errors.userDenied`、`errors.cancelled` 等；不新增 server 端本地化（server 错误文案保持中文，与其他工具一致）。

### 文档

- README 8 语言：功能特性/工具表（工具数 14 → 16）、使用说明新增「SQL 文件导出/导入」、安全模型（导入强制人工审核、SQL 内容不进入 AI/审计/操作流）、已知限制（COPY FROM stdin、空间类型、分区表、跨 schema、大小上限、MySQL 部分回滚等）、项目结构（`sql-file.js`、`sql-dump.js`）更新；测试数量更新。
- `HANDOFF.md`：顶部状态摘要与目录结构、工具列表更新。
- 不改 `gui/plugin.toml` 能力（`workspace-write` 已声明）；无需新增依赖。

### 测试计划

- `test/sql-file.test.js`（新）：
  - 切分器 MySQL：分号切分、引号内分号、反斜杠转义、反引号、`--`/`#`/`/* */` 注释、`/*!40101 SET ... */` 保留并可分类、`DELIMITER $$`/`//`/`;;` 与恢复 `;` 的例程体、CRLF、BOM、末尾无分号、行号、空/纯注释跳过、语句超长、非法 UTF-8、NUL。
  - 切分器 PostgreSQL：`--`、嵌套块注释、单引号 `''`、`E'...'` 反斜杠、`$tag$` 美元引用、双引号标识符、`COPY ... FROM stdin` 拒绝、`\.`/`\restrict` 元命令拒绝、行号、跨 chunk 边界切分（把输入拆小块逐块 push 断言结果一致）。
  - 分类统计（各关键字、REPLACE、WITH、`/*!40101 ... */`、空语句），`scanSqlFile` 使用临时文件测 bytes/statements/counts/destructive/错误码（不存在/目录/超限/编码/空文件）。
- `test/sql-dump.test.js`（新，纯函数）：
  - MySQL/PG 标识符引用与转义；MySQL 字符串转义（含 `\0`、`\n`、Ctrl-Z、引号、反斜杠）；MySQL 各类型 select 表达式与字面量（NULL/数值/日期/二进制 `X''`/JSON 对象）；PG `quote_literal` 表达式与 INSERT 生成；`OVERRIDING SYSTEM VALUE` 条件；批次按行数/字符数切分；header/footer；默认文件名格式。
- `test/db-driver.test.js`（扩展，或新 `test/sql-file-driver.test.js`，使用注入 `sqlFactory` + 临时目录）：
  - 导出 MySQL：fake client 响应 `SHOW CREATE TABLE`/information_schema/分页 SELECT 等，断言写出的 `.sql` 内容（DROP/CREATE、INSERT 转义、UPDATE/数据分页、多页 keyset、无主键 offset、视图/例程/触发器/事件 + DELIMITER、DEFINER 剥离）、字节/表/行/语句计数、临时文件 rename、目标已存在拒绝、父目录创建、超限清理、取消/超时、错误脱敏与临时文件清理、空间类型/未知表报错、includeSchema/includeData 组合。
  - 导出 PostgreSQL：fake client 响应 catalog 查询与数据分页，断言 enum/序列/建表/约束/索引/函数/视图/触发器/注释/`setval`/`OWNED BY`/identity `OVERRIDING SYSTEM VALUE`/事务与顺序；不支持类型/分区表报错。
  - 导入：按序执行、遇错即停带 `failedStatement`/`failedLine`、成功统计与 `affectedRows` 求和、DELIMITER/美元引用语句整条传给 client、取消/超时关闭客户端、错误不泄露密码与 SQL 文本、重复 requestId 拒绝、共享 active 表 `cancelAll`。
  - 测试注入 fake client 需支持 `unsafe(sql)` 与 `close()`；文件流用真实临时文件（`node:fs`）。
- `test/server.test.js`（扩展）：
  - 工具注册存在 `db_export`/`db_import`；工具入参校验错误文本；`db_import` 任务 `needsConfirm:true` / `meta.forceManual:true` / `meta.readOnly:false`；`db_export` `needsConfirm:true` / `meta.readOnly:true`；工具结果格式化（成功/失败/取消/超时，无 SQL 内容）；`operationStart` 允许新方法；RPC schema 与各 handler 的输入校验/输出归一化/脱敏；`dbImportScan` 文件不存在/成功/超限/unsupported；`dbCancel` 取消导出/导入；`remote-ops` skill 文案包含新工具。
- `test/gui-app.test.js`（扩展）：
  - `db_export`/`db_import` 路径解析（相对/绝对/缺工作区/默认文件名/校验）；kind 拒绝；导出确认流程（正常人工/自动审批/已记住授权）、只读连接允许、执行成功/失败/取消/超时、审计与操作流无 SQL 内容、审计 outputSummary 仅统计、结果对象字段。
  - 导入：预检成功后再弹确认、预检失败不弹确认且 op 错误正确、预检阶段取消、只读连接拒绝、**自动审批模式仍走人工**、**已记住授权不生效**、**宿主返回 always 不写入记忆且按单次执行**、回退 `confirm` 的 always 不写入记忆、forceManual 时 `buildHostPermissionRequest` 无 `save` 字段、pendingConfirms 快照含 `forceManual`、执行成功/失败（failedStatement/failedLine）/取消/超时、同机/密钥/隧道错误沿用、审计/输出摘要无 SQL。
  - 摘要/命令文本/结果摘要生成（统计文本、路径截断、脱敏）。
- `test/gui-init.test.js`（扩展）：
  - 回退确认弹窗对 `forceManual` 项渲染 `confirm.importTitle`/`confirm.importBody`、显示摘要/命令、无「始终允许」按钮与提示、拒绝/执行回传 `decision`；普通写操作弹窗保持原样（仍显示始终允许）。
- `test/gui-locales.test.js`：8 语言包含全部新 key 且占位符一致。
- 全量 `npm test` 通过；README 中测试数量更新。

## 接口一致性与实现布局

- `src/lib/sql-file.js`：切分器/分类/扫描/错误类/常量。
- `src/lib/sql-dump.js`：方言纯函数（引用/字面量/select 表达式/INSERT/header/footer/默认导出文件名）。
- `src/lib/db-driver.js`：`runExport`/`runImport`（复用 active 表、sqlFactory、超时/取消/脱敏）。
- `src/server.js`：工具注册、RPC schema/handler、校验函数、`formatSqlFileOutcome`、skill 文案。
- `gui/app.js`：路径解析、预检、强制人工审批、执行/取消/结果/摘要。
- `gui/init.js`：回退确认弹窗支持 `forceManual`。
- `gui/locales/*.json`、README 8 语言、HANDOFF.md、测试文件。
