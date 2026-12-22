# 内置数据库驱动（Bun.SQL）+ 可选客户端安装 Implementation Plan

> **历史文档（已废弃部分）**：2026-12-23 已彻底移除系统客户端执行引擎、客户端探测/托管/下载安装及 `network` 能力；当前仅保留内置 `Bun.SQL` 驱动与相关 RPC。本文档中的 CLI 引擎、客户端安装、`driver` 字段与 `network` capability 任务均不再适用。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** MySQL / PostgreSQL 连接默认经 OpenCode server 半边的 Bun.SQL 内置驱动执行，保留并支持 mysql.exe / psql 切换；连接配置面板提供客户端状态与 Windows MySQL 客户端可选安装。

**Architecture:** GUI app 半边继续拥有连接、钥匙串、SSH 隧道、确认与审计；需要内置驱动时经本地 RPC `dbRun`/`dbCancel` 把单次查询参数与临时密码交给 server 半边（Bun），驱动在 `src/lib/db-driver.js` 中用 `Bun.SQL` 执行并返回归一化结果。系统客户端路径保留为可切换引擎，面板可通过 `Http.FetchAsync` 下载固定校验和的 MySQL 客户端到插件数据目录。

**Tech Stack:** server ESM（Node >=20 / 运行于 opencode-cli 的 Bun 1.4.4 的 `Bun.SQL`）、GUI CommonJS + Psychoscript（契约 1.22）、`node:test`。

**Spec:** `docs/superpowers/specs/2026-12-22-builtin-db-driver-design.md`

## Global Constraints

- 零第三方运行时依赖；不新增 npm 依赖；Bun 专有 API 只允许出现在 `src/lib/db-driver.js` 并由 `typeof Bun !== "undefined"` 守卫，Node 测试仍必须通过。
- server 半边只用 ESM + Node 内置模块 / Bun 全局；GUI 半边只能用 CommonJS + Psychoscript 宿主服务（`Process`/`App`/`Server`/`Contracts`/`Http`/`System` 等），不能 require npm 包或 Node 模块。
- 凭据静态只存系统钥匙串；明文密码/私钥不得进入 Store、审计、日志、操作流或 AI 工具结果；审计脱敏、最多 500 条。内置查询的密码只经本次本地 RPC 临时传递。
- 写操作始终人工确认；只读连接直接拒绝写操作；移除连接/断开按钮的现状保持不变；AI 工具调用自动连接。
- 可选安装只由用户点击触发：固定 HTTPS URL `https://community.chocolatey.org/api/v2/package/mysql-cli/8.0.26`，整包 SHA-256 `2f9b0af7e7e60e5c2c3ad6ca920692b42a92cfadd9a26140a1fcb9ab3c95f077`，仅支持 Windows x64 MySQL 8.0.26；只写入 `App.PluginDataDir()` 的 `clients/mysql/8.0.26/` 或 `App.TempDir()` 临时区；总配额 64MiB。
- 不杀正在运行的 OpenCode Desktop，不触碰 `D:\Workspace\novel\codes\novelrs`，不提交 `opencode-go` 密钥，不 push/不做远程 git 操作；仅本地提交到 `feat/mvp`。
- 测试命令：`node --test`（或 `npm test`）；语法检查 `node --check gui/app.js gui/init.js`。

## Review Focus

- 数据库密码含 `@ : / ? # %` 等特殊字符时，内置驱动的连接 URL 不能解析错误；`buildSqlUrl` 必须逐段编码并覆盖 IPv6 主机。
- 取消或超时与查询自身完成之间的竞态：查询晚到的成功/失败不得覆盖已确定的 `cancelled` / `timedOut` 结果，也不得重复 settle。
- 旧版本保存的连接元数据没有 `driver` 字段，或 `driver` 为非法值：清洗后必须回退 `"auto"`，不能导致连接不可用。
- 客户端安装任何阶段失败（下载、SHA-256、解压、读取、写最终文件）都不能留下半成品或卡在 `installing` 状态；安装中的重复点击不得触发第二次下载。
- 内置驱动不可用 / server 与桌面不同机（`Servers.Endpoint().sameMachine === false`）：`auto` 必须回退系统客户端，显式 `builtin` 必须给出明确错误，不能静默改走 CLI。

---

### Task 1: Server 驱动核心 `db-driver.js`

**Files:**
- Create: `src/lib/db-driver.js`
- Test: `test/db-driver.test.js`

**Interfaces:**
- Produces（ESM exports）：
  - `detectBuiltin(env = globalThis) -> { builtin, mysql, postgres, runtime: "bun"|"node", version }`
  - `buildSqlUrl({ kind, host, port, username, password, database }) -> string`（无效输入抛 `Error`）
  - `normalizeCell(value) -> string | null`
  - `normalizeResult(result) -> { columns: string[], rows: (string|null)[][], affectedRows: number }`
  - `redactError(message, password) -> string`
  - `createDbDriver(options = {}) -> { status(), runQuery(input), cancelQuery(requestId), cancelAll() }`
    - `options`: `{ sqlFactory?: (url) => SQLClient, timeoutMs?: number }`
    - `status()` 返回 `detectBuiltin()` 形状
    - `runQuery(input)`: `input = { requestId, kind, host, port, username, password, database, sql, timeoutSec }`；返回 Promise<`{ columns, rows, affectedRows, error, cancelled, timedOut }`>，查询/校验错误全部放进 `error`，不 reject
    - `cancelQuery(requestId) -> boolean`；`cancelAll() -> number`
- 默认 `sqlFactory(url)`：若 `globalThis.Bun?.SQL` 不存在则抛 `Error("内置数据库驱动不可用：当前运行时不支持 Bun.SQL")`；否则 `new globalThis.Bun.SQL({ url, max: 1 })`。客户端需有 `unsafe(sql) -> thenable|{then, cancel?}` 与 `close()`（可异步）；查询 thenable 优先支持 `cancel()`。

- [ ] **Step 1: 写失败测试** `test/db-driver.test.js`

