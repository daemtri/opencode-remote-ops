# opencode-remote-ops

**OpenCode Desktop 远程操作插件**：在右侧面板管理 SSH、MySQL、PostgreSQL、Redis 和 S3 连接，让 AI 通过受控工具执行远端操作。

[English](README.md) | 简体中文 | [繁體中文](README.zht.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Deutsch](README.de.md) | [Español](README.es.md) | [Français](README.fr.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## 功能特性

- **账号导入导出**：在 Remote Ops 设置页可将全部或勾选的部分连接（SSH / MySQL / PostgreSQL / Redis / S3）连同系统钥匙串凭据（SSH 私钥/私钥口令/SSH 密码、DB/Redis 密码、S3 Secret Access Key/Session Token）导出为口令加密的 JSON 文件（scrypt + AES-256-GCM）并保存到下载目录；勾选使用 SSH 隧道的 DB/Redis 连接会自动包含并锁定其 SSH 连接。导入显示不含凭据的预览，并对同类型同名连接选择跳过或覆盖（覆盖会断开连接并完整替换元数据与凭据）；需要本机 OpenCode server。
- **统一连接管理**：侧边面板可在「操作流 / 连接管理」间切换；连接管理支持按名称/主机/标签搜索、按协议与标签筛选，SSH、MySQL、PostgreSQL、Redis、S3 集中管理，新建/编辑使用独立弹窗；支持连接级审批范围（跟随全局设置，默认 / 仅写操作 / 所有操作；跟随全局时使用全局范围，否则取更严格的一项）、全局审批方式（人工 / 自动审批模型）、只读连接和自动连接。
- **多语言界面**：界面文案跟随 OpenCode 的语言设置，内置简体中文、繁體中文、English、日本語、한국어、Deutsch、Español、Français；其他语言回退英文，语言切换时面板与弹窗实时刷新。
- **AI 工具集成**：提供添加/修改连接（缺失凭据时安全弹窗收集、保存前必须测试通过）、SSH 执行、SSH 文件上传/下载、SQL 查询、SQL 文件导出/导入（将整库或指定表导出为 `.sql` 文件；导入 `.sql` 文件需要授权时不走审批模型、直接人工确认）、表结构查看、Redis 命令和 S3 对象操作共 16 个工具；并注册简短的 `remote-ops` skill，提示 AI 在用户提到局域网/远程服务器、数据库或已保存连接时先调用 `remote_list_connections`。
- **内置驱动**：server 半边使用 OpenCode Desktop 自带 Bun 运行时的 `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client`，SSH / SFTP / SSH 隧道使用 `ssh2` 库（不调用本机 `ssh`/`scp`）；不需要安装数据库客户端、Redis 客户端、AWS CLI 或 OpenSSH。
- **凭据安全**：私钥、密码、S3 Secret Access Key / Session Token 只保存在 OS keychain；不写入 Store、日志、审计或工具结果。
- **写操作确认**：写命令、写 SQL、Redis 写/敏感命令、S3 写入和删除默认弹出人工确认；「始终允许」由插件之外保存：**宿主默认（项目级）** 依赖 OpenCode 的项目级 saved approval，**仅当前会话** 将授权写入当前会话权限（新会话重新确认；两种模式的授权都不会写入插件 Store）；只读连接仍直接拒绝写操作。
- **实时操作流与审计**：右侧面板按当前会话显示操作状态、耗时和输出（包含其子代理会话）；支持按连接/只看写筛选；运行中的操作可在操作流中手动终止（终止按钮或右键菜单），写操作终止前会二次确认且终止不会回滚已执行的内容；审计记录脱敏保存最近 500 条。
- **显式安全边界**：数据库/Redis/S3 内置驱动仅在 server 与桌面同机且运行时支持时启用（fail-closed）；S3 忽略环境变量凭据。

## 支持的工具

| 工具 | 读/写 | 说明 |
|---|---|---|
| `remote_list_connections` | 只读 | 列出已保存连接的安全元数据，供 AI 获取 `connectionId`。 |
| `remote_save_connection` | 写（凭据弹窗 + 测试） | 添加或修改已保存的 SSH / MySQL / PostgreSQL / Redis / S3 连接；不传 `connectionId` 为新增，传入为修改（`kind` 必填且不可更改，只更新传入字段，未传字段保持原值，省略/留空敏感字段沿用钥匙串旧值，仅缺新凭据时弹窗/打开预填编辑表单）；连接必须测试通过才会保存。 |
| `ssh_exec` | 读/写 | 在 SSH 连接执行命令；写命令需确认。`timeoutSec` 1..3600。 |
| `ssh_upload` | 写（需确认） | 通过内置 `ssh2` SFTP 将本地单文件上传到 SSH 远端路径；相对本地路径基于当前工作区；只读连接拒绝。`timeoutSec` 1..3600，默认 300。 |
| `ssh_download` | 读（写本地，需确认） | 通过内置 `ssh2` SFTP 将 SSH 远端单文件下载到本地路径；相对本地路径基于当前工作区；只读连接允许但仍需确认。`timeoutSec` 1..3600，默认 300。 |
| `db_query` | 读/写 | 在 MySQL / PostgreSQL 连接执行 SQL；写 SQL 需确认。`maxRows` 1..200。 |
| `db_schema` | 只读 | 查看 MySQL / PostgreSQL 表列表或表字段。 |
| `db_export` | 读（写本地文件，需确认） | 将已保存的 MySQL / PostgreSQL 连接导出为单个 `.sql` 文件（整库或 `tables` 指定的最多 200 个表子集）；只读操作但会写本地文件，按当前审批策略确认，只读连接允许。`localPath` 可选（相对路径基于工作区；默认生成 `db-export-YYYYMMDD-HHMMSS-<4位十六进制>.sql`）；`includeSchema` / `includeData` 默认均为 `true`；`timeoutSec` 1..3600，默认 600；单文件上限 1 GiB；不覆盖已有文件。 |
| `db_import` | 写（仅人工审核，不走审批模型） | 将本地 `.sql` 文件流式切分并逐条导入到已保存的 MySQL / PostgreSQL 连接，遇错即停。需要授权时不走审批模型，直接进入人工确认；已保存的「始终允许」规则和「始终允许」按钮与其他操作一致。只读连接直接拒绝。确认前预检扫描并展示文件大小、语句总数、分类计数和破坏性语句数量；失败返回语句序号与行号；不支持 PostgreSQL `COPY ... FROM stdin` 与 psql 元命令；文件上限 1 GiB、单语句 64M 字符；文件内容不进入工具结果、快照、操作流或审计。 |
| `redis_command` | 读/写 | 执行单条 Redis 命令，`args` 为命令名与参数数组；白名单只读命令免确认，其余需确认；拒绝订阅/阻塞/事务命令。 |
| `s3_list` | 只读 | 列出 S3 Bucket 对象（`prefix`、`maxKeys` 1..200、`startAfter`）。 |
| `s3_stat` | 只读 | 查看对象大小、ETag、Content-Type 和修改时间。 |
| `s3_read` | 只读 | 范围读取对象（`offset`、`maxBytes` 1..65536）；有效 UTF-8 返回文本，否则返回最多 256 字节十六进制预览。 |
| `s3_write` | 写（需确认） | 写入 UTF-8 文本对象（最多 256K 字符），可选 `contentType`。 |
| `s3_delete` | 写（需确认） | 删除单个 S3 对象。 |
| `s3_presign` | 只读 | 生成 GET/HEAD 预签名 URL（默认 GET，`expiresIn` 60..604800 秒）。 |

## 环境要求

- **OpenCode Desktop 2.6.x**（插件契约 `1.22`，已在 2.6.7 上验证）。
- **SSH / SFTP / SSH 隧道**：由内置 `ssh2` 驱动提供，不依赖系统 `ssh`/`scp`，不需要安装 OpenSSH。
- **MySQL / PostgreSQL / Redis / S3**：无需安装 `mysql.exe`、`psql`、`redis-cli`、`aws` 或 `mc`；由 OpenCode server 自带的 Bun 运行时驱动。
- 仅开发和测试需要 **Node.js >= 20**。

## 安装

### 方式一：通过 npm 安装（推荐）

已发布到 npm：<https://www.npmjs.com/package/opencode-remote-ops>

```bash
opencode plugin add opencode-remote-ops@latest
```

`@latest` 会在 OpenCode 启动时自动检查更新；也可以固定版本（如 `opencode-remote-ops@0.10.0`）或通过 `opencode plugin update` 手动更新。

也可以直接写入 `opencode.jsonc`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-remote-ops"]
}
```

### 方式二：本地插件目录（克隆仓库）

将仓库放到 OpenCode 的本地插件目录，目录名保持 `opencode-remote-ops`：

```bash
# macOS / Linux / Git Bash
mkdir -p ~/.config/opencode/plugins
git clone https://github.com/daemtri/opencode-remote-ops.git ~/.config/opencode/plugins/opencode-remote-ops
cd ~/.config/opencode/plugins/opencode-remote-ops
npm install --omit=dev
```

```powershell
# Windows PowerShell
$dir = "$env:USERPROFILE\.config\opencode\plugins\opencode-remote-ops"
New-Item -ItemType Directory -Force (Split-Path $dir) | Out-Null
git clone https://github.com/daemtri/opencode-remote-ops.git $dir
Set-Location $dir
npm install --omit=dev
```

安装或更新后（本地克隆更新后需再次执行 `npm install --omit=dev`）：

1. 重启 OpenCode Desktop，或在 **设置 → 扩展 → 插件** 中点击 **重新加载**（重新发现插件）。
2. 如弹出「启用插件 Remote Ops？」能力确认，请点击 **启用**。
3. 在 OpenCode CLI 中确认插件已加载：`opencode api plugin.list`（Windows 桌面版可使用安装目录下的 `opencode-cli.exe api plugin.list`）。

输出应包含 `id: "remote-ops"`、`features: { server: true, gui: true }` 和 `state.status: "active"`。

> 本地目录更新时在插件目录执行 `git pull`，随后重启或重新加载插件。GUI 半边正在运行时原地覆盖文件不一定会重新加载。

## 使用

### 1. 创建连接

打开右侧 **「远程操作」** 面板，切换到 **连接管理**，点击 **新建连接**（也可在命令面板执行 `Remote Ops: 管理连接`）。

| 类型 | 字段 | 说明 |
|---|---|---|
| **SSH** | 主机、端口、用户名、认证方式（PEM 私钥 / 密码）、私钥口令（可选） | 默认端口 22。 |
| **MySQL / PostgreSQL** | 主机、端口、数据库名、用户名、密码、SSH 隧道（可选） | 默认端口 3306 / 5432。 |
| **Redis** | 主机、端口（默认 6379）、数据库编号（默认 0）、用户名（可选）、密码（可选）、SSH 隧道（可选） | 需要 Redis 7.2+。 |
| **S3** | Endpoint（可选）、Region（默认 `us-east-1`）、Bucket、Access Key ID、Secret Access Key、Session Token（可选）、Virtual Hosted Style | 直连 Endpoint，不使用 SSH 隧道。 |

S3 配置提示：

- **AWS S3**：Endpoint 留空，Region 填 AWS 区域；是否启用 Virtual Hosted Style 取决于访问方式。
- **阿里云 OSS**：Endpoint 填 `https://oss-cn-shanghai.aliyuncs.com`（按地域替换），Region 填 `oss-cn-shanghai`，**开启 Virtual Hosted Style**（使用 `<bucket>.oss-cn-shanghai.aliyuncs.com` 访问）。
- **MinIO / R2 / 其他 S3 兼容服务**：Endpoint 填服务商提供的 `https://...` 地址，按服务商文档选择是否开启 Virtual Hosted Style。

