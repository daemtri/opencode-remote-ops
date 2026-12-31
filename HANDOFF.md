# opencode-remote-ops — 交接文档

> 更新时间：2027-01-01
> 当前阶段：**MySQL / PostgreSQL / Redis / S3 与全部 SSH 功能（命令执行、SFTP 文件上传/下载、DB/Redis SSH 隧道）统一由 OpenCode server 端内置驱动（`Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client` / `ssh2`）执行；系统客户端执行引擎、客户端探测/托管/下载安装、`network` 能力与桌面侧 OpenSSH/`scp`/Askpass/临时私钥方案已全部移除。SSH 走本地 RPC `sshProbe` / `sshExec` / `sshTransfer` / `sshCancel` / `sshTunnelStart` / `sshTunnelStop` / `sshTunnelStatus`，server 端用 `known_hosts` 校验主机密钥（未知主机 accept-new 写回）；GUI capabilities 为 `secrets` + `server-rpc`。SSH 文件传输使用内置 SFTP（单文件，上传写远端需确认且只读拒绝，下载写本地需确认但只读允许）。连接新建/编辑弹窗已加入「测试连接」按钮（当前表单值直接探测、不保存连接、编辑留空沿用钥匙串、带隧道时临时建隧道测完关闭、结果与脱敏错误内联显示）；写操作授权改走 OpenCode 原生权限弹窗（`ctx.permission.assert`，并通过 `permission.evaluate` hook 强制 `remote_ops` 为 `ask`），保留自定义确认弹窗作为宿主不可用时的回退；原生弹窗会在人工确认原因后拼接显示操作命令，并以连接名称作为权限目标（不再使用 `metadata.input`），操作流列表支持右键菜单「复制命令 / 复制输出」，并支持手动终止运行中的操作（操作行终止按钮/右键菜单「终止操作」，写操作先确认且终止不回滚，app 半边 `cancelOperation` 请求路由到 `cancelJob` 并复用现有取消 RPC）；SSH 执行/传输、DB/Redis/S3 等长操作改用 operationStart + operationPoll 异步轮询，避免 OpenCode RPC 300 秒硬超时。右侧面板改为「操作流 / 连接管理」双视图（单个按钮切换）（连接管理页内搜索、协议与标签筛选、卡片列表；新建/编辑连接改为独立弹窗）；连接新增非敏感标签（`tags`，最多 12 个、每个 ≤32 字符），在连接卡片和管理页筛选中展示，并通过 `remote_list_connections` 提供给 AI；不提供批量执行工具。连接新增审批范围设置（跟随全局设置（默认）/ 仅写操作 / 所有操作）；全局设置新增审批方式（人工 / 自动）与审批范围（审批范围取全局与连接中更严格的一项）；官方 Remote Ops 设置页（`ctx.AddSettingsPage({ id: "remote-ops" })`，由主面板底部与连接管理底部的「设置」按钮通过 `Layout.OpenSettings("remote-ops")` 直接打开，不再保留独立设置弹窗）支持全局审批方式、全局审批范围、审批模型下拉列表（`Models.List()`，显示为 `Provider/模型`），底部状态栏只显示状态；自动审批通过 server 插件 `ctx.experimental.generate.text` 无会话单次调用审批模型，只能自动批准低风险操作，不能替用户拒绝；高风险、未配置/超时/错误/格式无效时转人工确认，并在确认弹窗显示按 OpenCode 当前界面语言返回的人工确认原因，只读连接仍直接拒绝写操作并在连接弹窗说明审批设置仅作用于读操作；人工授权「始终允许」不再由插件保存，也不保存项目级授权：宿主或回退弹窗中的「始终允许」由 server 通过 `ctx.session.get/update` 写入 `Session.Info.permissions`（RPC `permissionSessionCheck` / `permissionSessionRemember`），命中精确会话 allow 规则时跳过人工确认与 AI 审批模型；evaluate hook 只放行匹配会话规则，其余强制 `ask`（`permission.assert` 的 `resources`/`save` 为 scopeKey `connectionId|tool|read|write`，传 `save` 仅用于宿主弹窗显示「始终允许」按钮，不依赖宿主对 `remote_ops` 的默认判定或宿主 saved approval；宿主可能顺带保存的项目级记录会被 evaluate hook 忽略）。插件 `approvals` Store、记住/撤销/清空逻辑与设置页已记住授权列表全部移除，`approvalMemoryMode` 设置也已移除；回退确认弹窗在具备 sessionID 与 scopeKey 时按 `allowAlways` 显示「始终允许」；只读连接写拒绝仍先于审批检查；旧 `approvals` 数据不迁移；操作流按当前路由会话显示（含其子代理会话，按会话隔离筛选/展开/清空与界面状态）；保留策略可在设置中调整档位：每会话保留操作数 100/200/500/1000（默认 200，全局上限按 max(1000, 每会话 × 5) 联动，硬上限 5000）、审计保留条数 200/500/1000/2000（默认 500），调低立即裁剪已有操作流/审计，非法值回退；审计条目附带 sessionId；新增 AI 工具 `remote_save_connection`（合并新增/修改连接）：不传 `connectionId` 新增、传 `connectionId` 修改（`kind` 必填且不可更改，只传要改字段，未传字段保持原值）；用户未直接给出凭据时新增走 `Dialog.PromptAsync({ secret: true })` 遮罩弹窗/预填连接表单，修改时省略或留空敏感字段沿用钥匙串旧值、仅缺新凭据时弹窗/打开预填编辑表单；保存前 `runConnectionTest` 必须通过；秘密只经内存/钥匙串，不写快照、操作流、审计或结果；操作流/审计 action 为 `add_connection` / `update_connection`；插件还注册简短 skill `remote-ops`，提示 AI 在用户提及局域网/远程服务器、数据库、Redis/S3 或已保存连接时先调用 `remote_list_connections` 匹配已保存连接，不要先翻本机 SSH 配置/历史猜测；`remote_list_connections` 与 `remote_save_connection` 的工具描述同步补充了上述引导；新增账号导入导出：官方设置页新增「账号导入导出」分区，支持全选或部分勾选连接（SSH 隧道依赖自动选中并锁定、隧道目标缺失项禁止导出），使用用户口令加密为 v1 JSON 信封（scrypt N=32768/r=8/p=1 + AES-256-GCM，AAD 绑定头部）保存到下载目录（`remote-ops-accounts-YYYYMMDD-HHMMSS.json`，≤500 连接、单凭据 ≤65536 字符、明文 ≤4 MiB、文件 ≤8 MiB）。加密/解密经本机 server RPC `vaultSeal`/`vaultOpen`（`src/lib/vault-crypto.js`，`node:crypto`），GUI 确认同机后调用；导入选择 JSON 文件并输入口令后显示不含凭据的预览（名称/类型/目标/是否含凭据/新增·同名冲突·无效及原因），支持跳过同名（默认）或覆盖同名（保留本机 ID 与位置、断开连接、完整替换凭据并在失败时回滚；不再清除宿主 saved approval 或会话规则）；SSH 条目优先落盘、隧道引用重映射，目标失败的依赖条目计为失败；口令与明文不写 Store/快照/日志/审计/通知，窗口半边只接触密文与安全预览；导入导出不注册 AI 工具、不写审计。新增 AI 工具 `db_export`（MySQL / PostgreSQL 导出整库或 `tables` 子集为流式 `.sql` 文件，`needsConfirm: true` + `meta.readOnly: true`，只读连接允许、不覆盖已有文件、默认文件名 `db-export-YYYYMMDD-HHMMSS-<4位十六进制>.sql`、1 GiB 上限）与 `db_import`（流式切分并逐条执行 `.sql` 文件，`needsConfirm: true` + `meta.forceManual: true`：需要授权时不走 AI 审批模型、直接人工确认，始终允许与其他命令一致、命中/写入会话规则、回退弹窗按 `allowAlways` 显示（传 `save` 以显示宿主「始终允许」按钮）、只读连接拒绝；确认前预检扫描并展示大小/语句数/分类计数/破坏性语句数，不支持 PostgreSQL `COPY ... FROM stdin` 与 psql 元命令，遇错即停并返回语句序号/行号，文件上限 1 GiB、单语句 64M 字符；插件不把 SQL 文件内容写入工具结果、快照、操作流、审计、通知或自身错误文本；数据库自身返回的错误信息仅经脱敏并截断（≤1000 字符）后透出）。新增本地 RPC `dbImportScan` / `dbExportRun` / `dbImportRun`（经 `operationStart` / `operationPoll` 异步轮询，导出/导入取消复用 `dbCancel`，预检扫描不可取消）；纯逻辑在 `src/lib/sql-file.js`（切分/分类/扫描）与 `src/lib/sql-dump.js`（方言引用/字面量/INSERT/头尾），默认导出文件名由 `gui/lib/commands.js` 的 `defaultSqlExportFileName` 生成；8 语言文案新增 13 个键。共 444 个测试全绿（26 个测试文件），当前版本 0.11.0（未发布 npm）。> 注：下文部分早期章节保留迁移前的 OpenSSH/Askpass/`Process.Spawn` 调研与方案记录，仅作历史参考；当前实现以上述 server 端 `ssh2` 驱动与 RPC 为准。
> 本文档用于切换会话后无上下文继续开发。

---

## 1. 目标

做一个独立的 OpenCode Desktop 插件 `opencode-remote-ops`：

- 在右侧面板里管理 **SSH / MySQL / PostgreSQL / Redis / S3** 连接（凭据由用户填写，AI 永远拿不到明文秘钥/密码/S3 密钥）。
- AI 通过插件注册的工具对远端执行 SSH 命令、执行 SQL、查看表结构、执行 Redis 命令与 S3 对象操作（列出/元数据/范围读取/文本写入/删除/GET·HEAD 预签名）。
- AI 调用工具时若连接未连接会自动连接（SSH/DB/SSH 隧道依赖）；连接状态自动维护，面板不显示连接/断开按钮（仅状态、编辑、删除）；写操作每次都要人工确认；只读连接禁止写操作。
- 右侧面板实时显示 AI 的远程操作流（不含手动执行框），审计记录脱敏保存在 Store（SQLite）。

**硬约束**

- 项目位置：`D:\Workspace\opencode-remote-ops`（独立目录 + 独立 git 仓库，**不要在 `D:\Workspace\novel\codes\novelrs` 里写任何东西**）。
- server 半边运行时依赖仅 `ssh2`（以及包元数据中的 `@opencode/plugin`）；GUI 半边是 CommonJS + Psychoscript 运行时，不能 require npm 包，SSH 由 GUI 通过本地 RPC 临时传参给 server 端 `ssh2` 驱动执行。
- 用户偏好中文、简洁直接。此前对 OpenCode 插件的清理（移除 Quota、Code Editor、git-sidebar）不再变更；保留 `cache-hit`、`canvas`、`superpowers`。
- 更不能执行 `git push` 等远端操作；本项目暂时只做本地 commit。

---

## 2. 已确认需求（与用户对齐过）

### 2.1 范围（第一批）
- SSH 命令执行。
- MySQL / PostgreSQL：数据库直连，或通过 SSH 隧道（复用某个已配置的 SSH 连接）。
- 数据库/Redis/S3/SSH 统一由内置驱动执行：MySQL / PostgreSQL 使用 OpenCode server（`opencode-cli.exe` 的 Bun 运行时）自带的 `Bun.SQL`，Redis 使用 `Bun.RedisClient`，S3 使用 `Bun.S3Client`，SSH/SFTP/SSH 隧道使用 server 端 `ssh2`，无需安装 `mysql.exe`/`psql`/`redis-cli`/`aws`/`mc` 或 OpenSSH；不提供系统客户端执行引擎、客户端探测/托管/安装或 `driver` 字段（旧连接的 `driver` 字段读取/保存时忽略并丢弃）。S3 直连 Endpoint，不用 SSH 隧道。
- Redis 支持：连接类型 `redis`（主机、端口默认 6379、用户名可选、密码可选、数据库编号默认 0、SSH 隧道）；工具 `redis_command(connectionId, args, timeoutSec?)`；只读白名单命令免确认，其余需确认，只读连接拒绝；拒绝订阅/阻塞/事务命令（`SUBSCRIBE`/`MONITOR`/`BLPOP`/`MULTI` 等及 `XREAD BLOCK`）；结果归一化为 JSON 安全文本并截断；Bun 原生客户端要求 Redis 7.2+，不支持 Sentinel/Cluster/TLS 开关/发布订阅监听。
- SQL 文件导出/导入：新增工具 `db_export` / `db_import`（仅 mysql/postgres）；导出只读但写本地 `.sql` 文件（需确认、只读连接允许、不覆盖已有文件、默认文件名 `db-export-YYYYMMDD-HHMMSS-<4位十六进制>.sql`、1 GiB 上限）；导入流式切分逐条执行、**不走审批模型**（需要授权时直接人工确认，始终允许与其他操作一致/宿主请求带 `save`/可命中或写入会话规则/回退弹窗按 `allowAlways` 显示/只读连接拒绝）、预检摘要（大小/语句数/分类/破坏性计数）、不支持 `COPY ... FROM stdin` 与 psql 元命令、遇错即停返回语句序号/行号、文件上限 1 GiB/单语句 64M 字符；插件不把 SQL 文件内容写入工具结果/快照/操作流/审计/通知或自身错误文本（数据库自身返回的错误经脱敏并截断后透出）；新增 RPC `dbImportScan`/`dbExportRun`/`dbImportRun`；无 GUI 手动导入导出按钮；仅当前 database/schema，不跨 schema；MySQL 空间/未知类型列含数据时导出报错（仅结构可导出）、DDL 隐式提交可能部分生效；PG 结构导出遇非 enum 自定义类型报错（仅数据可导出），`tables` 指定分区表报错而整库导出静默排除分区表，物化视图仅 `WITH NO DATA` 不导出数据；MySQL 导出顺序中视图先于例程（调用存储函数的视图导入时可能需要先创建例程）；无主键大表 OFFSET 分页较慢。
- S3 支持：连接类型 `s3`（Endpoint 可选留空走 AWS、Region 默认 `us-east-1`、Bucket、Access Key ID、Secret Access Key、Session Token 可选、Virtual Hosted Style 开关默认关；无端口/SSH 隧道）；工具 `s3_list`/`s3_stat`/`s3_read`/`s3_write`/`s3_delete`/`s3_presign`；`s3_read` 文本优先（≤64KB，offset/maxBytes 范围），非 UTF-8 最多 256 字节 `0x` 十六进制预览并标记 binary/truncated，空对象/越界返回空读取；`s3_write` 仅 UTF-8 文本（≤256K 字符）；`s3_presign` 仅 GET/HEAD（默认 GET，60..604800 秒，默认 3600）且按只读免确认；`s3_write`/`s3_delete` 需人工确认、只读连接直接拒绝；密钥仅存 OS keychain 并只经本地 RPC `s3Run` 临时传递；不支持 bucket 创建/删除、跨 bucket、多段上传、二进制写入、服务端加密配置、自定义 TLS CA 或特殊兼容差异；Bun S3Client 无关闭/中止接口，超时/取消忽略迟到结果但底层 HTTP 可能仍在服务端完成；自定义 Endpoint + Virtual Hosted Style 遵循 Bun 1.4.x 原生行为（不自动拼 bucket 子域，建议自定义 Endpoint 保持关闭）。
- 面板只做连接管理 + 实时操作流，**不做手动执行输入框**。

