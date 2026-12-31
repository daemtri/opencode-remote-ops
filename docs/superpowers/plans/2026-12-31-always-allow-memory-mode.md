# 始终允许记忆方式 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把「始终允许」授权从插件 `approvals` Store 迁移到宿主/会话，提供全局 `approvalMemoryMode: "host" | "session"`（默认 `host`）配置。

**Architecture:** `host` 模式依赖 OpenCode 原生 project 级 saved approval（对齐 `resources`/`save` 为 scopeKey，evaluate hook 不再压住宿主 allow）；`session` 模式由 server 通过 `ctx.session.get/update` 读写 `Session.Info.permissions` 中的精确 allow 规则，并以 `permissionSessionCheck/Remember` RPC 和 evaluate hook 分支控制插件审批短路。插件端删除 `approvals` Store 与所有记住/撤销逻辑。

**Tech Stack:** OpenCode server plugin（ESM、JSON Schema RPC、`ctx.permission` / `ctx.session` / `ctx.event`）、GUI app/init（CommonJS + Psychoscript UI）、Node 内置测试运行器。

**Spec:** `docs/superpowers/specs/2026-12-31-always-allow-memory-mode-design.md`

## Global Constraints

- 无新依赖；server 半边 ESM，GUI 半边 CommonJS、不 require npm 包。
- scope key 固定为 `connectionId|tool|write` 或 `connectionId|tool|read`，由 `commands.approvalScopeKey` 生成；`resources` 与 `save` 统一使用 `[scopeKey]`。
- 默认 `approvalMemoryMode = "host"`；全局设置，不按连接配置；改动仅影响之后创建的任务。
- 只读连接写拒绝保持在审批策略前；`forceManual`（`db_import`）始终强制人工：不短路、不传 `save`、不写会话规则、回退弹窗无「始终允许」，evaluate hook 强制 `ask`。
- 插件不存储任何授权状态；删除 `approvals` Store 及其 UI/请求/快照字段；旧数据不迁移。
- session 模式只认 `action === "remote_ops"` 且 `resource` 与本次 scopeKey 完全相等的规则，按规则顺序最后匹配生效；读写范围互不放行。
- host 模式 evaluate hook 保留宿主 `allow`（配置 allow 也会放行），session 模式 evaluate hook 仅放行插件写入的会话规则，其余强制 `ask`；`event.effect === "deny"` 不覆盖。
- 8 种语言 locale 键集合/占位符一致（en, zh, zht, ja, ko, de, es, fr）。
- 仅本地 git commit，不 push。

## Review Focus

- session 模式 `ctx.session.get/update` 缺失或抛错时，check 视为未命中、always 写入失败按 `once` 处理，绝不阻塞本次已获人工允许的执行。
- `forceManual`（`db_import`）在两种模式和任何宿主/配置 allow 下都必须强制 `ask`、不写会话规则、回退弹窗不出现「始终允许」。
- 会话规则更新必须保留其它有效规则、移除同 action+resource 旧规则并追加到末尾；读-合并-写异常不得覆盖/清空会话规则。
- session 模式下回退弹窗等待 `permissionSessionRemember` 期间任务被取消/结束后不得再启动。
- `host` 模式回退弹窗与无 `sessionID`/scopeKey 无效时不显示「始终允许」；旧 `allow` 布尔兼容行为保持。

---

### Task 1: `normalizeApprovalMemoryMode` helper

**Files:**
- Modify: `gui/lib/commands.js`
- Test: `test/gui-commands.test.js`

**Interfaces:**
- Produces: `normalizeApprovalMemoryMode(value, fallback = "host") -> "host" | "session"`；仅接受严格字符串 `"host"` / `"session"`，否则返回规范化后的 fallback（fallback 非二者时返回 `"host"`）。
- Removes: `normalizeRememberedApprovals`、`MAX_REMEMBERED_APPROVALS` 导出/实现；保留 `approvalScopeKey`。

- [ ] **Step 1:** 在 `test/gui-commands.test.js` 新增 helper 测试：`normalizeApprovalMemoryMode("host")==="host"`、`"session"==="session"`、`" session "` 等非法值回退（不 trim 透传）、`undefined/null/1/""` 回退默认、fallback 为 `"session"` 时非法值回退 `"session"`、fallback 非法回退 `"host"`；删除 `normalizeRememberedApprovals` 用例并更新顶部 destructuring/导出断言。
- [ ] **Step 2:** 运行 `node --test test/gui-commands.test.js` 确认新测试失败（helper 未定义）。
- [ ] **Step 3:** 在 `gui/lib/commands.js` 实现并导出 `normalizeApprovalMemoryMode`，删除 remembered 规范化函数与常量、导出项。
- [ ] **Step 4:** 重新运行该测试文件通过；`node --check gui/lib/commands.js`。
- [ ] **Step 5:** commit：`feat: add approval memory mode normalization helper`（含 commands.js 与测试）。

