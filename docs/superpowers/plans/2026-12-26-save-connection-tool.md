# Merged Save Connection Tool (`remote_save_connection`) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace `remote_add_connection` with `remote_save_connection` that creates a connection when `connectionId` is omitted and patch-updates an existing connection when `connectionId` is supplied, keeping secure credential prompts, test-before-save, and sanitized audit/results.

**Architecture:** Server tool validates create vs update input conditionally and enqueues `add_connection` or `update_connection` (both global jobs). The GUI app half routes both job actions through one request handler: add keeps the existing flow; update loads `prev`, merges the provided patch (mapping generic secrets by effective kind/auth), reuses keychain credentials when secrets are omitted, prompts/opens the prefilled edit form only when a required credential is missing, re-checks names/keychain, runs `runConnectionTest(candidate, prev)`, then `persistConnection(candidate, prev)`.

**Tech Stack:** OpenCode plugin server half (ESM, JSON-Schema tools + local RPC), GUI app/window halves (CommonJS + Psychoscript UI), Node built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-26-save-connection-tool-design.md`

## Global Constraints

- Server runtime deps stay `ssh2` + `@opencode/plugin`; GUI halves remain CommonJS with no npm imports.
- Never write credentials to Stores, snapshots, operation stream, audit, tool results, logs, or error messages; scrub/redact every error.
- All user-facing window/app copy lives in `gui/locales/*.json` for all 8 locales (`en`, `zh`, `zht`, `ja`, `ko`, `de`, `es`, `fr`); keys and `{{placeholders}}` must match.
- Credentials omitted/blank on update keep keychain values; only missing required credentials trigger `pendingSecrets` prompts; connection test must pass before save.
- Tool count stays 14 (`remote_add_connection` removed, `remote_save_connection` added). Local commits only, no push unless asked.

## Review Focus

- Updating host/name without providing secrets must not prompt and must test with keychain-stored credentials, leaving keychain secrets unchanged.
- Updating/switching SSH auth: key→password without `password` prompts; password→key without `privateKey` opens the edit form prefilled with `id`; mismatched secret/auth fields error explicitly; provided new password/passphrase updates keychain and is absent from snapshots/audit/results.
- Update duplicate-name checks exclude the connection itself and are re-run before persist; missing connection / kind change / probe failure / cancel / timeout save nothing.
- Form-assisted updates (`update_connection` jobs) reuse `addJobId` test/save merge and still reject stale `addJobId`; test/save use tool-provided secrets without putting them in snapshot `pendingSecrets`.
- Create path through `remote_save_connection` remains behaviorally identical to the old `remote_add_connection` flow (prompt/form/test/save/audit `add_connection`).

---

### Task 1: Server `remote_save_connection` tool

**Files:**
- Modify: `src/lib/jobs.js`, `src/server.js`
- Test: `test/jobs.test.js`, `test/server.test.js`

**Interfaces:**
- `jobs.js`: add `"update_connection"` to `ACTIONS` and `GLOBAL_ACTIONS`.
- `server.js`:
  - Rename registered tool to `remote_save_connection`; schema `required: ["kind"]`, add optional `connectionId` string; description covers create/update, update only sends changed fields, kind immutable, secrets omitted reuse keychain, test before save.
  - Add `buildUpdateConnectionPayload(input) -> { ok, payload } | { ok:false, error }`: validates `connectionId` non-empty ≤128 no whitespace/control; `kind` enum; validates only provided non-secret fields without injecting defaults (name, tags, readOnly, approvalScope, ports, tokens, endpoint/region, sshTunnel, auth, vhs); accepts clearing values allowed by spec (`s3Endpoint:""`, `s3Region:""`, `sshTunnel:""`, Redis `dbName:""`/`dbUser:""`, `tags:[]`); validates raw secrets via `readAddConnectionSecret` and rejects kind-inapplicable secrets (privateKey/passphrase only ssh; secretAccessKey/sessionToken only s3; password not s3); payload = `{ connectionId, kind, ...providedNonSecretFields, ...providedRawSecrets }` with raw secret names kept.
  - Tool execute: connectionId present non-empty string → `buildUpdateConnectionPayload` → `executeJob({ action:"update_connection", connectionId, payload, needsConfirm:false, meta:{readOnly:false}, timeoutMs: addConnectionTimeoutMs, format: outcome => formatSaveConnectionOutcome(outcome, { update:true }) })`; non-string connectionId → error; absent/empty connectionId → existing `buildAddConnectionPayload` + `add_connection` with `formatSaveConnectionOutcome(outcome, { update:false })`.
  - Rename `formatAddConnectionOutcome` → `formatSaveConnectionOutcome(outcome, { update })`; success prefix `已更新连接` / `已添加连接`, other branches unchanged.
  - Update `REMOTE_OPS_SKILL_DESCRIPTION` / `REMOTE_OPS_SKILL_CONTENT` to `remote_save_connection` (create without connectionId, update with connectionId/kind immutable/changed fields only/omitted secrets reuse keychain/test before save).

- [ ] **Step 1: Write failing tests**
  - `jobs.test.js`: `update_connection` supported and claimable with empty connected list.
  - `server.test.js`: update registered tool list to `remote_save_connection` (remove `remote_add_connection`); existing add tests use `remote_save_connection`; schema test (`required:["kind"]`, connectionId optional, name optional in schema, description mentions 修改/沿用); update test: `{ connectionId:"c-1", kind:"postgres", dbHost:"new.db", password:"newpw" }` queues `action:"update_connection"`, `connectionId:"c-1"`, payload contains only `connectionId/kind/dbHost/password` (no defaults/mapped dbPassword); finish success → `已更新连接`; finish error/cancel/timeout formatting; invalid update inputs fail without queueing (missing kind, bad kind, whitespace connectionId? non-string connectionId, bad port, invalid endpoint, mysql+privateKey, s3+password, ssh+secretAccessKey, oversized secret, bad tags); skill test references `remote_save_connection` and no `remote_add_connection`.
- [ ] **Step 2: Run** `node --test test/jobs.test.js test/server.test.js` — fail.
- [ ] **Step 3: Implement** jobs + server changes.
- [ ] **Step 4: Run** `node --test test/jobs.test.js test/server.test.js` — pass.
- [ ] **Step 5: Commit** `feat: merge add/update connection into remote_save_connection tool`.

---

### Task 2: Locale key `errors.sshSecretAuthMismatch`

**Files:**
- Modify: `gui/locales/{en,zh,zht,ja,ko,de,es,fr}.json`
- Test: `test/gui-locales.test.js`

- Add `errors.sshSecretAuthMismatch` in all 8 catalogs (zh: "SSH 认证方式与提供的凭据字段不匹配：密码认证请提供 password，私钥认证请提供 privateKey/passphrase"; analogous translations in others).
- [ ] Add keys; run `node --test test/gui-locales.test.js`; commit `feat: add SSH secret/auth mismatch locale copy`.

---

### Task 3: App half update flow

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Secret constants: `ADD_CONNECTION_SECRET_FIELDS` (mapped form names), `ADD_CONNECTION_RAW_SECRET_FIELDS = ["password","privateKey","passphrase","secretAccessKey","sessionToken"]`, `ADD_CONNECTION_ALL_SECRET_FIELDS`; `clearAddConnectionSecrets` / `scrubAddConnectionSecrets` use ALL; `mergeAddConnectionSecrets` stays mapped-name based (for form save/test merging).
- `buildAddConnectionPrefill(payload, id)` includes `id` when `id` is non-empty.
- `handleIncomingRequest`: route both `add_connection` and `update_connection` to `handleSaveConnectionRequest(req, dir)` (rename of `handleAddConnectionRequest`), which sets job action/connectionId/tool from req.action and spawns `runAddConnectionJob(job)` or `runUpdateConnectionJob(job)`.
- `findAddConnectionFormJob`, `handleCancelAddConnection`, `cancelJob` add branch, `cleanupAll` testState cleanup accept both `add_connection` and `update_connection`.
- `makeSummaryRaw("update_connection", p)` → `update <kind> connection "<name>" <target>`; handler computes initial summary with merged prev+payload preview.
- `mapUpdateConnectionPatch(payload, prev) -> { ok:true, candidate, providedSecrets } | { ok:false, error }`: candidate = `commands.sanitizeConnection(prev)` overwritten by provided non-secret fields; maps `password`→`sshPassword` for ssh password auth else `errors.sshSecretAuthMismatch`; `privateKey`/`passphrase` only for ssh key auth else mismatch error; `password`→`dbPassword` for mysql/postgres/redis; `secretAccessKey`→`s3SecretAccessKey`, `sessionToken`→`s3SessionToken` for s3; providedSecrets holds mapped provided values.
- `updateConnectionSecretRequirement(candidate, prev)` async: ssh password missing and no stored sshPassword → prompt; ssh key missing and no stored key chunks → connectionForm; s3 secret missing and no stored s3 secret → prompt; mysql/postgres password missing and no stored dbPassword → prompt; redis → null. Uses `readSecret`/`sshKeyKey`/`secretKey`.
- `runUpdateConnectionJob(job)`: load `prev` (missing → `errors.editMissingApp`); kind mismatch → `errors.kindImmutable`; map patch; store `job.addConnection.providedSecrets`; update job/op name/kind/connectionId/summary/command from candidate; precheck `validateConnectionInput(candidate, prev, { requireSecrets:false })`; duplicate check excluding `prev.id`; keychain/tunnel checks; requirement → prompt/form via `requestAddConnectionInput` (form prefill `buildAddConnectionPrefill(candidate, prev.id)`, result handling same as add); full validation with `prev`; `runConnectionTest(candidate, prev, testState)` (secrets reuse via prev; tunnel cleanup); probe failure → `errors.addConnectionTestFailed`; re-check duplicate (exclude prev.id) + keychain; `persistConnection(candidate, prev)`; update job/op and finalize success `{ ok:true, connection: sanitizeConnection(meta), target: connectionTarget(meta) }`; finally cancel testState/pending waits and clear secrets from candidate/payload/providedSecrets.
- `handleTestConnection`: `testPayload` clone; if addJobId matches add/update job, merge from `addJob.addConnection.providedSecrets || addJob.payload`; add `findAddConnectionFormJob` accepts both actions.
- `handleSaveConnection`: addJobId stale rejection unchanged; `findAddConnectionFormJob` accepts both; merge secrets from `addJob.addConnection.providedSecrets || addJob.payload` into candidate; validation/duplicate/persist use candidate + `prev` (update works because payload includes `id` from form).

- [ ] **Step 1: Write failing tests** in `test/gui-app.test.js`:
  - update host/name only (mysql existing with stored password): no `pendingSecrets`, probe uses stored password, saved host/name updated, keychain password unchanged, result ok, op/audit `tool:"update_connection"` summary starts `update mysql connection`, secret absent everywhere.
  - update new password (`password` raw): keychain updated, probe uses new, success.
  - update ssh key→password without password: `pendingSecrets` prompt sshPassword; provideSecret → probe uses it, saved `auth:"password"`, old sshKey chunk secret deleted.
  - update ssh password→key without key: `pendingSecrets` mode connectionForm with `prefill.id === prev.id` and merged non-secret fields (no secrets); saveConnection with `id`, `sshKey`, `addJobId` → finish ok, keychain key stored; testConnection with `addJobId` merges provided `passphrase` from update job (`providedSecrets.sshPassphrase`) into probe.
  - update errors: unknown connectionId; kind mismatch; ssh key-auth with patch `password` → error `errors.sshSecretAuthMismatch`; duplicate rename to other existing name; self rename allowed; probe failure no save; provideSecret cancel/timeout/tool cancel cleanup; provided secrets never in snapshot/audit/result.
  - form-assisted update with `testConnection` addJobId and `saveConnection` addJobId works; stale addJobId still rejected.
- [ ] **Step 2: Run** `node --test test/gui-app.test.js` — fail.
- [ ] **Step 3: Implement** app changes.
- [ ] **Step 4: Run** `node --test test/gui-app.test.js` — pass.
- [ ] **Step 5: Commit** `feat: support update_connection jobs in the app half`.

---

### Task 4: Window half edit-form assist

**Files:**
- Modify: `gui/init.js`
- Test: `test/gui-init.test.js`

**Interfaces:**
- `openAddConnectionForm(item)` (rename optional): call `resetFormFor(prefill, prefill.kind)` preserving `prefill.id` (do not force `id: ""`), so update prefill opens the existing connection form in edit mode (`form.editingId = prev.id`); test guard, `addJobId`, stale-form close unchanged.
- `submitConnectionForm` already includes `id` from `form.editingId` and clears `addJobId`; no behavior change besides prefill.
- [ ] **Step 1: Write failing test**: snapshot `connections: [sshConnection]`, `pendingSecrets: [{ id:"secret-job-u", mode:"connectionForm", jobId:"job-u", connectionName:"prod-web", kind:"ssh", target:"deploy@10.0.0.5:22", prefill: { id:"c1", name:"prod-web", kind:"ssh", host:"10.0.0.9", port:22, username:"deploy", auth:"key", tags:[], readOnly:false, approvalScope:"inherit" } }]` → form opens prefilled host `10.0.0.9` in edit mode; key blank allowed when testing; Save blocked until test ok with `form.testRequired`; after test snapshot ok → saveConnection payload contains `id:"c1"`, `addJobId:"job-u"`, host `10.0.0.9`; cancel sends `cancelAddConnection`.
- [ ] **Step 2: Run** `node --test test/gui-init.test.js` — fail.
- [ ] **Step 3: Implement** preserve prefill id.
- [ ] **Step 4: Run** `node --test test/gui-init.test.js` — pass.
- [ ] **Step 5: Commit** `feat: open prefilled edit form for update_connection assist`.

---

### Task 5: Docs + full verification

**Files:** `README*.md` (8), `HANDOFF.md`

- Update all 8 READMEs: tool table row `remote_add_connection` → `remote_save_connection` with add/update description; feature bullet and usage bullet mention add/update; tool count 14 unchanged; README.md test count updated to actual; HANDOFF summary updated (tool name, update flow, skill mention, test count).
- [ ] Run `node --check src/server.js gui/app.js gui/init.js gui/lib/commands.js` and full `npm test`; fix failures; verify counts; commit `docs: document merged remote_save_connection tool`.
