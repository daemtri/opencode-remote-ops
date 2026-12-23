# opencode-remote-ops

OpenCode Desktop 插件：在右侧面板安全管理 **SSH / MySQL / PostgreSQL / Redis / S3** 连接，并让 AI 通过工具执行远端 SSH 命令、SQL 查询、表结构查看、Redis 命令和 S3 对象操作。

- 零第三方运行时依赖（server 半边只用 Node 内置模块与 OpenCode server 自带 Bun 运行时的 `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client`；GUI 半边为 CommonJS + Psychoscript 运行时）。
- 凭据（私钥、口令、密码、S3 Secret Access Key / Session Token）只存系统凭据库（OS Keychain / Windows Credential Manager / Secret Service），**不写入 Store，也不出现在发给 AI 的结果里**；内置驱动执行查询/命令/对象操作时，密码与 S3 密钥仅经本地 RPC 临时传给 server 进程（不落盘、不写日志/审计）。
- AI 调用工具时若连接尚未连接会**自动连接**；连接状态由插件自动维护，界面不提供手动连接/断开按钮。
- MySQL / PostgreSQL 使用**内置驱动（Bun.SQL）**，Redis 使用**内置驱动（Bun.RedisClient）**，S3 使用**内置驱动（Bun.S3Client）**，不需要另装 Node、`mysql.exe`、`psql`、`redis-cli`、`aws` 或 `mc`，也不提供系统客户端执行或下载安装。
- 写操作每次弹窗人工确认；只读连接直接拒绝写操作；只读命令/查询/对象读取直接执行。
- 右侧面板显示实时操作流（支持按连接 / 只看写过滤、点开看输出、清空显示）；审计记录脱敏保存在 Store（最多 500 条）。

## 安装

要求：OpenCode Desktop 2.6.x（插件契约 `1.22`，在 2.6.7 上实测）。

把插件目录放到 OpenCode 的本地插件目录（Windows 路径）：

```powershell
robocopy D:\Workspace\opencode-remote-ops `
  C:\Users\duanq\.config\opencode\plugins\opencode-remote-ops `
  package.json src gui README.md /MIR
```

`package.json` 的 `exports` 同时提供 `"."`（server 入口 `src/index.js`）与 `"./gui-experimental"`（`gui/plugin.toml`），OpenCode 会把本地目录识别为同时含 `server` 与 `gui` 特性的插件。Desktop 运行中改动 server 代码通常会自动热重载；**GUI 半边（`gui/`）在运行中原地覆盖文件不一定会重新加载**，首次安装或更新 GUI 文件后若面板未出现/无响应，请重启 Desktop（或在插件目录重新发现插件后）生效；重新发现/安装后 Desktop 可能弹出「启用插件 Remote Ops？」能力确认，需要用户点「启用」。

确认加载：

```powershell
& 'C:\Users\duanq\AppData\Local\Programs\ai.opencode.desktop\opencode-cli.exe' api plugin.list
```

输出中应能看到 `id: "remote-ops"`、`features: { server: true, gui: true }`、`state.status: "active"`。

## 使用

1. 在 OpenCode Desktop 右侧面板打开 **「远程操作」**（或命令面板执行 `Remote Ops: 切换面板` / 输入 `/remote-ops`）。主面板是操作流控制台，顶部只显示连接状态摘要和「连接管理」入口。
2. 点「连接管理」打开连接管理弹窗，再点「新建连接」填写连接信息（也可用命令面板 `Remote Ops: 管理连接` 直接打开）：
   - **SSH**：主机、端口、用户名、认证方式（私钥 PEM / 密码）；私钥口令可选。
   - **MySQL / PostgreSQL**：主机、端口、数据库名、用户名、密码；可选通过某个已配置的 SSH 连接做隧道（使用时若该 SSH 连接未连接会自动连接）。表单只包含连接字段，不显示执行引擎、驱动状态或客户端安装控件。
   - **Redis**：主机、端口（默认 `6379`）、数据库编号（默认 `0`）、用户名（可选，ACL）、密码（可选）；可选 SSH 隧道。
   - **S3**：Endpoint（可选，AWS 留空；S3 兼容服务填 `https://...`，可带路径如 Supabase 的 `/storage/v1/s3`）、Region（默认 `us-east-1`）、Bucket、Access Key ID、Secret Access Key、Session Token（可选，临时凭据）、Virtual Hosted Style 开关（默认关闭）。S3 直连 Endpoint，不显示端口/SSH 隧道，也不显示驱动或客户端控件。连接目标显示为 `bucket @ endpoint`（Endpoint 为空时显示 `bucket @ region`）。
   - 可打开「只读连接」开关；编辑时敏感字段留空表示保持原值。
   - 同一类型（SSH / MySQL / PostgreSQL / Redis / S3）下连接名称不能重复（忽略首尾空白和大小写）；不同类型允许同名。
