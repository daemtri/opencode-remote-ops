# 账号导入导出设计（含凭据、口令加密、部分导出）

日期：2026-12-27

## 目标

在 Remote Ops 官方设置页提供账号（连接）导入导出：导出可勾选部分或全部连接及其系统钥匙串凭据（SSH 私钥/私钥口令/SSH 密码、DB/Redis 密码、S3 Secret Access Key/Session Token），用用户口令加密为 JSON 文件保存到下载目录；导入时选择文件并输入口令，先展示安全预览与同名冲突，再由用户选择跳过或覆盖同名连接后写入本机连接 Store 与系统钥匙串。

本功能只由人工在 GUI 操作，不注册 AI 工具，不把明文凭据暴露给 AI、窗口半边快照、日志、审计或 Store。

## 范围

包含：

- 导出时弹窗勾选连接（默认全选，支持逐个勾选、全选、全不选），自动补齐并锁定 SSH 隧道依赖。
- 口令加密文件（scrypt + AES-256-GCM），导出两次输入口令，导入一次输入口令。
- 导入预览：名称、类型、目标、是否含凭据、冲突/无效状态；同名策略选择（跳过同名，默认 / 覆盖同名）。
- 新增连接、覆盖同名连接（保留本机连接 ID 与位置，完整替换凭据，清除该连接已记住的授权）、SSH 隧道引用重映射。
- 导出全部连接元数据：名称、类型、标签、只读、审批范围、SSH 字段、DB/Redis 字段、`sshTunnel`、S3 字段。

不包含：

- 全局设置、已记住的授权、审计、known_hosts 的导出/导入。
- 明文导出；云同步；导出位置选择器（固定保存到下载目录，沿用 `Workspace.SaveDownloadAsync`）。
- 导入后自动测试连接（离线/跨机导入不依赖网络）；导入合并字段（覆盖是整条替换，不是按字段合并）。
- 按条目选择导入（无效条目自动剔除，仅同名冲突可选跳过/覆盖）。
- 远程（非同机）OpenCode server 上的账号导入导出；不新增 AI 工具或命令面板入口。

## 用户体验

### 设置页入口

在 Remote Ops 官方设置页 `buildSettingsPage` 中，审计分区之后、连接列表之前新增「账号导入导出」分区（`settings.vaultTitle`），两行：

- 「导出账号」：说明文案含当前连接数与“导出文件包含凭据，使用口令加密”；按钮「导出」（复用 `common.export`）。无连接或 `snap.vaultBusy === true` 时禁用。
- 「导入账号」：说明文案“从加密导出文件导入连接和凭据”；按钮「导入」（新增 `common.import`）。`snap.vaultBusy === true` 时禁用。

### 导出流程

1. 点击「导出」打开导出选择弹窗（`ctx.AddDialog`，新增 `VAULT_EXPORT_DIALOG_ID`，标题 `vault.exportTitle`，尺寸 `"tall"`）。
2. 弹窗列出当前全部连接：复选框、名称、类型徽标、目标（`commands.connectionTarget`）。默认选中所有可导出连接。
   - 带 SSH 隧道的 DB/Redis 连接被选中时，其 `sshTunnel` 指向的 SSH 连接自动选中并锁定：复选框不可取消，行内显示「隧道依赖」徽标。取消全部依赖它的 DB/Redis 后，该 SSH 连接恢复可自由勾选。
   - `sshTunnel` 非空但目标不是现存 SSH 连接的连接：行内显示阻塞原因（`errors.tunnelMissing`），复选框禁用且不参与选中。
   - 顶部提供「全选」「全不选」文字按钮：全选选中全部可导出连接并锁定依赖；全不选清空全部选中（含依赖）。至少选中 1 个连接时「导出」确认按钮可用。
