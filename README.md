# opencode-remote-ops

OpenCode Desktop 插件：在右侧面板安全管理 **SSH / MySQL / PostgreSQL** 连接，并让 AI 通过工具执行远端 SSH 命令、SQL 查询和表结构查看。

- 零第三方运行时依赖（server 半边只用 Node 内置模块与 OpenCode server 自带 Bun 运行时的 `Bun.SQL`；GUI 半边为 CommonJS + Psychoscript 运行时）。
- 凭据（私钥、口令、密码）只存系统凭据库（OS Keychain / Windows Credential Manager / Secret Service），**不写入 Store，也不出现在发给 AI 的结果里**；内置数据库驱动执行查询时，密码仅经本地 RPC 临时传给 server 进程（不落盘、不写日志/审计）。
- AI 调用工具时若连接尚未连接会**自动连接**；连接状态由插件自动维护，界面不提供手动连接/断开按钮。
- MySQL / PostgreSQL 统一由**内置驱动（Bun.SQL）**执行，不需要另装 Node、`mysql.exe` 或 `psql`，也不提供系统客户端执行或下载安装。
- 写操作每次弹窗人工确认；只读连接直接拒绝写操作；只读命令/查询直接执行。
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
   - **MySQL / PostgreSQL**：主机、端口、数据库名、用户名、密码；可选通过某个已配置的 SSH 连接做隧道（使用时若该 SSH 连接未连接会自动连接）。表单只显示内置驱动状态（可用 / 不可用 / 检测中），没有执行引擎选择或客户端安装控件。
   - 可打开「只读连接」开关；编辑时敏感字段留空表示保持原值。
   - 同一类型（SSH / MySQL / PostgreSQL）下连接名称不能重复（忽略首尾空白和大小写）；不同类型允许同名。
3. 连接无需先手动连接：AI 调用工具时会自动连接并执行；面板只显示自动维护的连接状态，没有连接/断开按钮。
4. AI 可用的工具：
   - `remote_list_connections`：列出已保存连接的安全元数据（id、名称、类型、是否只读/已连接、目标摘要）。操作前应先用它拿 `connectionId`。
   - `ssh_exec(connectionId, command, timeoutSec?)`：只读命令直接执行；其余命令进入人工确认。`timeoutSec` 1..3600（默认 60）。
   - `db_query(connectionId, sql, maxRows?)`：只读 SQL 直接执行；写 SQL 进入人工确认。`maxRows` 1..200（默认 200）。
   - `db_schema(connectionId, table?)`：始终只读；不传表名列出表，传表名查看字段。
5. 写操作的确认弹窗出现时，点「执行」才会真正运行；点「拒绝」或关闭弹窗则不执行并记入审计。

### 面板行为

- 主面板（操作流控制台）：顶部为标题、连接状态摘要（如 `1 已连接 · 1 未连接 / 1 失败`）和「连接管理」按钮；有操作记录时出现筛选工具栏（按连接筛选、`只看写`、清空）；操作流为平铺列表，每行显示状态点、命令/SQL 摘要、状态、类型、连接、退出码、耗时、时间，点击行头展开/收起输出与错误；底部显示进行中数量、操作/审计计数和「设置」按钮。空状态提供「添加连接」或「清除筛选」。
- 连接管理弹窗：把连接配置从主界面移出；列表显示状态点、名称、类型、只读标记、目标地址、自动维护的状态说明（未连接自动连接/连接中/已连接/失败后下次自动重试），以及编辑、删除操作；「新建连接」进入内联表单，保存后返回列表，保存失败/系统凭据库不可用提示直接显示在弹窗内；没有手动连接/断开按钮。删除连接会同时删除系统凭据库里的密码/私钥。
- 设置弹窗：开启/关闭「审计保存脱敏输出摘要」（最多 2000 字符脱敏输出），以及清空审计记录（需确认）。
- 操作流的「清空」只清空当前内存里的显示并复位筛选，不删除审计记录。

### 数据库驱动（仅内置 Bun.SQL）