测试用例与断言（使用本地 `fakeClient`/`fakeQuery` 辅助；`fakeQuery` 提供 `then/resolve/reject/cancel` 便于验证竞态）：
```js
test("detectBuiltin reports Bun.SQL availability", () => {
  assert.deepEqual(detectBuiltin({}), { builtin:false, mysql:false, postgres:false, runtime:"node", version:"" });
  assert.deepEqual(detectBuiltin({ Bun:{ SQL:function(){}, version:"1.4.5" } }),
    { builtin:true, mysql:true, postgres:true, runtime:"bun", version:"1.4.5" });
});
test("buildSqlUrl encodes credentials and IPv6 hosts", () => {
  const url = buildSqlUrl({ kind:"mysql", host:"db.local", port:3306, username:"u@x", password:"p@ss:w/rd?#%", database:"my db" });
  assert.equal(url, "mysql://u%40x:p%40ss%3Aw%2Frd%3F%23%25@db.local:3306/my%20db");
  assert.equal(buildSqlUrl({ kind:"postgres", host:"::1", port:5432, username:"u", password:"", database:"d" }), "postgres://u:@[::1]:5432/d");
  assert.throws(() => buildSqlUrl({ kind:"oracle", host:"h", port:1, username:"u", password:"", database:"d" }));
  assert.throws(() => buildSqlUrl({ kind:"mysql", host:"h", port:0, username:"u", password:"", database:"d" }));
});
test("normalizeResult normalizes rows, cells and affected rows", () => {
  assert.deepEqual(normalizeResult([{ id:1, name:"alice", note:null }]),
    { columns:["id","name","note"], rows:[["1","alice",null]], affectedRows:0 });
  assert.deepEqual(normalizeResult([]), { columns:[], rows:[], affectedRows:0 });
  assert.deepEqual(normalizeResult({ rows:[{ a:1 }], columns:["a"], affectedRows:2 }),
    { columns:["a"], rows:[["1"]], affectedRows:2 });
  assert.deepEqual(normalizeResult({ affectedRows:3 }), { columns:[], rows:[], affectedRows:3 });
  assert.equal(normalizeCell(10n), "10");
  assert.equal(normalizeCell(new Date("2026-01-02T03:04:05.000Z")), "2026-01-02T03:04:05.000Z");
  assert.equal(normalizeCell(true), "true");
});
test("runQuery returns normalized rows and closes the client", async () => { /* fake 返回 [{id:1}]，断言结果 columns/rows、client.closed === true、active 清空；空 sql 或 timeoutSec:0 返回 { error: /参数无效|不能为空/, rows: [] } 且不调用 sqlFactory */ });
test("runQuery times out and ignores late settlement", async () => {
  const driver = createDbDriver({ sqlFactory: () => fakeHangingClient, timeoutMs: 20 });
  const result = await driver.runQuery({ requestId:"r1", kind:"mysql", host:"h", port:3306, username:"u", password:"pw", database:"d", sql:"SELECT 1", timeoutSec:1 });
  assert.equal(result.timedOut, true); assert.equal(result.cancelled, false);
  fakeHangingQuery.resolve([{ late:1 }]); // 晚到结果不得改变结果
  assert.equal(result.rows.length, 0);
});
test("cancelQuery and cancelAll cancel active queries", async () => { /* 挂起两个请求，cancelQuery("r1")===true 后结果 cancelled:true；再次 cancelQuery("r1")===false；cancelAll()===1 */ });
test("runQuery redacts the password from errors", async () => {
  // fake 拒绝 Error("Access denied for mysql://u:p@ss@db.local/db password=p@ss")
  // 断言 result.error 含 [REDACTED]，不含 "p@ss"
});
```
- [ ] **Step 2: 运行测试确认失败**：`node --test test/db-driver.test.js`，Expected: FAIL（模块不存在）。
- [ ] **Step 3: 实现 `src/lib/db-driver.js`**

按 Interfaces 实现。要求：
- `normalizeResult` 同时接受：对象行数组（取首行键作列名）、`{rows, columns?, affectedRows?}` 对象、空数组、无 rows 的写结果对象。`normalizeResult` 用于结果映射；`normalizeCell`：`null/undefined -> null`，`string -> 原样`，`number/boolean/bigint/Date -> String/ISO`，`Uint8Array` -> `"0x"+hex` 且最多 64 字节（超出加 `…`），对象 -> `JSON.stringify` 后截断 2000 字符。
- `redactError` 替换字符串形式密码为 `[REDACTED]`，并把 `://user:pass@` 中的 pass 替换为 `[REDACTED]`，返回字符串。
- `runQuery`：校验必填（requestId/sql 非空、timeoutSec 为 1..3600 整数、`buildSqlUrl` 成功）；同一 `requestId` 已在 active 时返回 error `"requestId 正在执行中"`；把 entry 放入 `active` Map（`{ cancel }`）。用 `options.timeoutMs ?? timeoutSec*1000` 设 setTimeout；超时/取消设置标志、调用 `query.cancel?.()` 并 `client.close?.()`（catch 忽略）、立即 resolve（只 resolve 一次）；查询成功/失败后清理定时器与 `active`；关闭客户端（catch 忽略）；错误经 `redactError`。取消、超时、错误三种结果均返回全字段对象。
- `status()` 返回 `detectBuiltin()`。
- [ ] **Step 4: 运行 `node --test test/db-driver.test.js`**，Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add src/lib/db-driver.js test/db-driver.test.js
git commit -m "feat: add Bun.SQL server-side database driver"
```

---

### Task 2: Server RPC `driverStatus` / `dbRun` / `dbCancel`

**Files:**
- Modify: `src/server.js`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: Task 1 的 `createDbDriver`、`detectBuiltin`（`createDbDriver().status()` 返回同形）。
- Produces:
  - `createRemoteOps(ctx, options)` 支持 `options.dbDriver` 注入（默认 `createDbDriver()`）；RPC 方法新增 `driverStatus`、`dbRun`、`dbCancel`；`cleanup()` 调 `dbDriver.cancelAll()`。
  - `driverStatus` 输出 `{ builtin, mysql, postgres, runtime, version }`。
  - `dbRun` 输入 `{ requestId, kind, host, port, username, password, database, sql, timeoutSec }`（全部 required，`additionalProperties:false`）；合法范围：`requestId` 非空 ≤128、`kind` ∈ `mysql|postgres`、`host` 非空 ≤255、`port` 整数 1..65535、`username` 非空 ≤128、`password` 字符串、`database` 非空 ≤128、`sql` trim 非空且长度 ≤ `512 * 1024`、`timeoutSec` 整数 1..3600。
  - `dbRun` 输出 required：`{ columns: string[], rows: array[], affectedRows: integer, error: string, cancelled: boolean, timedOut: boolean }`；校验失败返回 `{ columns:[], rows:[], affectedRows:0, error:"参数无效：<详情>", cancelled:false, timedOut:false }` 且不调用驱动。
  - `dbCancel` 输入 `{ requestId: string }`（required，非空），输出 `{ ok: boolean }`；空/非法输入返回 `{ ok:false }`。
  - RPC 输入/输出 schema 使用 `additionalProperties:false`，`dbRun` 不把入参写入日志/事件/progress。

- [ ] **Step 1: 写失败测试（追加到 `test/server.test.js`）**
```js
test("setup registers four tools and the remoteops RPC", async () => { /* 更新期望：Object.keys(methods).sort() 等于 ["dbCancel","dbRun","driverStatus","finish","poll"] */ });
test("driverStatus returns the injected driver status", async () => {
  // fake = { status: () => statusObj, runQuery: async()=>{}, cancelQuery: ()=>false, cancelAll: ()=>0 }
  // createRemoteOps(ctx, { dbDriver: fake }); handlers.driverStatus({}, {}) deepEqual statusObj
});
test("dbRun validates input without calling the driver", async () => {
  // 分别传 {}、kind:"oracle"、port:0、sql:"   "、timeoutSec:0；断言 error 匹配 /参数无效/，fake calls === 0
});
test("dbRun delegates valid queries and returns driver results", async () => {
  // 合法 input 含 password；断言 fake.lastInput 深等于 input，返回值深等于 fakeResult
});
test("dbCancel reports whether a query was cancelled and cleanup cancels all", async () => {
  // dbCancel("r1") -> { ok:true }；dbCancel("") -> { ok:false }；await cleanup() 后 fake.cancelAllCount === 1
});
```
同时保留现有 tools/job 测试，确保注入 fake 后 `remote_list_connections` 等现有测试不依赖真实 Bun。
- [ ] **Step 2: 运行 `node --test test/server.test.js`**，Expected: 新测试 FAIL（方法缺失/键不符）。
- [ ] **Step 3: 实现 `src/server.js` 变更**
  - `import { createDbDriver } from "./lib/db-driver.js";`
  - `const dbDriver = options.dbDriver || createDbDriver();`
  - 在 `rpcDefinition.methods` 增加三个方法 schema（required + additionalProperties:false）；rows schema 用 `{ type:"array", items:{ type:"array" } }`。
  - `rpcHandlers` 增加 `driverStatus`、`dbRun`、`dbCancel`；写 `validateDbRunInput(data)` 返回 `{ ok:true, value } | { ok:false, error }`，按上面范围校验类型（`Number.isInteger`、`typeof`、trim），并限制 `sql.length <= 512 * 1024`。
  - `cleanup()` 中调用 `dbDriver.cancelAll()`（try/catch 包裹，不阻止其他清理）。
- [ ] **Step 4: 运行 `node --test test/server.test.js test/db-driver.test.js`**，Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: add built-in database driver RPC methods"
```