3. 连接无需先手动连接：AI 调用工具时会自动连接并执行；面板只显示自动维护的连接状态，没有连接/断开按钮。
4. AI 可用的工具：
   - `remote_list_connections`：列出已保存连接的安全元数据（id、名称、类型、是否只读/已连接、目标摘要）。操作前应先用它拿 `connectionId`。
   - `ssh_exec(connectionId, command, timeoutSec?)`：只读命令直接执行；其余命令进入人工确认。`timeoutSec` 1..3600（默认 60）。
   - `db_query(connectionId, sql, maxRows?)`：只读 SQL 直接执行；写 SQL 进入人工确认。`maxRows` 1..200（默认 200）。
   - `db_schema(connectionId, table?)`：始终只读；不传表名列出表，传表名查看字段。
   - `redis_command(connectionId, args, timeoutSec?)`：`args` 为命令名与参数数组，如 `["GET", "user:1"]`、`["SET", "k", "v", "EX", "60"]`。只读白名单命令直接执行；其他命令进入人工确认；只读连接直接拒绝。`timeoutSec` 1..3600（默认 60）。
   - `s3_list(connectionId, prefix?, maxKeys?, startAfter?, timeoutSec?)`：**始终只读**。列出 S3 连接 Bucket 中的对象，`maxKeys` 1..200（默认 200），可选 `prefix` 前缀与 `startAfter` 游标；返回 `objects: N` 及每行 `key | size | lastModified | etag`，截断时标记 `truncated: true` 与下一页游标 `nextStartAfter`；输出上限约 64KB。
   - `s3_stat(connectionId, key, timeoutSec?)`：**始终只读**。查看单个对象的 `key/size/type/etag/lastModified`。
   - `s3_read(connectionId, key, offset?, maxBytes?, timeoutSec?)`：**始终只读**。`offset` ≥0（默认 0），`maxBytes` 1..65536（默认 65536，最多 64KB）。有效 UTF-8 返回文本；非 UTF-8 返回最多 256 字节的 `0x` 十六进制预览并标记 `binary: true`；超过 `maxBytes` 或预览截断时标记 `truncated: true`。截断边界处未读完的多字节 UTF-8 尾部会被裁掉（按完整字符返回文本）。空对象或 `offset` 到达/超过对象末尾返回 `bytesRead: 0` 与空文本。
   - `s3_write(connectionId, key, content, contentType?, timeoutSec?)`：写入 UTF-8 文本对象，`content` 最多 256K 字符（262144），可选 `contentType`（≤200 字符）。**需要人工确认**；只读连接直接拒绝。
   - `s3_delete(connectionId, key, timeoutSec?)`：删除单个对象。**需要人工确认**；只读连接直接拒绝。
   - `s3_presign(connectionId, key, method?, expiresIn?, timeoutSec?)`：生成预签名 URL。仅支持 `GET` / `HEAD`（默认 `GET`），`expiresIn` 60..604800 秒（默认 3600）。**按只读操作处理，免确认**；返回 `method/expiresIn/url`（URL 本身含临时签名，会作为工具结果交给 AI/用户展示，审计摘要仍会脱敏查询签名参数）。
   - 所有 S3 工具的 `timeoutSec` 为 1..3600（默认 60）；对象 `key`/`prefix`/`startAfter` ≤1024 字符且不含控制字符。
5. 写操作的确认弹窗出现时，点「执行」才会真正运行；点「拒绝」或关闭弹窗则不执行并记入审计。

### 面板行为

- 主面板（操作流控制台）：顶部为标题、连接状态摘要（如 `1 已连接 · 1 未连接 / 1 失败`）和「连接管理」按钮；有操作记录时出现筛选工具栏（按连接筛选、`只看写`、清空），连接筛选项显示为 `名称 · 类型`（如 `名称 · S3`）；操作流为平铺列表，每行显示状态点、命令/SQL/S3 摘要、状态、类型徽标（如 `S3`）、连接、退出码、耗时、时间，点击行头展开/收起输出与错误；底部显示进行中数量、操作/审计计数和「设置」按钮。空状态提供「添加连接」或「清除筛选」。
- 连接管理弹窗：把连接配置从主界面移出；列表显示状态点、名称、类型标签（`SSH` / `MySQL` / `PostgreSQL` / `Redis` / `S3`）、只读标记、目标地址、自动维护的状态说明（未连接自动连接/连接中/已连接/失败后下次自动重试），以及编辑、删除操作；「新建连接」进入内联表单，保存后返回列表，保存失败/系统凭据库不可用提示直接显示在弹窗内；没有手动连接/断开按钮。删除连接会同时删除系统凭据库里的密码/私钥/S3 密钥。
- 设置弹窗：开启/关闭「审计保存脱敏输出摘要」（最多 2000 字符脱敏输出），以及清空审计记录（需确认）。
- 操作流的「清空」只清空当前内存里的显示并复位筛选，不删除审计记录。

### 数据库、Redis 与 S3 驱动（仅内置 Bun）

