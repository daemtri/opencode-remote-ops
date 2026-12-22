# Redis 支持 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 opencode-remote-ops 增加 `redis` 连接类型和 `redis_command` 工具，复用 SSH 隧道、自动连接、写确认、只读拒绝与审计。

**Architecture:** 新增独立的 `src/lib/redis-driver.js`（Bun `RedisClient`，短连接、可注入测试工厂）和 `redisRun`/`redisCancel` RPC；server 新增 `redis_command` 工具与白名单分类；GUI 新增 `redis` kind、表单/校验、app 半边隧道探测与执行流程。

**Tech Stack:** Node ESM + `node:test`（server）、CommonJS + Psychoscript 契约 1.22（GUI）、Bun 运行时 `Bun.RedisClient`。

**Spec:** `docs/superpowers/specs/2026-12-23-redis-support-design.md`

## Global Constraints

- 零第三方运行时依赖；不调用系统 `redis-cli`，不新增 `network` 或其他 plugin capability。
- 凭据只存 OS keychain；Redis 密码只经本地 `redisRun` RPC 临时传递，不落 Store/审计/日志/AI 结果，错误必须脱敏。
- 仅当 `Servers.Endpoint().sameMachine === true` 时允许内置 Redis 驱动，fail-closed。
- 只读白名单命令直接执行；其他命令全部需要人工确认；只读连接直接拒绝写/敏感命令。
- 拒绝 `SUBSCRIBE/PSUBSCRIBE/SSUBSCRIBE/UNSUBSCRIBE/PUNSUBSCRIBE/SUNSUBSCRIBE/MONITOR/SYNC/PSYNC/BLPOP/BRPOP/BZPOPMIN/BZPOPMAX/BLMOVE/BRPOPLPUSH/BLMPOP/BZMPOP/MULTI/EXEC/DISCARD/WATCH/UNWATCH`，以及含 `BLOCK` 的 `XREAD`。
- Redis 连接参数：主机、端口默认 6379、用户名可选、密码可选、数据库编号 0..65535 默认 0、SSH 隧道可选；不支持 TLS/Sentinel/Cluster/发布订阅监听。
- UI 只保留功能性标签、状态和错误信息，不显示驱动说明或需求文案。
- 所有改动完成后运行 `node --test`（全绿）、`node --check`、同步本机插件并验证真实 Desktop 界面。

## Review Focus

1. 可选认证：仅密码、仅用户名、两者都有、两者都为空，以及用户名/密码含 `@:/?#%` 时 URL 编码正确且连接可用。
2. Redis 返回值边界：`null`、嵌套数组/对象、BigInt、二进制、超长字符串不会让 RPC/JSON/界面崩溃或被截断绕过。
3. 命令判定边界：大小写、前后空白、`CONFIG GET`/`MEMORY USAGE`、`XREAD` 无/有 `BLOCK`、拒绝命令与未知命令分别按需确认或拒绝。
4. 连接安全边界：无 Bun.RedisClient、server 非同机、认证错误、密码出现在错误文本中时的 fail-closed 与脱敏。
5. 生命周期边界：超时、取消、断开/删除连接、插件卸载时关闭 Redis 客户端并返回正确状态，不残留活跃请求。

---

### Task 1: Redis 驱动核心

**Files:**
- Create: `src/lib/redis-driver.js`
- Test: `test/redis-driver.test.js`

**Interfaces:**
- Consumes: 无。
- Produces:
  - `buildRedisUrl(input) -> string`，input `{ host, port, username, password, database }`。
  - `buildRedisClientOptions(timeoutSec) -> { connectionTimeout, autoReconnect: false, enableOfflineQueue: false, enableAutoPipelining: false }`（`connectionTimeout` 为毫秒）。
  - `normalizeRedisValue(value) -> JSON-safe value`。
  - `createRedisDriver(options = {}) -> { runCommand(input), cancelCommand(requestId), cancelAll() }`；`options.clientFactory(url, timeoutSec)` 可注入，`options.timeoutMs` 可覆盖超时；`input` 为 `{ requestId, host, port, username, password, database, args, timeoutSec }`；`runCommand` 返回 `{ resultText, error, cancelled, timedOut, truncated? }`；超时/取消/错误时 `resultText` 为 `""`。