3. 点击确认：关闭选择弹窗，连续两次 `Dialog.PromptAsync({ secret: true })` 设置加密口令（`vault.exportPassphraseTitle/Body`、`vault.exportConfirmTitle/Body`）；任一次取消则中止。校验：口令不裁剪空白，长度必须 8..1024 字符，两次必须一致；不一致/过短用错误 toast 提示（`errors.vaultPassphraseMismatch` / `errors.vaultPassphraseTooShort`）。校验通过后发送 `request("vaultExport", { selectedIds, passphrase })`。
4. app 半边执行导出（见下）；成功 toast 显示保存路径（`toast.vaultExported`），失败显示脱敏错误 toast。
5. 导出期间 `snap.vaultBusy === true`；同一时间只允许一个导出或导入操作，冲突时错误 toast（`errors.vaultBusy`）。

选择状态保存在 window 半边本地（按弹窗会话），不进入快照。app 半边执行导出时按**当前**连接列表重新解析 `selectedIds`：忽略已不存在的 id 和阻塞项，仍为被选中 DB/Redis 自动补齐现存 SSH 隧道目标；解析后为空则报错 `errors.vaultExportEmpty`。

### 导入流程

1. 点击「导入」：`Workspace.PickFileAsync({ title: t("vault.importTitle"), extensions: ["json"] })`；取消/空返回则中止；`Workspace` 不可用或抛错时错误 toast（`errors.vaultFilePickerUnavailable`）。取第一个路径。
2. `Dialog.PromptAsync({ secret: true, title: t("vault.importPassphraseTitle"), body: t("vault.importPassphraseBody"), confirmLabel: t("vault.importDecrypt") })` 输入口令；取消则中止。发送 `request("vaultImportDecrypt", { path, passphrase, windowId })`（`passphrase` 只在内存中经过 contract 请求，不进入快照）。
3. app 半边置 `vaultBusy = true`，检查同机 server 与钥匙串可用性，调用 server RPC `vaultOpen` 读取、解密、校验文件；失败时复位 `vaultBusy`、用错误 toast 提示对应本地化文案并结束（不创建快照、不保留候选数据）。
4. 成功后 app 半边解析明文载荷、生成安全预览并把明文候选保留在 app 半边内存（`vaultImportCandidate`，不进入快照/日志/Store）。快照新增：
   ```js
   vaultImport: null | {
     id: string,                 // 本次导入会话 id
     windowId: string,           // 发起窗口 id
     entries: [{
       index: number,
       name: string,
       kind: string,
       target: string,
       hasSecrets: boolean,
       conflict: boolean,        // 是否与本机已有同类型同名连接冲突
       existingName?: string,    // 冲突连接的本机名称
       invalidReason?: string    // 无效原因（已本地化文本；有值即无效）
     }],
     counts: { total: number, addable: number, conflict: number, invalid: number }
   }
   ```
   快照中不包含任何导出文件里的凭据、口令、文件路径（仅保留连接名称/类型/目标等安全信息）。
5. 发起窗口的 window 半边观察到 `snap.vaultImport.windowId === 本窗口 id` 且该 `id` 尚未打开过时，重置本地策略为 `"skip"` 并 `Dialog.Open(VAULT_IMPORT_DIALOG_ID)`（标题 `vault.importDialogTitle`，尺寸 `"tall"`）。非发起窗口不打开弹窗。
6. 导入预览弹窗：
   - 概要：`vault.importSummary`（总数、新增、同名冲突、无效数量）。
   - 条目行：名称、类型徽标、目标、凭据状态（`hasSecrets` 为真显示「含凭据」徽标，否则不显示）、状态徽标：`invalidReason` 非空显示「无效」及原因；`conflict` 为真显示「同名冲突」，并按当前策略显示「将跳过」或「将覆盖」；否则显示「新增」。
   - 存在冲突（`counts.conflict > 0`）时显示同名策略选择（`ui.segmented` 或 `ui.select`，key `remote-ops-vault-import-policy`）：`skip` = 跳过同名（默认，保留本机），`overwrite` = 覆盖同名。策略只影响预览中的冲突行与确认按钮可用性。
   - 底部按钮：取消（`common.cancel`）与确认导入（`vault.importConfirm`）。可导入条目数 = `counts.addable + (policy === "overwrite" ? counts.conflict : 0)`；为 0 或 `snap.vaultBusy === true` 时确认按钮禁用。
   - 确认：发送 `request("vaultImportApply", { id, policy, windowId })`；app 受理时同步置 `vaultBusy = true` 并发布快照，应用期间弹窗保留、按钮禁用。
   - 取消/关闭弹窗（`onDismiss`）：仅当 `snap.vaultImport` 仍匹配当前 `id`、`windowId` 且 `snap.vaultBusy !== true` 时发送 `request("vaultImportCancel", { id, windowId })`；app 清除候选并置 `vaultImport: null`。应用执行期间（`vaultBusy === true`）的取消/关闭请求被忽略。弹窗因导入完成/取消而从快照消失时，发起窗口关闭弹窗（仅关闭自己打开的 `VAULT_IMPORT_DIALOG_ID`）。
