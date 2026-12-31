# 授权弹窗「始终允许」记忆方式设计

日期：2026-12-31

## 目标

把「始终允许」的授权状态从插件自有 Store 中移除，改由 OpenCode 宿主/会话保存，并在 Remote Ops 设置页提供全局可配的两种记忆方式：

- `host`（默认，宿主默认行为）：点「始终允许」由宿主保存为**项目级** saved approval（`PermissionSaved`），插件不保存任何授权状态。
- `session`（仅当前会话）：点「始终允许」由 server 插件把 allow 规则写入当前会话的 `Session.Info.permissions`（`Permission.RuleSet`），新会话重新确认；后创建的子会话按宿主规则继承。

两种模式都移除插件的全局 `approvals` Store、记住/撤销逻辑及设置页「已记住的授权」列表。

## 背景与宿主行为

- OpenCode V2 权限弹窗的「始终允许」默认由宿主保存为项目级、持久化的 `PermissionSaved` allow 规则（action + resource）；`permission.assert` 的 `save` 是用户在始终允许时存储的 resource 模式，`resources` 是本次评估的 resource。
- 宿主还提供会话级规则集：`Session.Info.permissions`（`Permission.Rule[]`，规则字段 `action`/`resource`/`effect`），可通过 server 插件 `ctx.session.get({ sessionID })` 读取、`ctx.session.update({ sessionID, permissions })` 全量替换写入；它在 agent 规则之后评估、最后匹配者生效，后创建的子会话继承。
- `ctx.permission.hook("evaluate", cb)` 在 allow/ask 决策后、执行或发布权限弹窗之前运行；hook 可改 `effect` 为 `allow`/`ask`/`deny`；显式配置的 deny 是最终结果、不触发 hook。
- 当前插件实现的问题：
  - `gui/plugin.toml` 定义全局 `approvals` Store，`gui/app.js` / `gui/init.js` 维护记住、撤销、清空与设置页列表。
  - `src/server.js` 的 evaluate hook 无条件把 `remote_ops` 置为 `ask`，宿主 saved permission 永远不能生效。
  - `permission.assert` 的 `resources` 是连接名/ID，而 `save` 是 `connectionId|tool|write|read` 范围键，二者不匹配，宿主原生始终允许即使保存也命不中。

## 范围与语义

### 设置项

- `settings.approvalMemoryMode`：`"host" | "session"`，默认 `"host"`；非法值回退 `"host"`（更新时回退当前值）。
- 全局设置，不按连接配置。改动只影响之后创建的任务；进行中的任务在创建时捕获 `job.approvalMemoryMode` 并沿用。
- 默认 `host` 表示跟随宿主默认行为；需要会话隔离时手动切到 `session`。
- 设置页在「审批」分区新增下拉选择行：`host` / `session`，带说明文案。移除「已记住的授权」整段 UI（列表、逐条撤销、清空及其确认弹窗）。

### 两种模式的共同点

- 只读连接写操作仍在审批策略之前直接拒绝，不受任何模式影响。
- `db_import`（`forceManual`）仅表示需要授权时不走 AI 审批模型、直接进入人工确认；它与其他命令一样参与「始终允许」：传 `save`、可命中宿主 saved approval / 会话规则并直接执行、回退弹窗按 `allowAlways` 显示「始终允许」、`session` 模式选择「始终允许」会写入会话规则；evaluate hook 不因 `forceManual` 特殊处理。
- `resources` 与 `save` 统一使用范围键 `commands.approvalScopeKey(connectionId, tool, write)`（`connectionId|tool|write` / `connectionId|tool|read`）；`resources: [scopeKey]`，`save: [scopeKey]`（仅 scopeKey 有效时）。scopeKey 无效时 `resources` 回退 `[connectionId]`、不传 `save`。
- 读取/修改会话权限的 server 辅助逻辑（每次从 `ctx.session.get` 读取真实状态，插件不缓存）：
  - 规范化会话规则：只保留形如 `{ action, resource, effect }` 且字段为非空字符串、`effect` 属于 `allow|ask|deny` 的对象（忽略其他字段/非法条目），更新时保留其余有效规则。
  - `sessionRuleAllows(sessionID, resources)`：按顺序扫描规则，匹配 `action === "remote_ops"` 且 `resource` 与 `resources` 中某个值完全相等；记录最后匹配规则的 `effect`，仅当最后匹配为 `allow` 返回 `true`，否则 `false`；`ctx.session` 不可用/读取失败返回 `false`。
  - `rememberSessionRule(sessionID, resource)`：读取当前规则，移除相同 `action === "remote_ops" && resource === resource` 的旧规则，把 `{ action: "remote_ops", resource, effect: "allow" }` 追加到末尾（最后匹配生效），调用 `ctx.session.update({ sessionID, permissions: nextRules })`；成功返回 `true`，失败/API 不可用返回 `false`。
  - 已知限制：`session.update` 是全量替换，存在读取-合并-写入的并发覆盖窗口；按单会话低并发接受，不做锁或跨进程协调。