### 2.2 安全策略
- （2026-12-22 用户变更需求）不再要求先手动点「连接」：AI 调用工具时自动连接已保存的连接（失败返回连接错误）；连接状态自动维护，界面移除连接/断开按钮；写操作仍每次人工确认；只读连接仍拒绝写操作。
- 写操作每次人工确认（`Dialog.ConfirmAsync`）；只读操作直接执行并记审计。
- 每个连接有「只读」开关；只读连接直接拒绝写操作（不弹确认）。
- AI 不接触秘钥：`secrets` 能力只在 GUI 半边使用，server 半边只有 `ctx.storage`（明文 JSON），**绝不用它存凭据**。唯一例外：GUI 使用内置驱动执行单次探测/查询/命令/S3 操作时，通过本地 OpenCode RPC `dbRun` / `redisRun` / `s3Run` 把本次连接参数（含临时密码、S3 Secret Access Key / Session Token）传给 server 进程的内存处理器，查询/取消/超时后释放；不落盘、不写日志/审计/AI 结果，错误消息脱敏；内置驱动仅在 server 与桌面同机时启用（`Servers.Endpoint().sameMachine` 必须为 true，否则 fail-closed 报「内置驱动不可用」/「内置 Redis 驱动不可用」/「内置 S3 驱动不可用」）。
- S3 预签名是一个明确例外：`s3_presign` 的返回值本身就是请求生成的临时预签名 URL（含 `X-Amz-Signature`/`X-Amz-Security-Token` 等查询参数），该 URL 会原样作为工具结果返回给 AI/用户并显示在操作流输出；审计摘要与可选输出摘要仍经 `redactSecrets` 脱敏这些参数。Secret Access Key / Session Token 本身绝不进入工具入参、Store、操作摘要、审计或工具结果。
- SQL 文件导出/导入（2026-12-29）：`db_import` 强制人工审核门禁（`forceManual`）：需要授权时不走 AI 审批模型、直接进入人工确认，始终允许与其他操作一致（会话规则可命中/写入、回退确认弹窗按 `allowAlways` 显示、传 `save` 以显示宿主「始终允许」按钮），只读连接在预检前拒绝；SQL 文件内容（导入语句/数据行、导出内容）只在 server 内存与磁盘文件之间流动，插件不把它写入工具结果、快照、操作流 `summary`/`command`/`stdout`/`stderr`、审计（含 outputSummary）、通知或自身错误文本（只暴露路径、字节数、统计、语句序号/行号与脱敏错误；数据库自身返回的错误信息仅经脱敏并截断后透出，预检错误不含 SQL 文本）；导出为明文 UTF-8 `.sql` 文件且拒绝覆盖，需自行保管；导出/导入仅同机内置驱动，需要已保存连接与工作区目录（相对路径/默认导出路径）。

### 2.3 认证
- SSH：私钥 + 密码都支持；私钥口令单独存系统凭据库。
- DB：用户名 + 密码（存系统凭据库）。
- Redis：用户名可选、密码可选（存系统凭据库）。
- S3：Access Key ID 存连接元数据（非敏感），Secret Access Key（必填）与 Session Token（可选）存系统凭据库；Endpoint/Region/Bucket/Virtual Hosted Style 存连接元数据。
- 系统凭据库是 GUI 的 `Secrets` 服务（OS Keychain，命名空间 `opencode.plugin.<plugin id>`，key `[A-Za-z0-9._-]{1,128}`，单值 ≤ 2560 字节）。
- 超长私钥分片存储：每片 2000 字符，key 形如 `conn.<id>.sshKey`、`conn.<id>.sshKey.1`…；分片数记在连接元数据（非敏感）。

### 2.4 面板（2026-12-22 重设计）
- 主面板只做操作流控制台：头部标题 + 连接状态摘要 +「连接管理」按钮；有操作时显示筛选工具栏（连接筛选 / 只看写 / 清空）；操作流为平铺列表（状态点、摘要、状态、类型、连接、退出码、耗时、时间；点行头展开输出/错误；运行中操作显示终止按钮，右键菜单含「终止操作」，写操作需二次确认且不回滚已执行内容）；底部进行中计数 + 操作/审计计数 +「设置」按钮（打开 Remote Ops 设置页）。
- 连接配置移入独立「连接管理」弹窗：分组列表（状态点/名称/类型标签/只读标记/目标/自动状态说明/编辑/删除/新建连接）与内联表单视图（保存后返回列表，失败提示显示在弹窗内），底部「设置」按钮打开 Remote Ops 设置页；无手动连接/断开按钮。类型下拉为 SSH / MySQL / PostgreSQL / Redis / S3；S3 表单仅显示 Endpoint/Region/Bucket/Access Key ID/Secret Access Key/Session Token/Virtual Hosted Style，不显示端口/SSH 隧道/驱动控件；操作流筛选显示 `名称 · 类型`（如 `名称 · S3`）。
- Remote Ops 官方设置页（`ctx.AddSettingsPage({ id: "remote-ops" })`，主面板底部与连接管理底部的「设置」按钮通过 `Layout.OpenSettings("remote-ops")` 直接打开；不再使用独立设置弹窗）：全局审批方式/范围、审批模型、审计脱敏输出摘要开关 + 清空审计（需确认）、保留策略档位。
- 操作流按当前会话显示（包含其子代理/后代会话；无会话 ID 的操作不显示），切换会话显示该会话的操作流；连接筛选/只看写/展开行按会话隔离；保留策略可在 Remote Ops 设置页调整档位：每会话保留 100/200/500/1000 条（默认 200）、审计保留 200/500/1000/2000 条（默认 500），全局操作上限按 max(1000, 每会话 × 5) 自动联动（硬上限 5000），进行中的操作永不淘汰，调低立即裁剪、调高仅影响后续；操作流「清空」只清当前会话作用域内已完成操作的显示并复位其筛选，不删审计；审计 Store 全局保留（调低上限立即截断，脱敏，可配置是否保存输出摘要，条目附带 sessionId）。

---

## 3. 方案与架构

### 3.1 目录结构（当前 + 规划）

```
D:\Workspace\opencode-remote-ops
├─ package.json              # 已建（type: module；exports "."->src/index.js, "./gui-experimental"->gui/plugin.toml）
├─ .gitignore                # 已建
├─ HANDOFF.md                # 本文档
├─ src/
│  ├─ index.js               # 已实现：server 插件入口（Plugin.define + Rpc.define）
│  ├─ server.js              # 已实现：16 个工具（SSH/DB/SQL 文件导出导入/Redis/S3）、RPC poll/finish/driverStatus/operationStart/operationPoll/dbRun/dbCancel/dbImportScan/dbExportRun/dbImportRun/redisRun/redisCancel/s3Run/s3Cancel/ssh*/vault*、超时/取消/未认领失败
│  └─ lib/
│     ├─ classify.js         # 已实现 + 已测：SSH/SQL/Redis 读写分类
│     ├─ parse.js            # 已实现 + 已测：结果格式化（含 Redis command/result 与 S3 formatS3Result）、截断
│     ├─ redis-driver.js     # 已实现 + 已测：Bun.RedisClient 短连接、URL、结果归一化、超时/取消/脱敏
│     ├─ s3-driver.js        # 已实现 + 已测：Bun.S3Client 显式选项、六操作、读取边界、超时/取消/脱敏、active 表
│     ├─ secrets.js          # 已实现 + 已测：chunkSecret / joinSecret（SECRET_CHUNK_SIZE=2000）
│     ├─ schema-sql.js       # 已实现 + 已测：buildSchemaSql(kind, table)
│     ├─ jobs.js             # 已实现 + 已测：createJobStore（队列、poll 认领、取消、未连接宽限失败）
│     ├─ db-driver.js        # 已实现 + 已测：Bun.SQL 适配器（URL 编码/结果归一化/超时/取消/脱敏/active 表/runExport/runImport）
│     ├─ sql-dump.js         # 已实现 + 已测：SQL 导出方言辅助（标识符/字面量/INSERT/头尾）
│     ├─ sql-file.js         # 已实现 + 已测：流式 SQL 文件切分/分类/预检扫描（UTF-8/1 GiB/64M 字符/错误码）
│     └─ vault-crypto.js     # 已实现 + 已测：账号导出口令加密信封（scrypt + AES-256-GCM）
├─ gui/
│  ├─ plugin.toml            # 已实现：GUI manifest（contract 1.22，capabilities=secrets/server-rpc，package.json exports ./gui-experimental）
│  ├─ app.js                 # 已实现：app 半边（Secrets、known_hosts、连接/隧道、内置 DB/Redis/S3/SSH 驱动 RPC 调用与同机检查、RPC 轮询、确认、审计、contract）
│  ├─ init.js                # 已实现：window 半边（操作流面板、连接管理与连接表单 SSH/MySQL/PostgreSQL/Redis/S3 仅连接字段、官方设置页入口（面板/连接管理底部「设置」按钮 → Layout.OpenSettings("remote-ops")）、运行中操作手动终止（终止按钮/右键菜单，写操作确认，cancelOperation 请求）、写确认、命令、路由目录上报）
│  ├─ package.json           # {"type":"commonjs"}（Node 测试直接加载 GUI CJS）
│  └─ lib/                   # 已实现 + 已测：secrets/redact/audit/commands/schema/parse/vault
├─ test/                     # 26 个测试文件，node --test 444/444 通过
├─ docs/superpowers/         # 历史内置驱动设计/计划文档（系统客户端部分已废弃）
└─ README.md                 # 已实现：安装/使用/安全说明/实测记录
```

- 测试命令：`node --test` 或 `npm test`（`package.json` 已配 `"test": "node --test"`）。
- 注意：根 `package.json` 是 `"type": "module"`；GUI 文件是 CommonJS，若想让 Node 测试直接 import `gui/*.js`，可在 `gui/` 放一个 `{"type":"commonjs"}` 的 `package.json`（**待验证 Psychoscript 加载器是否受其影响**；否则测试 `.cjs` 或把单一事实源放 `src/lib` 并复制极小逻辑到 GUI）。

### 3.2 服务端（`src/index.js`，运行在 OpenCode server，Node ESM）

```js
import { Plugin, Rpc } from "@opencode/plugin";
export default Plugin.define({ id: "remote-ops", async setup(ctx) { ... } });
```

- 工具必须通过同步 transform 注册：
  ```js
  await ctx.tool.transform((editor) => {
    editor.add({ name, description, input: { type: "object", properties, required, additionalProperties: false }, execute });
  });
  ```
  工具名直接用全局名（不加 namespace），共 16 个工具：
  - `remote_list_connections`：无入参；排队 `list_connections` job，GUI 返回连接的安全元数据（id、name、kind、readOnly、connected、目标摘要），让 AI 知道可用连接与是否已连接。
  - `ssh_exec(connectionId, command, timeoutSec?)`：`classifyCommand(command)` 决定 `needsConfirm = !readOnly`。
  - `db_query(connectionId, sql, maxRows?)`：`classifySql(sql)` 决定 `needsConfirm`；`db_schema(connectionId, table?)` 总是只读。
  - `db_export(connectionId, localPath?, tables?, includeSchema?, includeData?, timeoutSec?)`：仅 mysql/postgres；导出整库或 `tables` 子集（最多 200 项）为单个 `.sql` 文件；`needsConfirm: true` + `meta.readOnly: true`（只读连接允许，按审批策略确认）；`includeSchema`/`includeData` 默认 true；`timeoutSec` 1..3600 默认 600；目标已存在不覆盖；1 GiB 上限；只返回路径/字节数/表/行/语句统计，不含 SQL 内容。
  - `db_import(connectionId, localPath, timeoutSec?)`：仅 mysql/postgres；流式切分并逐条执行 `.sql` 文件；`needsConfirm: true` + `meta.forceManual: true`，需要授权时不走审批模型、直接人工确认，始终允许与其他操作一致（传宿主 `save`、可命中或写入记忆、回退弹窗按 `allowAlways` 显示）；只读连接预检前拒绝；确认前预检扫描并展示大小/语句数/分类计数/破坏性语句数；不支持 PG `COPY ... FROM stdin` 与 psql 元命令；遇错即停并返回语句序号/行号；文件上限 1 GiB、单语句 64M 字符；插件不把 SQL 内容写入工具结果/快照/操作流/审计/通知或自身错误文本（数据库自身返回的错误经脱敏并截断后透出）。
  - `redis_command(connectionId, args, timeoutSec?)`：`classifyRedisCommand(args)` 白名单只读，其余需确认，拒绝订阅/阻塞/事务命令。
  - `s3_list` / `s3_stat` / `s3_read` / `s3_write` / `s3_delete` / `s3_presign`：S3 六工具；`s3_write`/`s3_delete` 固定 `needsConfirm: true`，其余固定只读；参数由 server schema 与 `validateS3RunInput` 双重校验，经 `s3Run` RPC 执行。
- 工具执行流程：
  1. `const job = store.add({ action, connectionId, payload, needsConfirm });`
  2. `registration.events.emit("changed", { reason: "queued" })`（唤醒 GUI 立即 poll）
  3. 把 `job.promise` 与 `context.signal`、超时竞速：
     - `context.signal` abort → `store.cancel(job.id, "已取消")`（下一次 poll 会让 GUI kill 子进程）并返回取消结果；
     - 工具超时（`timeoutSec + 30s`，含自动连接等待余量）→ `store.cancel`；
     - 注意：读取 `context.signal` 即表示选择协作式停止（见 `dist/promise/tool.d.ts`）。
  4. `context.progress({ status: "..." })` 可上报等待确认/运行中（**Tool.Metadata 具体字段待核对**，文档示例用 `{ status: "greeting" }`）。
  5. 返回 `{ content: text }`（**待核对 `Tool.Result` 结构**，文档示例就是 `{ content: "..." }`；错误可用内容文本或抛错，待定）。
- 结果格式化复用 `src/lib/parse.js`：
  - `ssh_exec` → `formatExecResult({ exitCode, stdout, stderr, durationMs, timedOut, cancelled, error })`
  - `db_query` / `db_schema` → GUI 完成后回传 `{ columns, rows, raw?, exitCode, stderr, ... }`，server 用 `formatDbResult({ sql, columns, rows, maxRows, maxChars: 65536 })`
  - 输出上限默认 64KB / 200 行；`maxRows` 参数限制 1..200。