7. 应用结果：app 半边清理候选并复位快照（`vaultImport: null`、`vaultBusy: false`）、`bump(true)`，并始终 toast 结果计数（`toast.vaultImported` + `vault.importResult` 占位符 `{{added}}`/`{{overwritten}}`/`{{skipped}}`/`{{failed}}`）；无失败用成功 toast，有失败用错误 toast，并 `setNotice("error", ...)` 在设置页通知中列出失败/无效条目名称与原因（受 `setNotice` 1000 字符上限与 `redactSecrets` 约束）。

### 门禁与并发

- app 半边维护内存状态 `vaultBusy`（布尔，导出/解密/应用任一任务执行中为 true，并暴露到快照 `snap.vaultBusy`）。`vaultExport`、`vaultImportDecrypt`、`vaultImportApply` 在 `vaultBusy === true` 时立即拒绝并错误 toast `errors.vaultBusy`（`vaultImportApply` 为过期/重复请求时静默忽略，见下）。
- 待确认的导入预览（`vaultImport !== null`）不占用 `vaultBusy`：发起新的 `vaultImportDecrypt` 会先清除旧候选与旧 `vaultImport`（旧发起窗口观察到 id 变化或快照清空后关闭自己的预览弹窗），解密成功后以新会话替换。这样原发起窗口关闭后不会留下无法清理的锁定状态。
- `vaultImportApply` / `vaultImportCancel` 仅当 `snap.vaultImport` 存在且 `id`、`windowId` 都与当前会话一致时生效；过期请求（已被替换/已应用/已取消/来自其它窗口）静默忽略，不改变状态。`vaultImportApply` 受理时同步置 `vaultBusy = true`、拒绝 `vaultImportCancel`，快照保留当前 `vaultImport` 直至应用完成/失败时一并清空。

## 数据格式

### 明文载荷（仅 app 半边内存与加密前/解密后）

```json
{
  "format": "remote-ops.accounts",
  "version": 1,
  "exportedAt": "2026-12-27T08:00:00.000Z",
  "connections": [
    {
      "id": "c-abc123",
      "name": "prod-web",
      "kind": "ssh",
      "tags": ["prod"],
      "approvalScope": "inherit",
      "readOnly": false,
      "host": "10.0.0.5",
      "port": 22,
      "username": "deploy",
      "auth": "key",
      "secrets": { "sshKey": "-----BEGIN ...", "sshPassphrase": "..." }
    }
  ]
}
```

- 每个连接条目 = `commands.sanitizeConnection(conn)` 去掉 `sshKeyChunks`，再追加 `secrets` 对象。保留导出的 `id` 仅用于导入时重映射 `sshTunnel` 引用；导入时连接匹配按类型 + 名称，不按 `id`。
- `secrets` 只包含非空且与类型/认证方式相关的键：
  - SSH `auth: "key"`：`sshKey`（必需）、`sshPassphrase`（可选）。
  - SSH `auth: "password"`：`sshPassword`（必需）。
  - `mysql` / `postgres`：`dbPassword`（必需）。
  - `redis`：`dbPassword`（可选，无密码时省略）。
  - `s3`：`s3SecretAccessKey`（必需）、`s3SessionToken`（可选）。
