# 内置数据库驱动（Bun 内置 SQL）+ 可选客户端安装 设计

> **历史文档（已废弃部分）**：2026-12-23 已按用户要求彻底移除系统客户端执行引擎、客户端探测/托管/下载安装及 `network` 能力；当前实现仅保留内置 `Bun.SQL` 驱动，连接不再保存 `driver` 字段。本文档仅作历史设计记录。

日期：2026-12-22
状态：历史设计（系统客户端/可选安装部分已被移除）

## 目标

- MySQL / PostgreSQL 连接默认由插件内置驱动直接执行 SQL，不再强制用户在系统 PATH 安装 `mysql.exe` / `psql`。
- 保留现有 `mysql.exe` / `psql` 执行路径，并支持为每个连接选择执行引擎（自动 / 内置驱动 / 系统客户端）。
- 连接配置面板中显示驱动与客户端状态；缺少系统客户端时可**由用户点击后可选安装** MySQL 客户端到插件数据目录。
- 维持现有安全模型：凭据静态存储只在系统钥匙串；写操作仍人工确认；只读连接拒绝写操作；审计与工具输出脱敏。

## 运行时事实与约束

- OpenCode Desktop 外壳是 Rust（Rune / Psychoscript）。GUI 插件半边（`gui/app.js` / `gui/init.js`）运行在 Psychoscript，负责 UI、钥匙串、子进程与 SSH 隧道，但没有原始 TCP socket API。
- 插件的 server 半边（`src/index.js`）由 OpenCode 本地服务 `opencode-cli.exe serve --service` 加载。本机实测该可执行文件是 Bun 1.4.4 单文件打包（文件信息 Product: Bun / Oven）。因此 server 半边运行在 Bun 上，自带 `node:net` / `node:tls` / `node:crypto` 兼容能力，用户无需另装 Node。
- Bun 1.4.x 自带 `Bun.SQL`。本机 Bun 1.4.5 已实测 `Bun.SQL("mysql://...")` 使用 MySQL 协议（等待服务端握手），`postgres://` 使用 PostgreSQL 协议。实现开始时先在运行中的 server 插件内探测确认内置 Bun 1.4.4 的 `Bun.SQL` 对 MySQL 的实际可用性；若不可用则停止该路径并回报用户重新选型。
- 内置驱动只在 server 半边执行。GUI 需要在执行查询时经本地 RPC 临时传递数据库密码（不落盘、不写日志）；SSH 隧道仍由 GUI 在本机用 `ssh.exe -N -L` 创建，server 连接 `127.0.0.1:<隧道端口>`。仅当 RPC 目标 server 与桌面同机时使用内置驱动；无法确认或不同机时 `auto` 回退系统客户端，显式选内置则报错。

## 非目标

- v1 不提供 `psql`、macOS / Linux 的面板一键安装；PostgreSQL 默认使用内置驱动，`psql` 仍由用户手动安装。
- 不实现连接池、TLS CA 自定义 UI、SQL 多语句结果集改进、内置驱动在远程 OpenCode server 上的隧道方案。
- 不引入第三方运行时依赖（不打包 `mysql2` / `pg` 等）。

## 架构与组件

### Server 半边

1. **`src/lib/db-driver.js`（新）**
   - `detectBuiltin()`：检测 `globalThis.Bun?.SQL` 是否存在；返回 `{ builtin, mysql, postgres, runtime, version }`。在 Node 测试环境返回不可用，不抛错。
   - `buildSqlUrl({ kind, host, port, username, password, database })`：构造 `mysql://` / `postgres://` URL；用户名、密码、库名使用 `encodeURIComponent`，IPv6 主机加方括号。可注入 `sqlFactory` 供测试。
   - `runQuery(request, hooks)`：
     - 创建单次使用的 `Bun.SQL` 客户端（`max: 1`，使用 `unsafe(sql)` 执行用户原始 SQL），执行后关闭客户端；
     - 通过 `requestId` 登记可取消句柄；由 `AbortController` / 关闭连接实现取消；
     - 自行实现超时计时（`timeoutSec`），超时关闭连接并返回 `timedOut: true`；
     - 结果归一化为 `{ columns, rows, affectedRows?, error, cancelled, timedOut }`：单元格转为字符串或 `null`（BigInt 转字符串、日期 ISO、二进制转 hex 并限制长度），确保 JSON 可传输；列名取驱动元数据，缺失时回退首行键名；
     - 捕获错误时把密码与 URL 凭据替换为 `[REDACTED]`，不输出连接串。
   - `cancelQuery(requestId)`：查找登记句柄并取消/关闭连接，返回是否找到。
   - `cancelAll()`：插件卸载/清理时取消所有进行中的查询。
   - 不引入第三方依赖；Bun 专有 API 只在此模块内隔离。