- [ ] **Step 1: 写 URL/选项/归一化失败测试**

在 `test/redis-driver.test.js` 引入 `buildRedisUrl`, `buildRedisClientOptions`, `normalizeRedisValue`, `createRedisDriver`，测试：
```js
assert.equal(
  buildRedisUrl({ host: "redis.local", port: 6379, username: "u@x", password: "p@ss:w/rd?#%", database: "2" }),
  "redis://u%40x:p%40ss%3Aw%2Frd%3F%23%25@redis.local:6379/2"
);
assert.equal(
  buildRedisUrl({ host: "::1", port: 6379, username: "", password: "pw", database: "0" }),
  "redis://:pw@[::1]:6379/0"
);
assert.equal(
  buildRedisUrl({ host: "redis.local", port: 6379, username: "", password: "", database: "0" }),
  "redis://redis.local:6379/0"
);
assert.throws(() => buildRedisUrl({ host: "", port: 6379, username: "", password: "", database: "0" }));
assert.throws(() => buildRedisUrl({ host: "h", port: 0, username: "", password: "", database: "0" }));
assert.throws(() => buildRedisUrl({ host: "h", port: 6379, username: "", password: "", database: "70000" }));
assert.deepEqual(buildRedisClientOptions(5), {
  connectionTimeout: 5000,
  autoReconnect: false,
  enableOfflineQueue: false,
  enableAutoPipelining: false,
});
assert.deepEqual(normalizeRedisValue([10n, new Uint8Array([1, 2, 255]), new Map([["a", 1]])]), [
  "10",
  "0x0102ff",
  { a: 1 },
]);
assert.deepEqual(normalizeRedisValue({ d: new Date("2026-01-02T03:04:05.000Z"), s: new Set([1, 2]) }), {
  d: "2026-01-02T03:04:05.000Z",
  s: [1, 2],
});
```
再测 `normalizeRedisValue(null) === null`、超过 64 字节的二进制带 `…`、对象嵌套保持 JSON-safe。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/redis-driver.test.js`
Expected: FAIL（模块不存在或导出未定义）。

- [ ] **Step 3: 实现核心纯函数**

在 `src/lib/redis-driver.js` 实现上述三个纯函数；`normalizeRedisValue` 处理 `null/undefined`、原始类型、BigInt、Date、Uint8Array/ArrayBuffer（0x hex，最多 64 字节后加 `…`）、Array、Map（转对象）、Set（转数组）、普通对象（限制递归深度 20，防循环）。

- [ ] **Step 4: 加驱动行为失败测试**

测试 fake client（含 `send(command, args)` 与 `close()`）：
```js
const fake = makeFakeClient({ value: "ok" });
const driver = createRedisDriver({ clientFactory: (url, timeout) => { captured = { url, timeout }; return fake.client; } });
const res = await driver.runCommand({ requestId: "r1", host: "h", port: 6379, username: "", password: "", database: "0", args: ["GET", "k"], timeoutSec: 5 });
assert.equal(res.error, "");
assert.equal(res.resultText, '"ok"');
assert.equal(fake.client.lastCommand, "GET");
assert.deepEqual(fake.client.lastArgs, ["k"]);
assert.equal(fake.client.closed, true);
```
另覆盖：`null` 返回 `resultText === "(nil)"`；错误返回脱敏 `[REDACTED]` 且关闭；超时返回 `timedOut:true`、关闭并忽略迟到结果；`cancelCommand("r1")` 返回 true 且结果 `cancelled:true`；重复 requestId 返回 `requestId 正在执行中`；`cancelAll` 取消全部；没有 `Bun.RedisClient` 时默认工厂错误含 `Bun.RedisClient|内置 Redis 驱动不可用`。

- [ ] **Step 5: 实现 `createRedisDriver`**

每次 `runCommand` 校验输入并构造 URL、创建客户端、调用 `client.send(args[0], args.slice(1))`；成功关闭客户端、`normalizeRedisValue` 后取 `JSON.stringify(value, null, 2)`（`null` 为 `(nil)`），序列化文本超过 `256 * 1024` 字符时截断并设 `truncated:true`；错误统一去除密码与 URL 密码片段；超时/取消/`cancelAll` 关闭客户端并忽略迟到 Promise；所有路径清理 active 表。

- [ ] **Step 6: 运行测试确认通过**

Run: `node --test test/redis-driver.test.js`
Expected: PASS。

- [ ] **Step 7: 提交**

```bash
git add src/lib/redis-driver.js test/redis-driver.test.js
git commit -m "feat: add built-in Redis driver"
```

---

### Task 2: Redis 命令只读分类

**Files:**
- Modify: `src/lib/classify.js`
- Test: `test/classify.test.js`

**Interfaces:**
- Consumes: 无。
- Produces: `classifyRedisCommand(args) -> { readOnly: boolean, rejected: boolean, reason: string }`。
  - 内置拒绝命令或 `XREAD` 含 `BLOCK`：`rejected: true, readOnly: false`。
  - 白名单只读命令：`readOnly: true, rejected: false`。
  - 其他命令：`readOnly: false, rejected: false`。

- [ ] **Step 1: 写分类测试**

在 `test/classify.test.js` 增加测试断言：
```js
assert.equal(classifyRedisCommand(["get", "k"]).readOnly, true);
assert.equal(classifyRedisCommand(["  SCAN ", "0", "MATCH", "user:*"]).readOnly, true);
assert.equal(classifyRedisCommand(["HGETALL", "u:1"]).readOnly, true);
assert.equal(classifyRedisCommand(["INFO"]).readOnly, true);
assert.equal(classifyRedisCommand(["COMMAND", "COUNT"]).readOnly, true);
assert.equal(classifyRedisCommand(["SET", "k", "v"]).readOnly, false);
assert.equal(classifyRedisCommand(["CONFIG", "GET", "requirepass"]).readOnly, false);
assert.equal(classifyRedisCommand(["MEMORY", "USAGE", "k"]).readOnly, false);
for (const cmd of [["SUBSCRIBE", "c"], ["MONITOR"], ["BLPOP", "l", "1"], ["MULTI"], ["EXEC"], ["XREAD", "BLOCK", "1000", "STREAMS", "s", "$"]]) {
  const verdict = classifyRedisCommand(cmd);
  assert.equal(verdict.rejected, true);
  assert.equal(verdict.readOnly, false);
}
assert.equal(classifyRedisCommand(["XREAD", "STREAMS", "s", "0"]).rejected, false);
assert.equal(classifyRedisCommand(["XREAD", "STREAMS", "s", "0"]).readOnly, false);
assert.equal(classifyRedisCommand([]).readOnly, false);
```

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/classify.test.js`
Expected: FAIL（`classifyRedisCommand` 未定义）。