- 插件 server 半边由 OpenCode 本地服务（`opencode-cli.exe`，Bun 运行时）加载，数据库统一使用 `Bun.SQL` 直接连接 MySQL / PostgreSQL。用户不需要单独安装 Node、`mysql.exe` 或 `psql`；插件不探测、不启动也不安装任何数据库系统客户端。本机实测 OpenCode 2.6.7 的 `opencode-cli.exe` 为 Bun 1.4.4 打包；`Bun.SQL` 的 MySQL 协议经信汇 MySQL + SSH 隧道实测通过。SSH 隧道仍由 GUI app 半边用 `ssh.exe -N -L 127.0.0.1:<port>` 在本机建立，server 半边连接该本地端口。
- 可用性检查：GUI 通过本地 RPC `driverStatus` 探测 `Bun.SQL` 及 MySQL / PostgreSQL 支持，并要求 `Servers.Endpoint().sameMachine === true`（无法确认或不同机时 fail-closed 视为不可用）。不可用时连接会明确报错「内置驱动不可用：当前 OpenCode server 不支持 Bun.SQL 或不是本机 server。」，不会回退到系统客户端。
- 连接与结果边界：创建 `Bun.SQL` 客户端时显式传入 URL 及 host/port/user/password/database（避免 `MYSQL_DATABASE` / `PGDATABASE` 等环境变量覆盖所选数据库），连接超时取 `timeoutSec`。取消/超时调用 `query.cancel()` 并以 `client.close({ timeout: 0 })` 强制关闭连接。结果在驱动侧限制为 `maxRows + 1` 行（让 server 输出标出截断）、单元格 ≤64K 字符、整批 ≤256K 字符，并向工具输出传递 `truncated` 标记。
- **MySQL 8 认证策略**：经 SSH 隧道或本机连接时目标为 loopback（`127.0.0.1` / `::1` / `localhost`），内置驱动启用 `allowPublicKeyRetrieval` 以支持 `caching_sha2_password` 冷缓存认证（传输由 SSH/本机保护）；直连远程 MySQL 明文连接不启用该选项，避免 RSA 公钥被中间人替换。此类默认 MySQL 8 账号可能认证失败，请使用 SSH 隧道或 `mysql_native_password` 账号；当前不提供 TLS CA UI。
- 旧版本保存的 `connections` 里可能带有 `driver` 字段；读取和保存时会忽略并丢弃，不影响连接使用。

## 安全模型

- **AI 不接触凭据**：工具入参只有连接 ID、命令/SQL 等；AI 可见的工具结果、job 队列、Store、审计与日志均不包含密码或私钥。GUI app 半边会在执行单次探测/查询前，经本地 OpenCode RPC `dbRun` 把本次数据库连接参数（含临时密码）交给 server 进程的内存处理器，查询/超时/取消结束后释放；密码不落盘、不写日志或审计，server 返回的错误会做密码/连接串脱敏。内置驱动仅在 server 与桌面同机时启用。
- **自动连接**：工具操作已保存连接时会复用现有连接；若连接未连接/错误会按保存的凭据自动连接（SSH、数据库及隧道的 SSH 连接均如此，最长等待约 30 秒），失败会把连接错误返回给 AI 并在卡片上显示，下次 AI 操作会自动重试。写操作仍在用户确认后才连接/执行；界面不提供手动连接/断开按钮。连接不存在或 GUI 无响应时工具仍会快速失败并提示（server 端有未认领超时兜底）。
- **写操作确认**：`classifyCommand` / `classifySql` 保守地把不确定的命令/SQL 视为写操作；GUI 对 `needsConfirm` 任务弹窗确认。只读连接会在不弹窗的情况下直接拒绝写操作。
- **只读分类是启发式的**：只用于决定是否跳过确认，不是沙箱。即使被分类为只读，命令仍以你的 SSH 用户权限在远端执行；只读连接禁止所有写分类操作，但只读命令仍可能读取敏感文件（其输出会展示给 AI，审计摘要会脱敏，但操作流本身显示实际输出）。生产环境建议使用最小权限账号和只读连接。
- **凭据存储**：只通过 GUI 的 `Secrets` 服务读写（命名空间 `opencode.plugin.remote-ops`）。键名如 `conn.<id>.sshKey`、`conn.<id>.sshKey.1`…（长私钥按 UTF-8 字节安全切分为每片 ≤2000 字节，低于系统凭据库 2560 字节上限）、`conn.<id>.sshPassphrase`、`conn.<id>.sshPassword`、`conn.<id>.dbPassword`。超长值分片数记录在非敏感连接元数据 `sshKeyChunks` 中。系统凭据库不可用时拒绝保存带凭据的连接。
- **Store（明文 JSON/SQLite）**：只保存 `connections`（非敏感元数据：id、名称、类型、只读标记、目标、`sshTunnel`）、`audit`（最近 500 条，摘要与可选输出摘要均经 `redactSecrets` 脱敏，输出摘要 ≤2000 字符）、`settings`（`saveOutputSummary`）。不包含任何凭据或客户端文件。
- **审计脱敏**：覆盖 `password=` / `PGPASSWORD=` / `MYSQL_PWD=`、`--password` 等参数、`Authorization: Bearer/Basic ...`、Bearer token、连接串 `scheme://user:pass@`、PEM 私钥块、SQL `IDENTIFIED BY` 等。
- **命令执行**：参数数组直传，不经过本地 shell；`ssh` 使用 `StrictHostKeyChecking=accept-new` 与插件数据目录下固定的 `known_hosts`（首次信任，指纹变化会被 OpenSSH 拒绝）。SSH 密码和私钥口令通过 GUI app 半边的 `Askpass` 服务回答提示；非密码提示（如 host key yes/no）回答取消。私钥认证优先使用临时私钥文件，用完即删；POSIX 上会 `chmod 600`，Windows 使用插件的临时目录并由 Win32-OpenSSH 读取。数据库密码只经本地 `dbRun` RPC 临时传递。
- **结果与超时**：SSH 输出与数据库结果限制约 64KB、数据库最多 200 行；工具超时为 `timeoutSec + 30s`（覆盖自动连接耗时）；用户停止工具调用时通过 RPC 通知 GUI 杀掉 SSH 子进程，内置驱动查询会调用 `dbCancel` 取消并关闭连接；断开连接/删除连接/退出插件时杀掉相关子进程与隧道、关闭 Askpass listener，并取消活跃的内置驱动查询。