2. **`src/server.js`（扩展）**
   - RPC 定义新增三个方法（`additionalProperties: false` 校验输入/输出结构）：
     - `driverStatus`：输入 `{}`；输出 `{ builtin: boolean, mysql: boolean, postgres: boolean, runtime: string, version: string }`。
     - `dbRun`：输入 `{ requestId: string, kind: "mysql"|"postgres", host: string, port: integer 1..65535, username: string, password: string, database: string, sql: string, timeoutSec: integer 1..3600 }`；输出 `{ columns: string[], rows: array, error: string, cancelled: boolean, timedOut: boolean, affectedRows?: integer }`。
     - `dbCancel`：输入 `{ requestId: string }`；输出 `{ ok: boolean }`。
   - 处理函数校验入参、限制 `requestId`/SQL 长度，不把入参写入日志或 progress；`dbRun` 调用驱动模块并返回结果。
   - `cleanup()` 调用 `cancelAll()`。
   - 现有 job 队列、工具定义、写确认与只读判定保持不变。

### GUI app 半边

3. **`gui/lib/commands.js`（扩展）**
   - 连接元数据新增非敏感字段 `driver`，取值 `"auto" | "builtin" | "cli"`，缺省/非法值归一为 `"auto"`；`sanitizeConnection` 输出该字段，`validateConnectionInput` 校验非法值。

4. **`gui/lib/clients.js`（新，纯逻辑）**
   - 客户端包 manifest（v1）：仅 Windows x64 MySQL：
     - tool: `mysql`，version: `8.0.26`
     - URL: `https://community.chocolatey.org/api/v2/package/mysql-cli/8.0.26`
     - 整包 SHA-256：`2f9b0af7e7e60e5c2c3ad6ca920692b42a92cfadd9a26140a1fcb9ab3c95f077`
     - 归档成员：`tools/mysql.exe`、`tools/libcrypto-1_1-x64.dll`、`tools/libssl-1_1-x64.dll`、`tools/LICENSE.txt`
     - 安装目录：`clients/mysql/8.0.26/`（相对 `App.PluginDataDir()`）
   - 辅助函数：平台/架构匹配、托管客户端路径、版本显示、安装结果描述；不执行 IO。

5. **`gui/lib/sha256.js`（新，纯 JS）**
   - 同步 `sha256(bytes)` 返回小写 hex，用于校验下载包；用标准测试向量单测。

