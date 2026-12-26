# 添加连接工具设计（`remote_add_connection`）

日期：2026-12-26

## 目标

为 AI 增加一个添加已保存连接（SSH / MySQL / PostgreSQL / Redis / S3）的工具。用户没有在对话中直接给出密码/凭据时，由插件通过安全输入方式向用户收集；连接必须在测试通过后才保存，凭据只写入系统钥匙串，不进入模型上下文、快照、操作流、审计或工具结果。

## 范围

- 新增 server 端工具 `remote_add_connection`（第 14 个工具）；只新增连接，不支持修改或删除。
- 支持全部 5 种连接类型（`ssh` / `mysql` / `postgres` / `redis` / `s3`），SSH 同时支持密码认证与私钥认证。
- 添加流程在 app 半边通过现有 job 队列执行（`action: "add_connection"`，`connectionId: ""`），沿用 `commands.validateConnectionInput`、`runConnectionTest`、`persistConnection`。
- 不做技能（skill）；使用规则写入工具描述。若后续模型触发不稳定，再单独评估是否补一个简短 skill。

## 工具接口

工具名：`remote_add_connection`

通用参数：

- `kind`（必填）：`ssh` | `mysql` | `postgres` | `redis` | `s3`
- `name`（必填）：显示名
- `tags`（可选）：字符串数组
- `readOnly`（可选）：布尔值，默认 `false`
- `approvalScope`（可选）：`inherit` | `writes` | `all`，默认 `inherit`

按类型参数：

- SSH：`host`、`port`（默认 22）、`username`、`auth`（`key` | `password`，默认 `key`）；可选 `password`、`privateKey`、`passphrase`（仅在用户已直接给出时传入）。
- MySQL / PostgreSQL：`dbHost`、`dbPort`（默认 3306 / 5432）、`dbName`、`dbUser`；可选 `sshTunnel`（已有 SSH 连接 id）、`password`（仅在用户已直接给出时传入）。
- Redis：`dbHost`、`dbPort`（默认 6379）、可选 `dbUser`、`dbName`（数据库编号，默认 `"0"`）、`sshTunnel`；可选 `password`（仅在用户已直接给出时传入）。
- S3：`s3Bucket`、`s3AccessKeyId`；可选 `s3Endpoint`、`s3Region`（默认 `us-east-1`）、`s3VirtualHostedStyle`（默认 `false`）、`secretAccessKey`、`sessionToken`（仅在用户已直接给出时传入）。

约定：

- 秘密字段（`password` / `privateKey` / `passphrase` / `secretAccessKey` / `sessionToken`）仅在用户已在对话里直接给出时才填写；否则**省略该字段**，不要自己用 `question` 在聊天里向用户索要密码。
- server 端校验：必填非秘密字段齐全（SSH 需 `host`/`username`，MySQL/PostgreSQL 需 `dbHost`/`dbName`/`dbUser`，Redis 需 `dbHost`，S3 需 `s3Bucket`/`s3AccessKeyId`）、端口范围 1..65535、`kind`/`auth`/`approvalScope` 枚举合法、`additionalProperties: false`；字符串长度上限沿用 `gui/lib/commands.js` 的校验规则与现有 RPC 限制（SSH 秘密 ≤ 64K 字符）。GUI 半边的 `validateConnectionInput` 是最终权威校验。
- server 端把工具入参映射为 app 半边现有表单字段（`password`→`sshPassword` 或 `dbPassword`、`privateKey`→`sshKey`、`passphrase`→`sshPassphrase`、`secretAccessKey`→`s3SecretAccessKey`、`sessionToken`→`s3SessionToken`）；只把工具入参里**实际存在**的秘密字段放入 job payload（用于区分“未提供”与“显式空字符串”）。
- 工具描述写明：只新增不修改；添加前可先调用 `remote_list_connections` 避免重名；省略密码字段，插件会弹安全输入框；连接必须先测试通过才会保存；结果为脱敏的连接元数据与 `connectionId`，可直接用于后续工具。
- 工具整体等待上限 10 分钟（含用户输入与连接测试）；`context.signal` 中止会取消 job。

## 执行流程（app 半边）

收到 `add_connection` job 后（在连接查找之前单独分支处理，不依赖已存在连接；`needsConfirm: false`，不走写操作审批/权限弹窗——需要输入凭据时，密码弹窗正文展示连接名称、类型、目标地址，作为用户确认；凭据已由用户直接提供或无需凭据时直接测试并保存）：

