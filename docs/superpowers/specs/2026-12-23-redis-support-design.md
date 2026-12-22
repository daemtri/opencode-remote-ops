# Redis 支持设计

日期：2026-12-23
状态：已确认

## 目标

- 为 `opencode-remote-ops` 增加 `redis` 连接类型与 `redis_command` 通用命令工具。
- 复用现有 SSH 隧道、自动连接、人工确认、只读连接拒绝写入、审计和操作流。
- 仅使用 OpenCode server 内置 Bun 运行时（`Bun.RedisClient`），不引入系统 `redis-cli` 或第三方依赖。

## 已确认需求

- Redis 连接参数：主机、端口（默认 6379）、用户名（可选，ACL）、密码（可选）、数据库编号（默认 0），支持选择现有 SSH 连接作为隧道。
- AI 调用 `redis_command(connectionId, args: string[], timeoutSec?)`，`args[0]` 是命令名，其余是参数；例如 `["GET", "user:1"]`、`["SET", "k", "v", "EX", "60"]`。
- 只读白名单：仅明确列入白名单的只读命令直接执行；其余命令按写/敏感操作处理，需要人工确认；只读连接直接拒绝。
- 不做 TLS 开关、Sentinel、Cluster、发布订阅监听或交互式事务。

## 架构

### 1. Redis 驱动（`src/lib/redis-driver.js`）

- 通过 `Bun.RedisClient` 执行单条命令；模块隔离 Bun 依赖，支持注入 `clientFactory` 在 Node 下测试。
- 每次探测/命令执行创建独立客户端，成功、失败、超时或取消后都关闭，不保留持久连接。
- URL 构造：`redis://[username[:password]@]host:port/database`，用户名、密码按 URI 组件编码，IPv6 主机加方括号；空用户名允许仅密码认证，用户名/密码都为空时不带认证部分。
- 数据库编号按非负整数校验（0..65535），默认 0。
- RPC 入参：`{ requestId, host, port, username, password, database, args, timeoutSec }`。
- 客户端选项：`connectionTimeout = timeoutSec * 1000`（Bun 使用毫秒）、`autoReconnect: false`、`enableOfflineQueue: false`，避免超时/断连后无限重试或排队。
- 超时与取消：记录活跃请求的客户端；超时或取消时关闭客户端、忽略迟到结果，并返回 `{ cancelled, timedOut }` 状态。
- 结果归一化：将 Redis 返回值递归转换为 JSON 安全值（`BigInt` 转字符串、`Uint8Array` 转十六进制摘要、数组/对象/Map/Set 转普通结构），限制单次结果体积并返回 `truncated` 标记。
- 错误信息必须移除原始密码和 URL 中的密码片段。
- 可用性检测：`Bun.RedisClient` 存在即 `redis: true`；`driverStatus` 增加 `redis` 字段，但连接表单不再展示驱动状态（只在 app 半边内部使用）。

### 2. Server 工具与 RPC（`src/server.js`）

- 新增 RPC `redisRun`、`redisCancel`，输入输出 schema 严格校验；输入校验上限：`requestId ≤ 128`、`host ≤ 255`、`username ≤ 128`、`database` 为 `0..65535` 的十进制整数字符串、`args` 1..256 项且每项为字符串、命令名非空、总参数长度 ≤ 64K、`timeoutSec` 1..3600。
- `redisRun` 成功返回 `{ result, truncated, error, cancelled, timedOut }`；失败错误统一脱敏。`redisCancel` 返回 `{ ok }`。
- 新增工具 `redis_command(connectionId, args, timeoutSec?)`，默认 `timeoutSec = 60`，输出上限约 64KB。
- 结果格式化：`command: <命令>[参数...]`、`result: ...`；`null` 显示 `(nil)`，字符串/数字/布尔/复杂 JSON 明确可读；截断时追加 `(output truncated)` 或结构化截断标记。
- `remote_list_connections` 描述与目标回退逻辑加入 Redis（默认端口 6379）。
- `db_query` / `db_schema` 描述保持 MySQL / PostgreSQL；在 GUI 层拒绝用于 Redis 连接。

### 3. Redis 命令分类（`src/lib/classify.js` 或独立模块）

