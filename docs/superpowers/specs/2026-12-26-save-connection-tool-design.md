# 合并新增/修改连接工具设计（`remote_save_connection`）

日期：2026-12-26

## 目标

把 `remote_add_connection` 与“修改连接”合并为一个 AI 工具 `remote_save_connection`：不传 `connectionId` 时新增连接，传 `connectionId` 时修改已有连接。两者共享凭据安全收集、保存前连接测试、脱敏结果与操作流/审计。原有 `remote_add_connection` 移除，工具总数仍为 14。

本规格补充 `docs/superpowers/specs/2026-12-26-add-connection-tool-design.md`；新增连接部分沿用其全部约束，本规格定义合并后的工具接口与修改流程。

## 工具接口

工具名：`remote_save_connection`

参数（在 `remote_add_connection` 现有参数基础上）：

- `connectionId`（可选）：来自 `remote_list_connections`；省略/空 = 新增，传入 = 修改。
- `kind`（必填）：`ssh` | `mysql` | `postgres` | `redis` | `s3`；修改时必须与已保存连接类型一致（类型不可修改）。
- `name`：新增时必填；修改时可选（只传要改的名称）。
- 其余字段与 `remote_add_connection` 相同：`tags`、`readOnly`、`approvalScope`；SSH `host`/`port`/`username`/`auth`；DB/Redis `dbHost`/`dbPort`/`dbName`/`dbUser`/`sshTunnel`；S3 `s3Endpoint`/`s3Region`/`s3Bucket`/`s3AccessKeyId`/`s3VirtualHostedStyle`；敏感字段 `password`/`privateKey`/`passphrase`/`secretAccessKey`/`sessionToken`。
- Schema 顶层 `required: ["kind"]`，`additionalProperties: false`；`name` 等必填要求由 server 按是否有 `connectionId` 条件校验。

语义：

- **新增**（无 `connectionId`）：与现有 `remote_add_connection` 完全一致——`name` 与类型必填字段必填，补默认值，未直接提供敏感字段时走弹窗/表单，测试通过后保存；job action 仍为 `add_connection`。
- **修改**（有 `connectionId`）：只更新入参中实际出现的字段，省略的字段保持已保存值；未提供的敏感字段（或空字符串）沿用钥匙串中已存凭据；`kind` 必须与已保存连接一致；job action 为 `update_connection`。
- 工具描述明确：新增前/修改前先调用 `remote_list_connections` 获取 `connectionId`/`kind`；修改时只传要改的字段；敏感字段仅当用户已在对话中直接给出时才填写，未提供时若需要新凭据插件会弹窗（SSH 私钥打开预填编辑表单），不需要新凭据时直接沿用钥匙串旧值；保存前会测试连接，测试通过才会保存；成功返回 `connectionId` 与脱敏元数据。不提供删除连接工具。

## Server 端校验与入队

- 新增路径：`buildAddConnectionPayload` 逻辑不变（默认值、必填校验、敏感字段映射为表单字段名 `sshPassword`/`sshKey`/`sshPassphrase`/`dbPassword`/`s3SecretAccessKey`/`s3SessionToken`）。
- 修改路径新增 `buildUpdateConnectionPayload(input)`：
  - `connectionId` 非空、≤128 字符、无控制字符；`kind` 枚举合法。
  - 只校验实际出现的字段：`name` 非空 ≤100；`tags`（≤12 个、每个 ≤32、去重）；`readOnly` 布尔；`approvalScope` 枚举；`port`/`dbPort` 1..65535；token 类字段按现有规则校验（非空、无空白、不以 `-` 开头、长度上限）；`s3Endpoint` 走现有 endpoint 校验（允许空字符串表示清空）；`s3Region` ≤64 无空白（允许空字符串）；`sshTunnel` ≤128（允许空字符串表示改为直连）；Redis `dbName` 为 0..65535 整数字符串、`dbUser` 可为空字符串；SSH `auth` 枚举合法；`s3VirtualHostedStyle` 布尔；敏感字段字符串 ≤64K。**不注入默认值**（省略的字段不写入 payload）。
  - 修改 payload 只包含 `connectionId`、`kind` 与实际提供的非敏感字段（沿用表单字段名），敏感字段保持通用名 `password`/`privateKey`/`passphrase`/`secretAccessKey`/`sessionToken`（由 app 按已保存/合并后的类型与认证方式映射，见下）。
- 入队：`executeJob` 根据是否有 `connectionId` 选择 `action: "add_connection"` 或 `"update_connection"`；`update_connection` 的 `connectionId` 为传入 id；两者 `needsConfirm: false`、`meta: { readOnly: false }`、总超时 10 分钟；`src/lib/jobs.js` 的 `ACTIONS` 与 `GLOBAL_ACTIONS` 加入 `update_connection`（全局可认领，不依赖连接已连接）。
- 结果格式化：`formatSaveConnectionOutcome(outcome, { update })`——取消/超时/错误规则不变；成功时新增输出 `已添加连接「name」（kind）：id=… | target=…` 或 `已更新连接「name」（kind）：id=… | target=…`，后接“连接测试已通过，凭据已保存到系统钥匙串，可继续用该 connectionId 操作。”；不包含任何秘密。