- 校验/大小上限：
  - `MAX_VAULT_CONNECTIONS = 500`；`connections` 必须为数组且长度 ≤ 500。
  - 单条凭据字符串 ≤ 65536 字符（`MAX_VAULT_SECRET_CHARS`）；非法字符/控制字符规则沿用现有连接校验。
  - 明文载荷序列化后 UTF-8 字节数 ≤ 4 MiB（`MAX_VAULT_PAYLOAD_BYTES`）。
  - 接受文件内 `id` 为 ≤ 128 字符的非空字符串（无控制字符）；文件内 `id` 重复时后出现的条目无效；同类型同名（忽略大小写与首尾空白）重复时后出现的条目无效。
- 条目有效性校验（预览与执行时均按当前连接列表重算）：
  - 先做凭据完整性检查：按类型/认证方式要求 `secrets` 含必需非空凭据（不依赖本机钥匙串旧值）；缺凭据为无效。
  - 将条目元数据 + 对应表单字段（`sshKey`/`sshPassphrase`/`sshPassword`/`dbPassword`/`s3SecretAccessKey`/`s3SessionToken`）组成表单载荷，调用 `commands.validateConnectionInput(formPayload, null)`（固定 `existing = null`，强制要求文件自身携带必需凭据）；错误文本即 `invalidReason`。
  - `sshTunnel` 解析（仅 mysql/postgres/redis 且非空）：目标导出 `id` 必须对应文件内**有效**的 SSH 条目，或对应本机现存的 SSH 连接 id；否则无效（`errors.tunnelMissing`）。若目标文件内 SSH 条目本身无效，则依赖条目无效。
  - 文件内重复 id / 重复类型+名称、缺少必需凭据、校验失败、隧道目标无法解析均标记无效；无效条目在预览中显示原因且永不导入。

### 加密信封（导出文件内容）

导出文件为 UTF-8 JSON 文本（格式化缩进 + 末尾换行），扩展名 `.json`，默认文件名 `remote-ops-accounts-YYYYMMDD-HHMMSS.json`（UTC，规则同 `auditExportFileName`）：

```json
{
  "format": "remote-ops.accounts.encrypted",
  "version": 1,
  "kdf": {
    "algorithm": "scrypt",
    "N": 32768,
    "r": 8,
    "p": 1,
    "salt": "<Base64 16 字节>"
  },
  "cipher": {
    "algorithm": "aes-256-gcm",
    "iv": "<Base64 12 字节>",
    "tag": "<Base64 16 字节>",
    "data": "<Base64 密文>"
  }
}
```

- 密钥派生：`scrypt(passphrase, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })`（异步，避免阻塞事件循环；本机 Bun 1.4.4 已实测可用）。口令按 UTF-8 编码，不裁剪空白，长度 8..1024 字符。
- 加密：`aes-256-gcm`，随机 12 字节 IV，认证标签 16 字节；明文 = 明文载荷的紧凑 JSON UTF-8 字节。
- AAD：固定字段顺序的头部 JSON 字符串（UTF-8）：
  `JSON.stringify({ format, version, kdf: { algorithm, N, r, p, salt }, cipher: { algorithm, iv } })`，加密与解密必须使用相同构造。KDF 参数、算法名、格式/版本、IV 均被认证。
- 每次导出生成新的随机 16 字节 salt 与 12 字节 IV。
- 打开文件校验：
  - 文件必须是常规文件（`stat.isFile()`），字节数 ≤ 8 MiB（`MAX_VAULT_FILE_BYTES`）。
  - JSON 解析后 `format === "remote-ops.accounts.encrypted"`、`version === 1`；`kdf.algorithm === "scrypt"` 且 `N === 32768`、`r === 8`、`p === 1`；`cipher.algorithm === "aes-256-gcm"`；`salt`/`iv`/`tag`/`data` 为严格 Base64（字符集/长度合法）且解码长度分别精确为 16/12/16 字节与非空密文；其它格式/版本/参数一律拒绝（`BAD_FORMAT`）。
  - GCM 认证失败（口令错误或文件被篡改）统一返回 `BAD_PASSPHRASE`，不区分原因。
  - 解密后明文 UTF-8 字节数 > 4 MiB 返回 `TOO_LARGE`；明文 JSON 解析与字段校验在 GUI app 半边完成（失败 `errors.vaultPayloadInvalid`）。

