# Add Connection Tool (`remote_add_connection`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the `remote_add_connection` AI tool that creates SSH / MySQL / PostgreSQL / Redis / S3 connections, safely prompts the user for credentials that were not provided directly, tests the connection, and saves only after the test passes.

**Architecture:** Server tool enqueues an `add_connection` job (global action) with a form-shaped payload; the GUI app half validates non-secret fields, collects missing secrets through `pendingSecrets` snapshot entries (window half uses `Dialog.PromptAsync({ secret: true })` or the prefilled connection form for SSH private keys), runs the existing `runConnectionTest`, persists via `persistConnection`, and finishes the job with sanitized connection metadata. Secrets stay in the job payload / in-process contract / keychain and never appear in snapshots, operations, audit, results, or logs.

**Tech Stack:** OpenCode plugin server half (ESM, JSON-Schema tools + local RPC), GUI app/window halves (CommonJS + Psychoscript UI), Node built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-26-add-connection-tool-design.md`

## Global Constraints

- Server runtime dependencies stay `ssh2` + `@opencode/plugin`; GUI halves are CommonJS with no npm imports.
- Never write credentials to Stores, snapshots, operation stream, audit, tool results, logs, or error messages; scrub/redact all errors.
- All user-facing window/app copy goes through `gui/locales/*.json` for all 8 locales (`en`, `zh`, `zht`, `ja`, `ko`, `de`, `es`, `fr`); keys and `{{placeholders}}` must match across catalogs.
- Only add connections (no update/delete); `needsConfirm: false`; connection must pass `runConnectionTest` before `persistConnection`.
- Do not push to git; local commits only.

## Review Focus

- A user-supplied secret appears anywhere in `host.latest` snapshot, `storeValues`, audit entries, operation output, or tool result after a successful or failed add → must be absent.
- Empty required secret (e.g. SSH/DB/S3) submitted via `provideSecret` → app rejects without saving; Redis empty password is accepted and saves a connection without a keychain password.
- Cancel/timeout/tool-abort while waiting for input or during the probe → no connection saved, temp tunnel stopped, probe cancelled, pending prompt cleared.
- Probe failure or duplicate name → no connection saved, no partial keychain entry, redacted error returned.
- Window prompt fired once per pending item, re-prompts on empty required value, and sends `null` on cancel / PromptAsync failure; SSH key form cannot save before a passing test.

---

### Task 1: `validateConnectionInput` `requireSecrets` option

**Files:**
- Modify: `gui/lib/commands.js`
- Test: `test/gui-commands.test.js`

**Interfaces:**
- Produces: `validateConnectionInput(input, existing = null, options = {})`; when `options.requireSecrets === false`, skip only the "secret is required" checks (SSH key required, SSH password required, S3 secret required, DB password required). Provided-but-invalid SSH key format still errors. Default behavior unchanged.

- [ ] **Step 1: Write failing test** in `test/gui-commands.test.js`: `validateConnectionInput` with `{ requireSecrets: false }` accepts mysql/postgres without `dbPassword`, ssh key auth without `sshKey`, ssh password auth without `sshPassword`, s3 without `s3SecretAccessKey`; still rejects bad host/name and an invalid non-empty `sshKey`; without the option these still fail.
- [ ] **Step 2: Run** `node --test test/gui-commands.test.js` — new test fails.
- [ ] **Step 3: Implement** option gating in `validateConnectionInput` (SSH key: validate format if non-empty, required only when `requireSecrets`; SSH password/S3 secret/DB password required only when `requireSecrets`).
- [ ] **Step 4: Run** `node --test test/gui-commands.test.js` — pass.
- [ ] **Step 5: Commit** `feat: allow skipping secret requirement in connection validation`.

---

### Task 2: Server `remote_add_connection` tool

**Files:**
- Modify: `src/lib/jobs.js`, `src/server.js`
- Test: `test/jobs.test.js`, `test/server.test.js`

**Interfaces:**
- `src/lib/jobs.js`: add `"add_connection"` to `ACTIONS` and `GLOBAL_ACTIONS`.
- `src/server.js`:
  - constants `ADD_CONNECTION_TIMEOUT_MS = 10 * 60 * 1000`, `MAX_ADD_CONNECTION_SECRET_CHARS = 64 * 1024`.
  - `buildAddConnectionPayload(input) -> { ok: true, payload } | { ok: false, error }`: validates kind/name/tags/readOnly/approvalScope and kind-specific non-secret fields (same rules as `gui/lib/commands.js`: name ≤100, token fields non-empty/no whitespace/no leading `-`, ports 1..65535, S3 endpoint/region basics, SSH host/user required, mysql/postgres require dbHost/dbName/dbUser, redis dbHost + optional dbName digits 0..65535, s3 bucket/accessKeyId required); maps to form field names; maps secrets only when the tool input property is present (SSH `password`→`sshPassword` when auth=password, `privateKey`→`sshKey`, `passphrase`→`sshPassphrase` when auth=key; DB/Redis `password`→`dbPassword`; S3 `secretAccessKey`→`s3SecretAccessKey`, `sessionToken`→`s3SessionToken`); absent secret properties stay absent from the payload; secret strings capped at 64K.
  - `formatAddConnectionOutcome(outcome) -> string`: handles `outcome.error/cancelled/timedOut`, then `result.error`, `result.cancelled`, `result.timedOut`, invalid result, success (`result.ok === true && result.connection` → Chinese text with name, kind, id, target, tags, "连接测试已通过", no secrets).
  - `createRemoteOps(ctx, options)` accepts `options.addConnectionTimeoutMs` (default `ADD_CONNECTION_TIMEOUT_MS`); tool `remote_add_connection` calls `executeJob({ action: "add_connection", connectionId: "", payload, needsConfirm: false, meta: { readOnly: false }, context, timeoutMs: addConnectionTimeoutMs + toolTimeoutMarginMs, format: formatAddConnectionOutcome })`.
  - Tool description (Chinese): only adds; check `remote_list_connections` and omit duplicate names; omit `password`/`privateKey`/`passphrase`/`secretAccessKey`/`sessionToken` unless the user already provided them directly in the conversation — the plugin will prompt the user securely; connection is tested before saving; on failure nothing is saved; returns `connectionId`.
  - Input schema: `kind` enum required, `name` required, optional common/SSH/DB/Redis/S3 fields above, `additionalProperties: false`.

- [ ] **Step 1: Write failing tests**
  - `test/jobs.test.js`: `add_connection` is claimable with empty connected list and not expired by unconnected grace.
  - `test/server.test.js`: update registered tool list to 14 (add `remote_add_connection`); new tests: registration/schema/description mentions omitting password and plugin prompt; valid ssh password payload maps `sshPassword` and omits it when absent; invalid inputs (bad kind, missing host, bad port, bad approvalScope, non-string secret, >64K secret) fail fast with no queued job; job polled with `action: "add_connection"`, `connectionId: ""`, `needsConfirm: false`; finishing with sanitized connection yields success content with id/target/test passed and no secret; error/cancelled/invalid results format correctly; timeout via `{ addConnectionTimeoutMs: 20, toolTimeoutMarginMs: 5 }` reports timed out.
- [ ] **Step 2: Run** `node --test test/jobs.test.js test/server.test.js` — fail.
- [ ] **Step 3: Implement** jobs actions + server validation/formatting/tool.
- [ ] **Step 4: Run** `node --test test/jobs.test.js test/server.test.js` — pass.
- [ ] **Step 5: Commit** `feat: add remote_add_connection server tool`.

---

### Task 3: Locale keys (8 catalogs)

**Files:**
- Modify: `gui/locales/{en,zh,zht,ja,ko,de,es,fr}.json`
- Test: `test/gui-locales.test.js` (existing consistency test)

**Interfaces:**
- Add keys with identical placeholders across all catalogs:
  - `common.ok`
  - `secretPrompt.title`, `secretPrompt.body` (`{{name}}`, `{{kind}}`, `{{target}}`, `{{label}}`), `secretPrompt.bodyAllowEmpty` (same placeholders + "leave blank = no password"), `secretPrompt.placeholder`, `secretPrompt.confirm`, `secretPrompt.labelSshPassword`, `secretPrompt.labelDbPassword`, `secretPrompt.labelRedisPassword`, `secretPrompt.labelS3Secret`, `secretPrompt.emptyError`
  - `errors.addConnectionCancelled`, `errors.addConnectionInputTimeout`, `errors.addConnectionSecretEmpty`, `errors.addConnectionPromptUnavailable`, `errors.addConnectionTestFailed` (`{{detail}}`)
  - `form.testRequired`
- English/Chinese copy must match spec wording: cancel = "User cancelled credential input; connection not added" / "用户取消了凭据输入，未添加连接"; timeout = "Timed out waiting for credential input; connection not added"; empty secret = "Credential cannot be empty; connection not saved"; prompt unavailable = "Could not open the credential prompt; add the connection manually in the panel"; test failed = "Connection test failed; connection not saved: {{detail}}"; form guard = "Test the connection and pass before saving".

- [ ] **Step 1: Add keys** to all 8 catalogs with translations.
- [ ] **Step 2: Run** `node --test test/gui-locales.test.js` — pass.
- [ ] **Step 3: Commit** `feat: add add-connection locale copy`.

---

### Task 4: App half `add_connection` job flow

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- State: `const pendingSecrets = new Map()`; `ADD_CONNECTION_INPUT_TIMEOUT_SEC = 300`.
- Snapshot adds `pendingSecrets: buildPendingSecretList()` where each item is `{ id, mode, jobId, secretKind?, allowEmpty?, connectionName, kind, target, prefill? }` (no secret values). `prefill` for `connectionForm` mode is the non-secret form-shaped payload.
- `handleIncomingRequest`: if `action === "add_connection"` → `handleAddConnectionRequest(req, dir)` and return (before existing conn lookup); unknown existing `list_connections` branch unchanged.
- `handleAddConnectionRequest(req, dir)`: creates op via `createOp(req, { id: "", name, kind }, rawSummary, commandText, sessionId)` with `req.meta.readOnly === false` so `readOnly: false, write: true`; creates job `action: "add_connection"`, `tool: "add_connection"`, `connectionId: ""`, `phase: "running"`, `addConnection: {}`; starts `op.startedAt`; adds to `jobs`; spawns `runAddConnectionJob(job)`.
- `runAddConnectionJob(job)`:
  1. precheck `commands.validateConnectionInput(payload, null, { requireSecrets: false })`, duplicate name via `commands.findDuplicateConnectionName(readConnections(), payload, "")`, `secretsAvailable()`, SSH tunnel exists & kind ssh (for non-ssh/non-s3) → fail via `finalizeJob` `{ status: "error", exitCode: null, error, result: { ok: false, error } }`.
  2. determine missing secret (`addConnectionSecretRequirement(payload)`): ssh password auth missing/empty `sshPassword` → prompt required; ssh key auth empty `sshKey` → form mode; s3 missing/empty `s3SecretAccessKey` → prompt required; redis `dbPassword` absent or `""` → prompt allowEmpty; mysql/postgres missing/empty `dbPassword` → prompt required. Optional passphrase/sessionToken never prompted.
  3. `requestAddConnectionInput(job, data)`: registers pending entry in `pendingSecrets` (id `"secret-" + job.id`), sets 300s timeout via `task.delay`, returns Promise resolved by `handleProvideSecret` / `handleCancelAddConnection` / save-callback / cancelJob / timeout. Result shapes `{ value }`, `{ cancelled, error }`, `{ timedOut: true }`, `{ saved, meta }`, `{ error }`.
  4. prompt result handling: cancel → finalize cancelled with `t("errors.addConnectionCancelled")`; timeout → finalize `status: "timeout"` with `t("errors.addConnectionInputTimeout")`; error → finalize error; required empty string → `t("errors.addConnectionSecretEmpty")`; else set `payload[item.secretKind] = value`.
  5. form result handling: `{ saved, meta }` → finalize success; `{ error }` → error; `{ cancelled }` → cancelled.
  6. non-form: full `validateConnectionInput(payload, null)`; build `testState` (via shared `createTestState(id)` helper extracted from `handleTestConnection`) and store on `job.addConnection.testState`; `await runConnectionTest(payload, null, testState)`; on throw/cancel cleanup (`stopTestTunnel`, `testState.secrets = null`) and fail with `t("errors.addConnectionTestFailed", { detail: scrubAddConnectionSecrets(errorText(e), payload).slice(0,600) })`; on pass `await persistConnection(payload, null)`, then finalize success `result: { ok: true, connection: commands.sanitizeConnection(meta), target: commands.connectionTarget(meta) }`; update `job.connectionId = meta.id`, `job.connectionName = meta.name`, `job.kind = meta.kind`, `job.op.connectionId = meta.id`.
  7. finally clear secret fields from `payload` (`sshKey`, `sshPassphrase`, `sshPassword`, `dbPassword`, `s3SecretAccessKey`, `s3SessionToken`).
- Contract requests: `provideSecret` → `handleProvideSecret(p)`: find entry by `id`, remove, cancel timeout, resolve `{ cancelled: value == null, error, value: string }`; `cancelAddConnection` → resolve pending form wait with `{ cancelled: true, error: t("errors.addConnectionCancelled") }`.
- `handleSaveConnection(payload)`: if `payload.addJobId` matches a pending form job (`job.action === "add_connection"` and `job.addConnection.waitResolve`), resolve that wait: validation/duplicate/keychain/tunnel errors → `{ error: <same message> }`; persist success → `{ saved: true, meta }`; persist failure → `{ error: t("errors.saveConnectionFailed", { detail }) }`. Normal saves unchanged.
- `cancelJob(id, reason)`: for `add_connection`, set cancel fields, call `job.addConnection.testState?.cancel()`, resolve `waitResolve({ cancelled: true, error: reason || t("errors.cancelled") })`, return.
- `makeSummaryRaw("add_connection", p)`: `add <kind> connection "<name>" <target>` using `commands.connectionTarget(buildConnectionMeta(p, "pending", 0))`; no secrets.
- `cleanupAll`: clear/resolve pendingSecrets and cancel add-job test states.
- `request(kind, payload)` dispatcher adds `provideSecret` and `cancelAddConnection`.

- [ ] **Step 1: Write failing tests** in `test/gui-app.test.js` covering:
  - direct mysql password: incoming `add_connection` (payload with `dbPassword: "pw-direct"`), mocked `dbRunHandler` returns SELECT 1 ok → no `pendingSecrets`, finish result `ok:true` with connection id/target, saved connection + keychain secret, `dbRun` got password, no password in `JSON.stringify(host.latest)` / audit / op output / result.
  - missing ssh password: pendingSecrets item `{ id:"secret-job-x", mode:"prompt", secretKind:"sshPassword", allowEmpty:false }`, snapshot has no secret; `request("provideSecret", { id, value: "typed-pw" })` → sshProbe called with password, saved, no secret in snapshot/audit/result; unknown id ignored.
  - invalid precheck & duplicate name: no pendingSecrets, error result, no saved connection.
  - probe failure: error result mentions `连接测试未通过` and redacts secret, no connection/keychain entries.
  - empty required secret via provideSecret "" → error `凭据不能为空`, no save.
  - user cancel (`provideSecret` null) → cancelled result with cancel message, no save.
  - input timeout (`start({ taskScale: 0.001 })`) → timedOut result, no save.
  - tool cancel (`host.rpc.cancelSet.add(jobId)` after poll) → cancelled finish, no save.
  - Redis missing password → allowEmpty prompt, provideSecret "" → PING with empty password, saved without dbPassword secret.
  - SSH key auth without sshKey → `pendingSecrets` mode `connectionForm` with non-secret `prefill`; `request("saveConnection", { ...keyPayload, addJobId: jobId })` → finish success; `cancelAddConnection` → finish cancelled.
  - S3 direct `secretAccessKey` → s3Run list, saved.
- [ ] **Step 2: Run** `node --test test/gui-app.test.js` — new tests fail.
- [ ] **Step 3: Implement** app-half flow.
- [ ] **Step 4: Run** `node --test test/gui-app.test.js` — pass (existing tests too).
- [ ] **Step 5: Commit** `feat: run add-connection jobs in the app half`.

---

### Task 5: Window half secret prompt pump + SSH-key assist form

**Files:**
- Modify: `gui/init.js`
- Test: `test/gui-init.test.js`

**Interfaces:**
- State: `form.addJobId = ""`; `let promptingSecrets = false; const promptedSecrets = {};`.
- `resetFormFor` and `resetManager` clear `form.addJobId`.
- `pumpSecretPrompts()` (called from `live.Changed` defer and initial defer, alongside `pumpConfirms`): sequential pump like `pumpConfirms`; prune `promptedSecrets` ids no longer in `snap.pendingSecrets`; skip already prompted ids; for each new item:
  - `mode === "prompt"` → `promptForSecret(item)`: label key = `secretPrompt.labelSshPassword` for `sshPassword`, `secretPrompt.labelS3Secret` for `s3SecretAccessKey`, `secretPrompt.labelRedisPassword` for redis, else `secretPrompt.labelDbPassword`; body `t(allowEmpty ? "secretPrompt.bodyAllowEmpty" : "secretPrompt.body", { name: item.connectionName, kind: KIND_LABEL[item.kind] || item.kind, target: item.target, label })`; loop `await Dialog.PromptAsync({ title: t("secretPrompt.title"), body, secret: true, placeholder: t("secretPrompt.placeholder"), confirmLabel: t("secretPrompt.confirm"), cancelLabel: t("common.cancel") })`; `null|undefined` → `send("provideSecret", { id: item.id, value: null })`; throw → `send("provideSecret", { id: item.id, value: null, error: t("errors.addConnectionPromptUnavailable") })`; empty string when `!allowEmpty` → `await Dialog.AlertAsync({ title, body: t("secretPrompt.emptyError"), okLabel: t("common.ok") })` then repeat; otherwise `send("provideSecret", { id: item.id, value: String(value) })`.
  - `mode === "connectionForm"` → `openAddConnectionForm(item)`: `clearFormTest(true)`, `resetFormFor({ ...item.prefill, id: "" }, item.prefill.kind)`, set `form.addJobId = item.jobId`, `formOpenedFromManager = false`, `rev.Fire()`, `Dialog.Open(CONNECTION_FORM_DIALOG_ID)`.
- `submitConnectionForm()`: when `form.addJobId` is set, require current `connectionTest.status === "ok"` for `form.testId` from snapshot; otherwise set `form.error = t("form.testRequired")`, `rev.Fire()`, return. On valid submit send `saveConnection` with `addJobId` in payload, clear `form.addJobId` before closing/reset.
- Cancel paths: `closeConnectionForm()` captures `form.addJobId`, clears it, sends `send("cancelAddConnection", { jobId })` before reset; connection-form dialog `onDismiss` likewise captures `form.addJobId`, clears it, sends `cancelAddConnection` (submit already cleared it so no cancel after save).

- [ ] **Step 1: Extend test host Dialog mock** (`createInitHost`): add `host.promptCalls`, `host.promptQueue`, `host.promptError`, `host.alertCalls`, `host.alertQueue`; `PromptAsync(opts)` records opts, returns rejected if `promptError`, else resolves `promptQueue.shift()` (undefined → null); `AlertAsync(opts)` records opts, resolves.
- [ ] **Step 2: Write failing tests** in `test/gui-init.test.js`:
  - masked prompt pump: snapshot `pendingSecrets` with `mode:"prompt", secretKind:"sshPassword", allowEmpty:false` → after flush `host.promptCalls.length === 1`, `secret === true`, body includes connection name + SSH label; re-pushing same snapshot does not prompt again; `promptQueue` `["typed-secret"]` → request `provideSecret { id, value: "typed-secret" }`; snapshot without item clears dedupe.
  - empty required re-prompt + alert; Redis `allowEmpty:true` accepts `""` without alert.
  - cancel (`promptQueue [null]`) sends `{ value: null }`; `promptError` sends `{ value: null, error }` with prompt-unavailable text.
  - SSH key form: `mode:"connectionForm"` opens `remote-ops-connection-form-dialog`, prefilled name/host/username/tags, secret editors empty; Save without test blocked with `form.testRequired` text and no `saveConnection`; fill key → Test sends `testConnection`; snapshot `connectionTest { id: testId, status: "ok" }` → Save sends `saveConnection` including `addJobId`, dialog closes without `cancelAddConnection`; cancel button / dismiss sends `cancelAddConnection { jobId }`.
- [ ] **Step 3: Implement** window-half pump + form guard/cancel wiring.
- [ ] **Step 4: Run** `node --test test/gui-init.test.js` — pass (existing tests too).
- [ ] **Step 5: Commit** `feat: prompt for add-connection credentials in the window half`.

---

### Task 6: Docs and full verification

**Files:**
- Modify: `README.md`, `README.zh.md`, `README.zht.md`, `README.ja.md`, `README.ko.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `HANDOFF.md`

- [ ] **Step 1:** Update all 8 READMEs: tool count 13→14, add `remote_add_connection` row to the supported tools table (write access: "Write (confirm via credential prompt / test)" style), mention the add-connection usage (omit secrets → secure prompt; test must pass before saving).
- [ ] **Step 2:** Update `HANDOFF.md` top status summary with the new tool and current test count.
- [ ] **Step 3:** Run `node --check src/server.js gui/app.js gui/init.js gui/lib/commands.js` and full `npm test`; fix anything broken; update test count mention if present.
- [ ] **Step 4: Commit** `docs: document remote_add_connection tool`.