- `createJobStore()`（`src/lib/jobs.js`）当前行为：
  - `add({ action, connectionId, payload, needsConfirm, meta })` → `{ id, promise, ... }`；`ACTIONS` 目前包含 `ssh_exec`/`ssh_upload`/`ssh_download`/`db_query`/`db_schema`/`db_export`/`db_import`/`redis_command`/`list_connections`/`add_connection`/`update_connection` 与全部 `s3_*` 动作。
  - `poll(clientId, runningIds, connectedIds)`：只认领 `connectionId ∈ connectedIds` 的未认领 job；若 `connectedIds` 是数组且不在其中且 `Date.now() - createdAt > UNCONNECTED_GRACE_MS (2500ms)` → reject。现在 app 半边把**所有已保存连接 ID** 作为 `connected` 传给 poll，使未连接连接的任务也能被认领并在执行前自动连接；不存在的连接仍走宽限失败；list_connections 为全局动作不受 gating。
  - `runningIds` 中若在 `cancelledIds` 里 → 返回 `cancelled: [ids]` 一次后清除（GUI 据此 kill 进程）。
  - `complete(id, result)` / `cancel(id, reason)`；重复/已结束返回 false。
  - 测试在 `test/jobs.test.js`（已包含「只认领已连接连接」的测试）。

RPC 定义（server 注册，GUI 用 `Server.RpcAsync` 调用）：

```js
const def = Rpc.define({
  id: "remoteops",
  methods: {
    poll:   { input: { type: "object", properties: { clientId: {type:"string"}, running: {type:"array", items:{type:"string"}}, connected: {type:"array", items:{type:"string"}} }, required: ["clientId","running","connected"], additionalProperties: false },
              output: { type: "object", properties: { requests: { type:"array", items:{ type:"object", properties: { id:{type:"string"}, action:{type:"string"}, connectionId:{type:"string"}, payload:{type:"object", additionalProperties:true}, needsConfirm:{type:"boolean"}, meta:{type:"object", additionalProperties:true} }, required:["id","action","connectionId","payload","needsConfirm"], additionalProperties: true } }, cancelled: { type:"array", items:{type:"string"} } }, required:["requests","cancelled"], additionalProperties: false } },
    stream: { input: { type:"object", properties: { id:{type:"string"}, stream:{type:"string"}, chunk:{type:"string"} }, required:["id","stream","chunk"], additionalProperties:false },
              output: { type:"object", properties: { ok:{type:"boolean"} }, required:["ok"], additionalProperties:false } },
    finish: { input: { type:"object", properties: { id:{type:"string"}, result:{type:"object", additionalProperties:true} }, required:["id","result"], additionalProperties:false },
              output: { type:"object", properties: { ok:{type:"boolean"} }, required:["ok"], additionalProperties:false } },
  },
  events: { changed: { schema: { type: "object", properties: { reason: { type: "string" } }, required: ["reason"], additionalProperties: true } } },
});
const reg = await ctx.rpc.register(def, { poll, stream, finish });
// reg.events.emit("changed", { reason: "queued" })  （返回 Promise）
// cleanup 里 reg.dispose() 并 store.clear()
```

- 上面 schema 是草案，落地时若运行时校验报错按报错调整（JSON Schema 要求 `events` 必有；事件 schema 必须是 `type: "object"`）。
- `stream` 可选：GUI 面板本来就能本地拿子进程输出；server 端 `stream` 只是把最近一行喂给 `context.progress`（节流），不是必须。若不用可去掉以免 schema 负担，但保留也不复杂。
- 工具名/描述用中文写清楚：必须先 `remote_list_connections`，未连接会失败等。

### 3.3 GUI manifest（`gui/plugin.toml`，草案）

```toml
id = "remote-ops"
name = "Remote Ops"
version = "0.1.0"
contract = "1.22"
description = "SSH / MySQL / PostgreSQL / Redis / S3 远程操作：系统钥匙串凭据、写操作人工确认、右侧面板实时操作流"
license = "MIT"
app = "app.js"
entry = "init.js"
capabilities = ["process", "secrets", "server-rpc"]

[[stores]]
name = "connections"
scope = "global"

[[stores]]
name = "audit"
scope = "global"

[[stores]]
name = "settings"
scope = "global"
```

- `id` 前缀命令/契约；`Secrets` 命名空间会变成 `opencode.plugin.remote-ops`。
- GUI manifest 的 `id` 与 server `Plugin.define({ id })` 保持一致 `"remote-ops"`。
- `contract = "1.22"` 参考 canvas；schema 中可选 capabilities 枚举：`process, network, workspace-write, terminal, server-write, servers, secrets, embeds, windows, microphone, clipboard-read, power, server-rpc, shaders`。
- 需 `secrets`、`server-rpc`；不声明 `process`（SSH 走 server 端 `ssh2` RPC，不再 spawn 本机命令）与 `network`（不下载任何安装包）。`Contracts` 未标 @capability（待确认）。
- 可选 `#:schema` 注释行指向 schema（本地路径不固定，可不写或写 `../node_modules/@opencode/plugin/...`——本项目零依赖，可不写）。

### 3.4 GUI 半边架构（**重要新发现，改变了原方案**）

Desktop 插件有**两个半边**（见 `gui-experimental/opencode.d.ts` 第 14176+ / 14489+ 行）：

| | app 半边 (`app.js`, `plugin.defineApp`) | window 半边 (`init.js`, `plugin.defineWindow`) |
|---|---|---|
| 运行次数 | 每进程一次，早于 window 半边 | 每个窗口一次 |
| 专属服务 | **`Askpass`**、`App`、`System`、`Contracts` 等 | `Layout`、`Dialog`、`Popover`、`Toast`… |
| 都有 | `Process`、`Store`、`Secrets`、`Server`、`Console`、`Http` 等 | 同左（无 `Askpass`） |

**SSH 密码 / 私钥口令认证必须用 `Askpass`，而它只有 app 半边能用**。`Askpass.Listen()` 返回 loopback listener，把 `SSH_ASKPASS` 提示变成 `Prompted` 信号：

```js
// app 半边（参考内置 SSH 插件 module-0.js）
const Askpass = ctx.GetService("Askpass");
const listener = Askpass.Listen();
// listener.Env → 传给 Process.Spawn({ program: "ssh.exe"|"ssh", args, env: listener.Env, stderrFile: true })
listener.Prompted.Connect((prompt) => {
  // prompt: { Id, Prompt, Secret: boolean, Respond(answer?: string|null) }
  prompt.Respond(prompt.Secret ? passwordOrPassphrase : null);
});
listener.Cleared.Connect((id) => { /* 提示结束 */ });
// 进程结束后 listener.Close()
```

内置 SSH 插件（`ref-ssh/module-0.js`）的做法：
- `spawnOpts.env = conn.listener.Env`（只传 listener.Env，说明 Process 会把 env 合并进基础环境）；`stderrFile: true`（Windows OpenSSH 写 stderr 后不退出，必须）。`Output.Connect((stream, text) => ...)` 仍能拿到 stderr 文本。
- 每次 `ssh` 执行前重置 prompt 状态，`process.WaitAsync()` 拿 `ProcessExit { code, error, timedOut, killed }`。
- 连接/隧道用 `Process.Spawn` + `keepStdin: true`；杀掉用 `Kill()`；`Exited.Connect` 监听隧道断开。
- 断开时 `listener.Close()`、`p.Kill()`、`tunnel.Kill()`。

**推荐架构：app 半边当引擎，window 半边只做 UI**（原因：Askpass 只在 app 半边；连接/隧道/轮询在面板关闭或窗口重载后仍存活；凭据读写集中在 app 半边，window 永远不读回明文秘钥）。

- **app 半边（`gui/app.js`）负责**：
  - Store：`connections`（非敏感元数据）、`audit`（最近 500 条）、`settings`（`{ saveOutputSummary: boolean }`）。
  - Secrets：按需保存/读取/删除；启动时检查 `Secrets.Available()`，不可用则状态里给出错误，保存带凭据的连接时拒绝并提示。
  - 连接状态机：`disconnected / connecting / connected / error`；SSH 探测（`ssh ... echo` 或 `true`）；DB 探测（`SELECT 1`）；SSH 隧道（`ssh -N -L 127.0.0.1:<localPort>:<dbHost>:<dbPort>`，`keepStdin: true`、`ExitOnForwardFailure=yes`、`ServerAliveInterval=15`）；断开时杀隧道/子进程、关闭 Askpass listener。
  - RPC 轮询循环（`task.spawn` + `task.wait`）：`Server.RpcAsync("remoteops", "poll", { clientId, connected, running }, options?)` → 处理 `requests` / `cancelled`；`Server.OnEvent("rpc.remoteops.", ...)` 可触发立即 poll（可选，先纯轮询 300ms 跑通）。**RPC 返回体待实测**：`Server.RpcAsync` 返回 `ServerResponse { ok, status, json, text, error }`，`json` 可能是 `{ output: ... }` 也可能已解包；写防御性 `unwrapRpc(res)`（见 §4.5）。**location/directory 传参待实测**（见 §6 风险）。
  - 写确认队列：收到 `needsConfirm` 的 job 且连接非只读 → 把待确认项放进 contract 状态快照（`pendingConfirms`），window 弹 `Dialog.ConfirmAsync` 后调用 contract `request("confirm", { jobId, allow })`；拒绝 → `finish` 返回 `{ denied: true, error: "用户拒绝执行" }` 并记审计；只读连接 → 直接 `finish` 报错，不弹确认；等待确认也算 running，收到 cancel 则撤销确认并结束。
  - 执行 job：SSH 用 `Process.Spawn` 跑 `ssh` 并把 stdout/stderr 流式累积；DB 通过本地 RPC `dbRun` 交给 server 端内置 `Bun.SQL` 执行（取消走 `dbCancel`）；Redis 通过本地 RPC `redisRun` 交给 `Bun.RedisClient` 执行（取消走 `redisCancel`）；结束拼装结果并 `Server.RpcAsync("remoteops", "finish", { id, result })`；写审计（脱敏、`outputSummary` 仅在设置开启时保存且截断）；更新 contract 快照。
  - 对 window 的契约接口（`Contracts.Provide("remote-ops", api)` + 每次状态变化重新 `Provide` 新快照）：
    - 状态快照对象（`live.Get()`，`live.Changed` 触发刷新）：`{ revision, connections: [...sanitized + runtime status], operations: [...最近运行/历史显示], pendingConfirms: [...], settings, secretsAvailable, error/notice }`
    - `api.request(kind, payload)`：`saveConnection`（含表单明文字段，app 半边负责落 Secrets，编辑时密码/私钥留空表示保持原值）、`deleteConnection`、`connect`、`disconnect`、`confirm`、`clearDisplay`、`updateSettings`、`watchDirectory`（window 汇报当前 `props.directory` 供 RPC 定位）、`clearAudit`、`saveAuditSummary` 等。
  - `App.BeforeQuit` / `ctx.Disposing`：杀掉所有子进程与隧道、关闭 listener、撤销 contract。
  - 参考内置 SSH 插件 app 半边完整模式：`C:\Users\duanq\AppData\Local\Temp\opencode\ref-ssh\module-0.js`。
- **window 半边（`gui/init.js`）负责**：
  - `ctx.AddPanel({ id: "remote-ops", title: "远程操作", description, icon, order, width, render(view, props), onFocus })`；用 `Contracts.Use("remote-ops")`（`live.State()/Get()/Changed/Generation()`）。
  - `ui.*` 构建面板：连接卡片区 + 新建按钮 + 操作流（`view.Memo(version, () => ...)`，version 包含 `live.Generation()`、编辑器版本、本地 UI 状态如过滤/选中行）；`ui.each` 可做列表。
  - 自定义连接表单：`ctx.AddDialog({ id: "connection", title, render, onDismiss })` + `Dialog.Open("connection", data)`；编辑器用 `ctx.CreateEditor("")` 在 setup 时创建（参考 module-6：target/name/response editor），`ui.select`/`ui.switch`/`ui.field`（`secure: true`）。保存时 `api.request("saveConnection", payload)` 后关弹窗。
  - 写确认：`live.Changed` 或轮询里发现新的 `pendingConfirms` 条目 → `task.defer` 调 `Dialog.ConfirmAsync({ title, body, confirmLabel: "执行", destructive: true })` → `api.request("confirm", { jobId, allow })`；避免 render 中直接弹窗。
  - `ctx.AddCommand({ id: "open", title: "Remote Ops: 切换面板", slash: { name: "remote-ops" }, requiresSession: true, run: () => Layout.TogglePanel("remote-ops") })`。
  - `ctx.Disposing.Connect(...)` 清理本地定时器。
  - 参考内置 SSH 插件 window 半边：`ref-ssh/module-6.js`；对话框/UI：`ref-ssh/module-5.js`、`module-8.js`；canvas 面板：`C:\Users\duanq\.config\opencode\plugins\canvas\init.js`。
- **备选（若 contract 方案卡住）**：app 半边只做一个 `Askpass` 代理 contract（`open()` 返回 listener id + env；`close(id)`），其余连接/轮询/执行仍放 window 半边（原来的方案）。缺点：面板关闭/窗口重载会丢连接状态，且 window 要自己读 Secrets。**优先做推荐架构**。

### 3.5 数据模型（Store / Secrets）

`Store.Value("connections", [])`（global，数组）：
```js
{
  id: "c-<random>",
  name: "prod-web",              // 显示名；默认可用 host/dbHost 自动生成
  kind: "ssh" | "mysql" | "postgres" | "redis" | "s3",
  readOnly: false,
  // SSH 连接：
  host: "10.0.0.5", port: 22, username: "deploy",
  auth: "key" | "password",      // key: 私钥存 Secrets；password: SSH 登录密码存 Secrets
  sshKeyChunks: 2,               // 私钥分片数（0/未定义=无）
  // DB / Redis 连接：
  dbHost: "127.0.0.1", dbPort: 3306, dbName: "app", dbUser: "app",
  sshTunnel: "" | "<ssh connection id>",   // 空 = 直连；S3 不使用
  // S3 连接（无端口/SSH 隧道；目标显示 bucket @ endpoint 或 bucket @ region）：
  s3Endpoint: "" | "https://s3.example.com/path", // 保存时去末尾斜杠
  s3Region: "us-east-1",
  s3Bucket: "my-bucket",
  s3AccessKeyId: "AKIA...",
  s3VirtualHostedStyle: false,
}
```

`Secrets` key（命名空间 `opencode.plugin.remote-ops` 由宿主加前缀，插件里只传 `key`）：
- `conn.<id>.sshKey`、`conn.<id>.sshKey.1` …（分片内容；用 `chunkSecret`，2000 字符/片）
- `conn.<id>.sshPassphrase`（私钥口令）
- `conn.<id>.sshPassword`（SSH 密码）
- `conn.<id>.dbPassword`（DB/Redis 密码）
- `conn.<id>.s3SecretAccessKey`（S3 Secret Access Key，必填）
- `conn.<id>.s3SessionToken`（S3 Session Token，可选；仅非空时保存）