### `host` 模式（宿主默认）

- server `permissionAssert` 只在宿主弹窗解析后用事件关联结果返回 `decision`；不写任何插件/会话状态。
- evaluate hook：对 `remote_ops` 保留宿主评估出的 effect（`allow` 不被压成 `ask`，宿主 saved approval 与配置 allow 均可放行）；仍按现有逻辑补全 `event.message`（reason + command，可附加 `connectionName · tool` 一行）。
- GUI 审批路径不再做「已记住」预检查：
  - human 分支照常调用 `permissionAssert`；若宿主已保存同 action + resource 的 allow 规则，`permission.assert` 直接返回成功（不弹窗），GUI 正常启动任务。
  - ai 分支仍先调用审批模型；审批模型要求人工确认或失败时进入 `permissionAssert`，宿主 saved approval 此时可直接放行。即 host 模式下「始终允许」不会短路 AI 审批模型（插件读不到宿主 saved approval 列表）。
  - 回退确认弹窗不显示「始终允许」（插件无法写宿主 saved approval，回退路径只提供允许一次/拒绝）。
- 安全边界变化：为了放行宿主 saved approval，host 模式下配置里对 `remote_ops` 的 `allow` 规则也会放行。

### `session` 模式（仅当前会话）

- GUI 任务创建时：
  - 在新的 `permissionSessionCheck` RPC 结果返回 `allowed === true` 时跳过人工弹窗与 AI 审批模型，直接运行；审计记录 `approvalSource: "session"`、`approvalDecision: "approve"`、`reason: t("confirm.reasonSession")`。
  - 未命中/检查失败/无 `sessionID` 时走现有 human/ai/none 分支。
  - 检查期间任务 `phase = "approving"`、`op.status = "approving"`，可被取消。
- 宿主弹窗路径（人工确认）：
  - `permissionAssert` 收到 `always` 且 `metadata.approvalMemoryMode === "session"`、`sessionID` 合法且 `resources.length === 1` 时，调用 `rememberSessionRule(sessionID, resources[0])`；写入成功返回 `decision: "always"`，失败返回 `decision: "once"`（本次已获允许，仍可执行，但不记忆）。
  - GUI 不再自行保存授权；`decision` 不影响本次启动。
- evaluate hook：`mode === "session"` 时，`sessionRuleAllows(event.sessionID, event.resources)` 为真则 `event.effect = "allow"`，否则 `event.effect = "ask"`（即使宿主 saved approval 或配置 allow 命中也被压成 `ask`，只放行插件写入的会话规则）；读取异常按 `false` 处理。`event.effect === "deny"` 不覆盖。metadata 无 mode 时按 `host` 处理。
- 回退确认弹窗：
  - 快照 `pendingConfirms[]` 增加 `allowAlways: boolean`：仅当 `job.approvalMemoryMode === "session"`、`job.permission.sessionID` 非空且 scopeKey 有效时为 `true`（包含 `db_import`）；`gui/init.js` 用 `item.allowAlways === true` 决定是否显示「始终允许」按钮与 `confirm.alwaysHint`。
  - 用户选择 `always` 时，app 调用 `permissionSessionRemember` RPC（`{ sessionID, resource: scopeKey }`）；成功与否本次都按人工批准启动（失败按一次处理并 `logWarn`）；等待 RPC 期间任务保持 `confirm` 阶段，已取消/结束则不再启动。
  - `host` 模式或缺少 sessionID/scopeKey 时 `allowAlways` 为 `false`，回退弹窗只显示允许一次/拒绝。