其他规则：

- 同一类型（SSH / MySQL / PostgreSQL / Redis / S3）下连接名称不能重复（忽略首尾空白和大小写）；不同类型允许同名。
- 敏感字段在编辑时留空表示保持原值；删除连接会同时删除 keychain 中的凭据。
- 打开「只读连接」开关后，该连接的写操作会被直接拒绝，不弹确认。
- 界面没有手动连接/断开按钮：AI 调用工具时会自动连接，面板只显示连接状态。

### 2. 让 AI 操作

AI 会先调用 `remote_list_connections` 获取 `connectionId`，再调用对应工具。例如：

- SSH：`ssh_exec(connectionId, command, timeoutSec?)`
- SSH 文件：`ssh_upload(connectionId, localPath, remotePath, timeoutSec?)`、`ssh_download(connectionId, remotePath, localPath, timeoutSec?)`
- 数据库：`db_query(connectionId, sql, maxRows?)`、`db_schema(connectionId, table?)`、`db_export(connectionId, localPath?, tables?, includeSchema?, includeData?, timeoutSec?)`、`db_import(connectionId, localPath, timeoutSec?)`
- Redis：`redis_command(connectionId, args, timeoutSec?)`，如 `["GET", "key"]`
- S3：`s3_list(connectionId, prefix?, maxKeys?, startAfter?, timeoutSec?)`、`s3_read(connectionId, key, offset?, maxBytes?, timeoutSec?)`、`s3_presign(connectionId, key, method?, expiresIn?, timeoutSec?)`
- 添加/修改连接：`remote_save_connection(kind, name, ...)` 新增（省略用户未直接提供的凭据字段，由插件弹窗/SSH 私钥预填表单收集），或 `remote_save_connection(connectionId, kind, ...)` 修改（只传要改字段，省略敏感字段沿用钥匙串旧值，仅缺新凭据时弹窗/打开预填编辑表单）；连接测试通过后才会保存。