新增 `classifyRedisCommand(args)`，返回 `{ readOnly, reason }`：

- 第一项必须是合法命令名（去首尾空白、转大写；禁止空白/控制字符）；命令名和参数大小写不敏感地匹配白名单。
- 只读白名单仅包含明确只读命令/子命令，例如：
  - 通用/字符串/键：`PING`、`ECHO`、`TIME`、`INFO`、`DBSIZE`、`LASTSAVE`、`GET`、`MGET`、`GETRANGE`、`STRLEN`、`GETBIT`、`BITCOUNT`、`BITPOS`、`LCS`、`EXISTS`、`TYPE`、`TTL`、`PTTL`、`EXPIRETIME`、`PEXPIRETIME`、`KEYS`、`SCAN`、`RANDOMKEY`、`DUMP`。
  - Hash：`HGET`、`HGETALL`、`HMGET`、`HLEN`、`HKEYS`、`HVALS`、`HEXISTS`、`HSTRLEN`、`HSCAN`、`HTTL`、`HPTTL`、`HEXPIRETIME`、`HPEXPIRETIME`、`HRANDFIELD`。
  - List：`LLEN`、`LRANGE`、`LINDEX`、`LPOS`。
  - Set：`SMEMBERS`、`SISMEMBER`、`SMISMEMBER`、`SCARD`、`SSCAN`、`SRANDMEMBER`、`SINTER`、`SINTERCARD`、`SUNION`、`SDIFF`。
  - Sorted Set：`ZRANGE`、`ZREVRANGE`、`ZRANGEBYSCORE`、`ZREVRANGEBYSCORE`、`ZRANGEBYLEX`、`ZREVRANGEBYLEX`、`ZSCORE`、`ZMSCORE`、`ZCARD`、`ZCOUNT`、`ZLEXCOUNT`、`ZRANK`、`ZREVRANK`、`ZSCAN`、`ZRANDMEMBER`。
  - Stream/Geo/HLL：`XLEN`、`XRANGE`、`XREVRANGE`、`XPENDING`、`XINFO`、`GEOHASH`、`GEOPOS`、`GEODIST`、`GEOSEARCH`、`PFCOUNT`。
  - 管理只读子命令：`COMMAND`、`COMMAND COUNT/LIST/INFO/DOCS/GETKEYS`；`CONFIG GET`、`MEMORY USAGE` 需要确认（不列入白名单，避免泄露敏感配置）。
- 所有未列入白名单的命令（`SET`、`DEL`、`HSET`、`EXPIRE`、`INCR`、`EVAL`、`FLUSHDB`、`CONFIG SET`、`ACL`、`CLIENT`、`AUTH`、`SELECT` 等）返回 `readOnly: false`，需要人工确认。
- 流式/阻塞/事务控制命令直接拒绝，不进入确认或执行流程：`SUBSCRIBE`、`PSUBSCRIBE`、`SSUBSCRIBE`、`UNSUBSCRIBE`、`PUNSUBSCRIBE`、`SUNSUBSCRIBE`、`MONITOR`、`SYNC`、`PSYNC`、`BLPOP`、`BRPOP`、`BZPOPMIN`、`BZPOPMAX`、`BLMOVE`、`BRPOPLPUSH`、`BLMPOP`、`BZMPOP`、`MULTI`、`EXEC`、`DISCARD`、`WATCH`、`UNWATCH`。`redis_command` 对这组命令返回明确错误，不创建 job。
- `XREAD` 含 `BLOCK` 参数时拒绝；否则不列入只读白名单（需确认）。

### 4. GUI 连接模型与 UI（`gui/lib/commands.js`、`gui/init.js`、`gui/app.js`）

- `kind` 支持 `redis`；`sanitizeConnection` 保留 Redis 的 `dbHost/dbPort/dbUser/dbName/sshTunnel`，不接受任何秘钥字段。
- 默认端口：Redis 6379；`connectionTarget` 对 Redis 在填写用户名时输出 `user@host:6379/db`，用户名为空时输出 `host:6379/db`。
- 校验规则：
  - 主机、端口沿用现有 token/端口校验。
  - 用户名可选；填写时不能以 `-` 开头、不能含空白/控制字符。
  - 密码可选（新建和编辑均允许留空；编辑留空保持原值，若本来没有密码则继续为空）。
  - 数据库编号必须是 `0..65535` 的整数，空值默认 `0`；保存时规范化为数字字符串。