### 导出内容生成与凭据读取

- app 半边对解析后的每个选中连接调用现有 `loadSecrets(conn)`（按类型/认证方式读取钥匙串；SSH 私钥按分片拼接）。任一所选连接失败（钥匙串不可用、缺私钥/密码/S3 Secret 等）→ **整个导出失败**，不调用 `vaultSeal`、不写文件；错误 toast 列出失败连接名称与原因（不含秘密）。未选中的连接不读取、不阻塞导出。
- 生成明文载荷前校验选中连接数与各凭据长度上限；超限给出 `errors.vaultExportTooLarge`。
- 先调用 RPC `vaultSeal` 得到信封 JSON，再调用 `Workspace.SaveDownloadAsync(fileName, envelopeJson)`（与审计导出同一 API，需已声明的 `workspace-write` 能力）；`SaveDownloadAsync` 返回 `res.error` 或抛错时错误 toast（`errors.vaultExportFailed`，含脱敏 detail）；成功 toast 含返回路径。

## 导入应用语义

导入确认后 app 半边按当前连接列表重新生成执行计划（预览可能已过时）：

### 冲突与动作

- 对每个文件内有效条目按类型 + 名称（`commands.findDuplicateConnectionName`）判断冲突：
  - 无冲突 → 动作 `add`，分配新的本地连接 ID（`c-...`，`generateConnectionId` 风格且避免与现有/本次已分配 ID 冲突）。
  - 冲突且策略 `skip` → 动作 `skip`（计入 `skipped`，不做任何修改）。
  - 冲突且策略 `overwrite` → 动作 `overwrite`，目标本机连接 ID = 冲突连接现有 `id`（保留 ID 与 Store 列表位置）。
- 建立映射 `exportedId -> 目标本地 id`：`add` 用新 ID；`overwrite`/`skip` 用冲突连接现有 ID；无效条目不入映射。重复导出 `id` 已在有效性阶段剔除。
- 隧道引用解析：对每个 `add`/`overwrite` 的 mysql/postgres/redis 条目，若 `sshTunnel` 非空，则在映射中查目标本地 ID，查不到则尝试本机现存 SSH 连接 id（仅当 `sshTunnel` 等于该现有 SSH 的 id 且映射无对应条目时）；仍无法解析或在应用阶段目标 SSH 条目失败 → 该条目不写入，计入 `failed`（原因 `errors.tunnelMissing` 或 `隧道目标导入失败`）。
- 应用顺序：先处理所有 `ssh` 条目（`add`/`overwrite`），再处理 DB/Redis（以及 S3）条目，确保隧道目标先落盘；`skip` 不执行写操作但映射仍指向本机既有连接。

### 新增（add）

- 由导出条目构造表单载荷：所有非敏感字段来自条目，`sshTunnel` 替换为映射后的本地 SSH 连接 ID，凭据字段来自 `secrets`。
- 执行持久化：读取/写入钥匙串 + 更新 `connections` Store。连接格式与 `buildConnectionMeta` 一致（字段归一化、`sshKeyChunks` 由私钥长度重新计算、忽略未知字段）。
- 新连接不继承任何已记住授权；不自动连接、不测试连接。
- 任一步失败则该条目不写入（已写凭据回滚/清理），计入 `failed`，继续后续条目。

### 覆盖（overwrite）

- 覆盖前若该连接处于 `connected`/`connecting` 状态，先断开并停止其运行时（`disconnectConnection` 语义），不清理审计/操作流。
- **完整替换**语义：
  - 元数据按导出条目整体替换（名称/类型不变；标签、只读、审批范围、目标、`sshTunnel`（重映射后）、S3 配置等全部取导入值；类型由同名同类型冲突规则保证一致）。
  - 凭据按文件条目整体替换：文件未包含的可选凭据（SSH 私钥口令、S3 Session Token、Redis 密码等）会被清除；旧认证方式残留凭据（如从私钥改密码认证后的旧分片）清除。钥匙串写入失败必须回滚到覆盖前状态（旧元数据不变）。现有 `persistConnection` 的钥匙串备份/回滚机制扩展为支持导入模式（指定新连接 ID + 覆盖时完整替换凭据）。