按实际生效的审批方式与审批范围，操作会直接执行、交给审批模型判断（自动审批），或弹出确认框等待点击 **执行**。宿主权限弹窗（应用内 dock 或系统后台通知）提供「始终允许」，保存方式在设置页「『始终允许』的保存方式」中选择：**宿主默认（项目级）** 依赖 OpenCode 的项目级已保存授权；**仅当前会话** 会把 allow 规则写入当前会话权限（新会话重新确认；命中的会话规则会跳过人工确认和审批模型）。读/写范围互不放行，只读连接仍会在任何审批检查前直接拒绝写操作；回退确认弹窗仅在会话模式下提供「始终允许」。自动审批可自动批准低风险操作，遇到高风险操作或审批失败时会弹出确认框并说明原因；点击 **拒绝** 或弹窗右上角关闭按钮会记入审计；点击弹窗外部或按 Esc 不会关闭确认，会继续保持等待确认。

### 3. 面板与审计

- **主面板**：连接状态摘要、操作流与连接管理之间通过单个按钮切换、按当前会话显示操作流并支持按连接/只看写筛选、清空显示、「设置」按钮（直接打开 Remote Ops 设置页）。
- **连接管理视图**：按名称、主机或标签搜索，按协议和标签筛选；连接卡片显示类型标签、目标地址和标签；支持编辑/删除（删除需确认），新建/编辑在独立弹窗中完成；底部「设置」按钮直接打开 Remote Ops 设置页。
- **Remote Ops 设置页**：主面板底部与连接管理底部的「设置」按钮通过 OpenCode 官方设置页（`Layout.OpenSettings("remote-ops")`）直接打开（不再使用独立设置弹窗）；提供全局审批方式（人工 / 自动）、审批范围（仅写操作 / 所有操作）、「始终允许」保存方式（宿主默认项目级 / 仅当前会话）、审批模型（自动审批时显示）、开关「审计保存脱敏输出摘要」与清空审计记录（需确认）；插件不再保存或列出已记住的授权，项目级授权由 OpenCode 管理，会话规则随会话保存。
- 操作流「清空」只清除当前会话（含其子代理会话）内存中的显示并复位其筛选，不删除审计；默认每个会话保留最近 200 条操作（全局上限随每会话设置联动），审计保留最近 500 条；可在设置中调整档位（每会话操作数 100/200/500/1000，审计条数 200/500/1000/2000），调低会立即裁剪已有历史。