## App 半流程

`handleIncomingRequest` 对 `add_connection` / `update_connection` 统一进入 `handleSaveConnectionRequest(req, dir)`；修改流程如下：

1. 取 `connectionId = payload.connectionId`，在 `readConnections()` 中查找 `prev`；不存在 → 错误结束（使用 `errors.editMissingApp` 文案）。`prev.kind !== payload.kind` → 错误 `errors.kindImmutable`。
2. 合并候选配置 `candidate`：
   - 非敏感字段：以 `commands.sanitizeConnection(prev)` 为底，覆盖 payload 中实际出现字段（含 `name`、`tags`、`readOnly`、`approvalScope`、SSH/DB/Redis/S3 字段、`sshTunnel`）。
   - 敏感字段：仅当 payload 提供对应通用字段时映射到表单字段——
     - SSH：有效认证方式 = payload 提供的 `auth` 或 `prev.auth`。`password` 仅在有效认证为 `password` 时映射为 `sshPassword`，否则报错（新文案 `errors.sshSecretAuthMismatch`）；`privateKey`/`passphrase` 仅在有效认证为 `key` 时映射为 `sshKey`/`sshPassphrase`，否则报错。
     - MySQL / PostgreSQL / Redis：`password` → `dbPassword`。
     - S3：`secretAccessKey` → `s3SecretAccessKey`，`sessionToken` → `s3SessionToken`。
   - 空字符串或未提供的敏感字段不写入已保存值（保持空白，表示沿用钥匙串旧值）。
3. 预校验：`validateConnectionInput(candidate, prev, { requireSecrets: false })`；同类重名检查排除当前 `connectionId`；钥匙串可用性；非 SSH/S3 的 `sshTunnel` 非空时校验目标 SSH 连接存在。
4. 凭据需求判断（新增与修改共用逻辑，修改时优先复用钥匙串）：
   - 若有效配置需要的敏感字段在 `candidate` 中非空，则使用新值。
   - 否则检查钥匙串是否已有可复用凭据（`prev` 对应类型/认证方式且 `readSecret`/分片存在）：有则不再询问，保持空字段交给 `runConnectionTest`/`persistConnection` 沿用旧值。
   - 钥匙串中没有可用凭据（例如从私钥认证切到密码认证且未提供 `password`、从密码认证切到私钥认证且未提供 `privateKey`、或旧凭据缺失）→ 走与新增相同的 `pendingSecrets` 流程：单行凭据用遮罩弹窗（`mode: "prompt"`），SSH 私钥缺 `sshKey` 用连接表单兜底（`mode: "connectionForm"`），表单 `prefill` 包含合并后的非敏感字段与 `id: prev.id`（编辑模式），预填不包含任何秘密；取消/超时/空必填语义与新增一致。修改 MySQL/PostgreSQL/Redis/S3 且凭据已在钥匙串时不得弹窗。
5. 补齐凭据后完整校验 `validateConnectionInput(candidate, prev)`，再次执行重名检查（排除当前 id）与钥匙串/隧道检查。
6. 连接测试：独立 `testState` 调用 `runConnectionTest(candidate, prev, testState)`（空敏感字段由现有 `loadTestSecrets` 从钥匙串读取旧值；新凭据使用新值；SSH 隧道临时建立并清理）。失败 → 不保存，返回脱敏错误（`errors.addConnectionTestFailed`）；取消/超时清理探测与临时隧道。
7. 保存：探测通过后**再次**检查同类重名（排除当前 id）与钥匙串可用性，再调用 `persistConnection(candidate, prev)`：新提供的非空敏感字段写入钥匙串，空白敏感字段保持旧值，认证方式切换时按现有逻辑清理旧凭据，失败回滚。成功后更新 job/op 的 `connectionId`/`connectionName`/`kind`，返回 `{ ok: true, connection: sanitizeConnection(meta), target: connectionTarget(meta) }`。
8. 表单兜底（`connectionForm` 编辑模式）：window 打开连接表单时保留 `prefill.id`，使表单进入编辑状态（校验允许留空沿用旧凭据）；“保存前必须测试通过”守卫与 `addJobId` 流程不变。window 的 `testConnection` 请求与 `saveConnection` 请求继续带 `addJobId`；app 的 `handleTestConnection` / `handleSaveConnection` 对 `addJobId` 同时接受 `add_connection` 与 `update_connection` job，并把本次任务已提供但表单未填写的凭据（含表单模式下的 `passphrase` 等）合并到测试/保存载荷，再按 `prev` 校验、测试与保存。过期/未知 `addJobId` 继续拒绝保存。
9. 修改任务取消/超时/`cleanupAll` 行为与新增一致；秘密清理/脱敏逻辑复用（`ADD_CONNECTION_SECRET_FIELDS`、`scrubAddConnectionSecrets` 等，更新 payload 的通用秘密字段名也需纳入清理与擦除）。