`Store.Value("settings", { saveOutputSummary: false, saveOutputSummaryMaxChars: 2000 })`（可只留 `saveOutputSummary`）。
`Store.Value("audit", [])`：条目示意：
```js
{ id, ts, connectionId, connectionName, kind, tool: "ssh_exec"|"ssh_upload"|"ssh_download"|"db_query"|"db_schema"|"db_export"|"db_import"|"redis_command"|"s3_list"|"s3_stat"|"s3_read"|"s3_write"|"s3_delete"|"s3_presign",
  summary: "rm -rf /tmp/x", readOnly: false,
  status: "ok"|"error"|"denied"|"cancelled"|"timeout", exitCode, durationMs,
  outputSummary?: "..." } // 仅设置开启时，≤2000 字符且脱敏（S3 摘要为 s3 list <prefix> / s3 stat|read|write|delete|presign <key>，签名参数脱敏）
```
纯函数 `pushAudit(list, entry, limit=500)`、`redactSecrets(text)` 放 GUI 侧（CJS）并写测试。

### 3.6 执行细节（落地清单）

**SSH 参数（构造器函数写成纯函数并测试）**
- 基础：`-o StrictHostKeyChecking=accept-new`、`-o UserKnownHostsFile=<绝对路径>`（建议 `App.PluginDataDir() + "/known_hosts"`，启动时 `WriteDataFileAsync` 建空文件；首次 TOFU，指纹变化由 OpenSSH 拒绝）、`-o ConnectTimeout=10`、`-p <port>`、`-l <user>`、`--`（若不支持则改为 `-l user host` 并校验 host/user 不能以 `-` 开头、不能含空白/控制字符）。
- 私钥：`-o IdentitiesOnly=yes -o BatchMode=yes -i <tempKeyPath>`（无口令时）；有口令时不加 `BatchMode=yes`，用 Askpass 回答 passphrase。私钥临时文件：`App.WriteDataFileAsync("remoteops-key-<rand>", keyText, { temp: true })` → 路径 `App.TempDir() + "/" + rel`，用后 `DeleteDataFileAsync(rel, { temp: true })`；POSIX 上先 `Process.RunAsync({ program: "chmod", args: ["600", path] })`（ssh 会拒绝权限过宽的私钥）；Windows 依赖用户 Temp 目录 ACL（需实测 Win32-OpenSSH 是否接受）。
- 密码：`-o PubkeyAuthentication=no -o PreferredAuthentications=password,keyboard-interactive`，Askpass listener 回答所有 `Secret` 提示；非 Secret 提示（host key yes/no）回 `null`（配合 `accept-new` 不应出现）。
- 执行：`ssh ... <target> <command>`（args 数组直传，不经 shell；远端 shell 自然会解析命令本身，这是预期）。
- 隧道：`ssh -N -L 127.0.0.1:<localPort>:<dbHost>:<dbPort> -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 ... <target>`，`keepStdin: true`；本地端口用 `System.FreePort()`；启动后等待 ~500ms 并通过 `SELECT 1`（Redis 用 `PING`）探测（带重试，最长 ~8s）确认；失败则 kill 并报错。`Exited` 时把连接标记为 error/断开。
- 程序名：`App.Platform === "windows"` → `ssh.exe`，否则 `ssh`（仅 SSH 使用系统 OpenSSH）。

**MySQL / PostgreSQL（内置驱动，唯一执行路径）**
- GUI 通过 `driverStatus` 确认 `Bun.SQL` 与对应数据库可用且 `Servers.Endpoint().sameMachine === true`；不可用直接报「内置驱动不可用」，不回退系统客户端。
- 连接探测/查询经本地 RPC `dbRun` 交给 server 端 `src/lib/db-driver.js`；取消经 `dbCancel`；密码只经 RPC 临时传递并脱敏。
- 不再调用 `mysql.exe` / `psql`，不探测/托管/下载客户端，不在 Store 保存 `driver` 字段。

**Redis（内置 `Bun.RedisClient`，唯一执行路径）**
- GUI 通过 `driverStatus.redis` + `sameMachine` 检查；不可用报「内置 Redis 驱动不可用」。连接探测/命令经本地 RPC `redisRun` 交给 `src/lib/redis-driver.js`，取消经 `redisCancel`；密码可选且只经 RPC 临时传递。
- 每个探测/命令新建客户端并显式 `connect()`，设置 `connectionTimeout = timeoutSec * 1000`、`autoReconnect:false`、`enableOfflineQueue:false`、`enableAutoPipelining:false`；成功/错误/超时/取消后关闭。
- `redis_command(connectionId, args, timeoutSec?)`：`args` 为命令+参数数组；`classifyRedisCommand` 只读白名单免确认，其余需确认，只读连接拒绝；订阅/阻塞/事务命令与 `XREAD BLOCK` 拒绝。
- 结果归一化为 JSON 安全文本（nil→`(nil)`，BigInt/二进制/Map/Set 转换；可解码 UTF-8 字节转文本，否则 `0x` hex，`__proto__` 键安全保留）；单键 `GET` 使用 Bun `getBuffer` 保留二进制，Bun 1.4.x 通用 `send()` 对其它二进制 bulk string 可能产生替换字符（文档已说明）；驱动限制 256K 字符、工具输出 64KB；错误脱敏覆盖原始/编码密码及完整 URL userinfo。
- 连接参数：`dbHost/dbPort`（默认 6379）、可选 `dbUser`、可选 `dbPassword`、`dbName` 保存数据库编号（默认 `"0"`）、`sshTunnel`；Bun 原生客户端要求 Redis 7.2+，不支持 Sentinel/Cluster/TLS 开关/发布订阅监听。
- 验证：本机 Bun 1.4.5 + RESP mock 验证 URL/认证/`HELLO 3 AUTH`/`SELECT`/`PING`/`GET`/nil/超时关闭；运行中的 `opencode-cli.exe`（Bun 1.4.4）`driverStatus` 返回 `redis:true`，并通过 RPC `redisRun` 对 mock 返回 `PING → "PONG"`、`GET → "alice"`；真实 Desktop 界面确认类型下拉含 `Redis`。

**S3（内置 `Bun.S3Client`，唯一执行路径）**
- GUI 通过 `driverStatus.s3` + `sameMachine` 检查；不可用报「内置 S3 驱动不可用：当前 OpenCode server 不支持 Bun.S3Client 或不是本机 server。」。连接探测经 `s3Run` 执行 `list`（`maxKeys: 1`、`timeoutSec: 5`），不使用 SSH 隧道；断开/删除/卸载取消挂起探测和活跃请求（`s3Cancel`）。
- 连接参数：`s3Endpoint`（可选；非空必须合法 `http(s)` URL、含主机、无 userinfo/query/hash，保存去末尾斜杠，路径允许如 Supabase `/storage/v1/s3`）、`s3Region`（默认 `us-east-1`，≤64）、`s3Bucket`（非空无空白/控制字符）、`s3AccessKeyId`（非空 ≤256 无空白/控制字符）、`s3VirtualHostedStyle`（布尔默认 false）；Secret/Session Token 仅存 Secrets（`conn.<id>.s3SecretAccessKey` 必填、`conn.<id>.s3SessionToken` 可选），编辑留空保持原值，读取缺 Secret 报错并提示重编。
- 驱动 `src/lib/s3-driver.js`：每次操作新建客户端并显式传 `accessKeyId`/`secretAccessKey`/`bucket`/`region`/`virtualHostedStyle` 及**始终解析后的显式 `endpoint`**（空 Endpoint：路径风格 `https://s3.<region>.amazonaws.com`、VHS `https://<bucket>.s3.<region>.amazonaws.com`；自定义 Endpoint + VHS：主机名未以 `<bucket>.` 开头时补前缀，保留原协议/端口/路径），未配置 `sessionToken` 时选项携带 `sessionToken: false` 哨兵（真正传入 Bun 前按运行时能力转换/隔离），非空时传字符串；不把 `S3_*`/`AWS_*` 环境变量作为配置。Bun 1.4.5 无法用选项关闭环境 sessionToken 回退（`false` 抛 `TypeError`，`null`/`""` 仍回退）：驱动先用显式 Endpoint 做一次本地 `presign` 探测，若环境令牌会进入签名，则把操作交给清理全部 `S3_*`/`AWS_*` 环境变量、并以 `--no-env-file` 禁用 cwd `.env` 自动加载的隔离子进程（经 stdin 传显式参数并一次性按 UTF-8 解码，避免大内容跨块 U+FFFD；编译后的 opencode-cli 用 `BUN_BE_BUN=1` 作为 Bun 运行时执行），若 Bun 支持 `sessionToken: false` 哨兵则直接使用；若未来 Bun 的 `presign` 返回 Promise 则同步探测无法完成，驱动 fail-closed 报错。`Bun.S3Client` 无 `close()`。活跃表按 `requestId` 跟踪，重复 requestId 拒绝；超时/取消立即返回 `cancelled`/`timedOut` 并忽略迟到结果（底层 HTTP 可能仍在服务端完成）。
- 六操作结果：`list` → `{ objects:[{key,size,lastModified,etag}], isTruncated, nextStartAfter? }`；`stat` → `{ key,size,etag,type,lastModified }`；`read` → `{ key,offset,bytesRead,binary,text?/hex?,truncated }`；`write` → `{ key,bytesWritten,contentType? }`；`delete` → `{ key,deleted:true }`；`presign` → `{ key,method,url,expiresIn }`。`formatS3Result` 输出紧凑文本（`list` 首行 `objects: N`），整体约 64KB。
- 读取边界：`file.slice(offset, offset+maxBytes+1).bytes()`（Range 多读 1 字节判截断）；有效 UTF-8 返回文本，截断边界未完整 UTF-8 尾部裁掉并按完整字符计 `bytesRead`；非 UTF-8 返回 `binary:true` 与最多 256 字节 `0x` 十六进制预览（超 256 字节末尾 `…` 并 `truncated:true`）；空对象/offset 到达或超过 EOF 时真实 Bun 会因 416 抛 S3Error，驱动用 `stat` 确认大小后返回 `bytesRead:0` 空文本（其他错误原样上报）。
- 工具/RPC：`s3Run` 入参使用 `action`（不是 `op`）与扁平参数：`requestId`、`action`、`endpoint`、`region`、`bucket`、`accessKeyId`、`secretAccessKey`、`sessionToken`、`virtualHostedStyle`、`timeoutSec`、`key`/`prefix`/`maxKeys`/`startAfter`/`offset`/`maxBytes`/`content`/`contentType`/`method`/`expiresIn`；schema `additionalProperties:false` 并严格校验上限（key/prefix/startAfter ≤1024 无控制字符、content ≤256K 字符、contentType ≤200、maxKeys 1..200、maxBytes 1..65536、offset ≥0、expiresIn 60..604800、method GET/HEAD、timeoutSec 1..3600）。输出 `{ resultText,error,cancelled,timedOut,truncated? }`；`s3Cancel` 输入 `{ requestId }` 输出 `{ ok }`。
- 权限：`s3_write`/`s3_delete` 需人工确认，只读连接直接拒绝；`s3_list`/`s3_stat`/`s3_read`/`s3_presign`（仅 GET/HEAD）固定只读免确认。跨类型（`s3_*` 仅 s3 连接）在确认/只读前拒绝。
- 脱敏：错误移除原始/URL 编码 `secretAccessKey`、`sessionToken`、Endpoint userinfo、`X-Amz-*` 凭据/签名查询参数；`redactSecrets` 覆盖 AWS/S3 凭据字段与预签名 URL 查询签名（`X-Amz-Credential`/`X-Amz-Signature`/`X-Amz-Security-Token`），操作摘要/审计脱敏，预签名 URL 工具结果原样返回（审计 `outputSummary` 仍脱敏）。
- Bun 行为基线（本机 Bun 1.4.5 实测）：省略 `endpoint` 会回退 `S3_ENDPOINT`/`AWS_ENDPOINT`；省略或传空/`null` `sessionToken` 会回退 `S3_SESSION_TOKEN`/`AWS_SESSION_TOKEN`，传 `false` 抛 `TypeError: The "sessionToken" argument must be of type string`（此前调查脚本把异常字符串误判为无 token），不存在可用的关闭哨兵；显式 `endpoint` 可绕过环境 endpoint。自定义 Endpoint + `virtualHostedStyle:true` 时 Bun 不会把 bucket 拼进主机名/路径（按 Endpoint 原样请求），因此驱动在传给客户端前把 `<bucket>.` 补到自定义 Endpoint 主机名（已以 `<bucket>.` 开头则不变）：实测自定义 `http://localhost:<port>/base` + bucket `bucket` 的 list 请求 host `bucket.localhost:<port>`、path `/base/`，presign 为 `http://bucket.localhost:<port>/base/<key>`；路径风格非 VHS 仍为 `<endpoint>/<bucket>/<key>`；AWS 默认 VHS 为 `<bucket>.s3.<region>.amazonaws.com`、非 VHS 为 `s3.<region>.amazonaws.com`。
- 验证：Bun 1.4.5 + 本地 mock S3 HTTP 26 项全过；运行中的 `opencode-cli.exe`（Bun 1.4.4）`driverStatus.s3:true` 且 RPC `s3Run`/`s3Cancel` 13 项全过（list/stat/read 文本+二进制+空对象/write/presign/delete/超时/取消/错误不含密钥）；真实 Desktop UIA 确认类型下拉含 `S3`、S3 表单字段齐全且无端口/SSH 隧道/驱动控件。本机无真实 S3 服务，未做真实 AWS/MinIO/R2 端到端。