### 4. 账号导入导出

Remote Ops 设置页提供「账号导入导出」分区。点击**导出**会打开连接选择弹窗（默认全选可导出连接；勾选使用 SSH 隧道的 DB/Redis 连接会自动选中并锁定其 SSH 连接；隧道目标无法解析的连接会被阻止）。确认后两次输入加密口令（8–1024 个字符），随后加密信封保存到下载目录，文件名为 `remote-ops-accounts-YYYYMMDD-HHMMSS.json`。文件包含私钥与密码，请妥善保管文件与口令。

**导入**会先选择导出 JSON 文件、输入解密口令，再显示预览（每个连接的名称、类型、目标、是否含凭据，以及状态：新增、同名冲突或无效及原因）。可选择**跳过同名（保留本机）**或**覆盖同名**；覆盖会保留本机连接 ID 与位置、断开活动运行时、完整替换元数据与凭据（文件中没有的可选凭据或旧认证方式残留会清除），但不会清除已有的宿主项目级授权或会话规则。无效条目会被跳过，失败原因显示在设置页通知中；导入从不测试或自动连接连接。

### 5. SQL 文件导出/导入

**导出**（`db_export`）将已保存的 MySQL / PostgreSQL 连接导出为单个明文 UTF-8 `.sql` 文件，默认包含结构与数据。`localPath` 可选：相对路径基于当前工作区，省略（或空串）时在工作区根目录生成 `db-export-YYYYMMDD-HHMMSS-<4位十六进制>.sql`。`tables`（最多 200 个表名）只导出该表子集；省略则导出当前整库（PostgreSQL 为当前 schema）。`includeSchema` 与 `includeData` 默认均为 `true`，且至少保留一个为 `true`；`timeoutSec` 为 1..3600 秒（默认 600）。不会覆盖已有目标文件：先写入临时文件，成功后原子重命名。MySQL 导出包含会话 `SET` 头尾、`SHOW CREATE TABLE`，整库结构导出还包含视图、例程、触发器与事件；PostgreSQL 导出以 `BEGIN;`/`COMMIT;` 包裹，包含当前 schema 的 enum、序列、表、约束/索引与注释（函数、视图与触发器仅在整库结构导出时包含）。工具只返回文件路径、字节数和表/行/语句统计，绝不返回 SQL 内容。