---

### Task 3: GUI 纯逻辑：SHA-256 与客户端 manifest

**Files:**
- Create: `gui/lib/sha256.js`
- Create: `gui/lib/clients.js`
- Test: `test/gui-clients.test.js`

**Interfaces:**
- `gui/lib/sha256.js`：`module.exports = { sha256Hex }`；`sha256Hex(input: string | Uint8Array | number[]) -> string`（64 位小写 hex；内部自行做 UTF-8 编码，不依赖 TextEncoder/Buffer）。
- `gui/lib/clients.js`：`module.exports = { MYSQL_MANIFEST, TEMP_ARCHIVE_REL, TEMP_EXTRACT_REL, getManifest, supportsInstall, managedProgramPath, managedLicenseRel, managedFileRels }`
  - `TEMP_ARCHIVE_REL = "client-install/mysql.nupkg"`，`TEMP_EXTRACT_REL = "client-install/extract"`
  - `MYSQL_MANIFEST` 必须精确为：
    ```js
    {
      tool: "mysql", version: "8.0.26", platform: "windows",
      url: "https://community.chocolatey.org/api/v2/package/mysql-cli/8.0.26",
      sha256: "2f9b0af7e7e60e5c2c3ad6ca920692b42a92cfadd9a26140a1fcb9ab3c95f077",
      archiveBytes: 3312437, license: "GPLv2",
      sourceLabel: "Chocolatey mysql-cli 8.0.26（Oracle MySQL Community Edition 客户端）",
      installRoot: "clients/mysql/8.0.26", program: "mysql.exe",
      files: [
        { archivePath: "tools/mysql.exe", dest: "mysql.exe" },
        { archivePath: "tools/libcrypto-1_1-x64.dll", dest: "libcrypto-1_1-x64.dll" },
        { archivePath: "tools/libssl-1_1-x64.dll", dest: "libssl-1_1-x64.dll" },
        { archivePath: "tools/LICENSE.txt", dest: "LICENSE.txt", text: true },
      ],
    }
    ```
  - `getManifest(tool)`：`"mysql"` 返回 `MYSQL_MANIFEST`，否则 `null`。
  - `supportsInstall(tool, platform)`：`tool === "mysql" && platform === "windows"`。
  - `managedProgramPath(dataDir, tool, platform)`：`"<dataDir>/clients/mysql/8.0.26/mysql.exe"`（去掉 dataDir 末尾斜杠；不支持时返回 `""`）。
  - `managedLicenseRel(tool)`：`"clients/mysql/8.0.26/LICENSE.txt"`（不支持返回 `""`）。
  - `managedFileRels(tool)`：4 个 `installRoot + "/" + dest` 相对路径（不支持返回 `[]`）。

- [ ] **Step 1: 写失败测试 `test/gui-clients.test.js`**
```js
test("sha256Hex matches Node crypto for text and bytes", () => {
  const crypto = require("node:crypto"); // 测试内可用；被测模块不可用
  // ""、 "abc"、中文 "信汇"、 Uint8Array.from([0,1,255]) 与实际 crypto.createHash("sha256") 比较
});
test("MySQL manifest pins the official-derived client package", () => {
  // getManifest("mysql") === MYSQL_MANIFEST；URL 以 https:// 开头；sha256 匹配 /^[0-9a-f]{64}$/；
  // files 含 4 个 archivePath；licenseVersion 8.0.26 + GPLv2
});
test("install support and managed paths are Windows MySQL only", () => {
  // supportsInstall("mysql","windows") true；("postgres","windows")/("mysql","linux") false
  // managedProgramPath("/data/plugin/","mysql","windows") === "/data/plugin/clients/mysql/8.0.26/mysql.exe"
  // managedProgramPath 对不支持平台/tool 返回 ""
  // managedFileRels("mysql") 长度 4 且 includes LICENSE.txt 路径
});
```
（测试文件用 `createRequire(import.meta.url)` 加载 CommonJS 模块，遵循 `test/gui-commands.test.js` 风格。）
- [ ] **Step 2: 运行 `node --test test/gui-clients.test.js`**，Expected: FAIL（模块不存在）。
- [ ] **Step 3: 实现 `gui/lib/sha256.js` 与 `gui/lib/clients.js`**

`sha256Hex` 用纯 JS SHA-256（不引用 `crypto`/`Buffer`/`TextEncoder`；对字符串按 UTF-8 码点编码，含代理对处理；对数组/Uint8Array 直接用字节）。`clients.js` 按上面常量/函数实现，保持 CommonJS `module.exports`。
- [ ] **Step 4: 运行 `node --test test/gui-clients.test.js`**，Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add gui/lib/sha256.js gui/lib/clients.js test/gui-clients.test.js
git commit -m "feat: add client manifest and sha256 helper for optional install"
```

---

### Task 4: 连接 `driver` 字段与 `network` capability

**Files:**
- Modify: `gui/lib/commands.js`
- Modify: `gui/app.js`（仅 `buildConnectionMeta` 增加字段）
- Modify: `gui/plugin.toml`
- Test: `test/gui-commands.test.js`、`test/gui-app.test.js`、`test/plugin-toml.test.js`

**Interfaces:**
- `sanitizeConnection(conn)` 新增字段 `driver: "auto"|"builtin"|"cli"`：仅当原值为 `"builtin"` 或 `"cli"` 时保留，否则 `"auto"`（含缺失/非法/旧数据）。
- `validateConnectionInput(input, existing)`：DB 类型若 `form.driver !== undefined` 且不在 `["auto","builtin","cli"]` 中则追加错误 `数据库执行引擎必须是 auto、builtin 或 cli`；SSH 连接忽略该字段。
- `buildConnectionMeta(payload, ...)` 为 DB 类型写入 `driver`（`payload.driver` 为 builtin/cli 否则 auto），SSH 写 `"auto"`。
- `gui/plugin.toml`：`capabilities = ["process", "network", "secrets", "server-rpc"]`。

- [ ] **Step 1: 写失败测试**
  - `test/gui-commands.test.js` 追加：
```js
test("sanitizeConnection defaults unknown driver values to auto", () => {
  // sanitizeConnection({id:"c",kind:"mysql",driver:"builtin"}).driver === "builtin"
  // sanitizeConnection({id:"c",kind:"mysql",driver:"weird"}).driver === "auto"
  // sanitizeConnection({id:"c",kind:"mysql"}).driver === "auto"
});
test("validateConnectionInput accepts only known database driver modes", () => {
  // 基于现有 mysql 表单；driver: "builtin"/"cli"/"auto"/undefined 通过；driver:"bogus" 失败且 errors 包含 /执行引擎/
});
```
  - `test/plugin-toml.test.js` 更新 capabilities 排序期望为 `["network","process","secrets","server-rpc"]`。
  - `test/gui-app.test.js` 追加：
```js
test("saveConnection persists the selected database driver", async () => {
  // 保存 mysql payload driver:"cli" -> host.latest.connections[0].driver === "cli"
  // 保存另一条缺省 driver 的 mysql -> driver === "auto"
});
```
- [ ] **Step 2: 运行失败测试**：`node --test test/gui-commands.test.js test/gui-app.test.js test/plugin-toml.test.js`，Expected: 新测试 FAIL。
- [ ] **Step 3: 实现**

修改 `commands.js` 的 `sanitizeConnection`、`validateConnectionInput`、`gui/app.js` 的 `buildConnectionMeta`（DB 分支 `driver` 取 `payload.driver`，仅接受 builtin/cli，否则 auto；SSH 分支 `driver: "auto"`），以及 `gui/plugin.toml` capabilities。
- [ ] **Step 4: 运行 `node --test test/gui-commands.test.js test/gui-app.test.js test/plugin-toml.test.js`**，Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add gui/lib/commands.js gui/app.js gui/plugin.toml test/gui-commands.test.js test/gui-app.test.js test/plugin-toml.test.js
git commit -m "feat: persist database driver mode and declare network capability"
```

