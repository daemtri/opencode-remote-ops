# opencode-remote-ops

OpenCode Desktop 插件：在右侧面板安全管理 **SSH / MySQL / PostgreSQL** 连接，并让 AI 通过工具执行远端 SSH 命令、SQL 查询和表结构查看。

- 零第三方运行时依赖（server 半边只用 Node 内置模块；GUI 半边为 CommonJS + Psychoscript 运行时）。
- 凭据（私钥、口令、密码）只存系统凭据库（OS Keychain / Windows Credential Manager / Secret Service），**不写入 Store，也不出现在发给 AI 的结果里**。
- AI 调用工具时若连接尚未连接会**自动连接**；连接状态由插件自动维护，界面不提供手动连接/断开按钮。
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
   - **MySQL / PostgreSQL**：主机、端口、数据库名、用户名、密码；可选通过某个已配置的 SSH 连接做隧道（使用时若该 SSH 连接未连接会自动连接）。
   - 可打开「只读连接」开关；编辑时敏感字段留空表示保持原值。
3. 连接无需先手动连接：AI 调用工具时会自动连接并执行；面板卡片只显示自动维护的连接状态，没有连接/断开按钮。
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

## 安全模型

- **AI 不接触凭据**：工具入参只有连接 ID、命令/SQL 等；server 半边只负责排队任务、分类读写、与 GUI 通过 RPC 通信，永远拿不到密码或私钥。
- **自动连接**：工具操作已保存连接时会复用现有连接；若连接未连接/错误会按保存的凭据自动连接（SSH、数据库及隧道的 SSH 连接均如此，最长等待约 30 秒），失败会把连接错误返回给 AI 并在卡片上显示，下次 AI 操作会自动重试。写操作仍在用户确认后才连接/执行；界面不提供手动连接/断开按钮。连接不存在或 GUI 无响应时工具仍会快速失败并提示（server 端有未认领超时兜底）。
- **写操作确认**：`classifyCommand` / `classifySql` 保守地把不确定的命令/SQL 视为写操作；GUI 对 `needsConfirm` 任务弹窗确认。只读连接会在不弹窗的情况下直接拒绝写操作。
- **只读分类是启发式的**：只用于决定是否跳过确认，不是沙箱。即使被分类为只读，命令仍以你的 SSH 用户权限在远端执行；只读连接禁止所有写分类操作，但只读命令仍可能读取敏感文件（其输出会展示给 AI，审计摘要会脱敏，但操作流本身显示实际输出）。生产环境建议使用最小权限账号和只读连接。
- **凭据存储**：只通过 GUI 的 `Secrets` 服务读写（命名空间 `opencode.plugin.remote-ops`）。键名如 `conn.<id>.sshKey`、`conn.<id>.sshKey.1`…（长私钥按 UTF-8 字节安全切分为每片 ≤2000 字节，低于系统凭据库 2560 字节上限）、`conn.<id>.sshPassphrase`、`conn.<id>.sshPassword`、`conn.<id>.dbPassword`。超长值分片数记录在非敏感连接元数据 `sshKeyChunks` 中。系统凭据库不可用时拒绝保存带凭据的连接。
- **Store（明文 JSON/SQLite）**：只保存 `connections`（非敏感元数据）、`audit`（最近 500 条，摘要与可选输出摘要均经 `redactSecrets` 脱敏，输出摘要 ≤2000 字符）、`settings`（`saveOutputSummary`）。
- **审计脱敏**：覆盖 `password=` / `PGPASSWORD=` / `MYSQL_PWD=`、`--password` 等参数、`Authorization: Bearer/Basic ...`、Bearer token、连接串 `scheme://user:pass@`、PEM 私钥块、SQL `IDENTIFIED BY` 等。
- **命令执行**：参数数组直传，不经过本地 shell；`ssh` 使用 `StrictHostKeyChecking=accept-new` 与插件数据目录下固定的 `known_hosts`（首次信任，指纹变化会被 OpenSSH 拒绝）。SSH 密码和私钥口令通过 GUI app 半边的 `Askpass` 服务回答提示；非密码提示（如 host key yes/no）回答取消。私钥认证优先使用临时私钥文件，用完即删；POSIX 上会 `chmod 600`，Windows 使用插件的临时目录并由 Win32-OpenSSH 读取。数据库密码只通过环境变量 `MYSQL_PWD` / `PGPASSWORD` 传给客户端，不放在命令行参数里。
- **结果与超时**：SSH 输出与数据库结果限制约 64KB、数据库最多 200 行；工具超时为 `timeoutSec + 30s`（覆盖自动连接耗时）；用户停止工具调用时通过 RPC 通知 GUI 杀掉子进程；断开连接/删除连接/退出插件时杀掉相关子进程与隧道并关闭 Askpass listener。

## 系统依赖