1. **预校验**：`validateConnectionInput(payload, null, { requireSecrets: false })` 校验非秘密字段（新增该选项，默认仍为 `true`，不影响现有表单/测试校验）；检查同类重名（`findDuplicateConnectionName`）、钥匙串可用性（`secretsAvailable()`）、SSH 隧道存在且为 SSH 连接。失败直接结束 job 并以脱敏错误返回，不弹输入框。
2. **收集缺失凭据**：
   - 单行秘密：SSH 密码认证缺 `sshPassword`、MySQL/PostgreSQL 缺 `dbPassword`、S3 缺 `s3SecretAccessKey`、Redis 未提供 `dbPassword` 字段或为空字符串时，
     app 在快照的 `pendingSecrets` 中加入非敏感提示项（`id`、`mode: "prompt"`、`jobId`、`secretKind`、连接名称、`kind`、目标地址、`allowEmpty`），并 `bump`。等待用户输入时 job 处于运行状态。Redis 的 `allowEmpty: true`，用户确认空输入即表示无密码。
   - SSH 私钥：`auth === "key"` 且 `sshKey` 缺失时，快照提示项 `mode: "connectionForm"`（带 `jobId` 与非敏感预填字段），由 window 半边打开现有「新建连接」表单并预填已收集字段。该模式下保存前必须已通过“测试连接”（见下文）。
   - 可选字段不主动询问：SSH `passphrase`、S3 `sessionToken` 仅在工具入参已提供时使用。
   - 等待输入默认 5 分钟超时：超时后结束 job（审计状态 `timeout`，结果 `{ ok: false, timedOut: true, error: "等待用户输入凭据超时，未添加连接" }`），不保存连接。
3. **连接测试**：凭据齐全后，构造 `prev = null` 的新连接表单 payload，使用独立的 `testState` 调用现有 `runConnectionTest(payload, null, testState)`（SSH probe、DB `SELECT 1`、Redis `PING`、S3 `list maxKeys: 1`，带 SSH 隧道时临时建隧道并在 `finally` 停止）。把 `testState` 记录在 job 上，job 取消时调用 `testState.cancel()`（取消探测、停止临时隧道）。测试失败：丢弃已收集凭据，不保存，job 以错误结束，结果注明“连接测试未通过，未保存连接”和脱敏原因。
4. **保存**：测试通过后调用 `persistConnection(payload, null)`（生成 id、钥匙串写入、连接 Store 更新、失败回滚）。成功或失败后都清除 job 内保存的秘密引用。
5. **返回**：成功结果 `{ ok: true, connection: sanitizeConnection(meta), target: connectionTarget(meta) }`；失败/取消/超时结果 `{ ok: false, error, cancelled?, timedOut? }`。server 格式化：成功时输出简短文本（名称、类型、id、目标、标签、测试已通过），不包含任何秘密；有 `error` 时输出 `error: ...`；取消/超时无错误文案时输出 `status: cancelled` / `status: timed out`。

## 凭据输入交互

### 原生遮罩弹窗（单行秘密）

- window 半边新增 `pumpSecretPrompts`（与 `pumpConfirms` 同模式：`live.Changed` 时及初始调用，按提示 `id` 去重，不重复弹）。
- 对 `mode: "prompt"` 的提示项调用 `Dialog.PromptAsync({ secret: true, title, body, confirmLabel, cancelLabel, placeholder })`；`body` 显示连接名称、类型、目标地址与“留空表示无密码”（仅 `allowEmpty` 场景）。
- 必填秘密（`allowEmpty !== true`）确认空字符串时，用 `Dialog.AlertAsync` 提示后重新弹出同一输入框；取消则结束。
- 用户结果只通过进程内 contract 请求 `request("provideSecret", { id, value })` 回传 app 半边（取消时 `value: null`）。字符串不做 trim，保留原值。秘密值不写入快照、revision、Store、日志或审计。
- `Dialog.PromptAsync` 不可用或抛错：window 发送 `{ id, value: null, error }`；app 半边以错误结束 job（提示用户可在面板手动添加连接）。
- app 半边对必填秘密收到空字符串时按错误结束 job（防御，不保存）。
- 若提示项已失效（job 已取消/结束），window 忽略结果；app 对未知/已处理的 `id` 忽略请求。

### SSH 私钥：连接表单兜底

- `mode: "connectionForm"` 时，window 打开 `CONNECTION_FORM_DIALOG_ID`，用预填字段初始化现有表单编辑器（秘密输入框为空），记录 `form.addJobId = jobId`。
- 该模式下「保存」前必须存在针对当前表单状态通过的测试结果（`connectionTest.status === "ok"`，且任意字段修改已按现有逻辑清除测试结果）；未测试/未通过时保存被阻止并在表单内显示本地化错误“请先测试连接并通过后再保存”。测试按钮沿用现有 `testConnection` 流程。
- 保存时 `saveConnection` 请求附带 `addJobId`；app 半边校验该 job 仍存在，校验通过后持久化并在成功/失败时结束该 job（成功返回实际保存的连接元数据）。表单提交后按现有流程关闭。
- 取消/关闭表单：window 通过 contract 请求 `cancelAddConnection`（带 `jobId`）通知 app 结束 job 为取消；保存成功后关闭表单不得再触发取消（先清空 `form.addJobId` 或由 app 忽略已结束 job）。