- 插件 server 半边由 OpenCode 本地服务（`opencode-cli.exe`，Bun 运行时）加载，数据库使用 `Bun.SQL` 直接连接 MySQL / PostgreSQL，Redis 使用 `Bun.RedisClient` 连接，S3 使用 `Bun.S3Client`。用户不需要单独安装 Node、`mysql.exe`、`psql`、`redis-cli`、`aws` 或 `mc`；插件不探测、不启动也不安装任何系统客户端。本机实测 OpenCode 2.6.7 的 `opencode-cli.exe` 为 Bun 1.4.4 打包；`Bun.SQL` 的 MySQL 协议经信汇 MySQL + SSH 隧道实测通过。SSH 隧道仍由 GUI app 半边用 `ssh.exe -N -L 127.0.0.1:<port>` 在本机建立，server 半边连接该本地端口（仅 MySQL / PostgreSQL / Redis 使用；S3 直连 Endpoint，不复用 SSH 隧道）。
- 可用性检查：GUI 通过本地 RPC `driverStatus` 探测 `Bun.SQL`（MySQL/PostgreSQL）、`Bun.RedisClient`（Redis）与 `Bun.S3Client`（`s3` 字段）支持，并要求 `Servers.Endpoint().sameMachine === true`（无法确认或不同机时 fail-closed 视为不可用）。不可用时连接会明确报错「内置驱动不可用…」「内置 Redis 驱动不可用…」或「内置 S3 驱动不可用：当前 OpenCode server 不支持 Bun.S3Client 或不是本机 server。」，不会回退到系统客户端。
- SQL 连接与结果边界：创建 `Bun.SQL` 客户端时显式传入 URL 及 host/port/user/password/database（避免 `MYSQL_DATABASE` / `PGDATABASE` 等环境变量覆盖所选数据库），连接超时取 `timeoutSec`。取消/超时调用 `query.cancel()` 并以 `client.close({ timeout: 0 })` 强制关闭连接。结果在驱动侧限制为 `maxRows + 1` 行（让 server 输出标出截断）、单元格 ≤64K 字符、整批 ≤256K 字符，并向工具输出传递 `truncated` 标记。
- **Redis 驱动与安全策略**：每个探测/命令创建短连接，构造 `redis://[username[:password]@]host:port/database` 并设置 `connectionTimeout = timeoutSec * 1000`、`autoReconnect: false`、`enableOfflineQueue: false`、`enableAutoPipelining: false`；发送前显式 `connect()`，成功/失败/超时/取消（含连接阶段取消）后关闭客户端。返回的整数、字符串、nil、数组、对象、Binary/BigInt 会归一化为 JSON 安全文本并限制约 256K 字符（工具输出上限 64KB），`null` 显示 `(nil)`；可解码 UTF-8 的字节转为文本，否则转为 `0x` 十六进制摘要。单键 `GET` 在 Bun 支持时走 `getBuffer` 保留二进制原文；Bun 1.4.x 的通用 `send()` 会把 bulk string 按 UTF-8 解码，其他命令读取原始二进制可能包含替换字符（建议用于文本/JSON 数据）。错误会移除原始密码、URL 编码后的密码以及整个 URL userinfo 片段（包括仅密码认证的 `redis://:password@host`）。
- **Redis 只读白名单**：仅明确列入白名单的只读命令（`GET`/`MGET`/`SCAN`/`KEYS`/`TTL`/`TYPE`/`HGETALL`/`HRANDFIELD`/`LRANGE`/`SMEMBERS`/`ZRANGE`/`XLEN`/`INFO`/`PING` 等）免确认；其余命令（`SET`/`DEL`/`HSET`/`EVAL`/`FLUSHDB`/`CONFIG`/`ACL` 等）一律按写/敏感操作确认，只读连接直接拒绝。`CONFIG GET`、`MEMORY USAGE` 不列入白名单。`SUBSCRIBE`/`PSUBSCRIBE`/`MONITOR`/`BLPOP`/`BRPOP`/`MULTI`/`EXEC`/`WATCH`/`DISCARD` 等订阅、阻塞、事务命令直接拒绝；`XREAD BLOCK` 也拒绝，`XREAD` 无 `BLOCK` 需确认。Redis 命令仅支持单条请求-响应，每次探测/命令使用独立短连接，数据库编号由 URL 指定。
- **S3 驱动与显式配置**：每个 S3 操作创建独立 `Bun.S3Client`，显式传入 `accessKeyId`、`secretAccessKey`、`bucket`、`region`、`virtualHostedStyle`、解析后的显式 `endpoint`；未配置 `sessionToken` 时客户端选项携带 `sessionToken: false` 哨兵（不改变连接元数据/Store/Secrets，真正传给 Bun 前按运行时能力转换或隔离），非空时传配置字符串；**不读取 `S3_*` / `AWS_*` 环境变量作为配置**，不复用 SSH 隧道，客户端也没有需要关闭的持久连接。Endpoint 为空时始终显式传入 AWS 默认 Endpoint（路径风格 `https://s3.<region>.amazonaws.com`，Virtual Hosted Style `https://<bucket>.s3.<region>.amazonaws.com`），避免 Bun 回退到环境变量 Endpoint；自定义 Endpoint 仅支持 `http://`/`https://`、必须含主机名、不允许 userinfo/查询参数/片段（路径允许），保存时去掉末尾斜杠；启用 Virtual Hosted Style 时，若自定义 Endpoint 主机名尚未以 `<bucket>.` 开头，会在主机名前补上 `<bucket>.`（保留原协议、端口与路径），使请求和预签名 URL 正确包含 bucket。Region 默认 `us-east-1`；Bucket、Access Key ID、对象 key 等按服务端 RPC 规则校验（非空、无空白/控制字符、长度上限）。Bun 1.4.5 无法用选项关闭环境会话令牌回退（`false` 会抛 `TypeError`，`null`/`""` 仍回退）：驱动用本地 presign 探测 Bun 是否会把环境 `S3_SESSION_TOKEN`/`AWS_SESSION_TOKEN` 带入签名；若会，则把该次操作交给清理了 `S3_*`/`AWS_*` 环境变量、并以 `--no-env-file` 禁用 cwd `.env` 自动加载的隔离 Bun 子进程执行（显式参数经标准输入一次性按 UTF-8 解码传入），确保 presign URL 与请求不出现环境或 `.env` 的 `X-Amz-Security-Token` / 端点上回退；若 Bun 支持 `sessionToken: false` 哨兵则直接传该哨兵；若未来 Bun 把 `presign` 改为异步（Promise）导致无法同步探测，驱动 fail-closed 报错。
- **S3 读取边界**：`s3_read` 通过 `file.slice(offset, offset + maxBytes + 1)` 发 Range 请求（多读 1 字节判断是否截断）。有效 UTF-8 返回文本；截断边界处未完整的多字节 UTF-8 尾部会被裁掉并按完整字符计入 `bytesRead`。非 UTF-8 返回 `binary: true` 与最多 256 字节 `0x` 十六进制预览（超过 256 字节时预览末尾带 `…` 并标记 `truncated`）。真实 Bun `S3Client` 对不可满足的 Range（空对象或 `offset` 到达/超过对象末尾）会抛出 416/S3Error；驱动此时用 `stat` 确认对象大小并在上述范围内返回 `bytesRead: 0` 与空文本，其他读取错误仍原样上报。
- **S3 写/删除/预签名**：`s3_write` 仅写入 UTF-8 文本（≤262144 字符），可选 `Content-Type`；`s3_delete` 仅删除单个对象；两者与 `s3_presign` 均受连接只读开关约束（只读写/删除直接拒绝，不弹确认）。`s3_presign` 仅允许 `GET`/`HEAD`，按只读处理免确认；其返回 URL 包含 `X-Amz-Signature` / `X-Amz-Security-Token` 等查询参数，作为工具结果与操作流输出原样展示，但审计摘要与可选审计输出摘要会脱敏这些签名参数。Secret Access Key / Session Token 不会出现在工具入参、Store、操作摘要、审计或错误消息中。
- **S3 超时/取消与脱敏**：活跃请求按 `requestId` 跟踪；重复 `requestId` 直接报错；超时或 `s3Cancel` 立即返回 `timedOut` / `cancelled` 并忽略迟到结果（底层 HTTP 请求可能仍在服务端完成，Bun `S3Client` 不提供关闭/中止）。错误消息会移除 `secretAccessKey`、`sessionToken`（含 URL 编码形式）、Endpoint URL userinfo 以及 `X-Amz-Security-Token` / `X-Amz-Credential` / `X-Amz-Signature` 等凭据参数。各操作结果由 `formatS3Result` 输出紧凑文本，整体上限约 64KB（`truncated` 标记透传）。
- **S3 不支持项**：不提供 bucket 创建/删除、跨 bucket 操作、多段/大文件上传、二进制写入、对象复制/移动、版本控制/ACL/标签/生命周期、服务端加密配置（SSE）或自定义 TLS CA；不调用 `aws`/`mc` CLI，不复用 SSH 隧道。S3 兼容服务（AWS S3、MinIO、Cloudflare R2、阿里云 OSS、Supabase S3 等）按各自 Endpoint/Region/Bucket/Virtual Hosted Style 兼容性接入，特殊差异不在插件内适配。
- **MySQL 8 认证策略**：经 SSH 隧道或本机连接时目标为 loopback（`127.0.0.1` / `::1` / `localhost`），内置驱动启用 `allowPublicKeyRetrieval` 以支持 `caching_sha2_password` 冷缓存认证（传输由 SSH/本机保护）；直连远程 MySQL 明文连接不启用该选项，避免 RSA 公钥被中间人替换。此类默认 MySQL 8 账号可能认证失败，请使用 SSH 隧道或 `mysql_native_password` 账号；当前不提供 TLS CA UI。
- 旧版本保存的 `connections` 里可能带有 `driver` 字段；读取和保存时会忽略并丢弃，不影响连接使用。