本机需要安装并能在 `PATH` 中找到对应客户端（Windows 下程序名自动加 `.exe`）：

- `ssh`（Windows 可用系统自带 OpenSSH；隧道与命令执行共用）
- `mysql`（MySQL 连接）
- `psql`（PostgreSQL 连接）

缺失或无法启动时，工具结果会给出类似「未找到或无法启动 mysql 客户端（mysql.exe）……请确认已安装并加入 PATH」的明确错误，不会静默失败。

MySQL 调用参数：`mysql --batch --default-character-set=utf8mb4 --connect-timeout=10 -h <host> -P <port> -u <user> -D <db> -e <sql>`（密码经 `MYSQL_PWD` 环境变量）。

PostgreSQL 调用参数：`psql -X -q --csv -v ON_ERROR_STOP=1 -h <host> -p <port> -U <user> -d <db> -c <sql>`（密码经 `PGPASSWORD`，另设 `PGCONNECT_TIMEOUT=10`、`PGCLIENTENCODING=UTF8`）。

## 开发与测试

```powershell
node --test        # 或 npm test
```

当前共 106 个测试，覆盖：读写分类、mysql/psql 解析与格式化、schema SQL、分片、脱敏、审计裁剪、命令参数构造与连接校验、server 插件（mock ctx 的工具注册/确认/取消/超时/未连接失败/清理）、GUI 侧纯逻辑、app 半边引擎（模拟宿主：保存/编辑/删除连接、凭据分片、自动连接与并发共享探测、连接失败处理、连接探测、Askpass、读写确认、只读拒绝、审计、取消、超时、隧道自动连接、断开清理）、window 半边（操作流控制台、状态摘要、连接管理弹窗列表/表单校验/编辑/删除、设置弹窗、写确认弹窗、筛选/展开/目录上报、编辑器 memo 焦点版本）。

目录结构：

```
src/index.js           server 插件入口（@opencode/plugin）
src/server.js          工具注册、RPC 定义、任务等待/超时/格式化
src/lib/               分类、解析、分片、schema SQL、任务队列
gui/plugin.toml        GUI manifest（id=remote-ops, contract=1.22）
gui/app.js             app 半边：连接/进程/隧道/Askpass/RPC 轮询/凭据/审计/contract
gui/init.js            window 半边：面板、连接表单弹窗、写确认、命令
gui/lib/               GUI 侧 CJS 纯逻辑（secrets/redact/audit/commands/schema/parse）
gui/package.json       {"type":"commonjs"}（仅供 Node 测试直接加载 GUI CJS 模块）
test/                  单元与宿主模拟测试
```

RPC（server 注册，GUI 调用）：

- `POST /api/rpc/remoteops/poll`：入参 `{ clientId, running, connected }`，返回 `{ requests, cancelled }`；返回体为 `{ output: ... }`（GUI 的 `unwrapRpc` 同时兼容解包/未解包）。
- `POST /api/rpc/remoteops/finish`：入参 `{ id, result }`，返回 `{ ok }`。
- 事件 `rpc.remoteops.changed`（`{ reason }`）：队列有新任务时发出；GUI 主要依靠约 300ms 轮询，事件仅作唤醒优化。

## 已知限制与实测记录

- 在 OpenCode Desktop 2.6.7 上实测：本地插件目录混合包可被识别（`plugin.list` 显示 `server + gui`），server 工具注册成功；真实调用 `remote_list_connections` 由 GUI app 半边在约 0.3 秒内应答；插件重载后「信汇」显示未连接，直接调用 `ssh_exec` 自动连接（总计约 1.4 秒）并成功执行只读命令，随后状态变为已连接；`known_hosts` 已在插件数据目录创建；Win32-OpenSSH 接受 `UserKnownHostsFile=C:/...` 形式的路径与临时目录中的私钥文件。
- 本机只装了 `ssh.exe`，未安装 `mysql` / `psql`，因此真实数据库连接未在本机端到端跑通（缺失客户端的错误路径、隧道自动连接与参数构造由测试覆盖）。真实 SSH 自动连接与只读命令已对「信汇」实测通过；写确认与只读拒绝已通过模拟宿主测试，面板 UI 视觉按实际使用确认。
- PowerShell 下调用 `opencode-cli api` 传 JSON 时注意引号转义；RPC 请求体必须是 `{"input":{...}}`。
- 在 POSIX 上的 `chmod 600` 与 Keychain/Secret Service 后端未在本次 Windows 环境实测；代码路径按契约实现。
- 只读分类只覆盖常见命令/SQL 白名单，未列出的程序或 SQL 一律按写操作处理（会要求确认），不会误放行。
- 多工作区：window 半边会把窗口当前路由目录上报给 app 半边，app 对已知目录分别轮询 server 插件实例；没有窗口打开时任务会在未认领超时后失败并提示打开面板。