- [ ] **Step 3: 实现白名单与拒绝列表**

按设计文档列出只读白名单（含 `COMMAND` 单独或无参数/`COUNT/LIST/INFO/DOCS/GETKEYS` 子命令）；拒绝列表覆盖 `SUBSCRIBE/PSUBSCRIBE/SSUBSCRIBE/UNSUBSCRIBE/PUNSUBSCRIBE/SUNSUBSCRIBE/MONITOR/SYNC/PSYNC/BLPOP/BRPOP/BZPOPMIN/BZPOPMAX/BLMOVE/BRPOPLPUSH/BLMPOP/BZMPOP/MULTI/EXEC/DISCARD/WATCH/UNWATCH`；`XREAD` 参数包含大写 `BLOCK` 时 rejected。未知/无效/非数组返回安全的非只读结果并带 reason。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/classify.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/lib/classify.js test/classify.test.js
git commit -m "feat: classify Redis commands as read-only or write"
```

---

### Task 3: Server Redis RPC、结果格式与驱动检测

**Files:**
- Modify: `src/lib/db-driver.js`, `src/lib/parse.js`, `src/server.js`
- Test: `test/db-driver.test.js`, `test/parse.test.js`, `test/server.test.js`

**Interfaces:**
- Consumes: Task 1 的 `createRedisDriver` 与驱动结果 `{ resultText, error, cancelled, timedOut, truncated? }`。
- Produces:
  - `detectBuiltin(env)` 返回新增 `redis: boolean`（`env.Bun.RedisClient` 为函数）。
  - `formatRedisResult({ args, resultText, truncated, maxChars }) -> { text, truncated }`；输出首行 `command: ...`，次行 `result: ...`，带截断标记。
  - RPC `redisRun` 输入 `{ requestId, host, port, username, password, database, args, timeoutSec }`，输出 `{ resultText, error, cancelled, timedOut, truncated? }`。
  - RPC `redisCancel` 输入 `{ requestId }`，输出 `{ ok }`。
  - `createRemoteOps(ctx, options)` 接受可选 `options.redisDriver`（测试注入），cleanup 同时调用 `redisDriver.cancelAll()`。

- [ ] **Step 1: 写 parse/db-driver/server RPC 失败测试**

测试内容：
```js
// test/parse.test.js
const out = formatRedisResult({ args: ["GET", "user:1"], resultText: '"alice"' });
assert.equal(out.text, 'command: GET user:1\nresult: "alice"');
assert.equal(formatRedisResult({ args: ["GET", "k"], resultText: "(nil)" }).text.includes("(nil)"), true);
assert.match(formatRedisResult({ args: ["GET", "k"], resultText: '"x"', truncated: true }).text, /truncated/i);