## 系统依赖

- `ssh`（必须；Windows 可用系统自带 OpenSSH；SSH 命令与数据库 SSH 隧道共用）。SSH 隧道始终由桌面侧的 `ssh.exe` 建立。
- MySQL / PostgreSQL：**不需要安装数据库客户端、`mysql.exe` 或 `psql`**，也不需要单独安装 Node。内置驱动运行在 OpenCode server 进程内（`opencode-cli.exe` 自带的 Bun 运行时 + `Bun.SQL`）。插件不声明 `network` 能力，不会下载任何外部二进制。

## 开发与测试

```powershell
node --test        # 或 npm test
```

当前共 134 个测试（15 个测试文件），覆盖：读写分类、结果格式化与截断、schema SQL、分片、脱敏、审计裁剪、SSH 参数构造与连接校验；server 插件（mock ctx 的工具注册/确认/取消/超时/未连接失败/清理）；内置驱动（`Bun.SQL` 适配器注入测试：URL 编码、Bun 数组元数据列名/affectedRows、显式连接选项覆盖环境变量、loopback 公钥检索策略、结果行列/字符上限与 truncated、超时/取消强制关闭调用 `close({timeout:0})` 与竞态、错误脱敏、`driverStatus`/`dbRun`/`dbCancel` RPC 校验、maxRows、截断标记、catch 脱敏与清理）；GUI 侧纯逻辑（连接校验/重名检测/旧 `driver` 字段忽略、格式化）；app 半边引擎（模拟宿主：保存/编辑/删除连接、凭据分片、自动连接与并发共享探测、内置驱动可用性与同机关闭失败保护、`SELECT 1` 与 SSH 隧道端口探测、内置查询/超时/取消/错误/审计/表格输出/maxRows 传递、连接探测、Askpass、读写确认、只读拒绝、取消、隧道自动连接与断开、已移除客户端管理请求被忽略、断开清理）；window 半边（操作流控制台、状态摘要、连接管理弹窗列表/表单校验/编辑/删除、仅内置驱动状态显示、设置弹窗、写确认弹窗、筛选/展开/目录上报、编辑器 memo 焦点版本）。

目录结构：

```
src/index.js           server 插件入口（@opencode/plugin）
src/server.js          工具注册、RPC（poll/finish/driverStatus/dbRun/dbCancel）、任务等待/超时/格式化
src/lib/               分类、结果格式化、分片、schema SQL、任务队列、db-driver（Bun.SQL 内置驱动）
gui/plugin.toml        GUI manifest（id=remote-ops, contract=1.22, capabilities=process/secrets/server-rpc）
gui/app.js             app 半边：连接/隧道/Askpass/RPC 轮询/凭据/审计/contract/内置驱动调用与同机检查
gui/init.js            window 半边：面板、连接表单弹窗（仅内置驱动状态）、写确认、命令
gui/lib/               GUI 侧 CJS 纯逻辑（secrets/redact/audit/commands/schema/parse）
gui/package.json       {"type":"commonjs"}（仅供 Node 测试直接加载 GUI CJS 模块）
test/                  单元与宿主模拟测试（15 个文件，134 个测试）
docs/                  历史设计与实现文档（系统客户端相关方案已废弃）
```