## 安全模型

- **AI 不接触凭据**：工具入参只有连接 ID、命令/SQL/Redis 参数/S3 对象参数等；AI 可见的工具结果、job 队列、Store、审计与日志均不包含密码、私钥或 S3 Secret Access Key / Session Token。GUI app 半边会在执行单次探测/查询/Redis 命令/S3 操作前，经本地 OpenCode RPC `dbRun` / `redisRun` / `s3Run` 把本次连接参数（含临时密码或 S3 密钥）交给 server 进程的内存处理器，查询/超时/取消结束后释放；凭据不落盘、不写日志或审计，server 返回的错误会做密码/连接串/S3 密钥脱敏。内置驱动仅在 server 与桌面同机时启用。
- **自动连接**：工具操作已保存连接时会复用现有连接；若连接未连接/错误会按保存的凭据自动连接（SSH、MySQL/PostgreSQL、Redis、S3 及数据库/Redis 隧道的 SSH 连接均如此，最长等待约 30 秒），失败会把连接错误返回给 AI 并在卡片上显示，下次 AI 操作会自动重试。S3 连接探测通过 `s3Run` 执行 `list`（`maxKeys: 1`，`timeoutSec: 5`）。写操作仍在用户确认后才连接/执行；界面不提供手动连接/断开按钮。连接不存在或 GUI 无响应时工具仍会快速失败并提示（server 端有未认领超时兜底）。
- **写操作确认**：`classifyCommand` / `classifySql` / `classifyRedisCommand` 保守地把不确定的命令/SQL/Redis 命令视为写/敏感操作；S3 的 `s3_write` / `s3_delete` 固定需要确认，`s3_list` / `s3_stat` / `s3_read` / `s3_presign`（仅 GET/HEAD）固定按只读处理。GUI 对 `needsConfirm` 任务弹窗确认。只读连接会在不弹窗的情况下直接拒绝写操作。
- **只读分类是启发式的**：只用于决定是否跳过确认，不是沙箱。即使被分类为只读，命令仍以你的 SSH 用户权限在远端执行；只读连接禁止所有写分类操作，但只读命令/S3 读取仍可能读取敏感文件或对象（其输出会展示给 AI，审计摘要会脱敏，但操作流本身显示实际输出）。生产环境建议使用最小权限账号和只读连接。
- **凭据存储**：只通过 GUI 的 `Secrets` 服务读写（命名空间 `opencode.plugin.remote-ops`）。键名如 `conn.<id>.sshKey`、`conn.<id>.sshKey.1`…（长私钥按 UTF-8 字节安全切分为每片 ≤2000 字节，低于系统凭据库 2560 字节上限）、`conn.<id>.sshPassphrase`、`conn.<id>.sshPassword`、`conn.<id>.dbPassword`、`conn.<id>.s3SecretAccessKey`、`conn.<id>.s3SessionToken`（Session Token 可选）。超长值分片数记录在非敏感连接元数据 `sshKeyChunks` 中。系统凭据库不可用时拒绝保存带凭据的连接；读取 S3 连接缺少 Secret Access Key 时报错并提示重新编辑填写。
- **Store（明文 JSON/SQLite）**：只保存 `connections`（非敏感元数据：id、名称、类型、只读标记、目标、`sshTunnel`；Redis 用户名可选、数据库编号保存在 `dbName`；S3 保存 `s3Endpoint`、`s3Region`、`s3Bucket`、`s3AccessKeyId`、`s3VirtualHostedStyle`，不保存 Secret/Session Token）、`audit`（最近 500 条，摘要与可选输出摘要均经 `redactSecrets` 脱敏，输出摘要 ≤2000 字符）、`settings`（`saveOutputSummary`）。不包含任何凭据或客户端文件。
- **审计脱敏**：覆盖 `password=` / `PGPASSWORD=` / `MYSQL_PWD=`、`--password` 等参数、`Authorization: Bearer/Basic ...`、Bearer token、连接串 `scheme://user:pass@`、PEM 私钥块、SQL `IDENTIFIED BY`，以及 AWS/S3 凭据模式（`secretAccessKey` / `secret_access_key` / `AWS_SECRET_ACCESS_KEY`、`sessionToken` / `AWS_SESSION_TOKEN`、`X-Amz-Security-Token`、`X-Amz-Credential`、`X-Amz-Signature` 等查询参数）。
- **命令执行**：参数数组直传，不经过本地 shell；`ssh` 使用 `StrictHostKeyChecking=accept-new` 与插件数据目录下固定的 `known_hosts`（首次信任，指纹变化会被 OpenSSH 拒绝）。SSH 密码和私钥口令通过 GUI app 半边的 `Askpass` 服务回答提示；非密码提示（如 host key yes/no）回答取消。私钥认证优先使用临时私钥文件，用完即删；POSIX 上会 `chmod 600`，Windows 使用插件的临时目录并由 Win32-OpenSSH 读取。数据库/Redis 密码与 S3 密钥只经本地 `dbRun` / `redisRun` / `s3Run` RPC 临时传递；Redis 密码可留空。
- **结果与超时**：SSH 输出与数据库结果限制约 64KB、数据库最多 200 行、Redis 结果归一化文本约 64KB、S3 工具输出约 64KB；工具超时为 `timeoutSec + 30s`（覆盖自动连接耗时）；用户停止工具调用时通过 RPC 通知 GUI 杀掉 SSH 子进程，内置数据库/Redis/S3 操作会调用 `dbCancel` / `redisCancel` / `s3Cancel` 取消（S3 忽略迟到结果）；断开连接/删除连接/退出插件时杀掉相关子进程与隧道、关闭 Askpass listener，并取消活跃的内置驱动查询/Redis 命令/S3 操作。