// test/db-driver.test.js
assert.deepEqual(detectBuiltin({}), { builtin: false, mysql: false, postgres: false, redis: false, runtime: "node", version: "" });
assert.equal(detectBuiltin({ Bun: { SQL: function () {}, RedisClient: function () {}, version: "1.4.5" } }).redis, true);
assert.equal(detectBuiltin({ Bun: { SQL: function () {}, version: "1.4.5" } }).redis, false);

// test/server.test.js
// driverStatus 输出包含 redis 属性
// redisRun 拒绝缺失/非法输入且不调用 driver（kind/args/timeout/database/password 校验）
// redisRun 有效输入委托 fakeRedisDriver.runCommand 并返回 resultText/truncated
// redisRun catch 路径把密码脱敏为 [REDACTED]
// redisCancel 返回 driver.cancelCommand 结果，cleanup 调用 cancelAll
```
RPC schema 断言 `redisRun.input.additionalProperties === false`、`output.additionalProperties === false`，`redisCancel` 同样严格。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/parse.test.js test/db-driver.test.js test/server.test.js`
Expected: FAIL（新导出、RPC 方法或 redis 状态缺失）。

- [ ] **Step 3: 实现解析、格式与检测**

`src/lib/parse.js` 新增 `formatRedisResult` 并复用 `capText` 做 `maxChars` 截断；`src/lib/db-driver.js` 的 `detectBuiltin` 增加 `redis` 并更新返回对象；`src/lib/parse.js` 导出保持 ESM。

- [ ] **Step 4: 实现 server RPC 与校验**

在 `src/server.js`：
- 引入 `createRedisDriver`，`const redisDriver = options.redisDriver || createRedisDriver();`。
- `validateRedisRunInput(input)`：校验 `requestId` 非空 ≤128、`host` 非空 ≤255、`port` 1..65535、`username` 字符串 ≤128、`password` 字符串、`database` 为空时规范为 `"0"` 否则 `/^\d+$/` 且 0..65535、`args` 数组 1..256 项且每项字符串、`args[0].trim()` 非空且不含空白/控制字符、args 总长度 ≤64K、`timeoutSec` 1..3600；失败返回 `参数无效：...`。
- `redisRun` 输出 schema：`resultText/error/cancelled/timedOut` 必填，`truncated` 可选；`redisCancel` 校验 `requestId` 非空 ≤128。
- `driverStatus` 输出 schema 增加 `redis` 必填。
- cleanup 调用 `redisDriver.cancelAll()`。
- 更新所有测试内 fake dbDriver 状态的 `driverStatus` 形状测试。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test test/parse.test.js test/db-driver.test.js test/server.test.js`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add src/lib/db-driver.js src/lib/parse.js src/server.js test/db-driver.test.js test/parse.test.js test/server.test.js
git commit -m "feat: add Redis RPC and result formatting"
```

