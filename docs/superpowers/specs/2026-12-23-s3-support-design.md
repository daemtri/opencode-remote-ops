# S3 支持设计

日期：2026-12-23
状态：已确认

## 目标

- 为 `opencode-remote-ops` 增加 `s3` 连接类型和完整对象管理能力（列出、元数据、范围读取、写入、删除、GET/HEAD 预签名）。
- 直接使用 OpenCode server 内置 Bun 运行时的 `Bun.S3Client`，不调用系统 `aws`/`mc` CLI，不引入第三方依赖，不新增 plugin capability。
- 复用现有自动连接、人工确认、只读连接拒绝写操作、操作流和审计脱敏模型。

## 已确认需求

- 连接参数：Endpoint（可选，AWS 留空）、Region（默认 `us-east-1`）、Bucket、Access Key ID、Secret Access Key、Session Token（可选）、Virtual Hosted Style 开关（默认关闭）。
- 工具拆分为：`s3_list`、`s3_stat`、`s3_read`、`s3_write`、`s3_delete`、`s3_presign`。
- 对象内容文本优先：`s3_read` 最多读取 64KB，支持 offset/maxBytes 范围读取；有效 UTF-8 返回文本，非 UTF-8 返回最多 256 字节的 `0x` 十六进制预览并标记 `binary` / `truncated`；`s3_write` 写入 UTF-8 文本。
- `s3_presign` 只支持 `GET` / `HEAD`（默认 GET），按只读操作处理。
- S3 直连配置的 Endpoint，不复用 SSH 隧道。
- 支持 S3 兼容服务（AWS S3、MinIO、Cloudflare R2、OSS、Supabase S3 等）通过自定义 Endpoint、Region、Bucket 与 Virtual Hosted Style 接入。

## 架构

### 1. 独立 S3 驱动（`src/lib/s3-driver.js`）

- 通过 `Bun.S3Client` 执行操作；模块隔离 Bun 依赖，支持注入 `clientFactory` 在 Node 下测试。
- 创建客户端时显式传入 `accessKeyId`、`secretAccessKey`、`sessionToken`（可选）、`bucket`、`region`、`endpoint`（可选）、`virtualHostedStyle`（布尔），不依赖 `S3_*`/`AWS_*` 环境变量。
- 每次操作创建独立客户端，不保留持久连接；S3Client 无 `close()` 方法。
- 活跃请求表按 `requestId` 跟踪；超时/取消立即返回 `cancelled`/`timedOut` 结果并忽略迟到结果；底层 HTTP 请求可能仍在服务端完成，文档需说明。
- 返回结构化 JSON-safe 结果：
  - `list`: `{ objects: [{ key, size, lastModified, etag }], isTruncated, nextStartAfter? }`
  - `stat`: `{ key, size, etag, type, lastModified }`
  - `read`: `{ key, offset, bytesRead, binary, text?, hex?, truncated }`
  - `write`: `{ key, bytesWritten, contentType? }`
  - `delete`: `{ key, deleted: true }`
  - `presign`: `{ key, method, url, expiresIn }`
- 错误消息必须移除 `secretAccessKey`、`sessionToken` 明文及 Endpoint URL 中的 userinfo 片段。
- 支持可用性检测：`Bun.S3Client` 为函数即 `s3: true`；`driverStatus` 增加 `s3` 字段（仅 app 半边内部使用，不在连接表单展示）。

### 2. Server RPC 与格式化（`src/server.js`、`src/lib/parse.js`）

- 新增 RPC `s3Run` 与 `s3Cancel`：
  - `s3Run` 输入：`requestId`、`action`（`list|stat|read|write|delete|presign`）、`endpoint`、`region`、`bucket`、`accessKeyId`、`secretAccessKey`、`sessionToken`、`virtualHostedStyle`、`timeoutSec`，以及 action 对应参数（`key`/`prefix`/`maxKeys`/`startAfter`/`offset`/`maxBytes`/`content`/`contentType`/`method`/`expiresIn`，均可选但按 action 校验）。schema `additionalProperties: false`。
  - `s3Run` 输出：`{ resultText, error, cancelled, timedOut, truncated? }`，严格 schema；错误统一脱敏。
  - `s3Cancel` 输入 `{ requestId }`，输出 `{ ok }`。