---

### Task 5: GUI app 驱动状态检测、客户端状态与快照

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`（扩展 host mock）

**Interfaces:**
- 快照新增：
  - `drivers`: `{ checked: boolean, builtin: boolean, mysql: boolean, postgres: boolean, runtime: string, version: string }`
  - `clients`: `{ mysql: ClientStatus, postgres: ClientStatus }`，`ClientStatus = { available: boolean, source: "managed"|"system"|"none", version: string, path: string, installable: boolean, installing: boolean, phase: ""|"downloading"|"verifying"|"extracting"|"installing", error: string }`
- 请求新增：`refreshClients`（异步探测/刷新后发布）；启动时异步探测 `driverStatus` 并发布。
- App 内部函数（供后续任务使用）：
  - `async function ensureDriverStatus() -> Promise<void>`：若尚未探测则调用 RPC `driverStatus`，更新 `drivers`（失败则 `checked:true, builtin:false, mysql:false, postgres:false`，日志只记一次 warn）。
  - `function isSameMachineServer() -> boolean`：若 `ctx.GetService("Servers")` 的 `Endpoint()` 返回 `{ sameMachine: false }` 则 false，否则 true（服务缺失/调用异常按 true）。
  - `async function hasManagedClient(tool) -> boolean`：仅 mysql；通过 `App.ReadDataFileAsync(clientsLib.managedLicenseRel("mysql"))` 非 null/undefined 判定。
  - `async function resolveClientProgram(tool: "mysql"|"psql") -> string`：mysql 且有托管客户端时返回 `clientsLib.managedProgramPath(App.PluginDataDir(), "mysql", platform)`，否则 `commands.programFor(tool, platform)`。
  - `async function refreshClients()`：更新 `clientsState`：
    - mysql：有托管客户端 → `{available:true, source:"managed", version:"8.0.26", path: managedProgramPath(...)}`；否则 `Process.RunAsync({ program: commands.programFor("mysql", platform), args:["--version"], timeout:5 })`，仅当 `out && out.ok && out.code === 0` 且 stdout/stderr 匹配 `/(\d+\.\d+(?:\.\d+)?)/` 时 `{available:true, source:"system", version: match[1], path: program}`，否则 none。
    - postgres：`--version` 探测 `psql`，同上（无托管）。
    - 保留已有 `installing/phase/error`；刷新 `installable = clientsLib.supportsInstall(tool, platform)`；发布快照。
  - `rpcCall(method, input, dir, timeoutSec?)`：新增可选 `timeoutSec`，默认 `REQUEST_TIMEOUT_SEC`；`options.timeout = timeoutSec || REQUEST_TIMEOUT_SEC`。

- [ ] **Step 1: 扩展 host mock（`test/gui-app.test.js`）并写失败测试**
  - host 增加 `driverStatusResponse`（默认 `{ builtin:false, mysql:false, postgres:false, runtime:"node", version:"" }`）、`rpc.calls: []`、`runAsyncHandler: null`、`serverEndpoint: { sameMachine: true }`。
  - `services.Process.RunAsync(spec)`：有 `host.runAsyncHandler` 则返回其结果，否则返回 `{ ok:true, code:0, stdout:"", stderr:"", timedOut:false }`。
  - `services.Server.RpcAsync`：先 `host.rpc.calls.push({ method, input: clone(input), options: clone(opts) || null })`；处理 `driverStatus` 返回 `{ ok:true, status:200, json:{ output: host.driverStatusResponse }, text: JSON.stringify({ output: host.driverStatusResponse }) }`；其他已有 poll/finish 保持；未知方法仍抛错。
  - `services.Servers = { Endpoint() { return host.serverEndpoint || { sameMachine: true }; } }`（放在 `ctx.GetService` 返回的 services 中）。
  - 新测试：
```js
test("driver status probe and refreshClients populate the snapshot", async () => {
  // options platform "windows"; driverStatusResponse { builtin:true, mysql:true, postgres:true, runtime:"bun", version:"1.4.4" }
  // start; waitFor(host.latest.drivers.checked && host.latest.drivers.builtin)；
  // 断言 host.rpc.calls 有 driverStatus；
  // host.runAsyncHandler = (spec) => spec.program === "mysql.exe" ? { ok:true, code:0, stdout:"mysql  Ver 8.0.26 for Win64 on x86_64", stderr:"" } : { ok:true, code:0, stdout:"", stderr:"" };
  // host.latest.request("refreshClients", {}); waitFor clients.mysql.source === "system" && clients.mysql.version === "8.0.26"；
  // clients.mysql.installable === true；clients.postgres.source === "none" && installable === false；
  // host.dataFiles.set("data:clients/mysql/8.0.26/LICENSE.txt", "GPL");
  // request refreshClients；waitFor clients.mysql.source === "managed" && path === "/data/plugin/clients/mysql/8.0.26/mysql.exe"
});
```
  - 同时确认现有测试在默认 `driverStatus`（builtin:false）下仍通过。
- [ ] **Step 2: 运行 `node --test test/gui-app.test.js`**，Expected: 新测试 FAIL。
- [ ] **Step 3: 实现 `gui/app.js` 状态/探测/快照**
  - 顶部 `const clientsLib = require("./lib/clients.js");`；添加服务获取（`Servers` try/catch；`Http` 可在 Task 8 加）。
  - 初始 `drivers` 与 `clientsState`（`installable` 初始按 `clientsLib.supportsInstall(tool, platform)`；`platform` 已在顶部）。
  - 实现 `ensureDriverStatus`/`isSameMachineServer`/`hasManagedClient`/`resolveClientProgram`/`refreshClients`；在 boot（`knownHostsReady = ensureKnownHosts(); publishNow();` 之后）启动 `ensureDriverStatus(); refreshClients();`（不阻塞 setup，失败被各自捕获）。
  - `buildSnapshot()` 添加 `drivers: { ...drivers }`、`clients: { mysql: {...clientsState.mysql}, postgres: {...clientsState.postgres} }`。
  - `request()` 增加 `else if (kind === "refreshClients") { task.spawn(async () => { await refreshClients(); }); }`。
- [ ] **Step 4: 运行 `node --test test/gui-app.test.js`**，Expected: PASS（含既有测试）。
- [ ] **Step 5: Commit**

```bash
git add gui/app.js test/gui-app.test.js
git commit -m "feat: probe built-in driver and system clients in the app half"
```

---

### Task 6: 连接探测按引擎分支（内置 / CLI）与隧道

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- `newRuntime` 增加 `driver: ""`, `program: ""`；`stopRuntime`/`failRuntime` 重置 `rt.driver = ""`, `rt.program = ""`。
- `async function resolveDbEngine(conn) -> { engine: "builtin" } | { engine: "cli", program: string }`：
  - mode = conn.driver 为 builtin/cli 否则 auto；CLI 的 tool 名：mysql→`mysql`、postgres→`psql`；
  - `cli` 直接返回 `{ engine:"cli", program: await resolveClientProgram(tool) }`；
  - `await ensureDriverStatus()`；`builtinReady = drivers.builtin && drivers[kindKey] && isSameMachineServer()`；
  - `builtin` 显式但 `!builtinReady` 抛 `Error("内置驱动不可用（当前 OpenCode server 运行时未提供 Bun.SQL 或不是本机 server）；请切换为自动或系统客户端。")`；
  - `auto`：`builtinReady` 用内置，否则 `{ engine:"cli", program: await resolveClientProgram(tool) }`；不在此处调用任何 CLI。
- 拆出 `async function startDbTunnel(conn, rt, token) -> Promise<number>`：执行现有 `ensureTunnelConnection`、`System.FreePort`、临时私钥、`Process.Spawn(ssh -N -L ...)`、stderr/Exited 监听，返回 `localPort`；失败 throw；token 失效返回 0。
- `async function probeBuiltinDb(conn, rt, token, secrets, host, port)`：调用 `rpcCall("dbRun", { requestId: "probe-"+safeRandomId().slice(0,16), kind: conn.kind, host, port: Number(port), username: conn.dbUser, password: secrets.dbPassword || "", database: conn.dbName, sql: "SELECT 1", timeoutSec }, null, timeoutSec + 5)`：
  - 直连：单次尝试，`timeoutSec = Math.min(DB_PROBE_TIMEOUT_SEC, 5)`；
  - 有 `conn.sshTunnel`：按现有 `TUNNEL_PROBE_DEADLINE_MS` 重试（间隔 0.5s，`remaining` 计算超时秒数 1..5）；`res.cancelled` 抛 `"数据库连接探测已取消"`，`res.timedOut` 记录 `"数据库连接探测超时"`，`res.error` 记录脱敏错误，成功后返回；每轮检查 `runtimeIsCurrent`；RPC 抛错直接 throw。
- `connectDb(conn, rt, token, secrets)`：
  - 先 `resolveDbEngine(conn)`；token 失效返回；
  - 内置：若有 SSH 隧道则 `startDbTunnel`（返回 0 则返回）；effective host `"127.0.0.1"` / localPort，否则 `conn.dbHost` / `Number(conn.dbPort || defaultPortFor)`；调用 `probeBuiltinDb`；抛错时若 `rt.tunnelStderr` 非空追加 `；SSH 隧道输出：` + 末尾 500 字符（同现有）；成功后 `rt.driver="builtin"; rt.program=""; rt.status="connected"; rt.error=""; bump(true)`；
  - CLI：`rt.driver="cli"; rt.program=selection.program`；有隧道时用 `startDbTunnel` + 现有 `probeTunnelDb(..., selection.program)`（隧道 stderr 追加保留）；直连沿用现有 `runCaptured` 探测（program 用 `selection.program`）；成功后 `status connected`。
- `missingClientMessage(tool, program, error)`：对 `tool === "mysql"` 在末尾追加 `"，或在连接面板中安装 MySQL 客户端/切换到内置驱动"`（保留现有前缀与测试可匹配的 `未找到或无法启动`）。

- [ ] **Step 1: 扩展 host mock 的 RPC 并写失败测试**
  - `host.rpc.dbRunHandler`（可选）：`RpcAsync` 收到 `dbRun` 时若 `host.rpc.dbRunHandler` 为函数则 `const output = await host.rpc.dbRunHandler(input, opts, host)`；否则返回 `{ columns:[], rows:[], affectedRows:0, error:"unexpected dbRun", cancelled:false, timedOut:false }`；以 `{ ok:true, status:200, json:{ output } }` 返回。
  - `dbCancel` 记录 `host.rpc.dbCancelCalls.push({ input: clone(input), options: clone(opts)||null })`，返回 `{ ok:true }`（或委托 `host.rpc.dbCancelHandler`）。
  - 新测试：
```js
test("builtin database connect probes through the SSH tunnel port", async () => {
  // platform "windows"; driverStatusResponse builtin:true mysql:true postgres:true
  // 保存 SSH(sshPayload) + mysql(dbHost "db.internal", dbPort 3306, dbName "app", dbUser "app", dbPassword "pw", sshTunnel ssh.id, driver "auto")
  // host.rpc.dbRunHandler = (input) => ({ columns:["1"], rows:[["1"]], affectedRows:0, error:"", cancelled:false, timedOut:false });
  // connect db -> wait connected; 断言 dbRun 调用参数 { kind:"mysql", host:"127.0.0.1", port:40001, username:"app", password:"pw", database:"app", sql:"SELECT 1", timeoutSec:5 }；
  // host.processes 中无 mysql/mysql.exe；tunnel args 包含 "127.0.0.1:40001:db.internal:3306"；连接 driver 仍为 "auto"；
  // 另建一个无隧道 mysql 连接(直连) -> dbRun host === "db.local"、port 3306
});
test("auto falls back to CLI and explicit builtin fails when unavailable", async () => {
  // 默认 driverStatus builtin:false；保存 mysql auto -> connect -> connected 且 probe process program "mysql"；
  // 保存 mysql driver:"builtin" -> connect -> status error，error 匹配 /内置驱动不可用/，不产生该连接的 mysql 探针进程；
  // host.dataFiles.set("data:clients/mysql/8.0.26/LICENSE.txt","GPL")；保存 mysql driver:"cli" -> connect -> probe.program === "/data/plugin/clients/mysql/8.0.26/mysql.exe"（platform windows）
});
test("builtin is disabled when the server is not on the same machine", async () => {
  // host.serverEndpoint = { sameMachine:false }；driverStatusResponse builtin:true...
  // mysql auto -> connect -> 走 CLI 探针（dbRun 未用于该连接）；mysql driver:"builtin" -> connect error 匹配 /内置驱动不可用/
});
```
- [ ] **Step 2: 运行 `node --test test/gui-app.test.js`**，Expected: 新测试 FAIL。
- [ ] **Step 3: 实现 `gui/app.js` 的引擎解析、tunnel 拆分与 `connectDb` 分支**（按 Interfaces；注意保留现有隧道 stderr 捕获与 `onTunnelExited` 行为；任何 token 失效路径清理临时 key）。
- [ ] **Step 4: 运行 `node --test test/gui-app.test.js`**，Expected: PASS（既有 CLI/隧道测试继续通过）。
- [ ] **Step 5: Commit**

```bash
git add gui/app.js test/gui-app.test.js
git commit -m "feat: connect databases through the built-in driver or CLI engine"
```

---

### Task 7: 内置引擎执行查询、取消/超时与操作流展示

**Files:**
- Modify: `gui/lib/parse.js`、`gui/app.js`
- Test: `test/gui-schema-parse.test.js`、`test/gui-app.test.js`

**Interfaces:**
- `gui/lib/parse.js` 新增 `formatDbRows(columns, rows) -> string`：无列且无行返回 `""`；否则 `columns.join("\t") + "\n"` + 每行 `cells.map(c => c === null || c === undefined ? "NULL" : String(c)).join("\t") + "\n"`。
- 作业对象增加 `builtinRequestId: ""`、`builtinCancelSent: false`。
- `executeDbJob` 在 `rt.status === "connected"` 后：
  - `rt.driver === "builtin"`：计算 effective host/port（有隧道用 `127.0.0.1` + `rt.tunnelPort`，否则 `conn.dbHost` + `Number(conn.dbPort || default)`）；若隧道缺失抛 `"SSH 隧道未运行，请重新连接该数据库连接。"`；`requestId = "db-" + job.id + "-" + safeRandomId().slice(0, 8)`；设置 `job.builtinRequestId = requestId`；调用 `rpcCall("dbRun", { requestId, kind: conn.kind, host, port, username: conn.dbUser, password: rt.secrets.dbPassword || "", database: conn.dbName, sql, timeoutSec }, job.dir, timeoutSec + 30)`（`timeoutSec = Math.max(1, Number(job.payload.timeoutSec) || 60)`）；finally 清 `job.builtinRequestId`。
  - 结果映射：
    - `job.cancelRequested || res.cancelled` → `await finalizeCancelled(job, sql)`；
    - `res.timedOut` → `finalizeJob(job, { status:"timeout", exitCode:null, error:"", result:{ sql, columns:[], rows:[], exitCode:null, stderr:"", timedOut:true, cancelled:false, error:"" } })`；
    - `res.error` → `finalizeJob(job, { status:"error", exitCode:null, error:res.error, result:{ sql, columns:[], rows:[], exitCode:null, stderr:"", timedOut:false, cancelled:false, error:res.error } })`；
    - 成功 → `columns = Array.isArray(res.columns) ? res.columns.map(String) : []`、`rows = Array.isArray(res.rows) ? res.rows : []`；`op.stdout = appendCapped("", formatDbRows(columns, rows))`；`finalizeJob(job, { status:"ok", exitCode:0, error:"", result:{ sql, columns, rows, exitCode:0, stderr:"", timedOut:false, cancelled:false, error:"" } })`。
  - CLI 分支仍用 `const program = rt.program || commands.programFor(tool, platform);`（或 Task 6 已设的 `rt.program`）。
- `cancelJob(id, reason)`：若 `job.builtinRequestId && job.phase === "running"`，且 `!job.builtinCancelSent`，设置 `job.builtinCancelSent = true` 并 fire-and-forget 调用 `rpcCall("dbCancel", { requestId: job.builtinRequestId }, job.dir)`（catch 后 `logWarn`）；保留 `cancelRequested/cancelReason`，等待 `dbRun` 返回后由 `executeDbJob` 收尾；不要立即 `finalizeCancelled`。

- [ ] **Step 1: 写失败测试**
  - `test/gui-schema-parse.test.js` 追加 `formatDbRows` 测试：`formatDbRows(["id","name"], [["1","alice"],[null,"bob"]]) === "id\tname\n1\talice\nNULL\tbob\n"`；`formatDbRows([], []) === ""`。
  - `test/gui-app.test.js` 追加：
```js
test("builtin database queries run via dbRun with confirmation and formatting", async () => {
  // driverStatus builtin:true；保存 mysql auto；dbRunHandler: sql === "SELECT 1" -> 1 行；sql 含 "SELECT * FROM users" -> { columns:["id","name"], rows:[["1","alice"],["2","bob"]] }；schema sql -> { columns:["column_name"], rows:[["id"],["name"]] }
  // connect；队列 read job job-q1(sql "SELECT * FROM users", timeoutSec 10, readOnly)
  // wait finish；断言 result.columns/rows、result.exitCode === 0、result.sql；op.output 包含 "id\tname" 与 "1\talice"；audit status ok；dbRun options.timeout >= 40；
  // 断言 dbRun input 含 password "pw"、kind/host/port/username/database/sql/timeoutSec，且 host.latest 与 host.storeValues 的 JSON 不含 "pw"；
  // schema job：finish result.columns ["column_name"]、rows [["id"],["name"]]，sql 含 information_schema.columns；
  // write job "DELETE FROM users" needsConfirm:true：等待 pendingConfirms；dbRun 调用数不增；confirm allow:false -> finish denied；再发一个 write job，confirm allow:true -> dbRun 被调用并 finish ok。
});
test("builtin query timeout, cancellation and errors map to operation states", async () => {
  // timeout：dbRunHandler 返回 timedOut:true -> finish result.timedOut true、op status timeout、audit status timeout；
  // error：dbRunHandler 返回 error:"Access denied for user 'u'@'h'" -> finish result.error、op status error、audit error 匹配；
  // cancel：dbRunHandler 返回挂起 Promise（保存 resolver）；入队 read job；waitFor host.rpc.calls 有 dbRun；host.rpc.cancelSet.add(job.id) 让下一轮 poll 触发取消；
  // waitFor dbCancelCalls 包含 { requestId: <该 dbRun input.requestId> }；随后 resolver({ columns:[], rows:[], affectedRows:0, error:"", cancelled:true, timedOut:false })；
  // waitFor finish：result.cancelled true、op status cancelled。
});
```
- [ ] **Step 2: 运行 `node --test test/gui-schema-parse.test.js test/gui-app.test.js`**，Expected: 新测试 FAIL。
- [ ] **Step 3: 实现 `gui/lib/parse.js` 与 `gui/app.js` 的 builtin 执行分支/取消逻辑**（按 Interfaces；注意 `executeDbJob` 原有 CLI 代码保留，新增 builtin 分支提前 return；所有 `finalizeJob` 均走现有审计/脱敏）。
- [ ] **Step 4: 运行 `node --test test/gui-schema-parse.test.js test/gui-app.test.js`**，Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add gui/lib/parse.js gui/app.js test/gui-schema-parse.test.js test/gui-app.test.js
git commit -m "feat: execute built-in database queries with timeout and cancellation"
```