**SQL 文件导出/导入（`db_export` / `db_import`，2026-12-29）**
- 驱动 `src/lib/db-driver.js`：`runExport`（MySQL：RR 只读事务、`SHOW CREATE TABLE`、列表达式规避二进制/精度损失、主键 keyset 或无主键 OFFSET 分页、视图/例程/触发器/事件 + `DELIMITER`、去 `DEFINER`；PostgreSQL：`BEGIN/COMMIT`、enum/序列/函数/表/约束索引/视图/触发器/注释/`setval`/`OWNED BY`/identity `OVERRIDING SYSTEM VALUE`（`includeSchema` 时非 enum 自定义类型列报错「不支持的用户定义类型」，`tables` 指定分区表报错「不支持导出分区表」，整库导出静默排除分区表；函数/视图/触发器仅整库结构导出）；临时文件 `<final>.tmp-<随机>` 写完 rename，目标已存在拒绝，累计超 1 GiB 中止并清理；取消/超时关闭连接）与 `runImport`（逐条 `client.unsafe(text)`、遇错即停关闭连接回滚未提交事务、`failedStatement`/`failedLine`/`executed`/`affectedRows` 统计、取消/超时关闭连接；共享 active 表，`dbCancel` 同时取消 query/export/import；错误经 `redactError` 脱敏并截断，插件不追加 SQL 语句文本，数据库自身返回的错误信息原样脱敏/截断后透出）。
- 纯逻辑 `src/lib/sql-file.js`：流式切分器（MySQL 引号/反引号/`--`/`#`/块注释/`/*!...*/`/`DELIMITER`；PG 单引号/`E'...'`/美元引用/双引号/嵌套块注释/拒绝 psql 元命令与 `COPY ... FROM stdin`）、分类统计、`scanSqlFile` 预检（常规文件/≤1 GiB/严格 UTF-8 去 BOM 无 NUL/单语句 ≤64M 字符/非空/错误码与行号，错误文本不含 SQL）。
- 纯逻辑 `src/lib/sql-dump.js`：标识符引用、MySQL 字符串转义与各类型 select 表达式（空间/未知类型抛错「不支持导出的列类型」）、PG `quote_literal`/INSERT、批次上限（200 行 / 512 KiB）、header/footer（不包含默认文件名导出）。
- server：`db_export` 校验（`tables` ≤200 项、每项 trim 后 1..128 字符无控制字符、`includeSchema`/`includeData` 不可同时 false、`timeoutSec` 1..3600 默认 600）→ job `needsConfirm: true`、`meta.readOnly: true`；`db_import` → job `needsConfirm: true`、`meta.forceManual: true`；结果仅路径/字节数/统计（`formatSqlFileOutcome`）。RPC `dbImportScan`（`{ requestId, kind, path }`，无凭据、不访问 DB、捕获全部异常为 `INTERNAL`）、`dbExportRun`、`dbImportRun`（分别经 `validateSqlExportRunInput` / `validateSqlImportRunInput` 校验，二者基于 `validateDbConnectionInput` 校验连接/口令/超时并校验绝对 `localPath` 等；输出归一化，异常脱敏）。
- GUI `gui/app.js`：`db_export` 相对路径基于 `job.dir`，省略/空串生成默认文件名（由 `gui/lib/commands.js` 的 `defaultSqlExportFileName` 生成，UTC）；绝对路径无需工作区，相对路径或省略/空串路径缺少工作区时报 `localPathWorkspaceRequired`；`db_import` 相对路径需要工作区（绝对路径无需），相对路径缺少工作区时报 `localPathWorkspaceRequired`；仅 mysql/postgres（否则 `kindMismatchDb`）；`db_import` `forceManual`：只读连接预检前拒绝、`dbImportScan` 预检（`phase="preflight"`，取消直接结束并忽略迟到结果）、摘要/确认文案 `summary.dbImport` + `summary.dbImportDetail`（不含 SQL）、预检失败直接报错不弹确认、预检完成后走统一审批流程：检查会话规则，`ai` 策略降级为人工（不走审批模型）；宿主请求传 `save` 以显示宿主「始终允许」按钮、始终允许与其他操作一致；回退弹窗按 `allowAlways` 显示「始终允许」；执行走 `dbExportRun`/`dbImportRun` 经 `operationStart`/`operationPoll`，取消映射 `dbCancel`；快照/操作流/审计仅摘要与统计。`gui/init.js` 回退确认弹窗 `forceManual` 使用 `confirm.importTitle`/`importBody`（危险样式、无「始终允许」与提示）；`gui/lib/commands.js` 新增 `defaultSqlExportFileName`；8 份 `gui/locales/*.json` 新增 13 个键。
- 验证：`test/sql-file.test.js`、`test/sql-dump.test.js`、`test/db-export.test.js`、`test/db-import.test.js` 及 `server`/`gui-app`/`gui-init`/`gui-locales` 扩展；`npm test` 436/436 通过。未做真实 MySQL/PG 的导出/导入端到端（仅 fake client/临时文件/宿主模拟测试）。

**DB 结果**：server 端 `Bun.SQL` 结果归一化为 `{ columns, rows, affectedRows, truncated? }` 回传 GUI；server `formatDbResult` 输出文本并截断（`maxChars=65536`、`maxRows=200`）。
**退出/失败**：SSH 的 `ProcessExit { code?, error?, timedOut, killed }`；`exit.error` 表示 `ssh` 缺失/启动失败 → 明确提示未找到 ssh 客户端。`timedOut` → `timedOut: true`；取消用 `Handle.Kill()`、`dbCancel`、`redisCancel` 或 `s3Cancel`。
**清理**：无论成功失败都删除临时私钥文件、关闭 Askpass listener。

### 3.7 读写分类（已实现，`src/lib/classify.js`）

- 只读 SSH 白名单 + 特例：`ls/cat/head/grep/rg/wc/stat/file/du/df/pwd/whoami/id/uname/hostname/uptime/date/free/ps/ss/netstat/ifconfig/lsof/lsblk/env/printenv/echo/which/whereis`；`tail`（拒绝 `-f/-F/--follow`）；`find`（拒绝 `-delete/-exec/-execdir/-ok/-okdir/-fprint* /-fls`）；`systemctl` 只读子命令；`journalctl`（拒绝 vacuum/rotate/flush 等）；`docker`（ps/images/logs/inspect/version/info/stats --no-stream 及分组只读子命令）；`kubectl` 只读子命令；`git`（status/log/diff/show/rev-parse/describe/blame/shortlog/ls-files/ls-tree/cat-file/grep；`branch`/`remote`/`tag`/`config` 特判）；`crontab -l`；`ip` 只读查询；`service X status`。
- 含 shell 元字符 `; & < > \n \r \` $( ||` → 非只读；管道 `|` 要求每一段都只读（注意：`|` 被排除在 SHELL_META 外，逐段判断；`|&` 会因 `&` 触发非只读）。
- SQL：按顶层分号切分（处理单/双/反引号、`--`、`#`、`/* */`、PostgreSQL `$tag$...$tag$`）；每条必须首关键字是 `select/show/describe/desc/explain/with`（另有 `table/values` 在集合里，待确认是否要收紧）；`EXPLAIN ANALYZE`、`INTO`、`FOR UPDATE/SHARE`、`LOCK IN SHARE MODE`、`nextval/setval(`、`WITH` 中出现写关键字 → 非只读；`SELECT 'insert into x'`、注释里的写关键字不算。
- Redis：`classifyRedisCommand(args)` 白名单（GET/HGETALL/SCAN/INFO/PING 等）只读，其余写/敏感；订阅/阻塞/事务命令及 `XREAD BLOCK` 直接拒绝。
- S3：按动作固定分类——`s3_list`/`s3_stat`/`s3_read`/`s3_presign`（仅 GET/HEAD）只读，`s3_write`/`s3_delete` 写且需确认；只读连接直接拒绝写/删除。
- 这些只用于决定 `needsConfirm`（server 端）；只读连接由 GUI 根据连接的 `readOnly` 拦截所有非只读作业。

---

## 4. 关键 API 事实（已查证，省得重新摸索）

### 4.1 本地 API 资料
- GUI 类型：`C:\Users\duanq\AppData\Local\Temp\opencode\plugin-api-2.6.7\package\gui-experimental\opencode.d.ts`（2.6.7，约 14500 行）
- GUI manifest schema：`...\package\gui-experimental\plugin.schema.json`
- server 插件文档：`C:\Users\duanq\.local\share\opencode\tool-output\tool_29ddcfbe3001ywszRkfOtQN73y`（Tools 从第 1008 行起、Transforms 第 90 行起）
- server 类型：`...\plugin-api-2.6.7\package\dist\promise\{plugin,tool,rpc,registration}.d.ts`
- RPC schema 类型：`C:\Users\duanq\AppData\Local\Temp\opencode\schema-inspect\package\dist\rpc.d.ts`
- client 包（RPC HTTP 细节）：`C:\Users\duanq\AppData\Local\Temp\opencode\client-inspect\package\dist\...`
- 内置 SSH 插件源码参考（从 `opencode-desktop.dll` 抽出的可读 JS）：
  - `C:\Users\duanq\AppData\Local\Temp\opencode\ref-ssh\module-0.js`（app 半边：Askpass、Process.Spawn、隧道、contract）
  - `...\module-5.js`（连接/认证对话框）
  - `...\module-6.js`（window 半边：Contracts.Use、对话框、命令）
  - `...\module-8.js`（Server 行 UI 写法）
  - 提取脚本：`...\scan-dll*.cjs`、`...\split-modules.cjs`
- 现有可工作的 GUI 插件参考：`C:\Users\duanq\.config\opencode\plugins\canvas\{plugin.toml,init.js,lib.js}`、`cache-hit\init.js`
- CLI：`C:\Users\duanq\AppData\Local\Programs\ai.opencode.desktop\opencode-cli.exe`；日志：`C:\Users\duanq\.local\share\opencode\log\opencode.log`

### 4.2 混合插件包（server + GUI）的布局
- `package.json`：`"exports": { ".": "./src/index.js", "./gui-experimental": "./gui/plugin.toml" }`（`@opencode/plugin` README：Export `./gui-experimental` pointing directly at `plugin.toml` on OpenCode Desktop）。
- 旧 `opencode-git-sidebar` 就放在 `~/.config/opencode/plugins/<dir>/`，日志显示 server 加载了 `<dir>/src/index.ts`。本地 GUI 插件（canvas/cache-hit）是 `~/.config/opencode/plugins/<dir>/{plugin.toml,init.js}`。
- 我们计划把项目目录**复制**（或目录联接）到 `C:\Users\duanq\.config\opencode\plugins\opencode-remote-ops` 安装，再用日志/CLI 验证 `gui-experimental` 是否被 GUI 识别（**待实测**；如需也可试 `opencode-cli.exe plugin add <path>`，其帮助写的是 npm/Git spec）。

### 4.3 GUI 服务速查（d.ts 行号）
- `WindowContext`（13896+）：`CreateSignal()`（`ScriptSignal`：`Fire(...args)`, `Version()`, `Connect(cb)`）、`CreateEditor(initial)`（`Text()/SetText()/Version()/Changed/Submitted/...`）、`BindHotState`、`GetService(name)`、`AddPanel/AddDialog/AddCommand/AddSlot/AddMenuItem/AddServerSource`、`Disposing`、`FocusChanged`。
- `AppContext`（14176+）：`GetService("Askpass"|"App"|"System"|"Process"|"Store"|"Secrets"|"Server"|"Contracts"|"Console"|"Http"|"Notifications"|"Workspace"|...)`、`AddServerSource`、`AddMcpTool`、`AddMenubarItem`、`Disposing`。
- `ContractsService`（12410）：`Provide(id, value)` → `Contribution { Withdraw() }`；`Use(id)` → `Live<T> { State(): "pending"|"active"|"inactive"|"failed"; Get(): T|null; Generation(): number; Changed: Signal<[LiveState]> }`。内置 SSH 插件：app 半边每次状态变化 `Contracts.Provide("ssh", { ..., request(kind, payload) })`，window 半边 `const live = Contracts.Use("ssh")`，在 `live.Changed` 里刷新、`view.Memo` 的 version 里放 `live.Generation()`。
- `SecretsService`（13716）：`Available()`、`GetAsync(key)`、`SetAsync(key, value)`、`DeleteAsync(key)`。
- `ProcessService`（12389）：`Spawn(spec)` → `ProcessHandle { Id, Running(), Write(text, close?), Kill(), WaitAsync(), Output: Signal<[stream, text]>, Exited: Signal<[ProcessExit]> }`；`RunAsync(spec)` → `{ ok, code?, stdout, stderr, error?, timedOut }`。
  - `ProcessSpec`：`{ program, args?, env?, cwd?, stdin?, keepStdin?, timeout?（秒，内置 ssh 用 10 / 2 这样的数字）, encoding?, stderrFile?, detached? }`。
  - `ProcessExit`：`{ code?, error?, timedOut, killed }`。
- `StoreService`（12397）：`Value(name, default)` / `SessionValue` / `Memory` → `StoreValue { Get(), Set(value), Version(), Changed }`。Store 是明文 JSON/SQLite，不放秘钥。
- `ServerService`（12314）：`RpcAsync<T>(rpcId, method, input?, options?: { server?, directory?, headers?, timeout? })` → `Promise<ServerResponse<T>>`；`OnEvent(prefix, options?)` → `Signal<[ServerEvent { type, data, ... }]>`（事件类型 `rpc.<rpcId>.<event>`，如 `rpc.remoteops.changed`）；`IsLive()`；还有 `RequestAsync` / `Resource`。
- `DialogService`（12479）：`Open(id, data?)`、`Close()`、`IsOpen(id)`、`ConfirmAsync({ title, body?, confirmLabel?, cancelLabel?, destructive? })` → `Promise<boolean>`、`AlertAsync`、`PromptAsync`、`SelectAsync`（`Dialog.Open` 用在 `ctx.AddDialog({ id, title, render, onDismiss })` 自定义弹窗）。
- `ToastService`（12455）：`Info/Success/Error(title, description?)`。仅 window 半边有。
- `LayoutService`（12554）：`OpenPanel/TogglePanel/ClosePanel(panelId, options?)`、`PanelState(panelId, sessionId?)`、`SideWidth/ResizeSide` 等。
- `AppService`（12671+）：`Platform`（`"windows"` 等）、`Version`、`TempDir()`、`PluginDataDir()`、`WriteDataFileAsync(relPath, content, { temp?, createDirs? })` → `{ ok, error? }`、`ReadDataFileAsync`、`ReadDataBytesAsync`、`ListDataDirAsync`、`DeleteDataFileAsync`、`BeforeQuit: Signal<[]>`。
- `SystemService`：`Now()`、`FreePort()`、`RandomId()`、`CopyText`、`OpenExternal`、`Reveal`；无文件/网络 API。
- `AskpassService`（13290）：`Listen()` → `AskpassListener { Env: Record<string,string>, Prompted: Signal<[AskpassPrompt]>, Cleared: Signal<[string]>, Close() }`；`AskpassPrompt { Id, Prompt, Secret, Respond(answer?) }`（`Secret=false` 表示 yes/no，如 host key 确认）。
- UI 节点（`require("@opencode/ui")`）：`ui.frame/row/col/box`（props：`w,h,grow,minH,minW,pad,px,py,gap,align,center,fill,border,borderSides,radius,scrollY,scrollX,stickyTop,shrink,clip,key,help` 等）、`ui.text(content, props)`（`size,weight,color,mono,wrap,textAlign,maxW` 等；颜色 token 如 `text-strong/text-base/text-weak/text-weaker/status-danger/status-success/icon-weak`）、`ui.button({ text, icon, variant: neutral|contrast|primary|ghost|ghost-muted|outline|danger|submit, size: small|normal|large, disabled, loading, onPress })`、`ui.iconButton({ icon, label, size, variant, color, disabled, onPress })`、`ui.icon(name, { size, color })`、`ui.switch({ checked, onChange })`、`ui.field({ editor, secure, multiline, mono, placeholder, onSubmit, disabled, grow, minW, maxH })`、`ui.select({ value, options:[{value,label}], onChange, placeholder, disabled })`、`ui.badge`、`ui.pill`、`ui.collapsible`（1.22）、`ui.code({ content, language, wrap, lineNumbers, maxLines })`、`ui.loader({ size })`、`ui.each(items, key, version, build)`、`ui.divider`、`ui.spacer`。图标名（部分）：`server, terminal, database?`（未确认 database，能用的有 `server, code, code-lines, lock, shield, refresh, plus, minus, trash, pencil-line, edit, close, check, circle-check, circle-x, circle-exclamation, clock, eye, link, globe, warning, info, play?`——用前在 d.ts 的 `BuiltinIconName` 里搜确认）。
- `view.Memo(key, version, () => UiNode)`、`view.Handler(fn)`（事件回调包一层）；`task.defer(fn)`、`task.spawn(async () => ...)`、`task.wait(seconds)`、`task.delay(seconds, fn)`（内置插件用法；`task` 是全局对象）。
- 回调命名：`onPress/onChange/onSubmit` 用 `view.Handler(...)`；信号 `Connect(cb)`；`ctx.CreateEditor` 的 `Changed/Submitted` 也用 `.Connect`。