- 宿主弹窗自身在 `session` 模式下仍会因 `save` 非空而顺带写入一条项目级 `PermissionSaved`；之后新会话无会话规则时 hook 会强制 `ask`，该条宿主规则不会生效（与现有设计“宿主 saved permission 被压住”一致）。

## Server RPC 与实现

新增两个直接 RPC 方法（非 `operationStart` 异步操作），在 `rpcDefinition.methods` 与 `rpcHandlers` 注册：

- `permissionSessionCheck`
  - 输入：`{ sessionID: string, resources: string[] }`（均必填；字符串 trim 后非空，resources 过滤空串后至少一项）；`additionalProperties: false`。
  - 输出：`{ ok: boolean, allowed: boolean, error: string }`（均 required）。
  - 行为：校验失败返回 `{ ok: false, allowed: false, error: "参数无效" }`；`ctx.session.get` 不可用/抛错返回 `{ ok: false, allowed: false, error: ... }`；成功返回 `{ ok: true, allowed, error: "" }`。
- `permissionSessionRemember`
  - 输入：`{ sessionID: string, resource: string }`（必填；resource trim 后非空、长度 ≤ 256、无控制字符）；`additionalProperties: false`。
  - 输出：`{ ok: boolean, error: string }`（均 required）。
  - 行为：校验失败/`ctx.session` 不可用/更新抛错返回 `{ ok: false, error }`；成功返回 `{ ok: true, error: "" }`。
- `permissionAssert`：
  - `metadata` 原样浅拷贝并注入 `remoteOpsRequestId`（保持现有行为），`approvalMemoryMode` 从 metadata 读取（不新增顶层字段）；`forceManual` 仅为 GUI 展示字段，server 不特殊处理。
  - `decision` 输出 schema 保持 `"once" | "always"`。
  - 成功路径按上文 session 模式规则写入/降级。
- evaluate hook 注册回调改为 `async`，内部异常全部捕获并保守 `ask`；测试需要 `await` hook 回调。

## App / GUI 实现

- `gui/lib/commands.js`：
  - 新增 `normalizeApprovalMemoryMode(value, fallback = "host")`（仅接受 `"host"` / `"session"`，否则 fallback 规范化）；导出。
  - 保留 `approvalScopeKey`；删除 `normalizeRememberedApprovals` 及 `MAX_REMEMBERED_APPROVALS`。
- `gui/app.js`：
  - `settingsStore` 默认值增加 `approvalMemoryMode: "host"`；`readSettings()` 规范化输出 `approvalMemoryMode`；`handleUpdateSettings` 支持 `approvalMemoryMode`（回退当前值）。
  - 删除 `approvalsStore`、`readApprovals`、`rememberApproval`、`forgetApprovalsForConnection`、`hasRememberedApproval`、`snapshotRememberedApprovals`；快照移除 `rememberedApprovals`；删除 `revokeRememberedApproval` / `clearRememberedApprovals` 请求分支；删除连接与账号导入覆盖时不再调用清理授权。
  - 任务对象新增 `approvalMemoryMode`（创建时从 settings 捕获）；审批流程重构为「策略计算 →（session 模式且有 sessionID/scopeKey 时）异步 `permissionSessionCheck` → 命中直接运行 / 否则进入原 human/ai/none 分支」。`forceManual`（`db_import`）在预检扫描完成后进入同一审批流程，仅把 `ai` 策略降级为 `human`（需要授权时不走 AI 审批模型），仍参与 session 检查与「始终允许」；`policy === "none"` 直接运行。
  - `buildHostPermissionRequest`：`resources: [scopeKey || connectionId || "unknown"]`，`save` 在 `scopeKey` 有效时传 `[scopeKey]`（`db_import` 同样传）；metadata 增加 `approvalMemoryMode` 与 `forceManual`（后者仅展示用）；任务 `permission` 缺失/无 sessionID 仍返回 null 走回退弹窗。
  - `requestHostPermission`：成功后只设置人工批准并启动，不再写任何记忆；`always` 的会话写入已由 server 完成。
  - `handleConfirm`：`always` 在 session 模式且字段有效时调用 `permissionSessionRemember` 后再启动（失败/异常仍启动，按一次处理）；其他模式 `always` 等价 `once`；`once`/旧 `allow` 兼容保持不变；`reject` 不变。
  - 快照 `pendingConfirms` 条目增加 `allowAlways`。