---

### Task 8: 客户端可选安装流水线与 app 集成

**Files:**
- Create: `gui/lib/client-install.js`
- Test: `test/gui-client-install.test.js`、`test/gui-app.test.js`
- Modify: `gui/app.js`

**Interfaces:**
- `gui/lib/client-install.js`：`module.exports = { installClientPackage, psQuote }`
  - `psQuote(text) -> "'" + String(text).replace(/'/g, "''") + "'"`（PowerShell 单引号字面量）
  - `async function installClientPackage(input) -> Promise<{ ok: true } | { ok: false, error: string }>`
    - `input`: `{ manifest, platform, Http, App, Process, onPhase?: (phase) => void, sha256?: (bytes) => string }`
    - 阶段顺序：`"downloading"` → `"verifying"` → `"extracting"` → `"installing"`
    - 流程：
      1. `onPhase("downloading")`；`Http.FetchAsync({ url: manifest.url, responseType:"bytes", timeout:120 })`；非 `ok===true` → 返回 `{ok:false,error:"下载客户端失败：..."}`；
      2. `onPhase("verifying")`；用 `input.sha256 || sha256Hex` 校验 bytes → manifest.sha256（小写比较）；不匹配返回 `{ok:false,error:"客户端安装包校验失败（SHA-256 不匹配）"}`；
      3. 写临时包 `App.WriteDataFileAsync(TEMP_ARCHIVE_REL, bytes, { temp:true, createDirs:true })`；检查返回值 `ok !== false`；创建临时解压目录占位文件 `TEMP_EXTRACT_REL + "/.keep"` 后删除；`archivePath = joinPath(App.TempDir(), TEMP_ARCHIVE_REL)`、`extractDir = joinPath(App.TempDir(), TEMP_EXTRACT_REL)`；
      4. `onPhase("extracting")`；`Process.RunAsync({ program: platform==="windows" ? "tar.exe" : "tar", args:["-xf", archivePath, "-C", extractDir], timeout:60 })`；若失败且 `platform === "windows"`，调用 `Process.RunAsync({ program:"powershell.exe", args:["-NoProfile","-Command","Expand-Archive -LiteralPath "+psQuote(archivePath)+" -DestinationPath "+psQuote(extractDir)+" -Force"], timeout:60 })`；若仍失败返回 `{ok:false,error:"解压客户端安装包失败：..."}`；
      5. `onPhase("installing")`；遍历 `manifest.files`：`text` 成员用 `App.ReadDataFileAsync(file.archivePath, { temp:true })`，否则 `App.ReadDataBytesAsync(file.archivePath, { temp:true })`；缺失返回 `{ok:false,error:"客户端安装包内容不完整：" + file.archivePath}`；逐文件 `App.WriteDataFileAsync(manifest.installRoot + "/" + file.dest, content, { createDirs:true })`，检查 `ok !== false`，记录已写路径；任一失败删除已写最终文件（best-effort）并返回错误；
      6. 无论成功/失败，finally 中 best-effort 删除临时归档、占位文件与 4 个解压成员（`App.DeleteDataFileAsync(rel, { temp:true })`，忽略异常）；成功返回 `{ ok:true }`。