### Task 2: Server 会话权限 RPC、hook 与 permissionAssert

**Files:**
- Modify: `src/server.js`
- Test: `test/server.test.js`

**Interfaces:**
- Produces helpers inside `createRemoteOps`（不导出）：
  - `normalizeSessionRules(value) -> Array<{action,resource,effect}>`
  - `sessionRuleAllows(sessionID, resources) -> Promise<boolean>`
  - `rememberSessionRule(sessionID, resource) -> Promise<boolean>`
- Produces RPC:
  - `permissionSessionCheck({ sessionID, resources }) -> { ok, allowed, error }`
  - `permissionSessionRemember({ sessionID, resource }) -> { ok, error }`
- `permissionAssert` 输出保持 `decision: "once" | "always"`；metadata 读取 `approvalMemoryMode`（缺省 `host`）与 `forceManual`。
- evaluate hook 回调改为 async；保留现有 message 补全并补充 metadata 中 `connectionName` / `tool` 行（存在时）。

- [ ] **Step 1:** 在 `test/server.test.js` 新增测试：
  - `permissionSessionCheck`：允许/不匹配/最后匹配为非 allow/无 ctx.session/get 抛错/非法参数。
  - `permissionSessionRemember`：合并保留其它规则、替换同 action+resource 并追加末尾、非法输入、ctx.session 不可用或 update 抛错。
  - `permissionAssert`：session 模式 always 写入并返回 always；写入失败返回 once 且 ok true；forceManual always 不写且返回 once；host 模式 always 不触碰 ctx.session。
  - evaluate hook（await 调用）：host allow 保留、host ask 保留、forceManual ask、message 含连接名/工具；session 匹配 allow、无规则 ask、非 allow 会话规则 ask、deny 不覆盖、无 mode 按 host、session.get 抛错 ask、非 remote_ops 不动。
- [ ] **Step 2:** 运行 `node --test test/server.test.js` 确认新测试失败。
- [ ] **Step 3:** 在 `src/server.js`：
  - `rpcDefinition.methods` 增加两个 RPC schema（见 Spec「Server RPC 与实现」，校验/输出 required 与 additionalProperties:false）。
  - 实现三个会话辅助函数与两个 RPC handler；输入校验按 spec（resource ≤256、无控制字符）。
  - `permissionAssert` 在 decision 计算后按 mode/forceManual 写入或降级（host 不动；session + always + 非 forceManual + resources.length===1 写 `rememberSessionRule(sessionID, resources[0])`，失败或 forceManual 将 decision 置 `once`）。
  - evaluate hook 改 async：`deny` 直接返回；补全 message（reason、command，有 metadata.connectionName/tool 时追加 `connectionName · tool` 行）；forceManual → ask；mode session → `sessionRuleAllows` 真则 allow 否则 ask；mode host 保留 effect；异常捕获保守 ask。
- [ ] **Step 4:** 运行 `node --test test/server.test.js` 全绿；`node --check src/server.js`。
- [ ] **Step 5:** commit：`feat: add session-scoped permission RPCs and hook modes`。

### Task 3: GUI app 设置、审批流程与移除插件授权存储

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Settings snapshot `settings.approvalMemoryMode` 默认 `"host"`；`updateSettings` 接受 `approvalMemoryMode` 并规范化（回退当前值）。
- 任务对象 `job.approvalMemoryMode`（创建时捕获）、`job.forceManual`；`buildHostPermissionRequest` 的 `resources: [scopeKey || connectionId || "unknown"]`、`save: scopeKey && !forceManual ? [scopeKey] : omit`，metadata 增加 `approvalMemoryMode`、`forceManual`。
- 快照 `pendingConfirms[]` 增加 `allowAlways`（session 模式 && !forceManual && sessionID && scopeKey 有效）；移除 `rememberedApprovals`。
- 删除 `approvalsStore`、`readApprovals`、`rememberApproval`、`forgetApprovalsForConnection`、`hasRememberedApproval`、`snapshotRememberedApprovals`、`revokeRememberedApproval`/`clearRememberedApprovals` 请求分支；删除连接、导入覆盖不再调用清理。