6. **`gui/app.js`（扩展）**
   - 启动时异步调用 `driverStatus` RPC，缓存内置驱动能力并发布到快照；失败视为不可用。
   - 连接引擎解析 `resolveDbEngine(conn, rt)`：
     - `cli` → 系统/托管客户端路径；
     - `builtin` → 要求内置驱动可用且同机，否则给出明确错误；
     - `auto` → 内置可用且同机则用内置，否则用 CLI。
     - 只在连接/探测开始时选择一次并写入 `rt.driver`；查询执行开始后不自动切换引擎重试，避免写入重复执行。
   - 客户端解析 `resolveClientProgram(tool)`：
     - 对 CLI：若托管客户端文件存在（缓存检查 `App.ListDataDirAsync` / 可读性）使用绝对路径；否则使用 `commands.programFor(tool, platform)` 走 PATH；
     - 新增状态缓存 `clients`（mysql/postgres 各自：来源 `managed`/`system`/`none`、版本、路径、安装状态/错误）；通过 `Process.RunAsync({ program, args: ["--version"], timeout })` 探测系统客户端并解析版本；探测失败视为未找到。
   - 连接探测 `connectDb`：
     - 内置引擎：如配置了 SSH 隧道，沿用现有隧道启动逻辑并把 `127.0.0.1:localPort` 作为有效主机/端口；通过 `dbRun` 执行 `SELECT 1` 探测；成功后 `status = connected`、`rt.driver = "builtin"`；失败清理隧道并返回脱敏错误。
     - CLI 引擎：沿用现有 `mysql.exe` / `psql` 逻辑，仅将程序替换为解析后的客户端路径。
   - 查询执行 `executeDbJob`：
     - `rt.driver === "builtin"`：生成唯一 `requestId`，调用 `dbRun`（`rpcCall` 支持传入更长超时，至少 `timeoutSec + 30s`）；执行期间记录 `job.builtinRequestId`；取消时发送 `dbCancel`；
     - 成功时把 `columns/rows` 映射为现有结果结构，并把可读表格文本写入 `op.stdout` 供操作流展示；错误/超时/取消映射为现有 `dbErrorResult` / `finalizeJob` 流程；审计仍走 `writeAudit` 与脱敏；
     - CLI 分支保持现有流程。
   - 可选安装 `installClient`（仅显式请求触发）：
     - 检查平台/tool 支持、未在安装中；通过 `ctx.GetService("Http").FetchAsync({ url, responseType: "bytes", timeout: 120 })` 下载（需在 `gui/plugin.toml` 增加 `network` capability）；校验 HTTP 成功和整包 SHA-256；
     - 通过 `App.WriteDataFileAsync("client-install/mysql.nupkg", bytes, { temp: true })` 写入临时归档；用 `App.WriteDataFileAsync("client-install/extract/.keep", "", { temp: true })` 创建解压目录并删除占位文件；
     - 用 `Process.RunAsync({ program: tarProgram, args: ["-xf", archivePath, "-C", extractDir], timeout: 60 })` 解压；失败时在 Windows 回退 `powershell.exe -NoProfile -Command Expand-Archive ...`；
     - 读取 `tools/` 下四个成员（`App.ReadDataBytesAsync(..., { temp: true })` 或文本读取 LICENSE），确认存在后写入 `clients/mysql/8.0.26/`（`App.WriteDataFileAsync(..., { createDirs: true })`）；任一步失败清理已写文件并返回错误，不留半成品；
     - 成功后刷新客户端状态缓存并发布快照；发布安装阶段（下载/校验/解压/写入）与错误供表单内联显示。
   - 快照与请求：
     - `buildSnapshot()` 增加 `drivers`（内置能力）与 `clients`（状态、版本、路径、安装阶段/错误）；
     - 新请求 `refreshClients`（表单打开时触发探测）、`installClient`（`{ tool: "mysql" }`）；
     - 继续只在快照/通知中脱敏，不暴露密码。

### GUI window 半边

7. **`gui/init.js`（扩展）**
   - DB 连接表单（新建/编辑）新增「执行引擎」选择：自动（优先内置驱动）/ 内置驱动 / 系统客户端，保存到连接 `driver` 字段；编辑读取已有值，默认 `auto`。
   - 表单内显示状态块：
     - 内置驱动：可用（Bun.SQL）或不可用；
     - 系统客户端：已检测到（来源 + 版本 + 路径）或未找到；
     - 当 `mysql` 未安装且当前平台支持安装时显示「安装 MySQL 客户端」按钮；点击发送 `installClient`；安装中显示阶段文案（按钮禁用），成功/失败后更新状态或表单内联错误；
     - 打开连接弹窗/表单时发送 `refreshClients`。
   - 保留弹窗 memo 焦点版本机制；不改变主面板布局。
   - 设置弹窗保持不变。

8. **`gui/plugin.toml`**
   - `capabilities` 增加 `"network"`（重载后 Desktop 可能再次要求插件信任）。

### 文档与测试

9. 文档：`README.md` 更新系统依赖（内置驱动无需客户端；CLI 可选；面板可安装 Windows MySQL 客户端）、安全说明（临时密码经本地 RPC）、`network` 权限与安装来源/许可；`HANDOFF.md` 更新阶段、架构与测试计数；新增本设计文档。