- `gui/app.js`：
  - 顶部 try/catch 获取 `Http` 服务（缺失时安装请求报错）。
  - `request()` 增加 `installClient`（payload `{ tool }`）。
  - `handleInstallClient(payload)`：
    - `tool = String(payload.tool || "")`；非 `"mysql"` 或 `!clientsLib.supportsInstall(tool, platform)` → `setNotice("error", "当前平台仅支持一键安装 MySQL 客户端；PostgreSQL 请使用内置驱动或手动安装 psql。")`（或按平台/工具调整文本），不发起下载；
    - 若 `clientsState.mysql.installing === true` 直接 return（重复点击忽略）；
    - 若 `!Http` 或 `typeof Http.FetchAsync !== "function"` → 设置 `clientsState.mysql.error = "缺少网络权限（network），无法下载客户端安装包"`、`installing:false`，bump；返回；
    - 设置 `clientsState.mysql = { ...clientsState.mysql, installing:true, phase:"downloading", error:"" }`，bump(true)；
    - `task.spawn(async () => { const res = await installClientPackage({ manifest: clientsLib.getManifest("mysql"), platform, Http, App, Process, onPhase: (phase) => { clientsState.mysql.phase = phase; bump(true); } }); ... })`：
      - 成功：`clientsState.mysql = { available:true, source:"managed", version:"8.0.26", path: clientsLib.managedProgramPath(App.PluginDataDir(), "mysql", platform), installable: clientsLib.supportsInstall("mysql", platform), installing:false, phase:"", error:"" }`；bump(true)；
      - 失败：`clientsState.mysql.installing=false; phase=""; error=redactSecrets(res.error)`；`logWarn("[remote-ops] install mysql client failed: " + res.error)`；bump(true)。