## 系统依赖

- `ssh`（必须；Windows 可用系统自带 OpenSSH；SSH 命令与数据库/Redis SSH 隧道共用）。SSH 隧道始终由桌面侧的 `ssh.exe` 建立；S3 不使用 SSH 隧道。
- MySQL / PostgreSQL / Redis / S3：**不需要安装数据库客户端、`mysql.exe`、`psql`、`redis-cli`、`aws` 或 `mc`**，也不需要单独安装 Node。内置驱动运行在 OpenCode server 进程内（`opencode-cli.exe` 自带的 Bun 运行时 + `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client`）。插件不声明 `network` 能力，不会下载任何外部二进制。

## 开发与测试

```powershell
node --test        # 或 npm test
```

当前共 230 个测试（17 个测试文件），覆盖：读写分类（含 Redis 只读白名单/写命令/拒绝命令）、结果格式化与截断（含 `formatS3Result`）、schema SQL、分片、脱敏（含 Redis credential-bearing args 与仅密码 URL、AWS/S3 凭据参数与预签名 URL 查询签名）、审计裁剪、SSH 参数构造与连接校验；server 插件（mock ctx 的工具注册/确认/取消/超时/未连接失败/清理，S3 六工具输入校验、确认/只读分类、`s3Run`/`s3Cancel` 校验与脱敏、结果格式化/截断）；内置驱动（`Bun.SQL` 适配器注入测试：URL 编码、Bun 数组元数据列名/affectedRows、显式连接选项覆盖环境变量、loopback 公钥检索策略、结果行列/字符上限与 truncated、超时/取消强制关闭调用 `close({timeout:0})` 与竞态、错误脱敏、`driverStatus`/`dbRun`/`dbCancel` RPC 校验、maxRows、截断标记、catch 脱敏与清理；Redis 驱动：URL 编码/可选认证/IPv6/db index、connect-before-send、getBuffer 二进制 GET、`__proto__` 键保留、结果归一化与截断、超时/取消/同步失败关闭与连接阶段取消竞态、仅密码/编码 URL 脱敏、默认工厂；S3 驱动：显式客户端选项（始终解析显式 Endpoint：AWS 默认/自定义路径风格/自定义 Virtual Hosted Style 主机名补 bucket）与非法 Endpoint/userinfo/query/hash/末尾斜杠/默认 Region/Session Token/`virtualHostedStyle`、不继承 `S3_*`/`AWS_*` 环境变量（含真实 Bun 子进程回归：显式 Endpoint/Session Token、隔离环境令牌、VHS 主机与 list/presign 路径）、list/stat/read 文本与 UTF-8 边界/二进制 hex 预览/空对象与 offset 越界（含真实 Bun 416 后 stat 回退）/write/delete/presign、范围与字节上限、截断标记、错误脱敏、超时/取消/重复 requestId/工厂注入/无 `Bun.S3Client` 错误）；GUI 侧纯逻辑（连接校验/重名检测/旧 `driver` 字段忽略、Redis 校验与目标显示、S3 Endpoint/Region/Bucket/Access Key/Secret/Session Token/Virtual Hosted Style 校验与目标显示、格式化）；app 半边引擎（模拟宿主：保存/编辑/删除连接、凭据分片、S3 密钥存取与缺失报错、自动连接与并发共享探测、内置驱动可用性与同机关闭失败保护、`SELECT 1` 与 Redis `PING`/S3 `list` 探测、SSH 隧道端口映射、探测中取消、内置查询/超时/取消/错误/审计/表格输出/maxRows 传递、Redis 命令读写确认/只读拒绝/取消/类型不匹配/断开清理、S3 操作读写确认/只读拒绝/取消/超时/类型不匹配/断开/删除/卸载清理与预签名审计脱敏、连接探测、Askpass、读写确认、只读拒绝、取消、隧道自动连接与断开、已移除客户端管理请求被忽略、断开清理）；window 半边（操作流控制台、状态摘要、连接管理弹窗列表/表单校验/编辑/删除、Redis/S3 表单字段与无驱动/客户端控件、设置弹窗、写确认弹窗、筛选/展开/目录上报、编辑器 memo 焦点版本）。