10. 测试
    - 保持现有 106 个测试通过，并按新行为更新受影响断言。
    - `db-driver` 单测：URL 编码（特殊字符密码、IPv6）、结果归一化（null/数字/BigInt/日期/二进制）、列名回退、超时、取消、错误脱敏、无 Bun 环境检测返回不可用、注入 fake SQL 验证查询与关闭。
    - server RPC 单测：schema 校验、参数边界、`dbRun` 结果与错误、`dbCancel`、`cleanup` 取消活跃查询、密码不出现在返回/日志。
    - `clients` / `sha256` 单测：manifest 约束、平台匹配、路径解析、测试向量。
    - GUI app host-mock 测试：`driver` 保存/清洗；auto/builtin/cli 引擎解析与回退；同机检查失败回退；内置 `SELECT 1` 探测与隧道端口；写确认先于执行、只读拒绝；`dbRun` 成功/错误/超时/取消（含 `dbCancel` 调用与 RPC 超时）；操作流表格输出；审计脱敏；`refreshClients`（托管/系统/缺失）；`installClient` 成功流程（下载→SHA-256→tar→写入）与各失败点清理（Http 失败、校验失败、解压失败、写入失败）；安装期间重复请求拒绝。
    - window 测试：执行引擎选择、状态块、安装按钮出现条件/禁用/阶段文案/内联错误、打开表单触发 `refreshClients`、既有表单焦点与校验回归。
    - `plugin-toml` 测试更新 `network` capability。
    - 真实联调（本机 Windows + 已保存的「信汇」SSH/MySQL 连接）：
      1. 在运行中的 server 插件探测内置 Bun 的 `Bun.SQL` 支持；
      2. 用内置驱动经信汇 SSH 隧道执行 `SHOW DATABASES`、`db_schema`（列出 `xinhui` 表/字段），确认操作流显示与审计记录正常；
      3. 切换显式「系统客户端」验证 `mysql.exe`（现有 PATH 客户端）仍可用；
      4. 在面板点击安装 MySQL 客户端，验证下载、SHA-256、解压、状态更新，以及托管路径优先被 CLI 引擎使用（可在测试后删除托管目录恢复系统 PATH 路径）；
      5. 写确认/只读拒绝：通过 host-mock 测试覆盖；真实 DB 写操作仅在用户明确允许时执行非破坏性验证。
    - 本机无 PostgreSQL 服务：PostgreSQL 协议路径由 mock 单测与 Bun.SQL 构造检查覆盖；不声称完成真实 PG 端到端验证。

## 安全与错误处理

- 密码静态只存系统钥匙串；内置驱动查询时临时经本地 OpenCode RPC 传给 server 进程，仅在单次请求内存中使用，不写入 Store、审计、日志、操作流或 AI 工具结果。
- 安装包固定 HTTPS URL + SHA-256；只在用户点击时下载；不需要管理员权限；只写插件数据目录（64MiB 配额内，约 10.5MB）；显示来源、大小与 GPLv2 许可；保留 LICENSE。
- 内置驱动不可用：`auto` 回退 CLI；显式 `builtin` 报错并提示切换引擎或安装客户端；CLI 缺失错误提示「安装 MySQL 客户端」按钮或切换内置驱动。
- 查询错误沿用 `error:` 输出格式；超时返回 `status: timed out`；取消返回 `status: cancelled`；不因引擎错误自动重跑已开始的写操作。
- SSH 隧道失败沿用现有提示（含 stderr 摘要）。

## 验收标准

- 未安装 `mysql.exe` 的 Windows 环境（或 PATH 移除后）仍可通过内置驱动经 SSH 隧道/直连执行 MySQL 查询与表结构查看。
- 连接表单可切换三种引擎选择并正确持久化；`auto` 在内置不可用时回退系统客户端。
- 面板可显示客户端状态并成功完成一次 MySQL 客户端可选安装；安装后 CLI 路径使用托管客户端；失败场景有清晰错误且无残留。
- 现有 SSH、写确认、只读拒绝、自动连接、审计脱敏和 106 个既有测试行为不回退；新增测试覆盖上述路径。