## 操作流与审计

- `update_connection` job 创建操作记录，归属当前会话；摘要为 `update <kind> connection "<name>" <target>`（目标按合并/既有信息），只含非敏感信息；`readOnly: false`、`write: true`。
- 审计 `tool: "update_connection"`，含类型、名称、目标摘要、状态、耗时，错误脱敏，不记录秘密或含秘密的 `outputSummary`。
- 取消/超时结果形状与新增一致；`add_connection` 的现有记录格式保持不变。

## 安全边界

- 修改时秘密只在：工具入参（用户已直接给出时）、本地 RPC job 内存、进程内 contract 请求、系统钥匙串；快照 `pendingSecrets` 只含非敏感元数据（`prefill` 含 `id` 与合并后的非敏感字段，不含任何秘密）；表单测试/保存所需的工具已提供凭据由 app 从 job 内存合并，不进入快照。
- 任何错误路径统一用秘密擦除 + `redactSecrets`；任务结束/失败/取消后清除 job 内秘密引用。

## 文案、描述与文档

- 新本地化 key（8 种语言同步）：`errors.sshSecretAuthMismatch`（SSH 认证方式与提供的秘密字段不匹配的明确错误）；其余复用现有 key。
- 工具注册：移除 `remote_add_connection`，注册 `remote_save_connection`；更新 `remote_ops` skill 描述/内容（新增/修改连接统一用 `remote_save_connection`，修改时先 `remote_list_connections` 取 `connectionId`/`kind`，只传要改字段，敏感字段省略沿用旧值）。
- 8 份 README 工具表/特性/用法更新为 `remote_save_connection`（含修改说明，工具数仍 14）；HANDOFF 更新。

## 涉及文件

- `src/server.js`：工具改名与修改模式校验/入队/格式化、跳过 `remote_add_connection`。
- `src/lib/jobs.js`：`update_connection` 加入 `ACTIONS` 与 `GLOBAL_ACTIONS`。
- `gui/app.js`：`handleSaveConnectionRequest` 统一处理 add/update；修改合并、凭据复用检测、测试/保存、取消清理、操作流/审计摘要；`handleTestConnection`/`handleSaveConnection` 支持 `update_connection` 与秘密合并；秘密字段常量化。
- `gui/init.js`：表单兜底保留 `prefill.id`；`testConnection`/`saveConnection` 的 `addJobId` 流程兼容更新任务（逻辑复用，主要验证与必要小改）。
- 本地化 8 份 `gui/locales/*.json`；README 8 份；`HANDOFF.md`。
- 测试：`test/server.test.js`、`test/jobs.test.js`、`test/gui-app.test.js`、`test/gui-init.test.js`、`test/gui-locales.test.js`。

## 测试计划

- `jobs.test.js`：`update_connection` 为全局可认领 action。
- `server.test.js`：工具表改为 `remote_save_connection`（不再注册 `remote_add_connection`）；schema `required` 仅 `kind`、`connectionId` 可选；新增路径行为/校验与既有 add 测试一致；修改路径：必须传 `connectionId`+`kind`，只把提供的字段与通用敏感字段放入 payload（不注入默认值），非法字段快速失败，成功/错误/取消/超时格式化区分“已添加连接/已更新连接”，秘密不出现在结果；skill/描述引用新工具名。
- `gui-app.test.js`：修改连接只改主机/名称且不弹窗、沿用旧密码测试通过并保存；修改密码写入新密码并更新钥匙串；切换到私钥认证缺 key 进入 `connectionForm` 且 `prefill.id` 为原连接、表单带 `addJobId` 测试/保存（含 `passphrase` 合并）；切换到密码认证缺密码弹 `pendingSecrets` 提示；修改时未提供密码不弹窗；重名排除自身、探测后保存前重查重名；连接不存在/类型不可改/认证方式与秘密字段不匹配报错；测试失败不保存；取消/超时/工具取消清理；操作流/审计 `tool: "update_connection"` 且摘要区分 update；快照/审计/结果全程不含秘密。
- `gui-init.test.js`：`connectionForm` 预填带 `id` 时表单以编辑模式打开（连接来自快照）；测试通过才能保存、`addJobId` 回传；取消/过期提示项清理；`testConnection` 带 `addJobId`。
- `gui-locales.test.js`：8 种语言 key/占位符一致。