**导入**（`db_import`）流式读取 UTF-8 `.sql` 文件（相对路径基于当前工作区，使用相对路径时必须提供工作区）并逐条执行，遇错即停。在弹出确认框之前会进行预检扫描（常规文件、≤1 GiB、严格 UTF-8 且无 NUL、单语句 ≤64M 字符、非空），并在确认框与操作流中展示摘要：文件路径与大小、语句总数、各分类计数（CREATE / INSERT / ALTER / DROP / TRUNCATE / DELETE / UPDATE / SELECT / 其他）以及破坏性语句（DROP、TRUNCATE、DELETE、ALTER）数量。PostgreSQL `COPY ... FROM stdin` 数据块与 psql 元命令（如 `\connect`、`\restrict`、`\.`）会在预检阶段带行号拒绝。**导入从不使用审批模型**：需要授权时直接进入人工确认，已保存的「始终允许」规则（宿主 saved approval 或会话规则）和「始终允许」选项与其他操作一致；只读连接在预检前直接拒绝。失败时返回失败语句序号、起始行号与已执行条数；数据库错误经脱敏（去除凭据）并截断至 ≤1000 字符，插件不会追加 SQL 语句文本；执行时会重新校验文件（以防确认后文件被替换）。成功时只返回路径、字节数、语句/已执行/影响行数统计，绝不返回 SQL 内容。

## 安全模型