- 覆盖成功后调用 `forgetApprovalsForConnection(existingId)` 清除该连接已记住的授权（覆盖失败不清除）。
- 覆盖连接保留 Store 中的位置与原 `id` 不变。

### 结果统计

- `added`：成功新增条目数；`overwritten`：成功覆盖条目数；`skipped`：因 `skip` 策略跳过的冲突条目数；`failed`：文件内无效条目数 + 应用阶段失败条目数（含隧道目标失败）。
- 失败条目记录 `{ name, kind, reason }`（无秘密）；设置页通知 `导入完成：新增 X，覆盖 Y，跳过 Z，失败 W；失败：name（reason）、…`（本地化文案，最多 1000 字符，经 `redactSecrets`）。

## 接口

### Server RPC（`remoteops`）

新增纯逻辑模块 `src/lib/vault-crypto.js`（Node ESM，`node:crypto`），导出加密/解密封装与上限常量、带 `code` 的错误类型；`src/server.js` 注册两个 RPC 方法：

- `vaultSeal`
  - input：`{ payload: string, passphrase: string }`（`additionalProperties: false`，required 两者）
  - output：`{ ok: boolean, envelope?: string, code?: string, error?: string }`（required `["ok"]`）
  - 行为：校验输入类型/口令长度 8..1024/载荷 UTF-8 字节数 ≤ 4 MiB（超限 `TOO_LARGE`，非法输入 `BAD_INPUT`）；派生密钥并加密，返回信封 JSON 字符串（格式化 + 换行）。
- `vaultOpen`
  - input：`{ path: string, passphrase: string }`（`additionalProperties: false`，required 两者）
  - output：`{ ok: boolean, payload?: string, code?: string, error?: string }`（required `["ok"]`）
  - 行为：校验 `path`（非空 ≤ 4096、无控制字符/NUL）、`passphrase` 长度；`fs.stat` 确认常规文件、大小 ≤ 8 MiB（`FILE_TOO_LARGE`）、读取失败 `READ_FAILED`；解析/校验信封、解密并返回明文字符串（明文超限 `TOO_LARGE`）；口令/校验失败码见上。所有错误 `error` 仅含固定脱敏说明，不回显口令/明文/密文片段，不写日志/Store。
- 错误码集合：`BAD_INPUT`、`BAD_FORMAT`、`BAD_PASSPHRASE`、`FILE_TOO_LARGE`、`READ_FAILED`、`TOO_LARGE`、`INTERNAL`。GUI 按 code 映射本地化文案（`errors.vault.*`），未知 code 用通用失败文案。

### GUI app 半边（`gui/app.js`）

- 纯逻辑辅助放 `gui/lib/vault.js`（CJS，可 Node 单测）：
  - 导出条目/载荷构造与文件名生成；
  - 导出选择解析：`resolveExportSelection(connections, selectedIds)`（补齐 SSH 隧道依赖、剔除缺失/阻塞/不存在项、标记被锁定依赖）；
  - 导入预览规划：`buildImportPreview(payload, existingConnections, t)`（形状校验、文件内重复、凭据检查、`validateConnectionInput(..., null)`、隧道可解析性、冲突检测，返回安全预览条目 + 计数 + 规范化候选）。