- 校验上限：`requestId ≤ 128`、Endpoint 为空或合法 `http(s)` URL 且不含 userinfo/query/hash（路径允许，如 Supabase `/storage/v1/s3`）、`region` 非空 ≤64、`bucket` 非空且无空白/控制字符、`accessKeyId` 非空 ≤256、`secretAccessKey` 非空、`sessionToken` 字符串、key/prefix/startAfter ≤1024 且无控制字符、`content` ≤256K 字符、`contentType` ≤200、`timeoutSec` 1..3600。
- 各 action 参数约束：
  - `list`: `maxKeys` 1..200（默认 200），可选 `prefix`、`startAfter`。
  - `stat`/`delete`/`presign`/`read`/`write`: `key` 必填非空。
  - `read`: `offset` 整数 ≥0（默认 0），`maxBytes` 1..65536（默认 65536）。
  - `write`: `content` 必填字符串，可选 `contentType`。
  - `presign`: `method` 仅 `GET`/`HEAD`（默认 GET），`expiresIn` 60..604800（默认 3600）。
- `formatS3Result({ action, result, truncated, maxChars })` 输出紧凑文本，整体上限约 64KB：
  - `list`: `objects (N)` + `key | size | lastModified | etag` 行，截断时给出 `truncated: true` 与 `nextStartAfter`。
  - `stat`: `key/size/type/etag/lastModified`。
  - `read`: `key/offset/bytes/binary/truncated` + 文本或 `0x` 预览。
  - `write`: `key/bytesWritten`（及 contentType）。
  - `delete`: `deleted: key`。
  - `presign`: `method/expiresIn/url`。
- 新增六个工具：`s3_list`、`s3_stat`、`s3_read`、`s3_write`、`s3_delete`、`s3_presign`；各自的 job action 同名，固定 `needsConfirm`：`s3_write`/`s3_delete` 为 true，其余为 false（`meta.readOnly` 对应）。
- `remote_list_connections` 描述加入 S3；`db_query`/`db_schema` 保持 MySQL/PostgreSQL；`redis_command` 保持 Redis。

### 3. 连接模型与 UI（`gui/lib/commands.js`、`gui/init.js`）

- `kind` 支持 `s3`；默认无端口（`dbPort` 为 0）；`sanitizeConnection` 保留 S3 专用元数据：
  - `s3Endpoint`（字符串，默认空）
  - `s3Region`（字符串，默认 `us-east-1`）
  - `s3Bucket`（字符串）
  - `s3AccessKeyId`（字符串）
  - `s3VirtualHostedStyle`（布尔，默认 false）
  - 旧 `dbHost/dbPort/dbName/dbUser` 字段对 S3 保持空/0；不保存 Secret/Session Token。
- 校验：
  - Endpoint 为空或 `http://`/`https://` URL，含 host，不允许 userinfo/query/hash；保存时去掉末尾斜杠。
  - Region 必填（空时默认 `us-east-1`），token 校验。
  - Bucket、Access Key ID 必填 token 校验（不能以 `-` 开头、无空白/控制字符）；Secret Access Key 新建必填、编辑留空保持；Session Token 可选。
  - Virtual Hosted Style 布尔值。
- 系统凭据库 secrets：`conn.<id>.s3SecretAccessKey`（必填）、`conn.<id>.s3SessionToken`（可选）；`loadSecrets` 读取时缺失 secretAccessKey 报错；`deleteConnectionSecrets` 删除两项；保存失败回滚覆盖两项；编辑密钥留空保持原值。
- UI：
  - 类型下拉增加 `S3`；`KIND_LABEL.s3 = "S3"`。
  - S3 表单字段：Endpoint（可选，占位 `https://s3.example.com 或留空`）、Region（默认 `us-east-1`）、Bucket、Access Key ID、Secret Access Key（secure，已保存时占位「已保存，留空保持不变」）、Session Token（可选 secure）、Virtual Hosted Style 开关；不显示 SSH 隧道。
  - 连接目标：Endpoint 非空显示 `bucket @ endpoint`，否则显示 `bucket @ region`；不显示 Access Key/Secret。
  - 空状态、筛选标签、操作流类型徽标、命令关键词加入 S3；仍不显示任何驱动/客户端控件。

### 4. GUI App 执行与安全（`gui/app.js`）