- [ ] **Step 1:** 在 `test/gui-app.test.js` 更新/新增测试（先让目标行为测试失败）：
  - updateSettings/snapshot 的 memory mode 默认、切换、非法回退；snapshot 无 `rememberedApprovals`；removed requests 无状态副作用。
  - host 模式：`permissionAssert` payload `resources/save` 为 scopeKey、metadata 含 mode/forceManual；成功后无插件 Store 写入；每次同范围操作仍调用 `permissionAssert`；回退快照 `allowAlways === false`。
  - session 模式：mock `permissionSessionCheck` 返回 allowed → 不调用 `permissionAssert`/`approveOperation`、直接运行、审计 `approvalSource === "session"`；false/异常 → 进入 human/ai；`db_import` forceManual 不 check、`allowAlways === false`。
  - session 回退 `confirm always` → 调用 `permissionSessionRemember` 正确参数后启动；失败仍启动；等待期间取消后不启动。
  - host 模式 `confirm always` 不调用 remember、按一次启动。
- [ ] **Step 2:** 运行 `node --test test/gui-app.test.js` 确认失败。
- [ ] **Step 3:** 在 `gui/app.js` 实现设置字段、删除 approvals 相关状态/逻辑、重构审批流程（policy → session check → 命中运行 / 继续 human/ai/none）、更新 buildHostPermissionRequest/requestHostPermission/handleConfirm/快照；确保 `rpcCall` 用于 `permissionSessionCheck`/`permissionSessionRemember`。
- [ ] **Step 4:** 运行 `node --test test/gui-app.test.js` 通过；`node --check gui/app.js`。
- [ ] **Step 5:** commit：`feat: switch approval memory to host and session modes in app`。

### Task 4: Settings page、回退弹窗与文案

**Files:**
- Modify: `gui/init.js`、`gui/plugin.toml`
- Modify: `gui/locales/{en,zh,zht,ja,ko,de,es,fr}.json`
- Test: `test/gui-init.test.js`、`test/gui-locales.test.js`、`test/plugin-toml.test.js`

**Interfaces:**
- `approvalSettingsState(settings)` 增加 `memoryMode`；设置页审批分区新增保存方式 select 行发送 `updateSettings { approvalMemoryMode }`。
- 移除 `rememberedApprovalConnectionName`、`buildRememberedApprovalsSection`、`confirmClearRememberedApprovals` 及调用。
- 回退确认弹窗 `allowRemember = item.allowAlways === true`（不再只看 `!forceManual`）。
- Locale：新增 `settings.approvalMemoryModeTitle/Hint/Host/Session`、`confirm.reasonSession`；删除 spec 列出的 11 个 remembered/clearRemembered/reasonRemembered 键。
- `gui/plugin.toml` 删除 `approvals` Store。

- [ ] **Step 1:** 更新 `test/gui-init.test.js`（设置页渲染/切换发送、无已记住区块/清空、回退弹窗按 `allowAlways` 显示/隐藏且 always 决策保持；forceManual 隐藏）、`test/gui-locales.test.js`（8 语言键/占位符一致）、`test/plugin-toml.test.js`（stores 不含 approvals）并确认失败。
- [ ] **Step 2:** 修改 `gui/init.js`、`gui/plugin.toml`、8 份 locale。
- [ ] **Step 3:** 运行 `node --test test/gui-init.test.js test/gui-locales.test.js test/plugin-toml.test.js` 及 `node --check gui/init.js` 通过。
- [ ] **Step 4:** 全量 `node --test` 通过。
- [ ] **Step 5:** commit：`feat: add approval memory mode setting and drop plugin approvals store`。

### Task 5: 文档与全量验证

**Files:**
- Modify: `HANDOFF.md`、`README*.md`（8 种）
- Test: 全量测试

- [ ] **Step 1:** 更新 `HANDOFF.md` 与 8 份 README 中「始终允许」、设置页、账号导入导出清理授权、测试数量等描述为新语义（host 默认项目级 / session 当前会话 / 插件不存授权 / 无已记住列表）。
- [ ] **Step 2:** 运行 `node --test`（全量）并记录实际通过数。
- [ ] **Step 3:** 根据实际数量更新 HANDOFF/README 测试计数，重跑全量测试与 `node --check gui/app.js gui/init.js src/server.js gui/lib/commands.js`。
- [ ] **Step 4:** commit：`docs: document approval memory modes`。
