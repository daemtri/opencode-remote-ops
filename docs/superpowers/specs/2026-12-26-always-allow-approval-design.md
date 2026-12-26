# 授权弹窗「始终允许」设计

日期：2026-12-26

## 目标

让远程操作的人工授权弹窗真正支持「始终允许」，并且应用内权限 dock、系统通知 toast 与回退确认弹窗行为一致：

- 三处都提供「始终允许 / 允许一次 / 拒绝」。
- 「始终允许」按 `连接 + 工具 + 读/写类型` 记住授权，后续同范围操作无需再次确认。
- 已记住的授权可在设置中查看、逐条撤销或全部清空；删除连接时自动清理该连接的授权。
- 只读连接拒绝写操作的既有规则、`permission.evaluate` 强制人工确认的安全边界保持不变。

## 背景与宿主行为

OpenCode 权限请求结构包含可选的 `save?: string[]`：

- 应用内权限 dock：`save` 为空时只显示「允许一次 / 拒绝」；`save` 非空时主按钮为「始终允许」，下拉菜单为「允许一次」。
- 系统通知 toast：固定显示「允许一次 / 始终允许 / 拒绝」，不检查 `save`。
- 宿主服务端只在回复为 `always` 且 `request.save` 非空时写入 saved permission；否则「始终允许」等价于「允许一次」。
- 插件当前发送权限请求时未传 `save`，且 `permission.evaluate` hook 无条件把 `remote_ops` 置为 `ask`，因此既无法在应用内显示「始终允许」，即使传入 `save` 也不会在下次跳过弹窗。

本设计不依赖宿主 saved permission 来控制远程操作；它仅用于让宿主 UI 显示一致的按钮。已记住授权由插件自己持久化、检查和撤销。宿主因 `always` 回复顺带写入的 saved permission 会被插件的 evaluate hook 压住，不会绕过插件审批。

## 范围与语义

- 作用域固定为 `连接 + 工具 + 读/写类型`：key 形如 `connectionId|tool|write` 或 `connectionId|tool|read`。
  - `tool` 为工具 action 名（`ssh_exec`、`ssh_upload`、`ssh_download`、`db_query`、`db_schema`、`redis_command`、`s3_list`、`s3_stat`、`s3_read`、`s3_write`、`s3_delete`、`s3_presign`）。
  - 读/写取 `job.write === true ? "write" : "read"`，沿用插件现有操作分类。
- 授权全局持久化，跟随插件全局 Store（不区分 OpenCode 项目或会话）；连接 id 不变则跨会话、跨项目生效。
- 只记住「始终允许」；「拒绝」和「允许一次」不写入。
- 只读连接 + 写操作在进入审批前仍直接拒绝，已记住授权不能绕过。
- 命中已记住授权时，跳过人工确认与自动审批模型调用，直接执行；审计记录 `approvalSource: "remembered"`。
- 删除连接时清理该 `connectionId` 的全部已记住授权。
- 非目标：不提供 AI 工具读取/修改授权；不支持按命令/SQL 精确匹配；不管理宿主 saved permission 列表；不改变只读/写分类规则。

## 作用域与存储

### commands 辅助函数（`gui/lib/commands.js`）

- `approvalScopeKey(connectionId, tool, write)`：trim 输入，非法或缺失返回 `""`；返回 `${connectionId}|${tool}|${write ? "write" : "read"}`。连接 id 与工具名均由插件生成，不含 `|`。
- `normalizeRememberedApprovals(value)`：
  - 输入必须是数组；丢弃非对象条目；
  - `connectionId` 与 `tool` 必须是 trim 后非空的字符串（`connectionId` ≤128 字符、`tool` ≤64 字符，超限或包含控制字符的条目丢弃，不截断）；`write` 必须是布尔值；`createdAt` 为有限正数，否则置 `0`；
  - 重新计算 `key`（忽略/覆盖存储中的旧 key）；按 `key` 去重，保留先出现的条目；
  - 最多保留 200 条，超出丢弃尾部（最新条目由 app 放在头部）；非法输入返回 `[]`。

### approvals Store（`gui/plugin.toml`、`gui/app.js`）

- `gui/plugin.toml` 增加全局 store：
  ```toml
  [[stores]]
  name = "approvals"
  scope = "global"
  ```