- `drivers` 增加 `s3`；`refreshDriverStatus` 从 `driverStatus.s3 && sameMachine` 计算；不写入 snapshot。
- 可用性检查：`Bun.S3Client` 可用且 `Servers.Endpoint().sameMachine === true`，否则报「内置 S3 驱动不可用：当前 OpenCode server 不支持 Bun.S3Client 或不是本机 server。」。
- 自动连接：探测通过 `s3Run` 执行 `list`（`maxKeys: 1`，`timeoutSec: 5`），无 SSH 隧道；成功后标记 connected；失败显示脱敏错误。探测请求跟踪 requestId/kind，断开/删除/卸载时调用 `s3Cancel`。
- Job 执行：
  - 类型校验：`s3_*` 仅 S3；`ssh_exec` 仅 SSH；`db_query`/`db_schema` 仅 MySQL/PostgreSQL；`redis_command` 仅 Redis。
  - 写/删除沿用既有确认队列与只读连接拒绝；确认后自动连接再执行 `s3Run`。
  - `executeS3Job` 调用 `s3Run`，结果 `resultText` 写入操作流（受 cap），返回结果对象含 `action`、`resultText`、状态字段及可选 `truncated`。
  - 取消/断开/删除/卸载通过 `s3Cancel` 取消当前请求（与 `dbCancel`/`redisCancel` 相同的 `builtinKind` 机制）。
  - 摘要：`s3 list <prefix>`、`s3 stat <key>`、`s3 read <key>`、`s3 write <key>`、`s3 delete <key>`、`s3 presign <key>`，经 `redactSecrets` 脱敏。
- 审计脱敏：
  - 现有 `redactSecrets` 增加 AWS/S3 凭据模式：`secretAccessKey`/`secret_access_key`/`AWS_SECRET_ACCESS_KEY`、`sessionToken`/`AWS_SESSION_TOKEN`、`X-Amz-Security-Token`、`X-Amz-Credential`、`X-Amz-Signature` 等查询参数脱敏（预签名 URL 工具结果仍原样返回，仅审计/摘要脱敏）。
- 预签名 URL 作为工具结果返回给 AI/用户（请求本身即要生成临时访问链接）；连接密码/Secret/Session Token 不进入工具入参、Store、审计或日志。

## 安全与兼容

- Secret Access Key 与 Session Token 只存 OS keychain，只经同机本地 RPC 临时传给 server，不落盘、不写日志/审计/工具结果；错误脱敏覆盖原始 secret/token 与 Endpoint userinfo。
- 只读连接拒绝 `s3_write`/`s3_delete`，不弹确认；`s3_presign` 仅 GET/HEAD 视为只读。
- 现有 SSH/MySQL/PostgreSQL/Redis 行为保持不变；`connections` Store 新增 S3 专用非敏感字段，旧连接缺省值兼容。
- 不支持 bucket 创建/删除、跨 bucket 操作、多段大文件上传、二进制写入、SSH 隧道、自定义 TLS CA 或 S3 兼容服务特殊差异。
- Bun S3Client 原生限制与行为作为兼容基线；不依赖 `S3_*`/`AWS_*` 环境变量。

## 测试与验收

- `src/lib/s3-driver.js` 单测：显式客户端选项（endpoint/region/bucket/credentials/sessionToken/virtualHostedStyle）、list/stat/read 文本与二进制/hex/write/delete/presign、范围与字节上限、结果截断、错误脱敏、超时/取消/重复 requestId、工厂注入、无 Bun.S3Client 错误。
- 分类/工具测试：六个工具注册与参数校验、`s3_write`/`s3_delete` 需确认、只读/预签名分类、类型不匹配、输出格式化与截断、`meta.readOnly`。
- GUI 测试：S3 连接模型与校验、表单字段与 secret 处理、目标显示、自动连接 `list` 探测、写确认/只读拒绝、取消/超时/错误、断开/删除/卸载取消探测与活跃请求、同机 fail-closed、`s3Run` 载荷与结果展示。
- 真实运行时验证：本机 Bun 1.4.5 + 本地 mock S3 HTTP 服务验证 `Bun.S3Client` list/stat/read/write/delete/presign；运行中 `opencode-cli`（Bun 1.4.4）验证 `driverStatus.s3 === true` 与 `s3Run`；同步本机插件并验证真实 Desktop S3 表单/类型选项。
- 更新 README、HANDOFF、设计/实现计划文档；测试全绿并提交。
