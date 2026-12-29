# 操作流手动终止运行中操作设计

日期：2026-12-30

## 目标

在右侧操作流中为「运行中」的远程操作提供手动终止入口，用户不必等待超时或停止整轮 AI 对话即可取消当前操作，并在操作流、审计和工具结果中保持一致状态。

## 背景

- 远程操作耗时可能很长：`db_export` / `db_import` 默认 600 秒（最长 3600 秒），其他操作默认几十秒以上。
- 取消能力已有底层实现：`gui/app.js` 的 `cancelJob()` 已按阶段处理取消，并对运行中的内置驱动操作调用 `dbCancel` / `redisCancel` / `s3Cancel` / `sshCancel`；`finalizeCancelled()` 统一写入审计并把 `cancelled: true` 返回给工具调用。
- 当前缺少的是操作流 UI 入口、窗口半边到 app 半边的 `cancelOperation` 请求转发、本地化文案和对应测试。

## 范围

- 仅对状态为 `running` 的操作显示终止入口（操作行右侧的小图标按钮 + 右键菜单「终止操作」）。
- 只读操作（`op.write` 不为 true）点击后直接发送 `cancelOperation { id }`。
- 写操作（`op.write === true`）点击后先弹 `Dialog.ConfirmAsync` 确认，标题「终止操作」，正文提示「该操作可能已部分生效，终止不会回滚已执行的内容。确定要终止吗？」，确认按钮「终止」，`destructive: true`；用户取消则不发送请求。
- 发送取消前用最新快照确认该操作仍为 `running`，避免对刚结束的操作发送取消。
- `gui/app.js` 的 `request()` 新增 `cancelOperation` 分支：读取字符串 `id`，存在时调用 `cancelJob(id, t("errors.cancelledByUser"))`；未知/空 id、已结束操作安全无操作；重复取消保持幂等（不重复发送取消 RPC）。
- 取消后的状态由现有 `cancelJob` / `finalizeCancelled` 流程产生：操作状态 `cancelled`，错误信息 `errors.cancelledByUser`（「已手动终止」），审计记录 `cancelled`，工具结果携带 `cancelled: true`。
- 8 份 `gui/locales/*.json` 新增相同键：
  - `op.cancel`：终止操作（按钮可访问名称/提示与右键菜单标题）
  - `confirm.cancelOperationTitle`
  - `confirm.cancelOperationBody`
  - `confirm.cancelOperationConfirm`
  - `errors.cancelledByUser`
- `gui/init.js` 操作行结构调整为：可点击的标题/元信息列与终止图标按钮在同级横向排列，避免点击终止按钮时触发行的展开/折叠；终止按钮使用已确认存在的内置图标 `stop`。
- 右键菜单在操作处于 `running` 时增加 `cancel-operation` 项，复用同一个写操作确认/发送逻辑。
- 文档：在 `HANDOFF.md` 与 8 份 `README*.md` 的操作流说明中补充运行中操作可手动终止。

## 非目标

- 不在 `queued`、`waiting_confirm`、`approving` 等阶段提供面板终止入口（等待确认仍由确认/拒绝弹窗处理；审批中会自动升级为人工确认）。
- 不实现取消回滚、远端进程强制杀死或服务端请求中止保证（沿用各驱动现有取消语义）。
- 不修改 RPC 协议、`src/server.js` 或内置驱动的取消实现。
- 不改变操作流按会话隔离、保留策略、清空显示等既有行为。

## 涉及文件

- `gui/app.js`：`request()` 处理 `cancelOperation`。
- `gui/init.js`：`cancelOperation(op)` 辅助函数、运行中操作按钮、右键菜单项、操作行布局调整。
- `gui/locales/{en,zh,zht,ja,ko,de,es,fr}.json`：5 个新文案键。
- `test/gui-app.test.js`：运行中操作取消的 app 半边测试（取消 RPC、结果/审计、未知 id、重复取消）。
- `test/gui-init.test.js`：终止按钮显示条件、只读直接取消、写操作确认与取消、右键菜单项、最新快照检查。
- `HANDOFF.md`、`README*.md`：功能说明。

## 测试计划

- `test/gui-app.test.js`：
  - 运行中的 `db_query` 收到 `cancelOperation { id }` 后调用对应 `dbCancel { requestId }`，驱动返回 `cancelled: true` 后操作状态为 `cancelled`、finish 结果 `cancelled: true` 且错误为「已手动终止」、审计状态为 `cancelled`。
  - 未知/空 id 不抛错且不调用取消 RPC；对同一运行中操作重复请求 `cancelOperation` 只发送一次 `dbCancel`。
  - 已结束的操作收到 `cancelOperation` 不改变其状态。
- `test/gui-init.test.js`：
  - 只有 `status === "running"` 的操作渲染 `{id}-cancel` 按钮；结束/等待确认等状态不渲染。
  - 只读操作点击按钮直接发送 `cancelOperation { id }`，不弹确认框。
  - 写操作点击按钮先弹确认框（断言标题/正文/确认按钮/destructive），拒绝不发送、确认后发送；确认期间操作已结束后不再发送。
  - 右键菜单对运行中操作包含 `cancel-operation` 项，选择后走相同取消流程；非运行中操作菜单不包含该项。
  - 终止按钮与行切换展开是同级而非嵌套，点击终止按钮不改变展开状态（结构断言）。
- 本地化测试验证 8 份文案键与占位符一致；`node --check gui/init.js`、`node --check gui/app.js`、`npm test` 全部通过。