- `gui/init.js`：
  - 审批设置分区新增「始终允许的保存方式」`ui.settingsRow` + `ui.select`（`host` / `session`），`updateApprovalMemoryMode(ev, fallback)` 发送 `updateSettings { approvalMemoryMode }`；`approvalSettingsState` 归一化 memory mode。
  - 删除 `rememberedApprovalConnectionName`、`buildRememberedApprovalsSection`、`confirmClearRememberedApprovals` 及设置页调用/引用。
  - 回退确认弹窗改为读取 `item.allowAlways === true` 决定 `allowRemember`；按钮与 decision 回传逻辑不变。
- `gui/plugin.toml`：删除 `approvals` Store 定义。
- `gui/locales/{en,zh,zht,ja,ko,de,es,fr}.json`：
  - 新增：`settings.approvalMemoryModeTitle`、`settings.approvalMemoryModeHint`、`settings.approvalMemoryModeHost`、`settings.approvalMemoryModeSession`、`confirm.reasonSession`。
  - 删除：`settings.rememberedTitle`、`settings.rememberedHint`、`settings.rememberedEmpty`、`settings.rememberedItem`、`settings.rememberedRead`、`settings.rememberedWrite`、`settings.rememberedRevoke`、`settings.rememberedClear`、`confirm.clearRememberedTitle`、`confirm.clearRememberedBody`、`confirm.reasonRemembered`。
  - 8 种语言键集合与占位符保持一致。

## 错误处理与降级

- `session` 模式会话 API 不可用/读取失败：check 视为未命中，继续现有 human/ai 审批流程；always 写入失败降级返回/按 `once` 处理（本次仍执行），不抛错、不阻塞。
- 无 `sessionID`（无权限上下文）或 scopeKey 无效：不调用会话 RPC，不显示回退「始终允许」，走现有权限/回退弹窗。
- `host` 模式宿主弹窗不可用：走回退弹窗，只允许一次/拒绝。
- 设置值非法：读取回退 `"host"`；更新时保留当前值。
- 会话规则内容异常/含额外字段：规范化时丢弃非法项、保留合法规则的 `{action,resource,effect}`；更新失败不影响本次授权。
- 升级后旧 `approvals` Store 数据不再读取（不迁移），已记住授权不再生效，需要重新选择「始终允许」。

## 非目标与已知限制

- 不提供迁移旧插件授权到宿主 saved approval / 会话权限；不管理宿主 saved approval 列表（宿主自行管理）。
- 账号导入覆盖连接时不再自动清除已存在的宿主 saved approval 或旧会话规则（连接 ID 保留时旧授权仍可能匹配）；需要时由用户在新会话操作或通过宿主权限设置清理。
- `host` 模式不改变 AI 审批模型先于宿主权限弹窗的顺序，不实现读取宿主 saved approval 的预检查。
- 不修改 OpenCode 宿主；不改变只读连接拒绝写、`forceManual`（`db_import`）需要授权时不走 AI 审批模型、直接人工确认的行为、审批方式/范围/模型设置行为。
- 不处理 `session.update` 的多写入方并发竞争。

## 涉及文件

- `gui/plugin.toml`：删除 `approvals` Store。
- `gui/lib/commands.js`、`gui/app.js`、`gui/init.js`：设置项、模式流程、RPC 调用、删除插件记忆管理、回退弹窗显示条件、快照字段。
- `src/server.js`：两个会话权限 RPC、session 辅助函数、evaluate hook 分支、`permissionAssert` always 写入/降级、metadata 处理。
- `gui/locales/*.json`（8 种）、`HANDOFF.md`、`README*.md`（8 种）：设置/行为说明与测试数量。
- `test/gui-commands.test.js`、`test/gui-app.test.js`、`test/gui-init.test.js`、`test/server.test.js`、`test/gui-locales.test.js`、`test/plugin-toml.test.js`：更新与新增覆盖。