- UI：
  - 连接类型下拉增加 `Redis`；`KIND_LABEL` 增加 `Redis`。
  - Redis 表单标签：`数据库编号`（`dbName` 字段）、`用户名（可选）`、`密码（可选）`、`SSH 隧道`；端口占位 `6379`；密码占位区分已保存/未保存。
  - 连接列表、空状态、筛选标签、操作流类型徽标、命令关键词加入 Redis。
- App 半边：
  - `connectDb` 根据 `kind` 选择默认端口；`ensureBuiltinDbReady` 对 Redis 检查 `drivers.redis` + 本机 server。
  - 连接探测：经隧道（如配置）后用 `redisRun` 发送 `["PING"]`，超时/重试逻辑复用现有隧道探测（8 秒重试窗口）；成功标记已连接，失败显示脱敏错误（包含隧道 stderr 摘要）。
  - `loadSecrets`：Redis 允许无密码，不抛「未找到数据库密码」；用户名、数据库编号为空时使用 `""` / `"0"`。
  - 请求匹配：`redis_command` 只能用于 Redis 连接；`ssh_exec` 只能 SSH；`db_query`/`db_schema` 只能 MySQL/PostgreSQL；不匹配直接报错。
  - 执行：新增 `executeRedisJob`，确认流程复用现有队列；`redisRun` RPC 携带隧道后的 `127.0.0.1:<port>`、数据库编号、用户名/密码和 `args`；成功、错误、超时、取消分别映射到操作状态和审计；取消通过 `redisCancel`。
  - 摘要/操作流：`redis: <args joined>`（脱敏并截断），类型显示 `Redis`。
  - 连接断开/删除/插件卸载时取消活跃 Redis 请求（`redisCancel` + 清理）。

### 5. 安全与兼容

- 不把 Redis 密码写入 Store、审计、操作流或 AI 结果；错误信息脱敏。
- 同机检查沿用 `Servers.Endpoint().sameMachine === true`，不满足时 Redis 连接失败并提示内置 Redis 驱动不可用。
- 只读连接拒绝所有非白名单命令，不弹确认；写操作必须用户确认。
- 现有 `connections` Store 记录不含新秘钥字段；Redis 复用 `dbPassword` key，无密码时不写入该 key。
- 旧连接（SSH/MySQL/PostgreSQL）行为不变；`db_query`/`db_schema` 逻辑不变。
- 依赖 Bun 原生 `RedisClient`，要求 Redis 服务端 7.2+；不支持 Sentinel/Cluster；不声明新能力，不下载客户端。

## 测试与验收

- `src/lib/redis-driver.js` 单测：URL 编码/IPv6/可选认证/db 编号、命令执行、结果归一化与截断、密码脱敏、超时关闭、取消关闭、工厂注入。
- 分类测试：白名单只读命令、默认写命令、大小写/空白、拒绝流式/阻塞/事务命令、`XREAD BLOCK`。
- server 测试：`redis_command` 工具注册与校验、`redisRun`/`redisCancel` 校验与输出、只读/写确认标记、格式化、`driverStatus.redis`。
- GUI 测试：连接校验与默认端口、表单标签/无密码/可选用户名、Redis 列表标签、隧道探测与 `PING`、读写确认、只读拒绝、取消、错误类型不匹配、跨类型工具拒绝。
- 真实运行时验证：使用本机 Bun 1.4.5 / 打包 Bun 1.4.4 的 `Bun.RedisClient` 与轻量本地 RESP mock 服务验证真实协议路径，确认 `redisRun` 正常、错误/超时关闭；在真实 Desktop 中确认 Redis 连接表单与列表显示。
- 更新 README、HANDOFF 与设计计划文档；全部测试通过后同步本机插件并验证。

## 非目标

- 不支持 Redis Sentinel、Redis Cluster、TLS 配置 UI、发布订阅监听、阻塞队列消费、事务脚本编排、Redis 服务端管理面板。