- app 半边使用 `Store.Value("approvals", [])`；条目结构 `{ key, connectionId, tool, write, createdAt }`。
- `readApprovals()` 读取并规范化；`rememberApproval(job)`：
  - 由 `job.connectionId`、`job.action`、`job.write === true` 计算 key；无效则返回 `false`；
  - 删除同 key 旧条目，新条目（`createdAt = System.Now()`）插到头部，规范化并写入 Store，`bump(true)`；返回 `true`。
- `forgetApprovalsForConnection(connectionId)` 删除该连接全部条目，写入 Store 并 `bump(true)`；在 `handleDeleteConnection` 中调用。
- `hasRememberedApproval(job)` 按 key 查找 `readApprovals()`。
- snapshot 增加顶层 `rememberedApprovals`：规范化的条目数组，附加解析后的 `connectionName`（从当前连接列表查找，缺失时为 `""`）。
- app contract 新增请求：
  - `revokeRememberedApproval` `{ key }`：删除对应 key（不存在则忽略），写入 Store 并 `bump(true)`；
  - `clearRememberedApprovals` `{}`：写入空数组并 `bump(true)`。

## Server 事件关联与 RPC

### 权限请求传递

- `gui/app.js` 的 `buildHostPermissionRequest` 保留现有字段，并在 payload 增加 `save: [key]`（key 由 `commands.approvalScopeKey` 生成）。`requestId` 仍使用 `"perm-" + job.id + "-" + random`。
- `src/server.js` 的 `permissionAssert` 处理函数：
  - 读取顶层 `requestId`（trim）；
  - 将 `data.metadata` 浅拷贝为 `metadata`（非对象/数组则视为空对象）；若 `requestId` 非空，写入 `metadata.remoteOpsRequestId = requestId`（覆盖同名旧值），并在 `assertInput.metadata` 传入；
  - 其余 `sessionID`/`action`/`resources`/`save`/`agent`/`source` 校验与现在一致。

### 事件订阅

- 插件 setup 时若 `ctx.event && typeof ctx.event.subscribe === "function"`，创建 `AbortController` 并异步消费：
  ```js
  ctx.event.subscribe({
    types: ["permission.asked", "permission.replied"],
    signal: controller.signal,
  })
  ```
- 订阅在后台运行，不阻塞 setup；用 try/catch 包裹，流异常或结束时把事件关联标记为不可用，并唤醒所有等待中的请求使其按 `once` 返回。
- 维护 `pendingHostPermissions: Map<token, entry>`，`entry = { hostRequestID: "", reply: "", wake: null }`，以 `metadata.remoteOpsRequestId` 为 token。
- `permission.asked` 事件：若 `data.action === "remote_ops"`、`data.metadata.remoteOpsRequestId` 命中 pending entry，且 `data.id` 非空，记录 `entry.hostRequestID = data.id`。
- `permission.replied` 事件：查找 `entry.hostRequestID === data.requestID` 的 pending entry，记录 `entry.reply = data.reply`（`once` / `always` / `reject`），调用 `entry.wake()`。
- 多个并发权限请求按各自唯一 requestId 隔离；无法匹配的其它 action/请求忽略。

### `permissionAssert` 输出与等待

- `rpcDefinition.permissionAssert.output` 增加可选属性 `decision: { type: "string", enum: ["once", "always"] }`（保留 `required: ["ok", "denied", "error"]`）。
- 处理函数在调用 `permission.assert` 前若事件关联可用且 `requestId` 非空，则注册 pending entry；finally 删除 entry。
- `permission.assert` 成功返回后：
  - 若 `entry.reply === "always"` → `decision = "always"`；
  - 否则若 `entry.reply` 为空且事件关联仍可用 → 最多等待 `permissionReplyWaitMs`（`createRemoteOps` 内部选项，默认 `1000` 毫秒；测试可传更小值），等待 `wake()` 或超时；超时/未收到按 `"once"`；
  - 事件关联不可用、无 requestId、未匹配到 asked/replied → `"once"`；
  - 返回 `{ ok: true, denied: false, error: "", decision }`。
- `permission.assert` 抛错时保持现有拒绝返回 `{ ok: false, denied: true, error }`，不带 `decision`；宿主不可用/参数无效仍返回 `{ ok: false, denied: false, error }`，不带 `decision`。
- cleanup：`AbortController.abort()`；清空 pending map 并唤醒等待者；重置事件关联状态。