## 操作流与审计

- `add_connection` job 创建一条操作记录：归属当前会话（`meta.permission.sessionID`），摘要/命令只包含类型、名称、目标（如 `add ssh connection "prod" deploy@host:22`），不包含任何秘密；`readOnly: false`、`write: true`。
- 结束（成功/失败/取消）走 `finalizeJob` 写入脱敏审计：`tool: "add_connection"`、连接名称、类型、目标摘要、状态、耗时；错误经 `redactSecrets`；不写包含秘密的 `outputSummary`。
- 为该 action 增加显式的取消结果分支（`{ ok: false, cancelled: true, error }`），避免落入默认 DB 形状结果。

## 错误处理

- 非秘密字段不合法、重名、隧道不存在、钥匙串不可用：预校验阶段直接返回脱敏错误，不弹输入框。
- 用户取消输入/关闭表单：`status: "cancelled"`，不保存，工具结果说明“用户取消了凭据输入，未添加连接”。
- 用户输入超时（5 分钟）：取消 job、清理临时隧道/探测、不保存。
- 连接测试失败：不保存，返回脱敏失败原因；AI 可让用户修正后重新调用工具。
- 钥匙串写入失败：`persistConnection` 回滚已写凭据，返回脱敏错误。
- 工具被中止（`context.signal`）或整体超时（10 分钟）：server 取消 job；app 清理待输入提示、停止测试探测/隧道并结束 job。
- 任何错误路径都不把秘密写入结果、操作流、审计、快照或日志。

## 安全边界

- 秘密只存在于：工具入参（仅用户已在对话中直接给出，本就在会话里）、本地 RPC job 内存、进程内 contract 请求、系统钥匙串；任务结束/失败/取消后从内存引用中清除。
- 密码弹窗使用 `Dialog.PromptAsync({ secret: true })` 遮罩；不使用 `ctx.session.form` / `question`（明文输入、答案通过事件广播并可能留在会话界面），不使用 `Askpass`（只用于子进程凭据询问，无宿主 UI）。

## 涉及文件

- `src/server.js`：工具注册与校验、`formatAddConnectionOutcome`、job 入队/超时/取消接入。
- `gui/app.js`：`add_connection` job 处理、`pendingSecrets` 快照与输入等待、测试与保存、取消清理、操作流/审计摘要。
- `gui/init.js`：`pumpSecretPrompts`、`Dialog.PromptAsync({ secret: true })` 调用与结果回传、SSH 私钥表单预填/测试通过守卫/取消通知。
- `gui/lib/commands.js`：`validateConnectionInput` 增加 `requireSecrets` 选项。
- `gui/locales/*.js`：8 种语言补充弹窗与表单提示文案。
- `README*.md`（8 种语言）：工具表与使用说明补充 `remote_add_connection`。
- 测试：`test/server.test.js`、`test/gui-commands.test.js`、`test/gui-app.test.js`、`test/gui-init.test.js`、`test/gui-locales.test.js`。

## 测试计划

- `server.test.js`：工具注册与输入 schema；按类型的必填字段校验；秘密字段可选且不会出现在格式化结果；job 入队/完成/取消/超时；工具描述包含“省略密码由插件弹窗”的说明。
- `gui-commands.test.js`：`validateConnectionInput(..., { requireSecrets: false })` 跳过秘密必填但不放过其他校验；默认行为不变。
- `gui-app.test.js`：
  - 直接提供密码：不产生 `pendingSecrets`，测试通过后保存并返回脱敏元数据。
  - 缺少密码：产生 `pendingSecrets` 提示项（无秘密）；`provideSecret` 回传后测试并保存；全程快照/操作流/审计/结果不含密码。
  - 用户取消、输入超时、工具取消：不保存、清理探测/隧道与提示项。
  - 连接测试失败：不保存、返回脱敏错误。
  - Redis 缺密码时弹窗且允许留空（留空即无密码）；必填秘密收到空字符串时 app 防御性报错、不保存。
  - SSH 私钥缺失进入 `connectionForm` 模式；表单带 `addJobId` 保存后完成 job；取消表单结束 job。
  - 保存失败回滚并返回错误；审计摘要只含非敏感信息。
- `gui-init.test.js`：`pumpSecretPrompts` 调用 `Dialog.PromptAsync({ secret: true })` 且同一提示只弹一次；`allowEmpty` 与必填空值处理；`provideSecret` 回传（含 `null` 取消）；`connectionForm` 模式预填表单与“测试通过才能保存”守卫；关闭表单发送取消。
- `gui-locales.test.js`：8 种语言新文案键齐全。