---

### Task 4: `redis_command` 工具与 job action

**Files:**
- Modify: `src/server.js`, `src/lib/jobs.js`
- Test: `test/server.test.js`, `test/jobs.test.js`

**Interfaces:**
- Consumes: Task 2 `classifyRedisCommand(args)`、Task 3 `redisDriver` / RPC / `formatRedisResult`。
- Produces:
  - `jobs.js` 的 `ACTIONS` 包含 `redis_command`。
  - 工具 `redis_command`：入参 `{ connectionId: string, args: string[], timeoutSec?: integer 1..3600 }`，返回文本为 `command:` + `result:`（与 `formatRedisResult` 一致）或错误/取消/超时文本。
  - `formatRedisOutcome(outcome, { args })` server 内部格式化函数（success/error/cancelled/timedOut/truncated）。

- [ ] **Step 1: 写工具/job 失败测试**

在 `test/jobs.test.js` 断言 `createJobStore().add({ action: "redis_command", connectionId: "r1", payload: {} })` 成功且能被 poll 认领。
在 `test/server.test.js` 断言：
```js
assert.ok(tools.get("redis_command"));
// 参数错误：空 args、非字符串项、缺 connectionId、非法 timeoutSec → 直接返回 error:，不产生 poll job
// SUBSCRIBE/MONITOR/BLPOP/MULTI/XREAD BLOCK → 直接返回 error:，不产生 poll job
// PING/GET 只读命令 → poll 到的 request.needsConfirm === false，meta.readOnly === true
// SET → request.needsConfirm === true，meta.readOnly === false
// 通过 rpc.finish 返回 { command: ["GET","k"], resultText: '"v"', exitCode: 0 } 后工具内容含 command: GET k 与 result: "v"
// truncated 结果工具内容含 truncated 标记
```
测试 fake `redisDriver` 注入 `{ runCommand, cancelCommand, cancelAll }`，并更新 `createRemoteOps` 工具注册数量/描述断言（若有）。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/jobs.test.js test/server.test.js`
Expected: FAIL（`redis_command` 工具/action 不存在）。

- [ ] **Step 3: 实现 job action 与工具**

`src/lib/jobs.js` 加入 `"redis_command"`；`src/server.js` 注册 `redis_command` 工具（校验 connectionId、args 数组/项字符串、timeoutSec；调用 `classifyRedisCommand`；rejected 直接返回 error 不排队；`needsConfirm = !verdict.readOnly`；payload `{ args, timeoutSec }`；timeoutMs `timeoutSec * 1000 + toolTimeoutMarginMs`；format 使用 `formatRedisOutcome`）。`formatRedisOutcome` 成功时调用 `formatRedisResult`，截断状态传入。

- [ ] **Step 4: 运行测试确认通过**

Run: `node --test test/jobs.test.js test/server.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/lib/jobs.js src/server.js test/jobs.test.js test/server.test.js
git commit -m "feat: add redis_command tool"
```

---

### Task 5: GUI 连接模型与 Redis 表单

**Files:**
- Modify: `gui/lib/commands.js`, `gui/init.js`
- Test: `test/gui-commands.test.js`, `test/gui-init.test.js`

**Interfaces:**
- Consumes: 无（纯 CJS 模型/表单）。
- Produces:
  - `commands.js` 支持 `kind === "redis"`：`defaultPortFor("redis") === 6379`，`sanitizeConnection` 保留 `dbHost/dbPort/dbUser/dbName/sshTunnel` 且 Redis `dbName` 为空时归一化为 `"0"`；`validateConnectionInput` 允许 Redis 空用户名/空密码/空数据库编号，校验数据库编号 `0..65535`、用户名 token、主机/端口。
  - `connectionTarget` 对 Redis：有用户名 `user@host:6379/0`，无用户名 `host:6379/0`。
  - `init.js`：`KIND_LABEL.redis = "Redis"`，类型下拉含 Redis，默认端口 6379，表单标签/占位符按设计；空状态和命令关键词包含 Redis。

- [ ] **Step 1: 写 commands/UI 失败测试**

`test/gui-commands.test.js` 增加：
```js
const redisConn = { id: "c-redis", name: "cache", kind: "redis", readOnly: false, dbHost: "redis.local", dbPort: 6379, dbName: "0", dbUser: "", sshTunnel: "" };
assert.equal(sanitizeConnection(redisConn).kind, "redis");
assert.equal(sanitizeConnection({ ...redisConn, dbName: "" }).dbName, "0");
assert.equal(connectionTarget(redisConn), "redis.local:6379/0");
assert.equal(connectionTarget({ ...redisConn, dbUser: "acl" }), "acl@redis.local:6379/0");
assert.equal(validateConnectionInput({ name: "cache", kind: "redis", dbHost: "redis.local", dbPort: "6379", dbName: "", dbUser: "", dbPassword: "", sshTunnel: "" }).ok, true);
assert.equal(validateConnectionInput({ name: "cache", kind: "redis", dbHost: "redis.local", dbPort: "6379", dbName: "70000", dbUser: "", dbPassword: "" }).ok, false);
assert.equal(validateConnectionInput({ name: "cache", kind: "redis", dbHost: "redis.local", dbPort: "6379", dbName: "3", dbUser: "bad user", dbPassword: "" }).ok, false);
```
`test/gui-init.test.js` 增加：类型下拉选项包含 `redis` label `Redis`；新建 Redis 表单端口默认 `6379`，标签 `数据库编号`、`用户名（可选）`、`密码（可选）`；空用户名/密码可保存；保存 payload `kind:"redis"` 且不含 `driver`；编辑已保存 Redis 连接时密码占位提示保持原值；空状态文案包含 Redis。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/gui-commands.test.js test/gui-init.test.js`
Expected: FAIL（Redis kind/标签/默认端口未支持）。