## 测试计划

- `test/gui-commands.test.js`：
  - `normalizeApprovalMemoryMode`：`host`/`session` 透传、空白/非法/非字符串回退 fallback、fallback 非法回退 `host`。
  - 保留 `approvalScopeKey` 用例；移除 `normalizeRememberedApprovals` 用例。
- `test/server.test.js`：
  - `permissionSessionCheck`：有精确 allow 规则返回 allowed true；无规则/规则 action、resource 不匹配/最后匹配为 ask 或 deny 返回 false；`ctx.session` 缺失或 `get` 抛错返回 `ok:false`；非法参数返回错误。
  - `permissionSessionRemember`：写入 `{action:"remote_ops", resource, effect:"allow"}` 并保留其它规则；同 action+resource 旧规则被替换且追加到末尾；非法 resource（空/控制符/超长）/无 ctx.session/get/update 抛错返回 ok false。
  - `permissionAssert`：session 模式 + 事件 reply always → 调用 `ctx.session.update` 写入规则、返回 decision always（含 `forceManual` metadata）；更新失败 → decision once 且仍返回 ok true；host 模式的 always 不触碰 ctx.session。
  - evaluate hook（async 调用）：host 模式 allow 保持 allow、ask 保持 ask（含 `forceManual` metadata）、message 含 reason/command/连接信息；session 模式有匹配会话 allow 规则 → allow、无规则 → ask、有 deny 不覆盖、session get 抛错 → ask、metadata 缺失 mode 按 host；evaluate 对非 remote_ops 不处理。
- `test/gui-app.test.js`（host mock 增加 `permissionSessionCheck` / `permissionSessionRemember` 处理器与 `ctx.session` 所需路径/或仅 RPC mock）：
  - 默认/切换 `approvalMemoryMode` 的快照与 `updateSettings` 规范化；快照不再含 `rememberedApprovals`，旧 `revokeRememberedApproval`/`clearRememberedApprovals` 请求无副作用。
  - host 模式人工审批请求的 `resources`/`save` 都是 scopeKey、metadata 含 `approvalMemoryMode: "host"` 与 `forceManual`；成功后不写任何插件 Store；同范围再次操作仍再次走 `permissionAssert`（由宿主决定是否弹窗）；host 模式回退快照 `allowAlways` 为 false。
  - session 模式：`permissionSessionCheck` 返回 allowed → 直接运行、不调用 `permissionAssert`/审批模型、审计 `approvalSource === "session"`；返回 false/失败 → 进入 human 或 ai 分支；`db_import` 先预检后参与同一流程：allowed 时直接执行（审计 `session`），未命中时进入人工确认且不调用 AI 审批模型；`db_import` 在 host 模式请求包含 `save`，host permission 返回 always 按一次处理但保留宿主保存能力。
  - session 模式回退 `confirm` decision `always` → 调用 `permissionSessionRemember`（正确 sessionID/resource）后启动；RPC 失败仍启动且不抛错；等待期间取消不启动；快照 `allowAlways` 仅在 session 模式且有 sessionID/scopeKey 时为 true（含 `db_import`），重复 confirm 被忽略。
  - host 模式 `confirm always` 不调用 remember，按一次启动。
- `test/gui-init.test.js`：
  - 设置页审批分区渲染保存方式下拉（默认 host、切到 session 发送 `updateSettings { approvalMemoryMode: "session" }`、非法值回退）；设置页不再渲染已记住授权区块/清空按钮。
  - 回退确认弹窗按快照 `pendingConfirms[].allowAlways` 显示/隐藏「始终允许」与提示（`db_import` 使用导入文案且 `allowAlways true` 时显示始终允许）；点击仍返回 `always`；`allowAlways false` 时仅执行/拒绝。
- `test/gui-locales.test.js`：8 语言新增/删除键一致、占位符一致。
- `test/plugin-toml.test.js`：若断言 stores，更新为不含 `approvals`。
- 全量 `node --test` 通过，更新 `HANDOFF.md` 与 `README*.md` 测试数量与功能说明。