目录结构：

```
src/index.js           server 插件入口（@opencode/plugin）
src/server.js          11 个工具注册（SSH/DB/Redis/S3）、RPC（poll/finish/driverStatus/dbRun/dbCancel/redisRun/redisCancel/s3Run/s3Cancel）、任务等待/超时/格式化
src/lib/               分类（SSH/SQL/Redis）、结果格式化（含 S3）、分片、schema SQL、任务队列、db-driver（Bun.SQL）、redis-driver（Bun.RedisClient）、s3-driver（Bun.S3Client）
gui/plugin.toml        GUI manifest（id=remote-ops, contract=1.22, capabilities=process/secrets/server-rpc）
gui/app.js             app 半边：连接/隧道/Askpass/RPC 轮询/凭据/审计/contract/内置驱动（DB/Redis/S3）调用与同机检查
gui/init.js            window 半边：面板、连接表单弹窗（SSH / MySQL / PostgreSQL / Redis / S3）、写确认、命令
gui/lib/               GUI 侧 CJS 纯逻辑（secrets/redact/audit/commands/schema/parse）
gui/package.json       {"type":"commonjs"}（仅供 Node 测试直接加载 GUI CJS 模块）
test/                  单元与宿主模拟测试（17 个文件，230 个测试）
docs/                  设计、实现计划与历史文档（系统客户端相关方案已废弃）
```