- [ ] **Step 3: 实现 commands.js**

更新 `gui/lib/commands.js`：`defaultPortFor` 加 redis=6379；`sanitizeConnection` 的 kind/isDb 包含 redis 并对 redis dbName 兜底 `"0"`；`validateConnectionInput` kind 允许 redis，Redis 分支校验 dbHost/dbPort/dbName(0..65535)/可选 dbUser token，不要求密码；`connectionTarget` Redis 用户名可选；现有 SSH/MySQL/PostgreSQL 行为不变。

- [ ] **Step 4: 实现 init.js UI**

更新 `gui/init.js`：`KIND_LABEL`、`defaultPortForKind`、`resetFormFor` 默认端口、`setFormKind` 允许 redis、类型下拉选项、表单字段标签/占位符（`database index` 用 `ed.dbName`）、空状态文案与关键词；不增加任何驱动/客户端显示。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test test/gui-commands.test.js test/gui-init.test.js`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add gui/lib/commands.js gui/init.js test/gui-commands.test.js test/gui-init.test.js
git commit -m "feat: add Redis connection model and form"
```

---

### Task 6: GUI App Redis 自动连接、执行与取消

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Consumes: Task 3 RPC `redisRun`/`redisCancel`、Task 4 `redis_command` action、Task 5 Redis 连接模型。
- Produces:
  - `drivers.redis` 内部可用性（来自 `driverStatus.redis && sameMachine`），不写入 snapshot。
  - Redis `connectDb` 探测：经隧道后 `redisRun` 发送 `args: ["PING"]`；连接成功状态与现有 DB 一致。
  - `executeRedisJob(job)`；取消活跃 Redis 请求调用 `redisCancel`；`cancelJob` 根据 `job.builtinKind` 选择 `dbCancel`/`redisCancel`；`cleanupAll`/断开取消活跃请求。
  - 类型校验：`redis_command` 仅 Redis；`db_query/db_schema` 仅 mysql/postgres；`ssh_exec` 仅 SSH。
  - 操作摘要 `redis: <args...>`，结果 `op.stdout` 使用 RPC `resultText`，结果对象包含 `command/resultText` 及状态字段；审计摘要继续脱敏。