- `buildSnapshot` 新增 `vaultImport` 与 `vaultBusy`；不增加任何明文凭据字段。
- contract `request` 新增 kind：`vaultExport`、`vaultImportDecrypt`、`vaultImportApply`、`vaultImportCancel`。
- 读取/写入接口：`Workspace.SaveDownloadAsync`（已有）、server RPC 调用沿用 `rpcCall` 包装与超时；导入文件读取在 server 端完成。
- 同机门禁：`vaultExport` / `vaultImportDecrypt` 先检查 `isSameMachineServer()`，否则错误 toast `errors.vaultSameMachineRequired`，不调用 RPC。钥匙串不可用时错误 toast（复用钥匙串不可用文案）。
- 覆盖/新增持久化：扩展 `persistConnection(payload, prev, options)` 支持导入模式（新连接使用指定 id；覆盖时完整替换凭据并在失败时回滚旧凭据与旧可选凭据）。
- 清理：`cleanupAll`/dispose 时清空导入候选（含明文引用置空）、`vaultImport`、`vaultBusy`；导入失败/取消/完成也立即清空候选引用。

### GUI window 半边（`gui/init.js`）

- 初始化时生成 `windowId`（`System.RandomId()` 可用时用其，否则 `Math.random` 兜底，模块内保存在闭包），随 `vaultImportDecrypt`/`vaultImportApply`/`vaultImportCancel` 请求发送。
- 获取 `Workspace` 服务（`ctx.GetService("Workspace")`，try/catch 容错）；`Dialog.PromptAsync` 已可用。
- 新增弹窗：`VAULT_EXPORT_DIALOG_ID`（选择连接）、`VAULT_IMPORT_DIALOG_ID`（预览 + 策略 + 确认）。
- 新增本地状态：导出选择状态（弹窗打开时按当前 `snap.connections` 初始化全选可导出项）、导入弹窗状态（当前 `id`、`policy`、已打开 id 记录；应用中的按钮禁用由 `snap.vaultBusy` 驱动）。
- `live` 更新处理：打开/关闭导入弹窗；弹窗渲染版本包含相关快照字段与本地状态版本。
- Settings 页分区与按钮 key：`remote-ops-vault-export`、`remote-ops-vault-import`、`remote-ops-vault-export-conn-<id>`、`remote-ops-vault-export-all`、`remote-ops-vault-export-none`、`remote-ops-vault-export-confirm`、`remote-ops-vault-import-policy`、`remote-ops-vault-import-confirm`。

## 安全边界

- 明文凭据只存在于：系统钥匙串、app 半边内存（导出读取时/导入候选，操作结束/取消/失败立即解除引用）、本地 RPC `vaultSeal`/`vaultOpen` 的瞬时内存参数。`vaultOpen` 由 server 读取用户所选文件并返回明文载荷给 app 半边；`vaultSeal` 接收明文载荷并返回密文。两者仅在 GUI 确认 `Servers.Endpoint().sameMachine === true` 后调用，与内置驱动的 fail-closed 策略一致；server 不保存、不记录、不打印入参/明文/口令。
- 窗口半边（window）不读取钥匙串、不接触连接明文凭据：导出时勾选结果与遮罩输入的口令只经 contract `request` 瞬时传给 app 半边，app 把密文写入下载文件；导入时 window 只提交文件路径与遮罩输入的口令（经 request），并渲染不含凭据的快照预览。口令不进入快照、窗口持久状态、日志或 Store。
- 口令不存储、不写日志/审计/快照/操作流/通知；错误消息统一脱敏（`redactSecrets`），导入/导出不写审计条目、不进入操作流、不注册 AI 工具。AI 调用 `remote_list_connections` 等工具无法获取导出内容或凭据。
- 导出文件为口令加密信封（仅格式/KDF/算法/盐/IV/标签/密文可见）；忘记口令不可恢复。
- 安全模型文档（README 8 语言 + HANDOFF）补充上述边界与“本机 server 与 app 半边内存瞬时处理明文”的说明。

## 错误与边界情况