### 4.4 server 端要点
- `import { Plugin, Rpc } from "@opencode/plugin"`；`export default Plugin.define({ id, setup })`；`setup` 可返回 cleanup 函数。
- `ctx.tool.transform(cb)` 的 `cb` 必须同步；`editor.add({ name, description, input, execute })`；`execute(input, context)` 返回 `{ content }`。
- `ctx.rpc.register(Rpc.define({ id, methods, events }), handlers)`：`handlers[method](input, context)` 返回输出对象；`context` 有 `signal`、`error(...)`；返回的 registration 有 `events.emit(name, data)` 和 `dispose()`。
- RPC HTTP：`POST /api/rpc/<rpcID>/<method>`，body `{ "input": ... }`，返回 `{ "output": ... }`（`@opencode/client` 的 `RpcCallOutput = { output?: any }`）。GUI 的 `Server.RpcAsync` 返回 `ServerResponse`，其 `json` 是 `{ output }` 还是已解包**待实测**：
  ```js
  function rpcOutput(res) {
    if (!res) throw new Error("RPC 无响应");
    if (res.ok === false) throw new Error(res.error || `RPC 失败 (${res.status})`);
    const j = res.json;
    if (j && typeof j === "object" && Object.prototype.hasOwnProperty.call(j, "output")) return j.output;
    return j;
  }
  ```
- 事件：`Rpc.define` 的 `events: { changed: { schema: { type: "object", ... } } }`；GUI `Server.OnEvent("rpc.remoteops.", ...)` 收到 `{ type, data }`；`data` 是事件数据。
- 注意：`Rpc.define` 的 `methods` 里不能叫 `events`；每个方法 `input/output` 是 JSON Schema 对象（`{ type: "object", properties, required, additionalProperties: false }`）。输出若不符合 schema 会报 `rpc.invalid_output`——schema 别写太死（必要时 `additionalProperties: true`）。

### 4.5 其他
- `OpenCode Desktop 2.6.7`，GUI 契约 1.22（schema 里枚举到 1.23）。
- `Secrets` 的 key 不能带斜杠/空格；用 `conn.<id>.xxx` 安全。
- GUI 的 `.js` 必须 CommonJS：`const plugin = require("@opencode/plugin"); const ui = require("@opencode/ui"); module.exports = plugin.defineWindow((ctx) => {...});`；app 同理 `module.exports = plugin.defineApp((ctx) => {...});`。
- 内置 ssh 插件里还用到 `Console.Error`、`I18n`（我们不需要 I18n，中文硬编码）。

---

## 5. 进度

### 已完成（代码 + 测试）
| 文件 | 内容 | 状态 |
|---|---|---|
| `package.json` | name `opencode-remote-ops`、ESM、exports（`.` + `./gui-experimental`）、`test: node --test` | ✅ |
| `.gitignore` | node_modules / *.log / .tmp / .superpowers | ✅ |
| `src/lib/classify.js` | `classifyCommand`, `classifySql`, `splitSqlStatements` | ✅ 测试通过 |
| `src/lib/parse.js` | `truncateText`, `formatDbResult`, `formatExecResult`, `formatRedisResult`, `formatS3Result` | ✅ 测试通过 |
| `src/lib/redis-driver.js` | 内置驱动（`Bun.RedisClient` 隔离模块）：短连接、URL 编码、结果归一化、超时/取消/脱敏、活跃表 | ✅ 测试通过 |
| `src/lib/s3-driver.js` | 内置驱动（`Bun.S3Client` 隔离模块）：显式选项、list/stat/read/write/delete/presign、读取边界与 416 stat 回退、超时/取消/脱敏、活跃表 | ✅ 测试通过 |
| `src/lib/secrets.js` | `SECRET_CHUNK_SIZE=2000`, `chunkSecret`, `joinSecret` | ✅ 测试通过 |
| `src/lib/schema-sql.js` | `buildSchemaSql(kind, table)`（mysql/postgres，单引号转义） | ✅ 测试通过 |
| `src/lib/jobs.js` | `createJobStore`, `UNCONNECTED_GRACE_MS=2500`，支持 `ssh_exec/db_query/db_schema/list_connections`；list_connections 为全局动作；未认领取消不残留 | ✅ 测试通过 |
| `src/lib/db-driver.js` | 内置驱动（`Bun.SQL` 隔离模块）：URL 编码、结果归一化、超时/取消/竞态、错误脱敏、注入 `sqlFactory` 供 Node 测试、`runExport`（MySQL/PG 流式导出、临时文件原子 rename、1 GiB 上限、不覆盖）与 `runImport`（流式逐条执行、遇错即停、取消/超时关闭连接） | ✅ 测试通过 |
| `src/lib/sql-dump.js` | SQL 导出方言辅助：标识符引用、MySQL 字符串转义/类型 select 表达式（空间/未知类型抛错）、PG `quote_literal`/INSERT、批次切分、header/footer | ✅ 测试通过 |
| `src/lib/sql-file.js` | 流式 SQL 文件切分器（MySQL/PG 词法、DELIMITER、美元引用、COPY/psql 元命令拒绝）、分类统计、`scanSqlFile` 预检（严格 UTF-8/BOM/1 GiB/64M 字符/错误码不含 SQL 文本） | ✅ 测试通过 |
| `src/lib/vault-crypto.js` | 账号导出口令加密信封：scrypt N=32768/r=8/p=1 + AES-256-GCM、严格信封校验、大小/口令上限、错误码 BAD_INPUT/BAD_FORMAT/BAD_PASSPHRASE/TOO_LARGE | ✅ 测试通过 |
| `src/server.js` | 16 个工具（SSH/DB/SQL 文件导出导入/Redis/S3）+ RPC poll/finish/driverStatus（含 `s3`）/operationStart/operationPoll/dbRun/dbCancel/dbImportScan/dbExportRun/dbImportRun/redisRun/redisCancel/s3Run/s3Cancel/ssh*/vault*、进度、超时/取消、未认领 2.6s 兜底、结果格式化（`formatSqlFileOutcome` 不含 SQL 内容）、cleanup（取消活跃内置查询/导出/导入/Redis/S3 请求） | ✅ 测试通过 |
| `src/index.js` | server 插件入口（`@opencode/plugin`） | ✅ 实测加载 |
| `gui/plugin.toml` | GUI manifest（id remote-ops、contract 1.22、capabilities secrets/server-rpc、3 stores） | ✅ 测试 + 实测加载 |
| `gui/lib/*` | CJS 纯逻辑：secrets（按 UTF-8 字节安全分片）、redact（含 AWS/S3 凭据与预签名查询参数）、audit、commands（SSH/DB/Redis/S3 校验与目标显示，忽略旧 driver 字段；`defaultSqlExportFileName` 生成默认导出文件名）、schema、parse（含 `formatDbRows`）、vault（导出选择/载荷构造/导入预览与执行计划） | ✅ 测试通过 |
| `gui/app.js` | app 半边引擎：Secrets（含 S3 Secret/Session Token）、known_hosts、连接/隧道、内置驱动同机检查、driverStatus 探测（含 s3/ssh）、内置 `dbRun`/`redisRun`/`s3Run`/`sshProbe`/`sshExec`/`sshTransfer`/`sshTunnel*` 与取消/超时、自动连接探测、审批方式/范围判定与审批 RPC/回退人工、RPC 轮询、确认、审计、contract、清理、账号导入导出（`vaultExport`/`vaultImportDecrypt`/`vaultImportApply`/`vaultImportCancel`、覆盖完整替换与回滚、隧道重映射） | ✅ 宿主模拟测试 + 实测 |
| `gui/init.js` | window 半边：操作流 / 连接管理双视图面板（搜索、协议与标签筛选、连接卡片）、独立新建/编辑连接弹窗（SSH/MySQL/PostgreSQL/Redis/S3，仅连接字段，无驱动/客户端控件）、标签编辑与建议、连接审批范围与只读说明、官方 Remote Ops 设置页注册与入口（主面板底部/连接管理底部「设置」按钮经 `Layout.OpenSettings("remote-ops")` 直接打开；全局审批方式/范围/模型、审计与保留策略等设置项；不再注册独立设置弹窗）、S3 表单字段、运行中操作手动终止（终止按钮/右键菜单，写操作确认）、写确认弹窗、命令、路由目录上报、账号导入导出设置分区/导出选择弹窗/口令提示/导入预览与跳过或覆盖策略弹窗 | ✅ 宿主模拟测试 + 真机 UIA 验证（含 S3 类型选项/表单） |
| `test/*.test.js` | 26 个文件 444 个测试（含 `ssh-driver.test.js` 真实 ssh2 本地服务端测试、`vault-crypto.test.js` 与 `gui-vault.test.js`、`sql-file.test.js`、`sql-dump.test.js`、`db-export.test.js`、`db-import.test.js`） | ✅ 全部通过（`node --test`） |
| `README.md` | 安装/使用/安全模型/内置驱动（DB/Redis/S3）/已知限制/实测记录 | ✅ |

**最近一次测试结果**：`tests 444 / pass 444 / fail 0`（2026-12-31，`node --test`）。

**Git**：当前分支 `feat/manual-operation-cancel`（操作流手动终止已完成：操作行终止按钮/右键菜单、写操作二次确认、`cancelOperation` 请求、8 语言文案与 README/HANDOFF 文档）。此前 SQL 文件导出/导入在 `2026-12-29-sql-file-tools` 并已合并 master，S3 支持在 `feat/s3-support`；历史 MVP 在 `feat/mvp`/master 并已推送私有仓库；本项目后续只做本地 commit，不 push。

### 未开始 / 待办（建议顺序）
1. [x] 补 `jobs.js` actions 与宽限测试。
2. [x] GUI 侧 CJS 纯逻辑 + 测试（另增 `gui/lib/parse.js`）。
3. [x] `src/index.js` + `src/server.js` 插件与 mock ctx 测试。
4. [x] `gui/plugin.toml` + manifest 校验测试。
5. [x] `gui/app.js` app 半边引擎 + 宿主模拟测试。
6. [x] `gui/init.js` window 半边 UI + 宿主模拟测试。
7. [x] 安装到本机插件目录并实测（见 §7 实测结果）。
8. [x] `README.md`。
9. [x] 测试全绿 + 提交（在 `feat/mvp` 分支）。
10. [x] 内置数据库驱动（Bun.SQL）：代码、真实信汇 MySQL + SSH 隧道联调完成；系统客户端执行引擎/客户端安装/`network` 能力已彻底移除。剩余：真实写操作确认/只读拒绝（模拟宿主测试覆盖，未对真实库写入）、PostgreSQL 真实服务联调（本机无 PG）。
11. [x] Redis 支持：驱动/工具/RPC/GUI/自动连接/取消/审计脱敏 + 真实 Bun RESP mock + 运行中 RPC 验证 + Desktop UIA 类型选项验证（172 测试全绿，见 §7.1）。
12. [x] S3 支持（`feat/s3-support`，Task 1-7）：`s3-driver.js`、server 六工具与 `s3Run`/`s3Cancel` RPC、GUI 连接模型/表单/Secrets/自动探测/执行/确认/只读拒绝/取消/审计脱敏、README/HANDOFF 文档；真实 Bun 1.4.5 + mock S3 HTTP 26 项、运行中 `opencode-cli`（Bun 1.4.4）RPC 13 项、真实 Desktop UIA S3 类型选项/表单验证全部通过；230 测试全绿（见 §7.1）。
13. [x] SQL 文件导出/导入（`2026-12-29-sql-file-tools`，Task 1-13）：`sql-file.js`/`sql-dump.js`、`db-driver` 的 `runExport`/`runImport`、server 工具 `db_export`/`db_import` 与 RPC `dbImportScan`/`dbExportRun`/`dbImportRun`、GUI 路径解析/预检/强制人工审核/取消/审计、`init.js` 回退弹窗隐藏「始终允许」、8 语言文案、README 8 语言与 HANDOFF 更新；436 测试全绿（26 个文件）。
14. [x] 操作流手动终止（`feat/manual-operation-cancel`）：运行中操作显示终止按钮与右键菜单「终止操作」、只读直接终止/写操作二次确认（提示不回滚）、`cancelOperation` 请求路由到 `cancelJob`（复用 `dbCancel`/`redisCancel`/`s3Cancel`/`sshCancel`）、8 语言文案与 README/HANDOFF 更新；439 测试全绿（26 个文件）。
15. [x] 始终允许记忆方式（`2026-12-31-always-allow-memory-mode`，后续修订为仅当前会话）：`approvalMemoryMode` 设置与项目级（host）保存授权路径已移除；固定使用 `Session.Info.permissions` 会话规则（RPC `permissionSessionCheck` / `permissionSessionRemember`、`ctx.session` 读写），evaluate hook 对 `remote_ops` 强制 `ask` 除非精确命中会话 allow 规则；`permissionAssert` 收到 always 即写会话规则，宿主权限请求传 `save` 仅用于显示宿主「始终允许」按钮（宿主顺带保存的项目级记录被 evaluate hook 忽略）；GUI 删除 `approvals` Store、记住/撤销/清空逻辑与设置页已记住授权列表，回退确认按 `allowAlways` 显示；`db_import` 仅需要授权时不走 AI 审批模型、直接人工确认；8 语言文案与 README/HANDOFF 更新；测试全绿（26 个文件 444 个测试）。
15. [ ] 可选后续：PostgreSQL 真实端到端验证、真实写操作人工确认验证、真实 AWS/S3 兼容服务（MinIO/R2/OSS 等）端到端验证。

---

## 6. 验证方法

### 6.1 本地逻辑测试
```powershell
Set-Location D:\Workspace\opencode-remote-ops
node --test
```