RPC（server 注册，GUI 调用）：

- `POST /api/rpc/remoteops/poll`：入参 `{ clientId, running, connected }`，返回 `{ requests, cancelled }`；返回体为 `{ output: ... }`（GUI 的 `unwrapRpc` 同时兼容解包/未解包）。
- `POST /api/rpc/remoteops/finish`：入参 `{ id, result }`，返回 `{ ok }`。
- `POST /api/rpc/remoteops/driverStatus`：入参 `{}`，返回 `{ builtin, mysql, postgres, redis, s3, runtime, version }`。
- `POST /api/rpc/remoteops/dbRun`：入参 `{ requestId, kind, host, port, username, password, database, sql, timeoutSec, maxRows? }`；返回 `{ columns, rows, affectedRows, error, cancelled, timedOut, truncated? }`（密码只用于该次本地调用，错误已脱敏）。
- `POST /api/rpc/remoteops/dbCancel`：入参 `{ requestId }`，返回 `{ ok }`。
- `POST /api/rpc/remoteops/redisRun`：入参 `{ requestId, host, port, username, password, database, args, timeoutSec }`；返回 `{ resultText, error, cancelled, timedOut, truncated? }`（密码只用于该次本地调用，错误已脱敏）。
- `POST /api/rpc/remoteops/redisCancel`：入参 `{ requestId }`，返回 `{ ok }`。
- `POST /api/rpc/remoteops/s3Run`：入参 `{ requestId, action, endpoint?, region, bucket, accessKeyId, secretAccessKey, sessionToken?, virtualHostedStyle?, timeoutSec, ...action 参数 }`。`action` 仅 `list|stat|read|write|delete|presign`（使用 `action`，不是 `op`）；`list` 接受 `prefix?`/`maxKeys?`/`startAfter?`，`stat`/`read`/`write`/`delete`/`presign` 必须带 `key`（`read` 另有 `offset?`/`maxBytes?`，`write` 另有 `content`/`contentType?`，`presign` 另有 `method?`/`expiresIn?`）；schema `additionalProperties: false` 并做长度/范围/Endpoint 校验。返回 `{ resultText, error, cancelled, timedOut, truncated? }`（S3 密钥只用于该次本地调用，错误已脱敏）。
- `POST /api/rpc/remoteops/s3Cancel`：入参 `{ requestId }`，返回 `{ ok }`。
- 事件 `rpc.remoteops.changed`（`{ reason }`）：队列有新任务时发出；GUI 主要依靠约 300ms 轮询，事件仅作唤醒优化。

## 已知限制与实测记录