- **凭据只存 OS keychain**（Windows Credential Manager / macOS Keychain / Linux Secret Service）。Store 只保存非敏感连接元数据（id、名称、类型、标签、只读标记、目标、`sshTunnel`、Redis/S3 非敏感字段等）、审计和设置；插件不保存任何授权。
- **AI 不接触凭据**：内置驱动执行探测/操作时，GUI 通过本地 RPC `dbRun` / `redisRun` / `s3Run` / `ssh*` 临时传递本次密码、私钥或 S3 密钥；查询结束或超时/取消后释放，不落盘、不写日志/审计，错误消息脱敏。
- **同机校验**：内置驱动仅在 `Servers.Endpoint().sameMachine === true` 时启用；无法确认或非同机时 fail-closed 报错，不回退到系统客户端。
- **自动连接**：AI 首次使用某个连接时自动连接；写操作仍需先确认。连接失败会显示脱敏错误，下次 AI 操作自动重试。
- **写确认与只读**：`classifyCommand` / `classifySql` / `classifyRedisCommand` 保守地把未知操作视为写/敏感操作；`s3_write`/`s3_delete` 固定需确认。只读分类只是确认策略，不是沙箱，请使用最小权限账号。
- **审批方式与范围**：审批方式由全局设置决定（人工或自动模型），审批范围在每个连接和全局设置中选择（跟随全局设置 / 仅写操作 / 所有操作），跟随全局时使用全局范围，否则取更严格的一项。自动审批通过 server 插件的无会话 `experimental.generate` 接口调用全局审批模型（无历史、无工具），只发送操作元数据与脱敏后的命令/SQL，不发送凭据；模型可自动批准低风险操作，但不能替人拒绝；判定为高风险、未配置模型、超时、RPC 失败或返回格式错误时转人工确认，并在弹窗中显示原因；只读连接仍直接拒绝写操作。转人工确认的原因按 OpenCode 当前界面语言返回。
- **「始终允许」的保存方式**：插件不保存授权。**宿主默认（项目级）** 模式下，插件把范围键（`connectionId|tool|read` 或 `connectionId|tool|write`）同时作为 `resources` 与 `save`，由 OpenCode 保存项目级 saved approval；evaluate hook 保留宿主 `allow`（配置的 `remote_ops` allow 规则也会放行），但 `db_import` 等 `forceManual` 操作始终强制 `ask`。**仅当前会话** 模式下，宿主或回退弹窗中的「始终允许」会通过 `ctx.session.update` 向 `Session.Info.permissions` 追加 `{ action: "remote_ops", resource: scopeKey, effect: "allow" }`；审批前读取会话规则，精确命中时跳过人工确认与 AI 审批模型；evaluate hook 只放行匹配的会话规则，其余强制 `ask`。读/写范围互不放行，只读连接写拒绝先于任何检查；旧 `approvals` Store 数据不迁移。
- **Redis**：白名单只读命令免确认，其余命令确认；订阅/阻塞/事务控制命令直接拒绝；密码可为空。
- **S3**：Secret Access Key / Session Token 可选用 keychain；S3 凭据模式及 `X-Amz-Signature` / `X-Amz-Credential` / `X-Amz-Security-Token` 在摘要/审计中脱敏；`s3_presign` 返回的预签名 URL 按请求原样展示，但审计摘要仍脱敏。S3 客户端显式传入连接参数，不读取 `S3_*` / `AWS_*` 环境变量或 cwd `.env`。
- **SSH**：连接地址与本次凭据通过本地 RPC 临时传给 server 端内置 `ssh2` 驱动（仅同机 server）；主机密钥按插件数据目录 `known_hosts` 校验，未知主机按 accept-new 写回；不生成临时私钥文件、不调用系统 OpenSSH。
- **SSH 文件传输**：使用内置 `ssh2` SFTP（不调用本机 `scp`）；上传写远端需确认且只读连接拒绝；下载读远端并写本地，需确认但只读连接允许；本地相对路径基于当前工作区解析，确认框显示完整本地/远端路径；仅支持单文件。
- **SQL 文件导出/导入**：`db_import` 从不使用审批模型——需要授权时直接进入人工确认，「始终允许」与其他操作遵循相同的存储/会话规则（会传 `save`、可命中会话规则，回退弹窗按 `allowAlways` 显示）；只读连接在预检前直接拒绝导入。插件不会把 SQL 文件内容（导入语句/数据行与导出内容）写入工具结果、快照、操作流 `summary`/`command`/`stdout`/`stderr`、审计（含输出摘要）、通知或自身错误消息；只暴露路径、字节数、语句/行数/分类统计、语句序号/行号与脱敏错误（数据库自身返回的错误信息仅经凭据脱敏与截断后透出），预检错误不含 SQL 文本。导出会按选定工作区路径写入明文 UTF-8 `.sql` 文件并拒绝覆盖已有文件，请自行妥善保管导出文件。导出与导入仅经同机内置驱动执行，需要已保存连接；相对路径或默认导出路径还需要工作区目录。
- **审计脱敏**：覆盖常见密码/Token/URL 凭据、私钥块、SQL `IDENTIFIED BY`、Redis 认证参数、AWS/S3 凭据与预签名查询签名。
- **账号导入导出**：导出文件使用用户口令加密（scrypt N=32768/r=8/p=1 + AES-256-GCM，文件头参与认证），只含密文与格式/KDF 元数据。口令不会保存、记录到日志/审计，也不会进入快照或通知；明文凭据只存在于系统钥匙串、app 半边内存（完成/取消/失败后清除）以及 server `vaultSeal`/`vaultOpen` 的瞬时本地 RPC 参数（`node:crypto`），并且只有在 GUI 确认 `Servers.Endpoint().sameMachine === true` 后才会调用。窗口半边从不读取钥匙串明文，导入预览快照不含凭据或文件路径。导入导出不写审计条目，也不提供 AI 工具。