- [ ] **Step 1: 写失败测试**
  - `test/gui-client-install.test.js`（用假 manifest、小字节数组和内存 App/Http/Process）：
```js
test("installClientPackage downloads, verifies, extracts and writes files", async () => {
  // manifest = { url:"https://example.test/p.zip", sha256: sha256Hex(bytes), installRoot:"clients/mysql/test", files:[{archivePath:"tools/a.bin",dest:"a.bin"},{archivePath:"tools/LICENSE.txt",dest:"LICENSE.txt",text:true}] }
  // 临时文件系统：temp 区写入 archive 与 extracted 文件；Process.RunAsync 记录 specs 返回 ok
  // 断言 phases ["downloading","verifying","extracting","installing"]；最终 data 区有 clients/mysql/test/a.bin 和 LICENSE.txt；
  // 首个子进程为 tar.exe，args 包含 "-xf", archivePath, "-C", extractDir；temp 归档/成员被删除；返回 {ok:true}
});
test("installClientPackage reports download, checksum, extraction and missing-member failures", async () => { /* 分别断言 error 匹配 /下载/、/SHA-256/、/解压/、/不完整/，且不写出最终文件 / 写出部分被回滚 */ });
test("installClientPackage falls back to PowerShell extraction on Windows", async () => { /* 第一次 tar 返回 ok:false code:1；第二次 powershell.exe 返回 ok:true -> 成功；psQuote 测试 "a'b" -> "'a''b'" */ });
test("installClientPackage rolls back final files when a write fails", async () => { /* 第二个 WriteDataFileAsync 返回 {ok:false,error:"quota"}；断言第一个已写文件被 DeleteDataFileAsync 删除并返回错误 */ });
```
  - `test/gui-app.test.js` host mock 增加 `services.Http = options.noHttp ? undefined : { async FetchAsync(req) { host.httpCalls.push(req); return host.httpHandler ? host.httpHandler(req) : { ok:false, error:"no handler" }; } }`；`App.WriteDataFileAsync` 存储原值（不要 `String(content)`，保证 Uint8Array 传入仍可读；既有测试只写入字符串不受影响）；新增 `App.ReadDataBytesAsync(rel, opts)` 返回 `dataFiles` 中值（字符串可转 `Uint8Array` 或原样）。测试：