- 在 OpenCode Desktop 2.6.7 上实测：本地插件目录混合包可被识别（`plugin.list` 显示 `server + gui`），server 工具注册成功；真实调用 `remote_list_connections` 由 GUI app 半边在约 0.3 秒内应答；插件重载后「信汇」显示未连接，直接调用 `ssh_exec` 自动连接（总计约 1.4 秒）并成功执行只读命令，随后状态变为已连接；`known_hosts` 已在插件数据目录创建；Win32-OpenSSH 接受 `UserKnownHostsFile=C:/...` 形式的路径与临时目录中的私钥文件。
- 内置驱动真实联调（OpenCode Desktop 2.6.7 / `opencode-cli.exe` Bun 1.4.4）：直接用「信汇」MySQL 连接（SSH 隧道）调用 `db_query(SHOW DATABASES)` 由内置 `Bun.SQL` 通过 `127.0.0.1:<隧道端口>` 成功返回 7 个库（`__recycle_bin__`、`information_schema`、`mysql`、`performance_schema`、`sys`、`xinhui`、`xinhui_book`）；`db_schema` 成功列出 `xinhui` 的 127 张表并在面板操作流展开输出；连接表单仅包含连接字段，无驱动/客户端控件。`maxRows` 截断标记在真实查询中验证通过。
- 内置驱动健壮性修复：取消/超时强制 `client.close({timeout:0})` 并将 `connectionTimeout` 设为 `timeoutSec`；同机校验 fail-closed（`Servers.Endpoint().sameMachine === true` 才启用内置驱动，缺服务/抛错/缺字段均显示不可用并拒绝连接，真机确认无需额外 `servers` capability）；读取 Bun SQL 数组上的 `columns`/`affectedRows` 元数据（空结果保留列名、写操作返回受影响行数）；显式传递连接字段避免 `MYSQL_DATABASE` 覆盖；loopback MySQL 启用 `allowPublicKeyRetrieval`；驱动侧结果行/字符上限并传递 `truncated`；server `dbRun` catch 路径补密码脱敏。
- Redis 真实 Bun 客户端路径已用本机 Bun（1.4.5）连接本地 RESP mock 服务验证：可选用户名/密码/db index 的 URL、`HELLO 3 AUTH` + `SELECT` 自动握手、`PING`/`GET`/`SET`/nil 结果、大结果截断以及超时关闭均通过；运行中的 `opencode-cli.exe`（Bun 1.4.4）实测 `driverStatus` 返回 `redis: true`，并通过 RPC `redisRun` 对本地 mock 返回 `PING → "PONG"`、`GET → "alice"`。
- **S3 真实 Bun 驱动 + mock S3 HTTP 验证（2026-12-23）**：用本机 Bun 1.4.5 启动本地 mock S3 HTTP 服务（支持 ListObjectsV2 XML、HEAD、GET 含 Range、PUT、DELETE），通过 `src/lib/s3-driver.js` 默认工厂（真实 `Bun.S3Client`）完成 26 项检查全部通过：显式 Endpoint/Region/Bucket/AccessKey/Secret/SessionToken/VirtualHostedStyle 生效且忽略 `AWS_*/S3_*` 环境变量；`list`（prefix/maxKeys/startAfter/truncated/nextStartAfter）、`stat`、文本/ASCII Range/二进制 hex/二进制 Range/Unicode 写入与截断 UTF-8 尾部裁剪/空对象/offset 到达或超过 EOF 的 `s3_read`、Unicode key 与非 ASCII 内容 `s3_write`、预签名 GET/HEAD（签名、`X-Amz-Expires`、Region、Session Token）、`s3_delete`、超时/取消/重复 requestId 不挂起、连接失败返回错误。验证中发现并修复：真实 Bun `S3Client` 对空对象或越界 Range 收到 416 时抛出 `S3Error`（`slice.bytes()` 失败），驱动现通过 `stat` 确认对象大小后返回空读取结果，其余读取错误原样上报（新增单测与真实 mock 复测通过）。运行中的 `opencode-cli.exe`（Bun 1.4.4）实测 `driverStatus.s3 === true`，并通过 RPC `s3Run`/`s3Cancel` 对 mock 完成 13 项检查全部通过：list/stat/read 文本/二进制/空对象/write/readback/presign/delete/错误不含密钥/超时/取消。
- **S3 真实 Desktop 界面验证（2026-12-23）**：平铺同步 `gui/`、`src/`、`package.json` 到本机插件目录，通过 UIA 点击插件信任弹窗「启用」后，打开「连接管理 → 新建连接」，类型下拉包含 `SSH`、`MySQL`、`PostgreSQL`、`Redis`、`S3`；选择 `S3` 后表单显示 Endpoint、Region（默认 `us-east-1`）、Bucket、Access Key ID、Secret Access Key、Session Token、Virtual Hosted Style 开关，且不显示端口、SSH 隧道或任何驱动/客户端控件。未保存任何 S3 连接，已有两条连接（SSH、MySQL）保持不变；S3 连接列表类型标签 `S3`、目标 `bucket @ endpoint`/`bucket @ region` 与筛选标签 `名称 · S3` 由宿主模拟测试与真实 Form 检查覆盖（真机未创建真实 S3 连接以验证操作流筛选标签）。本机没有真实 AWS/S3 兼容服务账号，未做真实 S3 服务端到端；真实写/删除人工确认与只读拒绝由宿主模拟测试覆盖。
- PostgreSQL 本机无服务，未做真实 PG 端到端；Redis 本机无真实服务（仅 RESP mock 与单元/宿主模拟）；真实写操作未在生产库执行（写确认/只读拒绝/取消由宿主模拟测试覆盖）。
- PowerShell 下调用 `opencode-cli api` 传 JSON 时注意引号转义（例如 `--data '{\"input\":{}}'`）；RPC 请求体必须是 `{"input":{...}}`。
- 在 POSIX 上的 `chmod 600`、Keychain/Secret Service 后端未在本次 Windows 环境实测；代码路径按契约实现。
- 内置驱动直连远程 MySQL 8 默认 `caching_sha2_password` 账号且服务端未启用 TLS 时，因未开启 `allowPublicKeyRetrieval` 可能认证失败（这是为避免明文连接下 RSA 公钥被替换的有意限制）；请使用 SSH 隧道或 `mysql_native_password` 账号。
- 只读分类只覆盖常见命令/SQL 白名单，未列出的程序或 SQL 一律按写操作处理（会要求确认），不会误放行；S3 工具例外地按动作固定分类（`s3_write`/`s3_delete` 写，其余只读）。
- S3 限制：不支持 bucket 创建/删除、跨 bucket、多段上传、二进制写入、对象复制/移动、版本/ACL/标签、服务端加密配置、自定义 TLS CA 或 SSH 隧道；Bun `S3Client` 无关闭/中止接口，超时/取消后底层 HTTP 请求可能仍在服务端完成；自定义 Endpoint + Virtual Hosted Style 遵循 Bun 1.4.x 原生行为（不自动拼接 bucket 子域），建议自定义 Endpoint 使用路径风格。
- 多工作区：window 半边会把窗口当前路由目录上报给 app 半边，app 对已知目录分别轮询 server 插件实例；没有窗口打开时任务会在未认领超时后失败并提示打开面板。
