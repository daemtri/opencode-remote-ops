# 设置入口统一到官方设置页设计

日期：2026-12-26

## 目标

移除内容拥挤的小设置弹窗，把插件的全部设置统一到已经注册的 OpenCode 官方设置页（`remote-ops`），面板与连接管理里的「设置」按钮直接通过官方 `Layout.OpenSettings("remote-ops")` 跳转到该页面，消除弹窗与设置页两套重复 UI。

## 背景

- 当前设置弹窗 `SETTINGS_DIALOG_ID` 使用 `AddDialog` 的 `size: "normal"`，内容区写死 `maxH: 520` 滚动，已包含审批方式/审批范围/审批模型/附加规则/已记住的授权/保留策略/审计摘要/导出/清空，内容持续增长，阅读和操作拥挤。
- 插件已经通过 `ctx.AddSettingsPage({ id: "remote-ops", ... })` 注册了官方设置页，内容由 `buildSettingsPage(view, snap)` 渲染；`Layout.OpenSettings(pageId)` 是 OpenCode 官方 API（内置插件也在使用），当前宿主 2.6.7 与插件契约 `1.22` 可用。

## 范围

- 面板底部「设置」按钮（`remote-ops-open-settings`）点击后调用 `Layout.OpenSettings("remote-ops")`，不再打开设置弹窗。
- 连接管理页底部「设置」按钮点击后先关闭连接管理弹窗，再调用 `Layout.OpenSettings("remote-ops")`。
- 删除小设置弹窗及其专属代码：`SETTINGS_DIALOG_ID`、`settingsOpenedFromManager`、`openSettingsDialog`、`closeSettingsDialog`、`buildSettingsDialog`、`buildApprovalSettingsSection`、`buildRetentionSettingsSection`，以及 `ctx.AddDialog({ id: SETTINGS_DIALOG_ID, ... })` 注册。
- 官方设置页 `buildSettingsPage` 及现有子区块内容保持不变：审批设置、已记住的授权、保留策略、审计摘要/导出/清空、连接列表；审批附加规则编辑器的失焦保存与提交保存逻辑保留。
- 新增 `openSettingsPage(fromManager)` 辅助函数：`fromManager === true` 时先 `closeConnectionsDialog()`，随后在 try/catch 中调用 `Layout.OpenSettings("remote-ops")`（调用失败静默忽略，与现有 `Dialog.Open`/`Layout.TogglePanel` 的容错风格一致）。
- 保持其余弹窗不变：连接管理弹窗、连接新建/编辑弹窗、写确认弹窗、回退确认弹窗。
- 不新增/删除本地化 key（`settings.title` 等旧 key 保留，避免无意义的多语言改动）；不改变任何设置的保存格式与行为。

## 非目标

- 不重新设计设置页内部的区块顺序、Tabs、折叠或连接列表位置（保留现有 `buildSettingsPage` 结构）。
- 不新增小弹窗回退；如果宿主缺少 `Layout.OpenSettings` 或调用抛错，则静默忽略。
- 不修改任何 GUI contract / app 半边 / server 半边协议。

## 涉及文件

- `gui/init.js`：调整两处设置按钮动作；新增 `openSettingsPage`；删除小设置弹窗注册与专属构建函数/状态；保留设置页及共享编辑器保存逻辑。
- `test/gui-init.test.js`：Layout mock 增加 `OpenSettings(pageId)` 记录 `host.settingsOpens`；更新原设置弹窗相关断言为设置页/设置入口断言；迁移仍需要覆盖的弹窗专属测试（审批配置、审计摘要/导出/清空、空态等）到设置页渲染。
- `README*.md`（8 种语言）、`HANDOFF.md`：把「设置弹窗」描述改为官方设置页直达入口；测试数量按最终实际结果更新。

## 测试计划

- `test/gui-init.test.js`：
  - 不再注册 `remote-ops-settings` 弹窗（`host.dialogs["remote-ops-settings"]` 不存在）。
  - 面板设置按钮点击后记录 `Layout.OpenSettings("remote-ops")`，不调用 `Dialog.Open`。
  - 连接管理弹窗设置按钮点击后关闭连接管理弹窗并调用 `Layout.OpenSettings("remote-ops")`。
  - 设置页测试覆盖：审批方式/范围/模型与附加规则、已记住的授权列表/撤销/清空确认、保留策略档位、审计摘要开关/导出/清空确认、空态禁用、连接列表，全部通过 `host.settingsPage.render(view, {})` 验证。
  - 界面语言测试不再断言设置弹窗 title，改为断言设置页入口与设置页内容仍按当前语言渲染。
- 全量 `node --test` 通过；`node --check gui/init.js` 通过。