- [ ] **Step 1: 扩展测试宿主与失败测试**

在 `test/gui-app.test.js` 的 mock `Server.RpcAsync` 增加 `redisRun`/`redisCancel` 分支及 `host.rpc.redisRunCalls/redisRunHandler/redisCancelCalls`；`driverStatusResponse` 需要 redis 的场景加 `redis: true`。新增测试：
- 保存 Redis 连接（无用户名/无密码）并连接：`redisRun` 收到 `host/port/username:""/password:""/database:"0"/args:["PING"]`，连接变为 connected；证明没有写入密码密钥（或 `dbPassword` 不存在）。
- SSH 隧道 Redis 连接：`redisRun` 探测端口为 `127.0.0.1:40001`，未启动 mysql/redis 客户端子进程。
- 执行 `redis_command` 只读 PING/GET：无确认直接执行，finish result 包含 `resultText`，操作流输出为结果文本，审计使用脱敏摘要。
- 写命令 SET：进入 pendingConfirm；拒绝→denied 且未调用 `redisRun`；只读连接→直接 denied 且未调用 `redisRun`；允许后调用 `redisRun` 并成功。
- 查询/取消/超时/错误：`redisRun` 返回 `timedOut:true` 映射 timeout，返回 error 映射 error，取消时调用 `redisCancel` 且 requestId 匹配；`resultText` 超长在操作流中受 cap。
- 类型不匹配：对 Redis 调用 `db_query`/`db_schema`/`ssh_exec` 均报错且不调用 RPC；对 MySQL 调用 `redis_command` 报错。
- 非同机关闭失败：`sameMachine:false` 或无 `Servers` 时连接 Redis 报 `内置 Redis 驱动不可用` 且不调用 `redisRun`。
- 断开/清理：活跃 Redis 请求取消时发送 `redisCancel` 或 cleanup 清理；隧道断开将 Redis 连接标记 error 并取消 job。

- [ ] **Step 2: 运行测试确认失败**

Run: `node --test test/gui-app.test.js`
Expected: FAIL（Redis kind/RPC/执行路径未实现）。

- [ ] **Step 3: 实现驱动状态、密钥与连接探测**

修改 `gui/app.js`：
- `drivers` 增加 `redis`；`refreshDriverStatus` 设置 `drivers.redis = r.redis === true && sameMachine`，异常时 false。
- `loadSecrets` 对 redis 允许空 `dbPassword`；其余数据库保持原有缺失报错。
- `buildConnectionMeta` Redis 默认端口 6379、默认 `dbName "0"`。
- `ensureBuiltinDbReady(conn)` Redis 分支检查 `drivers.redis && isSameMachineServer()`，错误 `"内置 Redis 驱动不可用：当前 OpenCode server 不支持 Bun.RedisClient 或不是本机 server。"`；DB 分支保持原逻辑。
- `connectDb` 默认端口加 Redis；`probeBuiltinDb` 按 conn.kind 选择 `dbRun`（SELECT 1）或 `redisRun`（args ["PING"]），隧道重试逻辑复用；错误附带隧道 stderr。

- [ ] **Step 4: 实现执行、取消与类型匹配**

- job 初始化增加 `builtinKind: ""`（或在 DB 执行设置 `"db"`，Redis 执行设置 `"redis"`）。
- `handleIncomingRequest` 类型校验按新规则；`makeSummaryRaw` 加 `redis_command`；`startJobExecution` 分发 `redis_command` → `executeRedisJob`；catch/`finalizeCancelled` 返回 Redis 结果形状（`command/resultText/...`）而非 SQL 列行。
- `executeRedisJob` 复用 `ensureConnectionReady`、连接状态检查、隧道端口映射、`redisRun` 调用、超时/取消/错误分支、`op.stdout = appendCapped("", r.resultText)`、结果包含 `command: args`、`resultText`、`truncated` 可选。
- `cancelJob` 对 `builtinKind === "redis"` 调用 `redisCancel`，否则 `dbCancel`；`cleanupAll` 对活跃 `builtinRequestId` 发送对应 cancel（best-effort）并清理 job。
- 断开/删除连接沿用 `cancelJobsForConnection`，确保 Redis 活跃请求被 `redisCancel` 取消。