```js
test("installClient guards unsupported tools, platforms and duplicate installs", async () => {
  // windows；driverStatus builtin:true；refreshClients 后；
  // 先 installClient {tool:"postgres"} -> host.latest.notice 错误，httpCalls 0；
  // host.httpHandler 返回挂起 Promise；request installClient {tool:"mysql"}；waitFor clients.mysql.installing && phase === "downloading"；httpCalls.length === 1；
  // 再次 request installClient {tool:"mysql"}；短暂等待后 httpCalls.length 仍为 1；
  // resolve 返回 { ok:true, status:200, bytes: Uint8Array.from([1,2,3]) }（校验和不匹配）-> wait clients.mysql.installing false 且 error 匹配 /SHA-256/；无 data:clients/... 写入；
  // 另启动 platform:"linux" host：installClient -> notice 错误且 httpCalls 0
});
test("installClient reports missing network service inline", async () => { /* options.noHttp -> 请求 installClient；wait clients.mysql.error 匹配 /network/，installing false */ });
```
- [ ] **Step 2: 运行 `node --test test/gui-client-install.test.js test/gui-app.test.js`**，Expected: 新测试 FAIL。
- [ ] **Step 3: 实现 `gui/lib/client-install.js` 与 `gui/app.js` 的 `handleInstallClient`/`Http` 获取/请求分发**（按 Interfaces；错误信息经 `redactSecrets`）。
- [ ] **Step 4: 运行 `node --test test/gui-client-install.test.js test/gui-app.test.js`**，Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add gui/lib/client-install.js gui/app.js test/gui-client-install.test.js test/gui-app.test.js
git commit -m "feat: allow optional MySQL client install from plugin data dir"
```

---

### Task 9: Window 半边连接表单：引擎选择、状态与安装按钮

**Files:**
- Modify: `gui/init.js`
- Test: `test/gui-init.test.js`

**Interfaces:**
- 表单状态 `form.driver: "auto"|"builtin"|"cli"`；`resetFormFor` 读取连接 `driver`（无则 auto；SSH 时 auto）；`openManager("form")` 与 `openConnectionForm(conn)` 调用 `send("refreshClients", {})`（API 就绪时）。
- `submitConnectionForm` 的 payload 增加 `driver: form.kind === "ssh" ? "auto" : form.driver`。
- 连接表单 memo version 数组追加 `form.driver`（以及 `snap.drivers/snap.clients` 无需手动加，`live.Generation()/rev.Version()` 已覆盖，但必须保留 `editorList` 版本）。
- DB 表单新增 UI 节点：
  - `form-driver`：`ui.select({ key:"form-driver", value: form.driver, options:[{value:"auto",label:"自动（优先内置驱动）"},{value:"builtin",label:"内置驱动"},{value:"cli",label:"系统客户端"}], onChange: ... form.driver=ev.value; form.error=""; rev.Fire() })`；label `执行引擎`。
  - `form-client-status` 块（按 `snap.drivers` / `snap.clients[tool]`，字段缺失时给安全默认）：
    - 内置状态文案：`drivers.checked` 为 true 且 `drivers.builtin && drivers[kindKey]` → `内置驱动：可用（Bun.SQL）`；`checked` 为 true 不可用 → `内置驱动：不可用（自动时回退系统客户端）`；未 checked → `内置驱动：检测中…`。
    - 系统客户端（`client = (snap.clients || {})[tool] || {}`，tool `mysql`/`postgres`；tool 显示名 `MySQL`/`PostgreSQL`，程序名 `mysql.exe`/`psql`）：
      - `client.installing` → 按 `client.phase` 显示 `正在下载 MySQL 客户端…` / `正在校验安装包…` / `正在解压客户端…` / `正在安装客户端…`；
      - `client.available && client.source === "managed"` → `系统客户端：已安装（插件托管） MySQL 8.0.26`；
      - `client.available && client.source === "system"` → `系统客户端：已检测到 8.0.26`（含程序名）；
      - 否则 → `系统客户端：未检测到 mysql.exe`（postgres 为 `psql`）。
    - 安装按钮：仅当 `tool === "mysql" && client.installable && !client.available && !client.installing` 显示：
      `ui.button({ key:"form-install-client", text:"安装 MySQL 客户端", icon:"download", size:"small", variant:"secondary", onPress: view.Handler(() => { send("installClient", { tool: "mysql" }); }) })`；
      按钮下方提示文案：`来源：Chocolatey mysql-cli 8.0.26（Oracle MySQL Community，GPLv2），约 3.3MB，仅写入插件数据目录。`
    - 若 `client.error` 非空：`ui.text("客户端安装失败：" + client.error, { key:"form-client-error", size:11, color:"status-danger", wrap:true, role:"status" })`。

- [ ] **Step 1: 写失败测试（`test/gui-init.test.js`）**
  - 更新现有 `connection form inside the manager ...` 测试：因打开表单会发送 `refreshClients`，将 `assert.equal(host.requests.length, 0)` 改为断言没有 `saveConnection` 请求；并在打开表单后断言 `host.requests.some(r => r.kind === "refreshClients")`。
  - 更新 `makeSnapshot`/相关测试 fixture 可按需传入 `drivers`/`clients`；确保旧测试缺省字段时新 UI 不抛错。
  - 新测试：
```js
test("database form exposes driver choice, builtin/client status and optional MySQL install", async () => {
  // snapshot connections [dbConnection(kind mysql)]，drivers { checked:true, builtin:true, mysql:true, postgres:true, runtime:"bun", version:"1.4.4" }，
  // clients.mysql { available:false, source:"none", version:"", path:"", installable:true, installing:false, phase:"", error:"" }，
  // clients.postgres { available:false, source:"none", version:"", path:"", installable:false, installing:false, phase:"", error:"" }
  // 打开连接管理 -> 编辑 c2 -> 断言 form-driver 存在且 value "auto"、options 三个值；文本包含 "内置驱动：可用（Bun.SQL）"、"未检测到 mysql.exe"、安装按钮存在；
  // 点击 form-install-client -> host.requests 包含 { kind:"installClient", payload:{ tool:"mysql" } }；
  // 切换 form-driver 到 "builtin" 并保存 -> saveConnection.payload.driver === "builtin"；
  // 更新 snapshot：mysql installing:true phase:"downloading" -> 渲染文本含 "正在下载 MySQL 客户端…"，无安装按钮；
  // 更新 snapshot：mysql installing:false error:"SHA-256 不匹配" -> 渲染 form-client-error 文本含 SHA-256；
  // 更新 snapshot：mysql available:true source:"managed" version:"8.0.26" -> 文本含 "已安装（插件托管）"，无安装按钮；
  // 切换到 postgres 连接（新建 kind postgres）-> 不显示安装按钮，显示内置驱动/psql 状态。
});
```
  - 保留 `Editor.Version()` memo 焦点测试，确认新增选择/状态不破坏表单焦点。
- [ ] **Step 2: 运行 `node --test test/gui-init.test.js`**，Expected: 新测试 FAIL / 现有 refreshClients 断言失败。
- [ ] **Step 3: 实现 `gui/init.js`**：按 Interfaces 添加 `form.driver`、reset、payload、refreshClients 调用、UI 选择/状态/安装按钮/错误；更新 memo version。
- [ ] **Step 4: 运行 `node --test test/gui-init.test.js`**，Expected: PASS。
- [ ] **Step 5: Commit**

```bash
git add gui/init.js test/gui-init.test.js
git commit -m "feat: add engine choice and client install controls to connection form"
```

---

### Task 10: 文档更新与真实端到端验证

**Files:**
- Modify: `README.md`、`HANDOFF.md`

**Interfaces:** 无新代码接口；更新使用说明与验证记录。

- [ ] **Step 1: 运行全量自动化测试**：`node --test`、`node --check gui/app.js gui/init.js`、`node --check src/server.js src/lib/db-driver.js`；Expected: 全部 PASS（记录实际测试数用于 README）。
- [ ] **Step 2: 验证内置 Bun.SQL 运行时并完成真实联调**
  1. 将更新后的 `src/`、`gui/`、`package.json` 同步到已安装插件目录 `C:\Users\duanq\.config\opencode\plugins\opencode-remote-ops`（保持 Desktop 进程运行，不杀进程）；按既有方式把插件目录移出再移回完成重加载；如出现 `plugin-trust-card`，用 UIA 调用 `plugin-trust-enable`。
  2. 确认运行中的 server 插件报告 `driverStatus.builtin === true` 且 `mysql === true`（嵌入的 Bun 1.4.4 支持 `Bun.SQL` MySQL）；若为 false，停止并回报用户重新选型。
  3. 用现有「信汇」MySQL 连接（driver 默认 auto，SSH 隧道）实际调用 `db_query`：`SHOW DATABASES` 应返回 7 个库（含 `xinhui`、`xinhui_book`）；调用 `db_schema` 查看 `xinhui` 表/字段；确认面板操作流显示表格输出、审计记录存在且无密码泄漏。
  4. 在连接管理编辑该连接，切换执行引擎为「系统客户端」并验证 `mysql.exe` 路径仍可用，再切回「自动」；必要时确认面板显示状态、打开连接表单触发 `refreshClients`。
  5. 在面板点击「安装 MySQL 客户端」（在可联网环境下），确认下载→校验→解压→状态变为「已安装（插件托管）」；验证 CLI 引擎优先使用 `C:\Users\duanq\AppData\Roaming\rune-opencode.stable\plugin-data\remote-ops\clients\mysql\8.0.26\mysql.exe`；验证完成后可删除该托管目录恢复系统 PATH 路径。
  6. 记录未完成项（本机无 PostgreSQL 服务，PG 仅单测/构造检查覆盖；真实写操作未执行）。
- [ ] **Step 3: 更新 `README.md`**
  - 系统依赖：默认内置驱动（OpenCode server 的 Bun.SQL）执行 MySQL/PostgreSQL，无需另装客户端/Node；系统 `mysql`/`psql` 为可选引擎；Windows 下 MySQL 客户端可在连接表单中一键安装（来源、版本、约 3.3MB、GPLv2、SHA-256 校验、写入插件数据目录）；说明新增 `network` 权限与信任提示。
  - 安全模型：内置驱动时密码临时经本地 RPC 传给 server 进程、不落盘/不进日志/审计；说明自动引擎回退与不自动重试写入。
  - 更新测试数与真实验证结果。
- [ ] **Step 4: 更新 `HANDOFF.md`**：当前阶段、架构变更、RPC 方法、GUI/UI 变更、可选安装限制（仅 Windows MySQL）、真实联调结果与剩余风险。
- [ ] **Step 5: Commit**

```bash
git add README.md HANDOFF.md
git commit -m "docs: document built-in database driver and optional client install"
```

---

## 自检记录

- Spec 覆盖：Bun 运行时探测（Task 2/Task 10）、`db-driver`（Task 1）、RPC（Task 2）、连接 `driver` 字段（Task 4）、客户端 manifest/SHA-256（Task 3）、状态探测与快照（Task 5）、连接/隧道分支（Task 6）、查询执行/取消/超时/表格输出（Task 7）、可选安装流水线与 app 集成（Task 8）、window UI（Task 9）、测试与真实联调/文档（Task 10）。
- 类型/命名一致性：`driver` 枚举统一为 `auto|builtin|cli`；快照对象为 `drivers` / `clients.{mysql,postgres}`；RPC 方法名 `driverStatus` / `dbRun` / `dbCancel`；驱动返回字段统一为 `{ columns, rows, affectedRows, error, cancelled, timedOut }`；时间参数统一为 `timeoutSec`，GUI `rpcCall` 第四参为超时秒数。
- Review Focus 每项均有对应测试：特殊字符密码/URL（Task 1）、取消/超时竞态（Task 1/Task 7）、旧 `driver` 默认 auto（Task 4）、安装失败清理/重复点击（Task 8）、内置不可用与不同机回退（Task 6）。