### 6.2 安装到本机 OpenCode Desktop
- 目标位置：`C:\Users\duanq\.config\opencode\plugins\opencode-remote-ops\`。注意**平铺同步**：分别把 `gui/` 内容同步到目标 `gui/`、`src/` 内容同步到目标 `src/`（例如 `robocopy D:\Workspace\opencode-remote-ops\gui <dst>\gui /MIR` 与 `robocopy ...\src <dst>\src /MIR`），再复制 `package.json`、`README.md`；不要用会生成嵌套 `gui/gui`、`src/src` 的递归复制。同步后如出现 `plugin-trust-card`，用 UIA 调用 `plugin-trust-enable` 启用；GUI 半边可能需要重新发现/重启 Desktop 才加载新代码。
- S3 验证用的临时 mock S3 HTTP 服务与脚本放在 `C:\Users\duanq\AppData\Local\Temp\opencode`（`s3-http-mock.mjs`、`s3-bun-verify.mjs`、`s3-rpc-verify.mjs`，不提交）；mock 支持 ListObjectsV2 XML、HEAD、GET（含 Range，空/越界返回 416）、PUT、DELETE，`slow*` key 延迟 4 秒用于超时/取消验证。
- 注意当前用户会话正运行 OpenCode Desktop；**不要杀进程**，改插件后用日志观察是否热加载（`opencode.log` 里的 `loading plugin`），或告知用户重启 Desktop 生效。
- 检查 server 侧：
  ```powershell
  & 'C:\Users\duanq\AppData\Local\Programs\ai.opencode.desktop\opencode-cli.exe' api plugin.list
  # 也可查看 JSON 里是否出现 remote-ops 及其 tools
  Select-String -Path 'C:\Users\duanq\.local\share\opencode\log\opencode.log' -Pattern 'remote-ops|remoteops|loading plugin' | Select-Object -Last 20
  ```
- 检查 GUI 侧：日志里看 `file:///C:/Users/duanq/.config/opencode/plugins/opencode-remote-ops/gui/plugin.toml` 或对应入口是否被加载、有无 Psychoscript 报错；桌面 Console 服务/插件页；最直接是让用户在右侧面板打开「远程操作」看 UI。
- RPC 黑盒测试（server 侧，不依赖 GUI）：`& 'C:\Users\duanq\AppData\Local\Programs\ai.opencode.desktop\opencode-cli.exe' api POST /api/rpc/remoteops/driverStatus --data '{\"input\":{}}'` 预期返回 `{"output":{"builtin":true,"mysql":true,"postgres":true,"redis":true,"s3":true,"runtime":"bun","version":"1.4.4"}}`；也可用 `api POST /api/rpc/remoteops/poll --data '{\"input\":{\"clientId\":\"test\",\"running\":[],\"connected\":[]}}'` 验证队列 RPC。PowerShell 下必须把 JSON 双引号写作 `\"`（或通过 Node `execFile` 直接传参）否则 body 会被剥引号报 400。
- 端到端（视本机是否有 sshd / MySQL / PostgreSQL / Redis / S3 可用）：建连接 → 让 AI 调只读工具（不弹确认）→ 写操作（弹确认，拒绝/同意两种）→ 只读连接写操作被拒 → 取消/超时 → 审计里有脱敏记录。S3 无真实服务时用临时 mock + RPC 脚本验证（见 §6.2 与 §7.1）。

### 6.3 端到端检查清单
- [ ] 面板能新建/编辑/删除连接；编辑时密码/私钥留空保持原值；删除后 Secrets 里的分片也被删。
- [ ] 连接状态点正确（连接中 → 已连接/错误）；断开后隧道/子进程被杀。
- [ ] 只读命令直接执行并出现在操作流；写命令弹确认；拒绝有记录；只读连接写命令直接拒绝。
- [x] S3 六工具经 `s3Run` 执行（list/stat/read 文本与二进制范围/write/delete/presign GET·HEAD）；`s3_write`/`s3_delete` 弹确认、只读连接直接拒绝、`s3_presign` 免确认；S3 自动连接 `list` 探测、取消/超时/断开清理、密钥不进 Store/审计/错误（宿主模拟测试 + 真实 Bun mock + 运行中 RPC 验证）。
- [x] S3 类型下拉/表单字段（Endpoint/Region/Bucket/Access Key ID/Secret Access Key/Session Token/Virtual Hosted Style，无端口/SSH 隧道/驱动控件）真实 Desktop UIA 验证。
- [x] SQL 文件导出/导入（宿主模拟测试覆盖）：`db_export` 路径解析/默认文件名/只读连接允许/确认/不覆盖/统计与审计无 SQL 内容；`db_import` 预检摘要/预检失败不弹确认/只读连接拒绝/自动审批不走 AI 仍走人工/始终允许规则可命中（会话规则短路、宿主请求传 `save` 以显示宿主「始终允许」按钮）/回退弹窗按 `allowAlways` 显示「始终允许」并写会话规则/失败返回语句序号与行号/取消与超时；SQL 文件内容不进入工具结果、快照、操作流摘要与审计。
- [ ] 超时 kill 子进程并返回「timed out」；工具取消后下一次 poll 会 kill 子进程。
- [x] 未连接但已保存的连接：AI 工具调用会自动连接后执行（并发任务共享单次连接探测；DB 隧道会自动连接依赖的 SSH 连接）；连接不存在/GUI 未响应时快速失败并提示。
- [ ] 操作流按连接/只看写过滤、点开看输出、清空显示只清 UI。
- [ ] 审计 ≤500 条，口令/私钥不落 Store，输出摘要开关生效。
- [ ] 重启插件/退出 app 时进程/隧道被清理。

---

## 7. 风险与待确认问题（下个会话优先实测）

1. **RPC `Server.RpcAsync` 的返回体**（`res.json` 是 `{ output }` 还是已解包）→ 用 `rpcOutput()` 防御；最好实测一次。
2. **RPC 的 location/directory 语义**：server 插件可能按目录（location）实例化；`Server.RpcAsync("remoteops", "poll", input, { directory })` 是否要传当前会话/面板的 `props.directory`？内置 `opencode.goal` 的 RPC 请求带 `?location[directory]=...`。计划：window 半边把 `props.directory` 通过 contract `watchDirectory` 给 app 半边；app 半边对每个已知目录 poll（或只 poll 最近目录）；启动/无目录时不传 location。需实测确认不传 location 是否也能调用到插件实例。
3. **同一 RPC id 多实例注册**：若插件在每个目录各加载一次，`ctx.rpc.register` 用相同 id 会不会冲突？实测日志。
4. **混合包在 `~/.config/opencode/plugins/` 的发现方式**：根有 `package.json`（exports `./gui-experimental` → `gui/plugin.toml`）时，GUI 是否自动识别？服务端入口是走 `exports["."]` 还是 `main`？参考旧 git-sidebar 的 package.json 结构（已删，只能按 README/日志推断）。可能需要把 `gui/plugin.toml` 放根目录并直接 `entry = "gui/init.js"`? 但 schema 的 `entry` 是相对插件根目录；README 说 `./gui-experimental` 指向 `plugin.toml`。先用 `exports` 方案，不行再调。
5. **`Contracts.Provide` 快照更新频率**：每次状态变化（流式输出 chunk）都重新 Provide 是否可行/开销；可限制刷新节流（例如 100–200ms 合并一次）。window 侧通过 `live.Changed`/`Generation()` 放进 `view.Memo` version。
6. **自定义 dialog 表单状态**：`ctx.AddDialog` + `Dialog.Open("connection", data)`；编辑器在 setup 创建（数量固定）；`ui.select` 切换类型时需要 `ScriptSignal` 触发重绘（在 `view.Memo` version 里包含信号 Version）。参考 `ref-ssh/module-5.js`。
7. **私钥临时文件权限**：Windows 上 `App.WriteDataFileAsync(..., { temp: true })` 写出的文件 ACL 是否被 Win32-OpenSSH 接受；POSIX 需 `chmod 600`（用 `Process.RunAsync({ program: "chmod", args: ["600", path] })`，本机 Windows 测不到 POSIX，代码要写好并注释）。
8. **known_hosts 路径**：`App.PluginDataDir() + "/known_hosts"` 作为 `-o UserKnownHostsFile=<path>`；先确保目录/文件存在（`WriteDataFileAsync("known_hosts", "", { createDirs: true })`，若已有内容别覆盖——用 `ReadDataFileAsync` 判断）。Windows 路径含空格/反斜杠：作为单个 argv 传给 `-o UserKnownHostsFile=...`，OpenSSH 对 Windows 路径的处理需实测（可能要去引号/用正斜杠）。
9. **Windows 下 `ssh` 是否存在**：`Get-Command ssh`；缺失时 SSH 错误信息要清晰（数据库不再依赖系统客户端）。
10. **`Tool.Result` / `Tool.Metadata` 的精确形状**：看 `C:\Users\duanq\AppData\Local\Temp\opencode\schema-inspect\package\dist\tool.d.ts`（搜 `interface Result` / `Metadata`）后再写 tools。
11. **`theme` 颜色 token**：用到的 `status-success`、`bg-weak`、`surface-1`、`border-weak` 等在 canvas/cache-hit/ref-ssh 里用过；新 token 先在 d.ts 的 `Color`/`UiFill` 类型里确认。
12. **图标名**：用 `BuiltinIconName` 里确认存在的（如 `server`, `terminal`, `lock`, `refresh`, `plus`, `trash`, `pencil-line`, `close`, `check`, `circle-check`, `circle-x`, `circle-exclamation`, `warning`, `info`, `eye`, `globe`, `link`, `shield`, `code-lines`），不要凭猜。
13. **桌面应用正被用户使用**：避免重启/杀进程；验证靠 CLI + 日志 + 让用户看面板。插件改动后热加载行为未知（日志里 `loading plugin` 在运行中曾重复出现，说明有热重载迹象）。
14. **git**：提交前确认 `git config user.name/email`；不 push。

### 7.1 本次会话实测结果（2026-12-22）