## App 审批流程

`gui/app.js` 中任务审批顺序：

1. 只读连接 + 写操作拒绝逻辑不变。
2. 计算 `policy = commands.approvalPolicy(...)`。
3. 当 `policy !== "none"` 且 `hasRememberedApproval(job)`：
   - `job.approval = { source: "remembered", decision: "approve", reason: t("confirm.reasonRemembered") }`；
   - `startRunning(job)` 并返回（不弹窗、不调用自动审批模型）。
4. 否则继续现有 `human`（`beginHumanApproval`）/ `ai`（`runAutoApproval`）/ `none`（直接运行）分支。

宿主权限：

- `requestHostPermission` 收到 `res.ok === true` 且 `res.decision === "always"` 时先调用 `rememberApproval(job)`，再按现有逻辑设置 `job.approval = { source: "human", decision: "approve", reason: confirmReason }` 并 `startRunning(job)`。
- `decision === "once"` 或缺失：不写入 approvals，行为同现状。
- 拒绝、失败、超时、取消：不写入 approvals；回退自定义确认逻辑不变。

## 回退确认弹窗

- `gui/init.js` 的 `requestWriteConfirm` 改为返回 `"once" | "always" | "reject"`（而不是布尔值）；`settleWriteConfirm(decision)` 关闭弹窗并 resolve。
- 弹窗按钮：
  - 关闭按钮与「拒绝」→ `"reject"`；
  - 新增「始终允许」按钮（`confirm.always`）→ `"always"`；
  - 现有「执行」按钮（`confirm.run`）→ `"once"`。
- `pumpConfirms` 向 app 发送 `confirm` 请求 `{ jobId, decision }`；异常默认 `"reject"`。
- `gui/app.js` 的 `handleConfirm`：
  - 支持 `decision: "once" | "always" | "reject"`，并兼容旧 `allow` 布尔（`true` → `once`，`false` → `reject`）；
  - `always` 时先 `rememberApproval(job)`，再以 `job.approval = { source: "human", decision: "approve", reason: "" }` 启动；
  - `once`/旧 `true` 不写入 approvals；`reject`/旧 `false` 维持拒绝逻辑。

## 设置 UI 与文案

- 在设置弹窗和设置页都增加「已记住的授权」区块（共用同一构建函数）：
  - 标题 `settings.rememberedTitle`，说明 `settings.rememberedHint`；
  - 列表来自 `snap.rememberedApprovals`，按 snapshot 顺序显示；每行：
    - 文本 `settings.rememberedItem`：`{{connection}}`（连接名，缺失回退 connectionId）`· {{tool}} · {{mode}}`；`mode` 使用 `settings.rememberedRead` / `settings.rememberedWrite`；
    - 「撤销」按钮 `settings.rememberedRevoke` 发送 `revokeRememberedApproval` `{ key }`；
  - 空列表显示 `settings.rememberedEmpty`；
  - 非空时显示「清空已记住的授权」按钮 `settings.rememberedClear`，点击调用 `Dialog.ConfirmAsync`（标题 `confirm.clearRememberedTitle`、正文 `confirm.clearRememberedBody`、确认按钮 `common.clear`、`destructive: true`），确认后发送 `clearRememberedApprovals`。
- 新增本地化 key（8 种语言 `gui/locales/*.json` 同步）：
  - `confirm.always`
  - `confirm.reasonRemembered`
  - `confirm.clearRememberedTitle`
  - `confirm.clearRememberedBody`
  - `settings.rememberedTitle`
  - `settings.rememberedHint`
  - `settings.rememberedEmpty`
  - `settings.rememberedItem`（占位符 `connection`、`tool`、`mode`）
  - `settings.rememberedRead`
  - `settings.rememberedWrite`
  - `settings.rememberedRevoke`
  - `settings.rememberedClear`

## 错误处理与降级