## 已知限制

- **SSH**：内置 `ssh2` 驱动不读取 `~/.ssh/config`，不支持 ssh-agent、ProxyJump 或硬件密钥；文件传输仅支持单文件 SFTP。
- **Redis**：依赖 Bun 原生 `Bun.RedisClient`，要求 Redis 7.2+；不支持 Sentinel、Cluster、TLS 配置项、发布订阅/阻塞队列消费或事务编排；仅支持单条命令。
- **S3**：不提供 Bucket 创建/删除、跨 Bucket 操作、多段大文件上传、二进制写入、对象复制/移动、版本控制/ACL/标签/SSE、自定义 TLS CA 或 SSH 隧道；`s3_read` 默认最多 64KB，`s3_write` 最多 256K 字符，`s3_presign` 仅支持 GET/HEAD。Bun `S3Client` 无关闭/中止接口，超时/取消后底层 HTTP 请求可能仍在服务端完成。
- **MySQL**：直连远程 MySQL 8 默认 `caching_sha2_password` 且未启用 TLS 时，为避免 RSA 公钥替换不启用 `allowPublicKeyRetrieval`，可能认证失败；请使用 SSH 隧道或 `mysql_native_password` 账号。当前不提供 TLS CA UI。
- **只读分类**：基于启发式白名单，仅用于决定是否弹确认；不是沙箱。只读连接拒绝写分类操作，但只读操作仍可能读取敏感数据并展示给 AI。AI 自动审批只是辅助判断，不保证绝对安全，并会将操作内容（不含凭据）发送给所选模型提供商。
- **多工作区**：无窗口轮询时任务会在未认领超时后失败并提示打开面板。
- **账号导入导出**：需要本机（同机）OpenCode server；导出始终保存到下载目录（无位置选择器），使用固定 `.json` 加密信封格式；忘记口令无法恢复；不提供明文导出；不传递全局设置、宿主 saved approval、会话规则、审计记录与 known_hosts；导入从不测试连接（请自行验证）。
- **SQL 文件导出/导入**：不调用 `mysqldump` / `pg_dump` / `mysql` / `psql` CLI（只用内置驱动）；不支持 PostgreSQL `COPY ... FROM stdin` 数据块与 psql 元命令（请改用 `pg_dump --inserts` 或本插件 `db_export` 的产物）；MySQL 空间/未知类型列（`geometry`、`point` 等）在包含数据时导出会报错并指出表与列（`includeData=false` 仅结构导出可用）；MySQL DDL 隐式提交导致导入失败时前面语句可能已生效；PostgreSQL 结构导出遇到非 enum 用户自定义类型列（domain/composite/range）会报错（`includeSchema=false` 仅数据导出可用），`tables` 指定分区表会报错而整库导出会静默排除分区表，物化视图数据不导出（物化视图只导出 `WITH NO DATA` 定义）；仅导出/导入当前 schema（不支持跨 schema）；无主键大表使用较慢的 `LIMIT`/`OFFSET` 分页（MySQL 一致性快照需要 InnoDB）；不覆盖已有导出文件；导出文件为明文 SQL（无压缩/加密）；文件上限 1 GiB、单语句上限 64M 字符；不提供 GUI 手动导出/导入按钮（仅 AI 工具）；导入没有「遇错继续」或语句级重试模式；需要已保存连接，相对/默认路径还需要工作区目录；MySQL 导出顺序中视图先于例程，调用存储函数的视图在导入时可能需要先创建例程。
- **兼容性**：在 OpenCode Desktop 2.6.7（Bun 1.4.4）和 Windows 环境验证；macOS/Linux 的 POSIX 私钥权限、Keychain/Secret Service 后端按接口契约实现，尚未逐一真机验证。

## 项目结构