- 安装方式：把 `package.json`、`src/`、`gui/` 复制到 `C:\Users\duanq\.config\opencode\plugins\opencode-remote-ops\`（根有 `package.json` exports `./gui-experimental` → `gui/plugin.toml`）。`opencode-cli.exe api plugin.list` 显示 `id: "remote-ops"`、`features: { server: true, gui: true }`、`state: active`；日志加载入口为 `.../src/index.js`，说明混合包本地发现方式可行（§7 #4 ✅）。
- server 插件热加载/重载日志出现多次（多个目录实例），同一 RPC id `remoteops` 注册未报错；`POST /api/rpc/remoteops/poll` 带与不带 `location[directory]` 都返回 `{"output":{"requests":[],"cancelled":[]}}`（§7 #1/#2/#3 ✅，返回体是 `{ output }` 包装，`unwrapRpc` 兼容）。
- 真实工具调用 `remote_list_connections` 在约 245–266ms 内由 GUI app 半边应答（返回「没有已保存的连接…」），证明 GUI app 半边在 Desktop 内运行、300ms RPC 轮询与 `Provide`/snapshot 通路正常。注意：server 插件文件变动会自动热重载，但 **GUI 半边原地覆盖 `gui/*` 后不会自动重新加载**（会把旧 app 半边停掉且不恢复）；实测把插件目录移出再移回（约 5s）触发重新发现后恢复正常。更新 GUI 代码后建议重启 Desktop 或重新发现插件目录。
- 真实未连接调用：`ssh_exec`（不存在的连接）约 2604ms 失败并提示去右侧面板连接；`db_query` 约 2576ms 失败；空命令 1ms 内失败（§6.3 未连接快速失败 ✅）。
- `App.WriteDataFileAsync` 已在真实插件数据目录创建 `plugin-data/remote-ops/known_hosts`（0 字节），说明 `App`/`Store`/`Secrets` 服务通路可用。
- 用 `ssh.exe -G` 验证：`-o UserKnownHostsFile=C:/Users/.../known_hosts`、`StrictHostKeyChecking=accept-new`、`ConnectTimeout=10`、`IdentitiesOnly=yes`、`BatchMode=yes` 均被 Win32-OpenSSH 正确解析；用临时目录中的 ed25519 私钥 `ssh -i` 测试未出现 `UNPROTECTED PRIVATE KEY FILE`（失败于连接测试端口本身）（§7 #7/#8 ✅）。
- 本机 `Get-Command ssh,mysql,psql`：只有 `ssh.exe`，`mysql`/`psql` 缺失（§7 #9 ✅，缺失时报错路径由测试覆盖）。
- `Tool.Result` 形状 `{ content: text }` 真实调用正常（§7 #10 ✅）；`Rpc.define` 的 JSON Schema 通过运行时校验。
- 本次未做/需用户确认：真实 SSH 服务器连接（执行命令、Askpass 密码提示、写确认弹窗、隧道到真实数据库）、真机面板视觉检查（window 半边 `init.js` 仅通过 mock 宿主测试与语法检查）；POSIX `chmod 600`、Keychain/Secret Service 后端未在本机测试。
- `gui/app.js` 额外修正：动作与连接类型不匹配（如对 MySQL 连接调 `ssh_exec`）直接拒绝；工具未认领时 server 侧 2.6s 定时失败（`unclaimedTimeoutMs` 可测试覆盖）；window 半边在 setup/路由变化时通过 `App.Route()` 上报目录，无需先打开面板。
- **新建连接弹窗字段无法鼠标聚焦修复**：`ctx.AddDialog` 的 `view.Memo` 版本必须包含所有 `Editor.Version()`（焦点/选区/文本变化都会变）；否则真实 Desktop 中 `ui.field` 点击无法获得焦点（UIA 结构正常但焦点留在 Dialog Window）。已修复并用 UIA + 真实鼠标点击实测输入框可聚焦、可输入（`gui/init.js` dialog render）。
- **评审修复**：`buildSchemaSql` 对 MySQL 表名同时转义 `\` 与 `'` 并拒绝控制字符（防 `mysql -e` 多语句注入）；`persistConnection` 保存前备份旧凭据、失败回滚，编辑与并发删除不复活连接；目录轮询改为按目标并发/独立 inflight（慢目录不阻塞其他目录）并限制目录数；`live.Changed` 仅在状态切入 active 时复位目录；job id 加每 store 随机前缀避免跨目录实例同毫秒冲突。未处理的小问题（deferred）：多窗口同时弹同一写确认、多语句 SQL 输出只按单一结果集解析。
- **UI 重设计（2026-12-22，用户要求让 MiniMax M4 重做）**：`opencode-go/minimax-m4#max` API key 过期后改用 `minimax-cn/MiniMax-M4`；重写 `gui/init.js`（主面板改为操作流控制台，连接配置移入「连接管理」弹窗，审计设置移入「设置」弹窗，新增 `Remote Ops: 管理连接` 命令），修复输出文本选择折叠行、筛选残留、保存失败提示不可见、编辑已删除连接、删除连接筛选残留、`promptedConfirms` 增长等问题；测试 106/106。
- **自动连接实测（2026-12-22 用户变更需求）**：插件重载后 `remote_list_connections` 显示「信汇 | ssh | 未连接」，直接调用 `ssh_exec(c-82b69e59ce7d, "find /mnt/app -mindepth 1 -maxdepth 1 -type d")` 未手动点连接，插件自动连接并在约 1.4 秒内成功返回目录列表，随后连接状态变为「已连接」；写操作仍先在确认后连接/执行（测试覆盖）、只读连接拒绝写操作、SSH 隧道依赖自动连接（测试覆盖）。界面已移除连接/断开按钮，卡片状态自动显示，仅保留编辑/删除（window 测试覆盖）。
- **以下为历史记录（2026-12-22）：系统客户端执行引擎、客户端探测/托管/下载安装与 `network` 能力已按 2026-12-23 用户要求彻底移除；当前仅保留内置 Bun.SQL 驱动。**
- **S3 支持实测（2026-12-23，`feat/s3-support`）**：
  - 真实 Bun 驱动：本机 Bun 1.4.5 + 临时 mock S3 HTTP（`s3-http-mock.mjs`：ListObjectsV2 XML/HEAD/GET Range/PUT/DELETE，`slow*` key 延迟 4s）通过 `src/lib/s3-driver.js` 默认工厂（真实 `Bun.S3Client`）验证 26 项全过：显式 Endpoint/Region/Bucket/AccessKey/Secret/SessionToken/VirtualHostedStyle 生效且不受 `AWS_*`/`S3_*` 环境变量影响；list（prefix/maxKeys/startAfter/truncated/nextStartAfter）、stat、read 文本/ASCII Range/二进制 hex/二进制 Range/Unicode 写入/截断 UTF-8 尾部裁剪/空对象/offset 到达及超过 EOF、write Unicode key（bytesWritten 正确）、presign GET/HEAD（签名、`X-Amz-Expires`、Region、Session Token）、delete、超时/取消/重复 requestId 不挂起（超时/取消 <2s 返回且不挂起）、连接失败返回脱敏错误。实测中修复真实缺陷：Bun `S3Client` 对空对象/越界 Range 的 416 使 `slice.bytes()` 抛 `S3Error`（"an unexpected error has occurred"），`src/lib/s3-driver.js` 现在在 `slice.bytes()` 失败时调用 `stat` 确认对象大小，若 `offset >= size` 返回 `bytesRead:0` 空文本，否则原样抛出；新增单测（`test/s3-driver.test.js`）并修复后 26/26 复测通过。
  - Bun 原生行为记录与修复：Bun 1.4.5 在 AWS 默认 Endpoint（留空）+ `virtualHostedStyle:true` 生成 `<bucket>.s3.<region>.amazonaws.com`；自定义 Endpoint + `virtualHostedStyle:true` 原生请求 `/<key>`（不拼 bucket 到 host 或 path，list 请求 `/`），且省略 endpoint/sessionToken 会回退环境变量（`sessionToken:false` 在 1.4.5 抛 TypeError，无可用哨兵）。驱动现始终解析显式 Endpoint，并在 VHS 自定义 Endpoint 的主机名前补 `<bucket>.`（保留协议/端口/路径，已以 `<bucket>.` 开头不重复）；环境 sessionToken 通过本地 presign 探测 + 清理 `S3_*`/`AWS_*` 且禁用 `.env` 自动加载（`--no-env-file`）的隔离子进程规避（子进程 stdin 按字节累积后一次 UTF-8 解码，>64KB 多字节内容不损坏；异步 presign 未来版本 fail-closed）；README/HANDOFF 已更新。
  - 运行中 `opencode-cli.exe`（Bun 1.4.4）：`driverStatus` 返回 `s3:true`；通过 RPC `s3Run`/`s3Cancel` 对 mock 验证 13 项全过（list/stat/read 文本/二进制/空对象/write/readback/presign/delete/错误消息不含 secret 与 session token/1s 超时不挂起/s3Cancel 取消）。脚本 `s3-rpc-verify.mjs`（经 `execFile` 直接传 JSON 参数避免 PowerShell 剥引号）。
  - 本机插件同步与 Desktop UIA：平铺 robocopy `gui/`、`src/` 并复制 `package.json`/`README.md`；出现 `plugin-trust-card` 时通过 UIA invoke `plugin-trust-enable`；打开「连接管理 → 新建连接」，类型下拉实际包含 `SSH`/`MySQL`/`PostgreSQL`/`Redis`/`S3`；选择 `S3` 后表单实际出现 Endpoint、Region（默认 `us-east-1`）、Bucket、Access Key ID、Secret Access Key、Session Token、Virtual Hosted Style 开关，且无端口/SSH 隧道/驱动/客户端控件。未保存任何 S3 连接（连接列表仍为原 2 条：SSH 与 MySQL，名称/目标未变），检查后通过 `form-close`/`manager-close` 关闭弹窗。S3 列表类型标签与筛选 `名称 · S3` 由 `gui-init.test.js` 与 `connectionTarget`/`KIND_LABEL` 源码确认（未为筛选标签创建真实 S3 连接）。
  - 未做：真实 AWS/MinIO/R2/OSS 端到端（无账号/服务）；真实写/删除确认与只读拒绝仅宿主模拟测试覆盖；S3 表单未在真实 UI 中填值保存假连接（避免污染用户连接）。
- **内置数据库驱动与可选客户端安装（2026-12-22，用户需求）**：
  - 运行时结论：OpenCode Desktop 外壳是 Rust/Psychoscript（GUI 半边不能开原始 TCP）；插件 server 半边由 `opencode-cli.exe`（文件信息 Product: Bun 1.4.4）加载，`Bun.SQL` 可直连 MySQL/PostgreSQL。已实现 `src/lib/db-driver.js` + `driverStatus`/`dbRun`/`dbCancel` RPC + 连接 `driver`（auto/builtin/cli）+ 客户端探测/托管路径解析 + 可选安装（`network` capability）。
  - 可选安装 v1 仅 Windows x64 MySQL：固定 Chocolatey `mysql-cli 8.0.26` nupkg（`https://community.chocolatey.org/api/v2/package/mysql-cli/8.0.26`，3,312,437 字节，SHA-256 `2f9b0af7e7e60e5c2c3ad6ca920692b42a92cfadd9a26140a1fcb9ab3c95f077`，GPLv2），解压仅取 `mysql.exe`、`libcrypto-1_1-x64.dll`、`libssl-1_1-x64.dll`、`LICENSE.txt` 到 `plugin-data/remote-ops/clients/mysql/8.0.26/`；下载仅在用户点击时触发，临时文件/解压成员在结束后清理，最终写入失败回滚。
  - 真实联调：临时移走系统 `mysql.exe` 后，`db_query(SHOW DATABASES)` 经信汇 SSH 隧道由内置 `Bun.SQL` 返回 7 个库；`db_schema` 返回 `xinhui` 127 张表；面板操作流展开可见输出；表单显示 `内置驱动：可用（Bun.SQL）`；`driver=cli` 且系统 `mysql.exe` 缺失时报带安装提示的错误、恢复后成功；点击面板「安装 MySQL 客户端」成功（下载→系统 certutil 校验→tar 解压→写入→状态 `系统客户端：已安装（插件托管） MySQL 8.0.26`）；系统 `mysql.exe` 隐藏期间 `cli` 引擎使用托管路径查询成功；切回 `auto` 后再次隐藏系统 `mysql.exe`，内置驱动查询 `xinhui` 表数量返回 127。验证结束后系统 `mysql.exe` 已恢复，托管客户端保留安装。
  - 联调中修复的缺陷（均已补测试并提交）：(1) `sha256Hex` 跨 realm `Uint8Array`/`ArrayBuffer` 处理（`1914bce`）；(2) Psychoscript 纯 JS 对 3.3MB 做 SHA-256 极慢导致安装卡在 verifying，改为先写临时包再用系统哈希工具 `certutil.exe`/`shasum`/`sha256sum`（Windows certutil 失败回退 PowerShell `Get-FileHash`）（`a9753f0`）；(3) 解压成员读取路径缺少 `client-install/extract/` 前缀导致「安装包内容不完整」（`25877de`）。另修复一次性同步安装目录时 PowerShell `Copy-Item -Recurse` 生成嵌套 `gui/gui`、`src/src` 导致真机仍跑旧版的问题。
  - 未覆盖：PostgreSQL 无本机服务（仅单测/构造检查）；真实写 SQL 未对生产库执行（写确认、只读拒绝、取消、超时由宿主模拟测试覆盖）；macOS/Linux 的 `shasum`/`sha256sum` 路径与 `psql` 一键安装未在真机测试。
  - **独立代码评审修复（2026-12-23，154 测试通过）**：
    - Critical #1：取消/超时现在先 `query.cancel()` 再强制 `client.close({ timeout: 0 })`（Bun 默认 `close()` 会等待运行中查询；默认 `connectionTimeout` 30s），并向默认工厂传 `connectionTimeout = timeoutSec`（Bun 以秒接收；实测 5 → 内部 5000ms）。测试断言 `closeArgs=[[{timeout:0}]]`。
    - Critical #2：`isSameMachineServer()` 改为 fail-closed（仅 `Servers.Endpoint()` 返回 `sameMachine === true` 时启用内置驱动）；`drivers` 快照新增 `sameMachine`，`builtin/mysql/postgres` 发布有效可用性；测试覆盖缺 Servers 服务、Endpoint 返回 null、缺 sameMachine 字段、Endpoint 抛错四种回退/报错场景。真机确认 `Servers.Endpoint()` 可用，无需新增 `servers` capability。
    - Important #3：`normalizeResult` 读取 Bun SQL 结果数组上的非枚举元数据 `columns` / `affectedRows`，空 SELECT 保留列名、写操作返回真实 affectedRows；新增元数据测试。
    - Important #4：`buildSqlClientOptions` 显式传递 url/adapter/hostname/port/username/password/database/max/connectionTimeout，避免 `MYSQL_DATABASE`/`PGDATABASE` 覆盖连接库；用 fake Bun + `MYSQL_DATABASE=envdb` 测试。
    - Important #5：MySQL loopback（127.0.0.1/::1/localhost）启用 `allowPublicKeyRetrieval` 以支持 SSH 隧道/本机场景下 MySQL 8 `caching_sha2_password` 冷缓存认证；直连远程不启用（避免明文下 RSA 公钥替换），该限制已写入 README。未做真实 caching_sha2 账号联调（本机无 MySQL 服务）。
    - Important #6：驱动侧结果上限：行数 ≤ `maxRows + 1`、单元格 ≤64K 字符、整批 ≤256K 字符；截断时结果携带 `truncated`，经 RPC/GUI/`formatDbResult` 传到工具输出；GUI 传 `maxRows`（db_schema 固定 200）。真机 `maxRows: 5` 验证输出 `(1 more rows truncated; maxRows=5)`。
    - Minor #9 升级修复：server `dbRun` catch 使用 `redactError(..., validation.value.password)` 并加测试。
    - Minor #8 补测试：app 层 `installClient` 成功/失败状态切换与 installing 锁释放、同机 fail-closed 场景。
    - 保留 Deferred Minor：`doRefreshClients` 与安装完成并发时，过期探测结果可能短暂覆盖刚安装成功的 `managed` 状态（重新打开表单可恢复）。
    - 修复后真机同步/重载：表单显示 `内置驱动：可用（Bun.SQL）`；临时隐藏系统 `mysql.exe` 且移走托管客户端目录后，内置驱动 `SHOW DATABASES` 返回 7 个库、`maxRows: 5` 查询显示截断标记；已恢复系统客户端与托管目录。

---

## 8. 参考片段速记

### 8.1 内置 ssh 插件 app 半边的关键写法（摘自 `ref-ssh/module-0.js`）
```js
const Process = ctx.GetService("Process");
const Askpass = ctx.GetService("Askpass");
const App = ctx.GetService("App");
const program = App.Platform === "windows" ? "ssh.exe" : "ssh";

const listener = Askpass.Listen();
listener.Prompted.Connect((prompt) => {
  if (!alive) { prompt.Respond(null); return; }
  prompt.Respond(prompt.Secret ? secretValue : null);
});
const handle = Process.Spawn({ program, args, stdin, timeout, stderrFile: true, env: listener.Env });
const out = [], err = [];
handle.Output.Connect((stream, text) => { (stream === "stderr" ? err : out).push(text); });
const exit = await handle.WaitAsync(); // { code?, error?, timedOut, killed }
listener.Close();
// 隧道进程：
const tunnel = Process.Spawn({ program, args: tunnelArgs, keepStdin: true, stderrFile: true, env: listener.Env });
tunnel.Exited.Connect((exit) => { /* 隧道断开 → 标记连接失败 */ });
```

### 8.2 面板 render 的最简骨架（仿 canvas）
```js
module.exports = plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout");
  const Dialog = ctx.GetService("Dialog");
  const Contracts = ctx.GetService("Contracts");
  const live = Contracts.Use("remote-ops");
  const rev = ctx.CreateSignal();

  ctx.AddPanel({
    id: "remote-ops",
    title: "远程操作",
    description: "SSH / 数据库远程操作与审计",
    icon: "server",
    order: 32,
    width: 520,
    render: (view, props) => {
      const api = live.State() === "active" ? live.Get() : null;
      const version = [live.Generation(), rev.Version(), props.width, props.height, props.active, props.sessionId].join("|");
      return view.Memo("remote-ops-panel", version, () => buildPanel(view, api, props));
    },
    onFocus: () => rev.Fire(),
  });

  ctx.AddDialog({ id: "remote-ops-connection", title: "连接", render: (v) => ..., onDismiss: () => {...} });
  ctx.AddCommand({ id: "open", title: "Remote Ops: 切换面板", slash: { name: "remote-ops" }, requiresSession: true, run: () => Layout.TogglePanel("remote-ops") });
});
```

### 8.3 新建连接表单字段（已实现）
- 通用：名称、类型（`ssh` / `mysql` / `postgres` / `redis` / `s3`，编辑时不可改或改类型时清空不相关字段）、只读开关。
- SSH：主机、端口（默认 22）、用户名、认证方式（私钥/密码）；私钥认证 → 私钥内容（多行，编辑时留空=保持不变，已保存时显示占位「已保存，留空保持不变」）+ 私钥口令（可选，secure，编辑留空=保持）；密码认证 → 密码（secure，编辑留空=保持）。
- DB：主机、端口（mysql 3306 / postgres 5432）、数据库名、用户名、密码（secure，编辑留空=保持）、SSH 隧道（下拉：不使用 + 所有已保存的 SSH 连接，显示名称/`user@host`）。
- Redis：主机、端口（默认 6379）、数据库编号（默认 0）、用户名（可选）、密码（可选，secure）、SSH 隧道。
- S3：Endpoint（可选，占位 `https://s3.example.com 或留空`）、Region（默认 `us-east-1`）、Bucket、Access Key ID、Secret Access Key（secure，新建必填/编辑留空保持）、Session Token（可选 secure，编辑留空保持）、Virtual Hosted Style 开关；无端口/SSH 隧道；目标显示 `bucket @ endpoint` 或 `bucket @ region`。
- 校验：名称必填；host/user 不能以 `-` 开头或含空白；端口 1..65535；新建时 ssh 私钥需提供私钥内容，密码认证/DB 密码必填；S3 Endpoint 为空或合法 http(s) URL 且无 userinfo/query/hash（去末尾斜杠），Region/Bucket/Access Key ID 必填 token 校验，Secret 新建必填；保存前 `Secrets.Available()` 检查。

### 8.4 颜色与样式建议（保守用已有 token）
- 卡片：`ui.col({ w:"full", gap:6, pad:10, radius:8, fill:"surface-1", border:"border-weak" }, [...])`
- 状态点：`ui.box({ w:8, h:8, radius:999, fill: connected ? "status-success" : connecting ? "status-warning" : "text-weaker" })`（**先用 d.ts 确认 `status-success`/`status-warning` 存在**；canvas 用了 `status-danger`，`bg-weak`、`surface-1/2`、`border-weak`、`text-*` 均出现过）。
- 按钮：主操作 `primary`、次操作 `outline`、删除 `danger`（或 ghost + `color: "status-danger"`）。

---

## 9. 在新会话开场可以直接说的话

> 继续 `D:\Workspace\opencode-remote-ops` 的开发，先读仓库根目录 `HANDOFF.md`。按 §5 待办从第 1 项继续，注意 §7 的实测项。