- 事件订阅不可用/失败/超时：`permissionAssert` 仍按宿主结果批准或拒绝，成功时 `decision` 保守为 `"once"`，不抛错、不阻塞审批。
- approvals Store 内容损坏：规范化丢弃非法条目，不影响插件启动。
- 撤销不存在的 key、清空空列表：no-op。
- 已记住授权对应的连接已删除：正常应已被删除清理；若 Store 中仍残留，设置列表显示 connectionId 并允许撤销；不会匹配新连接 id。
- 只读连接写操作保持拒绝；已记住授权不参与该判断。
- 宿主 saved permission 残留条目：由 evaluate hook 强制 `ask` 兜底，不构成绕过；插件不提供其列表/删除。

## 安全边界与非目标

- 授权只存在插件全局 Store，不写入操作流、审计摘要（仅记录 `approvalSource`/`approvalDecision`/reason）或工具结果；不包含命令、SQL、凭据或输出。
- 已记住授权仅对 GUI 发起的 `remote_ops` 人工确认路径生效；AI 无法读写或伪造。
- 宿主权限不可用时的回退弹窗同样遵守只读连接拒绝写规则与作用域规则。
- 不修改 OpenCode 宿主；不发送任何网络请求。

## 涉及文件

- `gui/plugin.toml`：新增 `approvals` 全局 Store。
- `gui/lib/commands.js`：`approvalScopeKey`、`normalizeRememberedApprovals` 及导出。
- `gui/app.js`：`approvalsStore`、记住/查询/清理函数、snapshot `rememberedApprovals`、contract 请求、审批流程短路、`buildHostPermissionRequest` 传 `save`、`requestHostPermission` 处理 `always`、`handleConfirm` 支持 `decision`、删除连接清理。
- `gui/init.js`：回退确认弹窗三按钮与 decision 回传；设置弹窗与设置页「已记住的授权」区块、撤销/清空及确认。
- `src/server.js`：`permissionAssert` 输出 schema 与 metadata 注入、事件订阅关联、pending 等待与超时、cleanup；`createRemoteOps` 选项 `permissionReplyWaitMs`。
- `gui/locales/*.json`（8 种语言）、`HANDOFF.md`、`README*.md`（8 种语言）。

## 测试计划

- `test/server.test.js`：
  - 权限弹窗成功返回带 `decision: "once"`；无事件订阅时降级为 `once`；
  - mock `ctx.event.subscribe` 推送 `permission.asked` + `permission.replied(always)` 返回 `always`；`once` 返回 `once`；
  - 事件晚到（assert 返回后短暂延迟）在等待窗口内仍识别 `always`；超过窗口降级 `once`；
  - 并发两个 requestId 各自独立，事件只匹配对应 asked id；不匹配的 action/requestId 被忽略；
  - metadata 已存在时保留原字段并附加 `remoteOpsRequestId`；拒绝/参数无效/宿主不可用不带 `decision`；
  - cleanup 中止订阅、唤醒等待并清理 pending。
- `test/gui-commands.test.js`：`approvalScopeKey` 格式与非法输入；`normalizeRememberedApprovals` 去重、上限 200、字段校验/排序保持、重新计算 key、非法输入回退 `[]`。
- `test/gui-app.test.js`：
  - 宿主权限返回 `always` 后写入 `rememberedApprovals`，下一次同连接+工具+写类型直接运行且不弹权限、不调用审批模型，审计 `approvalSource === "remembered"`；
  - `once`/缺失不写入，下一次仍弹窗；读与写 key 隔离、不同工具/连接隔离；
  - 只读连接写操作仍然拒绝，即使存在同 key 的写授权；
  - 审批请求包含 `save: [key]` 且 details 开关行为不变；
  - `revokeRememberedApproval` / `clearRememberedApprovals` 生效；删除连接清理对应授权；snapshot 带 `rememberedApprovals` 与解析后的连接名；
  - 回退弹窗 `confirm` 请求 `decision: "always"` 记住并执行；`once` 不记；`reject` 拒绝；旧 `allow` 布尔兼容；
  - 自动审批路径命中已记住授权时直接执行。
- `test/gui-init.test.js`：
  - 回退弹窗渲染「始终允许」并返回 `always`，拒绝/关闭返回 `reject`，执行返回 `once`；
  - 设置弹窗和设置页渲染已记住授权列表（连接名、工具、读/写）、空态、撤销按钮发送请求、清空按钮经确认后发送请求。
- `test/gui-locales.test.js`：8 种语言 key/占位符一致。
- 全量 `node --test` 全绿并更新 `HANDOFF.md` 测试数量。