RPC（server 注册，GUI 调用）：

- `POST /api/rpc/remoteops/poll`：入参 `{ clientId, running, connected }`，返回 `{ requests, cancelled }`；返回体为 `{ output: ... }`（GUI 的 `unwrapRpc` 同时兼容解包/未解包）。
- `POST /api/rpc/remoteops/finish`：入参 `{ id, result }`，返回 `{ ok }`。
- `POST /api/rpc/remoteops/driverStatus`：入参 `{}`，返回 `{ builtin, mysql, postgres, runtime, version }`。
- `POST /api/rpc/remoteops/dbRun`：入参 `{ requestId, kind, host, port, username, password, database, sql, timeoutSec, maxRows? }`；返回 `{ columns, rows, affectedRows, error, cancelled, timedOut, truncated? }`（密码只用于该次本地调用，错误已脱敏）。
- `POST /api/rpc/remoteops/dbCancel`：入参 `{ requestId }`，返回 `{ ok }`。
- 事件 `rpc.remoteops.changed`（`{ reason }`）：队列有新任务时发出；GUI 主要依靠约 300ms 轮询，事件仅作唤醒优化。

## 已知限制与实测记录

- 在 OpenCode Desktop 2.6.7 上实测：本地插件目录混合包可被识别（`plugin.list` 显示 `server + gui`），server 工具注册成功；真实调用 `remote_list_connections` 由 GUI app 半边在约 0.3 秒内应答；插件重载后「信汇」显示未连接，直接调用 `ssh_exec` 自动连接（总计约 1.4 秒）并成功执行只读命令，随后状态变为已连接；`known_hosts` 已在插件数据目录创建；Win32-OpenSSH 接受 `UserKnownHostsFile=C:/...` 形式的路径与临时目录中的私钥文件。
- 内置驱动真实联调（OpenCode Desktop 2.6.7 / `opencode-cli.exe` Bun 1.4.4）：直接用「信汇」MySQL 连接（SSH 隧道）调用 `db_query(SHOW DATABASES)` 由内置 `Bun.SQL` 通过 `127.0.0.1:<隧道端口>` 成功返回 7 个库（`__recycle_bin__`、`information_schema`、`mysql`、`performance_schema`、`sys`、`xinhui`、`xinhui_book`）；`db_schema` 成功列出 `xinhui` 的 127 张表并在面板操作流展开输出；连接表单显示 `内置驱动：可用`。`maxRows` 截断标记在真实查询中验证通过。
- 内置驱动健壮性修复：取消/超时强制 `client.close({timeout:0})` 并将 `connectionTimeout` 设为 `timeoutSec`；同机校验 fail-closed（`Servers.Endpoint().sameMachine === true` 才启用内置驱动，缺服务/抛错/缺字段均显示不可用并拒绝连接，真机确认无需额外 `servers` capability）；读取 Bun SQL 数组上的 `columns`/`affectedRows` 元数据（空结果保留列名、写操作返回受影响行数）；显式传递连接字段避免 `MYSQL_DATABASE` 覆盖；loopback MySQL 启用 `allowPublicKeyRetrieval`；驱动侧结果行/字符上限并传递 `truncated`；server `dbRun` catch 路径补密码脱敏。
- PostgreSQL 本机无服务，未做真实 PG 端到端；真实写操作未执行（写确认/只读拒绝/取消由宿主模拟测试覆盖）。
- PowerShell 下调用 `opencode-cli api` 传 JSON 时注意引号转义；RPC 请求体必须是 `{"input":{...}}`。
- 在 POSIX 上的 `chmod 600`、Keychain/Secret Service 后端未在本次 Windows 环境实测；代码路径按契约实现。
- 内置驱动直连远程 MySQL 8 默认 `caching_sha2_password` 账号且服务端未启用 TLS 时，因未开启 `allowPublicKeyRetrieval` 可能认证失败（这是为避免明文连接下 RSA 公钥被替换的有意限制）；请使用 SSH 隧道或 `mysql_native_password` 账号。
- 只读分类只覆盖常见命令/SQL 白名单，未列出的程序或 SQL 一律按写操作处理（会要求确认），不会误放行。
- 多工作区：window 半边会把窗口当前路由目录上报给 app 半边，app 对已知目录分别轮询 server 插件实例；没有窗口打开时任务会在未认领超时后失败并提示打开面板。