```text
src/
  index.js              server 插件入口（@opencode/plugin）
  server.js             工具注册、RPC、任务队列/超时/格式化
  lib/
    approval.js         审批 prompt 构造与模型结果严格解析
    classify.js         SSH/SQL/Redis 读写分类
    db-driver.js        Bun.SQL 内置驱动（MySQL/PostgreSQL）
    redis-driver.js     Bun.RedisClient 内置驱动
    s3-driver.js        Bun.S3Client 内置驱动
    ssh-driver.js       ssh2 内置驱动（SSH 执行/SFTP/隧道）
    sql-dump.js         SQL 导出方言辅助（标识符/字面量/INSERT/头尾）
    sql-file.js         流式 SQL 文件切分、分类与预检扫描
    vault-crypto.js     账号导出口令加密信封（scrypt + AES-256-GCM）
    parse.js            结果格式化与截断
    jobs.js             任务队列
    schema-sql.js       表结构 SQL 构造
    secrets.js          私钥分片
gui/
  plugin.toml           GUI manifest（contract 1.22，capabilities: secrets/server-rpc）
  app.js                app 半边：连接/隧道/凭据/审计/RPC 轮询/内置驱动
  init.js               window 半边：面板、连接管理、设置页入口、确认弹窗
  locales/              zh / zht / en / ja / ko / de / es / fr 界面文案（跟随 OpenCode 语言设置）
  lib/                  GUI CJS 纯逻辑（secrets/redact/audit/commands/schema/parse/messages/vault）
test/                   单元测试与宿主模拟测试（444 个测试，26 个文件）
test-support/           测试辅助（I18n 模拟）
docs/                   设计规格与实现计划
```

## 开发与测试

```bash
npm test
# 或
node --test
```

测试覆盖读写分类、内置驱动（含真实 Bun S3 环境隔离回归和 ssh2 主机密钥/执行/SFTP/隧道驱动）、RPC 校验/脱敏、GUI 连接模型与表单、审批方式/范围与模型结果处理、始终允许记忆模式（宿主 saved approval 与会话权限规则）、多语言界面与文案、宿主模拟执行/确认/取消/审计等。SQL 文件导出/导入测试覆盖流式切分/分类/预检扫描、方言导出辅助、驱动导出/导入行为、RPC/工具校验以及 GUI 预检、需要授权时的人工确认与始终允许处理。当前 `444/444` 测试通过。 账号导入导出测试覆盖加密信封、部分导出选择、导入预览校验以及宿主模拟的应用/回滚。

```bash
node --check src/server.js
node --check src/lib/s3-driver.js
node --check src/lib/ssh-driver.js
node --check src/lib/vault-crypto.js
node --check src/lib/sql-file.js
node --check src/lib/sql-dump.js
node --check gui/app.js
node --check gui/init.js
node --check gui/lib/vault.js
```

### 本地 RPC 接口（开发者参考）

GUI 与 server 半边通过 `remoteops` RPC 通信：

- `poll` / `finish`：任务认领与结果回传
- `driverStatus`：检测内置驱动能力（`mysql`/`postgres`/`redis`/`s3`/`ssh`）
- `dbRun` / `dbCancel`：MySQL/PostgreSQL 查询
- `dbImportScan` / `dbExportRun` / `dbImportRun`：SQL 文件预检扫描与导出/导入执行（经 `operationStart`/`operationPoll`；导出/导入取消复用 `dbCancel`；预检扫描不可取消）
- `redisRun` / `redisCancel`：Redis 命令
- `s3Run` / `s3Cancel`：S3 对象操作
- `sshProbe` / `sshExec` / `sshTransfer` / `sshCancel`：SSH 探测、命令执行与 SFTP 传输
- `sshTunnelStart` / `sshTunnelStop` / `sshTunnelStatus`：SSH 本地端口转发隧道
- `vaultSeal` / `vaultOpen`：封装账号导出载荷 / 读取并解密口令加密的账号导出文件（server `node:crypto`；仅同机可用）

## 贡献

欢迎提交 Issue 和 Pull Request。提交前请：

1. 运行 `node --test` 并确保全部通过。
2. 第三方运行时依赖仅限于 `ssh2`（以及包元数据中的 `@opencode/plugin`），不调用外部 CLI 执行数据库/Redis/S3/SSH 操作。
3. 不将凭据写入 Store、日志、测试快照或文档。
4. 修改界面文案时保持简洁，仅保留功能性标签、状态和错误信息。
5. 更新主要功能时同步更新各语言 README。

## 许可证

本项目采用 [MIT License](LICENSE) 开源。