- 无连接时导出按钮禁用；解析后选中为空报 `errors.vaultExportEmpty`。
- 所选连接任一缺必需凭据/钥匙串不可用 → 整次导出失败，指出连接名称，不生成文件。
- 导出文件写入下载目录失败（无权限/目录不可用）→ 错误 toast 含脱敏 detail。
- 文件不存在/不是常规文件/读取失败 → `READ_FAILED`；非 JSON/非加密信封/版本或参数不支持 → `BAD_FORMAT`；口令错误/密文或头部被改 → `BAD_PASSPHRASE`；超过大小上限 → `FILE_TOO_LARGE`/`TOO_LARGE`。
- 解密后载荷 JSON 无效、format/version 不符、connections 非数组或超 500 条 → `errors.vaultPayloadInvalid`。
- 所有条目无效或策略跳过全部 → 确认按钮禁用；若仍触发 apply 则返回失败汇总且无修改。
- 覆盖时目标连接在预览后被删除：执行时重新按当前连接计算冲突；不存在同名冲突则按 `add` 新增；不报错。
- 新增时生成 ID 冲突：生成器规避现有与本次已分配 ID。
- 覆盖时钥匙串写入失败：该条目回滚、计入 `failed`，该连接保持原配置与凭据（可能已断开）。
- 应用阶段隧道目标 SSH 条目失败/被跳过但本机无对应连接：依赖条目计入 `failed`，不写半成品。
- 导入预览弹窗关闭/取消、窗口切换语言：弹窗界面文案随语言刷新；快照中的 `entries[].invalidReason` 保留生成时语言直至本次预览结束或重开；`vaultImport` 安全预览保留直至取消/应用。

## 本地化、文档与测试

- 8 份 `gui/locales/*.json` 同步新增全部 key 且占位符一致（`test/gui-locales.test.js` 校验键与占位符一致）；新增 `common.import`、`errors.vault.*`、`vault.*`、`settings.vault*`、`toast.vault*` 等。
- README 8 语言（特性、使用说明、安全模型、已知限制、本地 RPC 方法表）与 `HANDOFF.md` 更新；`gui/plugin.toml` 能力不变（`workspace-write` 已声明，`PickFileAsync` 无需新能力）。
- 测试计划：
  - `test/vault-crypto.test.js`：seal/open 往返（含中文/特殊字符载荷与口令）、随机 salt/IV 每次不同、错误口令与密文/头部/标签篡改返回 `BAD_PASSPHRASE`、格式/版本/KDF/Base64/长度非法返回 `BAD_FORMAT`、载荷/文件超限、口令长度、AAD 字段校验；错误信息不含明文/口令。
  - `test/server.test.js`：RPC schema 注册 `vaultSeal`/`vaultOpen`；输入校验与错误码；`vaultOpen` 文件不存在/目录/超限/读取成功；error 不回显敏感内容。
  - `test/gui-vault.test.js`（或并入 commands/gui 测试）：导出选择解析（默认全选、隧道依赖锁定、阻塞项、全不选）、载荷构造与文件名、导入预览（格式校验、重复 id/同名、凭据缺失、校验失败、隧道解析、冲突标记、计数）、覆盖/跳过执行计划映射。
  - `test/gui-app.test.js`：导出成功（多类型连接 + 全部凭据写入下载文件且密文不含明文秘密、文件名/路径 toast）、部分选择、隧道依赖自动补齐、未选缺凭据不阻塞、所选缺凭据整体失败、同机门禁、钥匙串不可用、SaveDownloadAsync 失败、busy 互斥；导入解密成功快照仅含安全预览且不含任何秘密/口令/路径、错误码 toast、取消清理、应用 skip/overwrite（新增 ID、覆盖保留 ID 与位置、断开连接、完整替换清除旧可选凭据、钥匙串失败回滚、清除授权、隧道重映射含新增/覆盖/跳过、应用时冲突变化、失败汇总/通知脱敏）、同机门禁、busy；快照/日志/审计全程无凭据。
  - `test/gui-init.test.js`：设置页新区块与按钮禁用状态、导出选择弹窗（默认全选、勾选/锁定依赖/阻塞、全选/全不选、确认）、口令两次输入校验（取消/不一致/过短/成功）、导入 picker 取消/成功、口令输入取消、导入预览弹窗打开（仅发起窗口）、条目状态与策略切换、确认/取消请求与弹窗关闭、Workspace 不可用错误 toast。
  - `test/gui-locales.test.js`：新增 key 在 8 语言存在且占位符一致。