- [ ] **Step 5: 运行测试确认通过**

Run: `node --test test/gui-app.test.js`
Expected: PASS。

- [ ] **Step 6: 提交**

```bash
git add gui/app.js test/gui-app.test.js
git commit -m "feat: execute Redis commands through GUI app"
```

---

### Task 7: 文档、完整测试与真实联调

**Files:**
- Modify: `README.md`, `HANDOFF.md`
- Test: 全量测试 + 真实 Desktop 验证

**Interfaces:**
- Consumes: Tasks 1-6 全部实现。

- [ ] **Step 1: 更新文档**

更新 `README.md` 与 `HANDOFF.md`：新增 Redis 连接类型、`redis_command` 参数示例、只读白名单/拒绝命令、连接字段（可选用户名/密码、数据库编号、SSH 隧道）、Bun.RedisClient/Redis 7.2+ 限制、无 Sentinel/Cluster/TLS、`redisRun`/`redisCancel` RPC、测试数量/文件数；保持 UI 文案简洁，不写需求说明。

- [ ] **Step 2: 运行全量测试与语法检查**

Run: `node --test`
Expected: 全部测试通过（记录新总数与文件数，同步写入 README/HANDOFF）。

Run: `node --check gui/app.js; node --check gui/init.js; node --check gui/lib/commands.js; node --check src/server.js; node --check src/lib/redis-driver.js; node --check src/lib/classify.js`
Expected: 无输出、退出码 0。

- [ ] **Step 3: 真实 Bun + RESP mock 验证**

用本机 Bun（1.4.5）启动最小 RESP mock 服务（支持 `AUTH`、`SELECT`、`PING`、`GET`、`SET` 和 RESP3/RESP2 响应），运行临时脚本用 `src/lib/redis-driver.js` 的默认工厂发送 `PING`/`GET`/`SET`，确认：
- URL 中可选用户名/密码/数据库编号可用；
- `PING` 返回 `resultText === '"PONG"'`（或对应响应）；
- 超时/取消关闭连接且不挂起。
再用打包的 `opencode-cli.exe` Bun 运行时在插件 server 路径验证 `Bun.RedisClient` 存在（通过临时 `opencode-cli api` 或日志/插件测试方式），确认 `driverStatus.redis === true`。

- [ ] **Step 4: 同步本机插件并验证 Desktop**

把 `gui/` 与 `src/` 平铺同步到 `C:\Users\duanq\.config\opencode\plugins\opencode-remote-ops`（不要用会生成嵌套目录的递归复制），重新触发插件发现并按需点击「启用」；通过 UIA 检查：
- 连接管理新建/编辑表单类型下拉出现 `Redis`；
- Redis 表单端口默认 `6379`，标签含 `数据库编号`、`用户名（可选）`、`密码（可选）`、`SSH 隧道`；
- 列表中 Redis 连接显示 `Redis` 类型标签，操作流筛选显示 `名称 · Redis`；
- 不显示任何驱动/客户端控件。
测试结束后关闭表单，不修改用户已有真实连接。

- [ ] **Step 5: 提交文档**

```bash
git add README.md HANDOFF.md
git commit -m "docs: document Redis support"
```

---

## 自检记录

- 规格覆盖：目标、连接参数、`redis_command` args 数组、白名单/默认写、拒绝命令、自动连接/隧道/确认/取消/审计、同机 fail-closed、结果归一化/截断/脱敏、Redis 7.2+ 限制、测试与真实验证均有对应任务。
- 接口一致性：`createRedisDriver.runCommand` 返回 `{ resultText, error, cancelled, timedOut, truncated? }`；RPC `redisRun` 同形；GUI `executeRedisJob` 使用 `resultText`；`cancelCommand`/`redisCancel` 名称统一；`classifyRedisCommand` 的 `rejected` 字段由工具在排队前检查。
- 未发现需要新增的独立子系统；任务 1→2→3/4→5→6 依赖顺序明确，每任务可独立测试并提交。
