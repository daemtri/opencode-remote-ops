# Always-Allow Approval Authorization Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the permission dialog's「始终允许」work consistently across the in-app dock, OS notification toast, and fallback confirm dialog, remembering approvals by connection + tool + read/write with revocable management in settings.

**Architecture:** The app half stores remembered scope keys in a new global `approvals` Store and short-circuits approvals on a hit. The server plugin attaches a unique `remoteOpsRequestId` to each `permissionAssert` request, correlates `permission.asked` / `permission.replied` events to distinguish `once` from `always`, and returns `decision` so the app half records `always` grants. Host permission requests carry `save: [scopeKey]` so both host surfaces render matching buttons; the existing evaluate hook keeps forcing `ask` so host saved permissions never bypass plugin logic.

**Tech Stack:** OpenCode plugin server half (ESM, JSON Schema + local RPC, `ctx.event.subscribe`), GUI app/window halves (CommonJS + Psychoscript UI), Node built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-26-always-allow-approval-design.md`

## Global Constraints

- No new dependencies; server runtime stays ESM, GUI halves stay CommonJS with no npm imports.
- Scope key format is exactly `connectionId|tool|write` or `connectionId|tool|read`; invalid/empty/`|`/control-char inputs are rejected (never truncated); approvals Store caps at 200 entries.
- Remembered approvals store only `{ key, connectionId, tool, write, createdAt }`; never store commands, SQL, secrets, outputs, or credentials.
- `permission.evaluate` hook must continue forcing `remote_ops` to `ask`; host saved permissions are inert and never used for enforcement.
- Read-only connection write denial stays before approval-policy evaluation and is never bypassed by remembered approvals.
- Only reply `always` writes memory; `once` and `reject` never do; `decision` missing/unknown or event correlation unavailable must degrade to `once`.
- All user-facing copy lives in all 8 locales (`en`, `zh`, `zht`, `ja`, `ko`, `de`, `es`, `fr`) with matching keys and placeholders.
- Local git commits only; never push or run remote git operations. Full test command is `node --test`.

## Review Focus

- A remembered write grant must never bypass read-only connection write denial, and `read`/`write` keys must never unlock each other.
- Host replies with `ok: true` but missing/unknown `decision`, or event replies that time out or arrive for another request/action, must behave as `once` and never create a remembered grant.
- Concurrent permission prompts must not cross-match `permission.asked` / `permission.replied`, and stale events after timeout/cleanup must be ignored.
- Corrupted approvals Store entries or entries whose connection was deleted must not crash settings, must show a revocable fallback label, and deletion must clean up that connection's grants without affecting other connections.
- Closing, denying, or choosing「执行」in the fallback confirm dialog must never record an always-allow grant; only「始终允许」records it.

---

### Task 1: Scope key and normalization helpers

**Files:**
- Modify: `gui/lib/commands.js`
- Test: `test/gui-commands.test.js`

**Interfaces:**
- Consumes: none.
- Produces:
  - `approvalScopeKey(connectionId, tool, write) -> string`: trims strings; requires `connectionId` non-empty ≤128 chars, `tool` non-empty ≤64 chars, neither containing `|` or control chars, and `write` boolean; returns `${connectionId}|${tool}|${write ? "write" : "read"}`, otherwise `""`.
  - `normalizeRememberedApprovals(value) -> Array<{ key, connectionId, tool, write, createdAt }>`: non-array → `[]`; drops invalid entries; recomputes key; dedupes by key keeping first; keeps at most 200 entries; invalid `createdAt` becomes `0`; returns entries in input order.

- [ ] **Step 1: Write failing tests in `test/gui-commands.test.js`** (add both helpers to the existing destructuring at top):
  ```js
  test("approvalScopeKey builds connection-tool-mode keys and rejects invalid input", () => {
    assert.equal(approvalScopeKey("c1", "ssh_exec", true), "c1|ssh_exec|write");
    assert.equal(approvalScopeKey(" c1 ", " ssh_exec ", false), "c1|ssh_exec|read");
    assert.equal(approvalScopeKey("", "ssh_exec", true), "");
    assert.equal(approvalScopeKey("c1", "", true), "");
    assert.equal(approvalScopeKey("a|b", "ssh_exec", true), "");
    assert.equal(approvalScopeKey("c1", "ssh_exec", "yes"), "");
    assert.equal(approvalScopeKey("c\n1", "ssh_exec", true), "");
    assert.equal(approvalScopeKey("c".repeat(129), "ssh_exec", true), "");
    assert.equal(approvalScopeKey("c1", "t".repeat(65), true), "");
  });

  test("normalizeRememberedApprovals validates, dedupes, and caps entries", () => {
    assert.deepEqual(normalizeRememberedApprovals("bad"), []);
    const out = normalizeRememberedApprovals([
      { key: "stale", connectionId: " c1 ", tool: "ssh_exec", write: true, createdAt: 50 },
      { connectionId: "c1", tool: "ssh_exec", write: true, createdAt: 99 },
      { connectionId: "c1", tool: "ssh_exec", write: "yes", createdAt: 10 },
      { connectionId: "c1", tool: "db_query", write: false, createdAt: -1 },
      { connectionId: "c1", tool: "s3_delete" },
      { connectionId: "bad|id", tool: "ssh_exec", write: true },
      null,
    ]);
    assert.deepEqual(out, [
      { key: "c1|ssh_exec|write", connectionId: "c1", tool: "ssh_exec", write: true, createdAt: 50 },
      { key: "c1|db_query|read", connectionId: "c1", tool: "db_query", write: false, createdAt: 0 },
    ]);
    const many = Array.from({ length: 205 }, (_, i) => ({
      connectionId: "c" + i,
      tool: "ssh_exec",
      write: true,
      createdAt: i + 1,
    }));
    const capped = normalizeRememberedApprovals(many);
    assert.equal(capped.length, 200);
    assert.equal(capped[0].key, "c0|ssh_exec|write");
    assert.equal(capped[199].key, "c199|ssh_exec|write");
  });
  ```

- [ ] **Step 2: Run `node --test test/gui-commands.test.js`** — expected FAIL (`approvalScopeKey`/`normalizeRememberedApprovals` undefined).
- [ ] **Step 3: Implement both helpers in `gui/lib/commands.js`** and add them to `module.exports`.
- [ ] **Step 4: Run `node --test test/gui-commands.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add gui/lib/commands.js test/gui-commands.test.js` then `git commit -m "feat: add remembered approval scope helpers"`.

---

### Task 2: Server permission reply correlation

**Files:**
- Modify: `src/server.js`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: none.
- Produces:
  - `createRemoteOps(ctx, options)` supports internal option `permissionReplyWaitMs` (default `1000`; invalid/negative falls back to default).
  - `permissionAssert` output schema adds optional `decision: { type: "string", enum: ["once", "always"] }`; `required` remains `["ok", "denied", "error"]`.
  - On host approval success, returns `{ ok: true, denied: false, error: "", decision }`; denial/param errors/host-unavailable keep existing shapes without `decision`.
  - `assertInput.metadata` is a shallow copy of incoming object metadata plus `remoteOpsRequestId: requestId` (overwriting any existing value) whenever `requestId` trims non-empty.
  - Event correlation via `ctx.event.subscribe({ types: ["permission.asked", "permission.replied"], signal })`; `permission.asked` matches `data.action === "remote_ops"` and `data.metadata.remoteOpsRequestId`; records `data.id`; `permission.replied` matches `data.requestID === entry.hostRequestID` and stores `data.reply`; resolves waiters. Subscription failure/end marks correlation unavailable and wakes waiters. Cleanup aborts the controller, clears pending entries, wakes waiters.

- [ ] **Step 1: Write failing tests in `test/server.test.js`**:
  - In `"setup registers fourteen tools and the remoteops RPC"`: assert `rpc.definition.methods.permissionAssert.output.properties.decision` equals `{ type: "string", enum: ["once", "always"] }`.
  - Update existing `"permissionAssert delegates..."` expectations: host-unavailable/invalid outputs unchanged; allowed output becomes `{ ok: true, denied: false, error: "", decision: "once" }`; expected `assertInput.metadata` includes `remoteOpsRequestId: "r2"`; operationPoll JSON result includes `decision: "once"`. Keep existing hook assertions (`remote_ops` allow→ask, other action untouched).
  - Add a test event mock helper in `test/server.test.js` (e.g. `createEventMock()`) wrapping `ctx.event = { subscribe(options) {...} }` that returns an async iterable accepting pushed `{ type, data }` events, records `subscribers`, and ends on `options.signal` abort.
  - Add tests:
    - `"permissionAssert reports always and once from correlated events"`: mock `ctx.permission.assert` emits `permission.asked` with `data: { id: "per_host_1", sessionID: "ses_1", action: "remote_ops", resources: ["c1"], metadata: input.metadata }` then `permission.replied` `{ sessionID: "ses_1", requestID: "per_host_1", reply: "always" }`; result `decision: "always"`; repeat with reply `"once"` → `decision: "once"`; assert assertInput.metadata contains `remoteOpsRequestId` and keeps original metadata fields (`tool`, `connectionName`).
    - `"permissionAssert waits briefly for delayed reply events"`: create with `{ permissionReplyWaitMs: 30 }`; assert mock emits asked then arrives `replied(always)` after ~5ms → `decision: "always"`; another request with asked only (no reply) returns `decision: "once"` after window.
    - `"permissionAssert isolates concurrent requests and ignores unrelated events"`: two concurrent calls requestId `r-a`/`r-b`; emit asked ids `per_a`/`per_b`; emit replied `always` for `per_a`, `replied("reject")` for unrelated id, then `once` for `per_b`; results are `always` and `once`.
    - `"permissionAssert degrades to once without usable event stream and cleanup aborts subscription"`: with `ctx.event.subscribe` throwing, success returns `decision: "once"`; with working mock, call `cleanup()` and assert captured `options.signal.aborted === true`.
- [ ] **Step 2: Run `node --test test/server.test.js`** — expected FAIL.
- [ ] **Step 3: Implement in `src/server.js`**:
  - Add `permissionReplyWaitMs` resolution in `createRemoteOps`.
  - Add state: `permissionEventAbort`, `permissionEventReady`, `pendingHostPermissions` Map, `pendingEntry = { hostRequestID: "", reply: "", wake: null }`; helper `startPermissionEvents()` and `waitForPermissionReply(entry, timeoutMs)`.
  - `startPermissionEvents()` subscribes when `ctx.event.subscribe` is a function; processes events per Interfaces; on catch/end sets `permissionEventReady = false` and calls every pending `wake()`; never unhandled-rejection.
  - Update `permissionAssert` schema and handler: trim `requestId`; copy metadata and inject `remoteOpsRequestId`; register entry only when event correlation is ready and requestId non-empty; after `await permission.assert(...)` compute `decision` (`always` only when matched reply is `"always"`, otherwise wait up to `permissionReplyWaitMs` if reply missing and correlation ready, then `"once"`); always delete entry in `finally`.
  - Call `startPermissionEvents()` during setup; in cleanup abort controller, reset state, clear and wake pending entries.
- [ ] **Step 4: Run `node --test test/server.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add src/server.js test/server.test.js` then `git commit -m "feat: correlate permission replies for always-allow decisions"`.

---

### Task 3: App half remembered approvals core flow

**Files:**
- Modify: `gui/plugin.toml`, `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Consumes: `commands.approvalScopeKey`, `commands.normalizeRememberedApprovals` from Task 1; host `decision` field from Task 2.
- Produces:
  - `gui/plugin.toml`: global store `approvals`.
  - `gui/app.js`: `approvalsStore = Store.Value("approvals", [])`; `readApprovals()`; `rememberApproval(job) -> boolean`; `hasRememberedApproval(job) -> boolean`.
  - Snapshot top-level `rememberedApprovals`: array of normalized entries enriched with `connectionName` from current connections (`""` when missing).
  - `buildHostPermissionRequest` payload includes `save: [scopeKey]` when key non-empty (`connectionId` fallback `"unknown"` preserved).
  - `requestHostPermission` on `ok === true && res.decision === "always"` calls `rememberApproval(job)` before starting; missing/other decision does not remember.
  - Approval flow after read-only write denial and `policy` computation: if `policy !== "none" && hasRememberedApproval(job)` set `job.approval = { source: "remembered", decision: "approve", reason: t("confirm.reasonRemembered") }` and `startRunning(job)` before human/AI branches.

- [ ] **Step 1: Write failing tests in `test/gui-app.test.js`**:
  - Update existing `"host permission dialog handles human approval, denial and fallback"`: replace `assert.equal(permissionCall.save, undefined)` with `assert.deepEqual(permissionCall.save, [conn.id + "|ssh_exec|write"])`; add assertion that when permission handler returns `{ ok: true, denied: false, error: "" }` no remembered entry is stored (`host.storeValues.approvals` empty) and audit `approvalSource` remains `"human"`.
  - Add `"host permission always allow remembers scope and skips matching approvals"`:
    - Save SSH connection (`sshPayload(host)`), permission handler returns `{ ok: true, denied: false, error: "", decision: "always" }` for job `"job-always-1"` (`ssh_exec`, write, `permissionMeta`); after finish assert `host.storeValues.approvals` has one entry with `key === conn.id + "|ssh_exec|write"`, `connectionId === conn.id`, `tool === "ssh_exec"`, `write === true`, numeric `createdAt`; snapshot `host.latest.rememberedApprovals[0].connectionName === conn.name`.
    - Push same-scope job `"job-always-2"`; wait finish; permission call count stays 1, `pendingConfirms` empty, audit `approvalSource === "remembered"`, `approvalDecision === "approve"`.
    - Read isolation: `host.latest.request("updateSettings", { approvalScope: "all" })`; push read job (`meta: { readOnly: true, permission: permissionMeta }`), permission handler returns `{ ok: true, denied: false, error: "", decision: "once" }`; expect permission call count increments, call `save` equals `[conn.id + "|ssh_exec|read"]`, and no read entry added.
    - Tool isolation: push write `ssh_upload` job (`sshTransferHandler` returns success shape), permission handler returns once; expect permission called again with `save` `[conn.id + "|ssh_upload|write"]`.
  - Add `"remembered approvals never bypass read-only connection write denial"`: seed `host.stores.approvals.Set([{ key: conn.id + "|ssh_exec|write", connectionId: conn.id, tool: "ssh_exec", write: true, createdAt: 1 }])` after starting/saving a connection (or use a readOnly connection payload if simpler); push write `ssh_exec` job on a readOnly connection; assert finish result denied with read-only error, `permissionCalls` count unchanged, `sshExecHandler` not called.
  - Add `"remembered approvals short-circuit AI approval and reject malformed decisions"`: seed a write approval entry, set settings `approvalApprover: "auto"` and `approveHandler` recording calls; push matching write job → finishes ok with zero approval calls and audit `approvalSource === "remembered"`. Separately with empty approvals and permission handler returning `{ ok: true, denied: false, error: "", decision: "sometimes" }`, job runs but `approvals` stays empty and audit source is `"human"`.
- [ ] **Step 2: Run `node --test test/gui-app.test.js`** — expected FAIL.
- [ ] **Step 3: Implement in `gui/plugin.toml` and `gui/app.js`**:
  - Add `[[stores]] name = "approvals" scope = "global"` to `gui/plugin.toml`.
  - In `gui/app.js` create `approvalsStore`, `readApprovals()`, `rememberApproval(job)` (remove same-key entry, unshift new `{ key, connectionId, tool, write, createdAt: System.Now() }`, normalize, Store.Set, `bump(true)`), `hasRememberedApproval(job)`, and `snapshotRememberedApprovals()`; add `rememberedApprovals` to `buildSnapshot()`.
  - Add `save` to `buildHostPermissionRequest`; handle `res.decision === "always"` in `requestHostPermission`; insert remembered short-circuit in `processJob` after `const policy = commands.approvalPolicy(...)` and before `if (policy === "human")`.
- [ ] **Step 4: Run `node --test test/gui-app.test.js`** — expected PASS (`approvalSource` / reason key behavior per spec; `confirm.reasonRemembered` locale text added in Task 5).
- [ ] **Step 5: Commit** `git add gui/plugin.toml gui/app.js test/gui-app.test.js` then `git commit -m "feat: remember always-allow approvals in the app half"`.

---

### Task 4: App approval management, connection cleanup, and fallback `always`

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Consumes: Task 3 `readApprovals`, `rememberApproval`, `approvalsStore`.
- Produces:
  - `forgetApprovalsForConnection(connectionId) -> void`: removes entries for connectionId, updates Store only when changed, `bump(true)`; called from `handleDeleteConnection` after `connectionsStore.Set(next)`.
  - contract requests: `revokeRememberedApproval` `{ key }` removes matching entry (missing/no-op) and bumps; `clearRememberedApprovals` `{}` sets `[]` and bumps.
  - `handleConfirm(payload)`: accepts `decision` `"once" | "always" | "reject"`, legacy `allow` boolean (`true`→`once`, `false`→`reject`, `decision` takes precedence when valid); `"always"` calls `rememberApproval(job)` before running; `"reject"` keeps existing denial path.

- [ ] **Step 1: Write failing tests in `test/gui-app.test.js`**:
  - `"remembered approvals can be revoked, cleared, and are removed on connection delete"`: save two SSH connections/fixtures or seed approvals for two connection ids; snapshot lists both; `host.latest.request("revokeRememberedApproval", { key: key1 })` removes only key1 and snapshot updates; unknown key is a no-op; `host.latest.request("clearRememberedApprovals", {})` empties; re-seed entries for two connections then delete one connection via `deleteConnection` request `{ id: conn.id }` and assert only that connection's entries removed.
  - `"fallback confirm supports always, once, reject and legacy allow"`: permission handler returns host unavailable so job shows `pendingConfirms`; send `confirm { jobId, decision: "always" }` → job finishes, approvals entry stored for its connection/tool/write key, next same-scope job runs without `pendingConfirms` and audit `approvalSource === "remembered"`. Then with empty approvals push another job, send `{ decision: "once" }` → runs, approvals stays empty. Push another, send `{ decision: "reject" }` → denied result, approvals empty. Push another, send legacy `{ allow: true }` → runs, approvals empty (existing test for `allow` also remains valid).
- [ ] **Step 2: Run `node --test test/gui-app.test.js`** — expected FAIL.
- [ ] **Step 3: Implement in `gui/app.js`**: add helper, request dispatch branches, delete cleanup, rewrite `handleConfirm` decision parsing.
- [ ] **Step 4: Run `node --test test/gui-app.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add gui/app.js test/gui-app.test.js` then `git commit -m "feat: manage remembered approvals and fallback always decisions"`.

---

### Task 5: Window fallback confirm dialog three-state decision and confirm locales

**Files:**
- Modify: `gui/init.js`, `gui/locales/{en,zh,zht,ja,ko,de,es,fr}.json`
- Test: `test/gui-init.test.js`, `test/gui-locales.test.js`

**Interfaces:**
- Consumes: app `handleConfirm` decision protocol from Task 4.
- Produces:
  - `requestWriteConfirm(item) -> Promise<"once" | "always" | "reject">`; `settleWriteConfirm(decision)` resolves normalized decision (`"always"`/`"once"`/`"reject"`).
  - `pumpConfirms` sends `confirm` payload `{ jobId, decision }` (default `"reject"` on error).
  - Dialog buttons: `write-confirm-close` and `write-confirm-deny` → `"reject"`; new `write-confirm-always` (`t("confirm.always")`, `variant: "outline"`, `size: "small"`) → `"always"`; `write-confirm-run` → `"once"`.
  - Locale keys added in all 8 catalogs: `confirm.always` (zh `始终允许`, en `Always allow`) and `confirm.reasonRemembered` (zh `已记住的授权`, en `Remembered approval`).

- [ ] **Step 1: Write failing tests / update expectations in `test/gui-init.test.js`**:
  - Update all existing `confirm` request assertions to decision payloads: run/allow true → `{ jobId, decision: "once" }`; deny/close/allow false → `{ jobId, decision: "reject" }`.
  - In `"confirmation pump opens write confirm dialog..."`: assert `findByKey(dialogTree, "write-confirm-always").props.text === "始终允许"` (zh locale) and that pressing it sends `{ kind: "confirm", payload: { jobId: "job-1", decision: "always" } }`; keep a separate dialog instance/job for testing run/deny decisions.
  - Add assertion that closing with `write-confirm-close` sends `decision: "reject"`.
- [ ] **Step 2: Run `node --test test/gui-init.test.js test/gui-locales.test.js`** — expected FAIL.
- [ ] **Step 3: Implement `gui/init.js` changes**:
  - Change `settleWriteConfirm` to accept a decision string, normalize invalid to `"reject"`, resolve it.
  - Update close/deny/run buttons and add `write-confirm-always` button in `buildWriteConfirmDialog`.
  - In `pumpConfirms`, await `requestWriteConfirm(next)` and send `{ jobId: next.jobId, decision }`.
  - Add the two locale keys to all 8 JSON catalogs.
- [ ] **Step 4: Run `node --test test/gui-init.test.js test/gui-locales.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add gui/init.js gui/locales test/gui-init.test.js` then `git commit -m "feat: add always-allow action to fallback confirm dialog"`.

---

### Task 6: Window settings remembered approvals section and remaining locales

**Files:**
- Modify: `gui/init.js`, `gui/locales/{en,zh,zht,ja,ko,de,es,fr}.json`
- Test: `test/gui-init.test.js`, `test/gui-locales.test.js`

**Interfaces:**
- Consumes: snapshot `rememberedApprovals` (Task 3), contract requests (Task 4).
- Produces:
  - `buildRememberedApprovalsSection(view, snap) -> UiCol`: container key `settings-remembered-section` with title `settings-remembered-title` (`settings.rememberedTitle`), hint `settings-remembered-hint` (`settings.rememberedHint`), list rows:
    - each row key `remembered-row-${index}`, label key `remembered-label-${index}` text `t("settings.rememberedItem", { connection, tool, mode })` where `connection` is entry `connectionName || current connection name || connectionId`, `tool` is entry tool, `mode` is `t("settings.rememberedRead")` / `t("settings.rememberedWrite")`;
    - revoke button key `remembered-revoke-${index}` text `t("settings.rememberedRevoke")` calls `send("revokeRememberedApproval", { key: entry.key })`.
  - Empty list renders key `settings-remembered-empty` text `t("settings.rememberedEmpty")` and omits clear button.
  - Non-empty list renders button key `remote-ops-clear-remembered` text `t("settings.rememberedClear")`; on press calls `Dialog.ConfirmAsync({ title: t("confirm.clearRememberedTitle"), body: t("confirm.clearRememberedBody"), confirmLabel: t("common.clear"), destructive: true })` and on true calls `send("clearRememberedApprovals", {})`.
  - Section included in `buildSettingsPage` (after approval section, before retention) and `buildSettingsDialog` (after approval section, preceded by divider key `settings-remembered-divider`).
  - Locale keys added in all 8 catalogs: `confirm.clearRememberedTitle` (zh `清空已记住的授权？`), `confirm.clearRememberedBody` (zh `之后这些连接、工具与读写类型对应的操作会重新弹出授权确认。`), `settings.rememberedTitle` (`已记住的授权`), `settings.rememberedHint` (`「始终允许」会按 连接 + 工具 + 读/写 类型记住，可在下方撤销；只读连接仍会拒绝写操作。`), `settings.rememberedEmpty` (`还没有已记住的授权。`), `settings.rememberedItem` (`{{connection}} · {{tool}} · {{mode}}`), `settings.rememberedRead` (`读操作`), `settings.rememberedWrite` (`写操作`), `settings.rememberedRevoke` (`撤销`), `settings.rememberedClear` (`清空已记住的授权`), plus natural translations in the other 7 locales preserving `{{connection}}`/`{{tool}}`/`{{mode}}`.

- [ ] **Step 1: Write failing test in `test/gui-init.test.js`**:
  - Start window snapshot with `connections: [sshConnection]`, `rememberedApprovals: [{ key: "c1|ssh_exec|write", connectionId: "c1", connectionName: "prod-web", tool: "ssh_exec", write: true, createdAt: 1 }, { key: "gone|db_query|read", connectionId: "gone", connectionName: "", tool: "db_query", write: false, createdAt: 2 }]`.
  - Render settings page and settings dialog; both contain `settings-remembered-section`; texts include `"prod-web · ssh_exec · 写操作"` and `"gone · db_query · 读操作"`; press `remembered-revoke-0` → request `{ kind: "revokeRememberedApproval", payload: { key: "c1|ssh_exec|write" } }`.
  - Press `remote-ops-clear-remembered` with `host.confirmQueue.push(true)`, `await flush()`: `host.confirmCalls` contains title `清空已记住的授权？`; request `{ kind: "clearRememberedApprovals", payload: {} }`.
  - Snapshot with `rememberedApprovals: []`: both surfaces render `settings-remembered-empty` and `findByKey(..., "remote-ops-clear-remembered") === null`.
- [ ] **Step 2: Run `node --test test/gui-init.test.js test/gui-locales.test.js`** — expected FAIL.
- [ ] **Step 3: Implement `gui/init.js` section/helpers/insertion points and add all remaining locale keys to 8 catalogs**.
- [ ] **Step 4: Run `node --test test/gui-init.test.js test/gui-locales.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add gui/init.js gui/locales test/gui-init.test.js` then `git commit -m "feat: manage remembered approvals in settings"`.

---

### Task 7: Docs and full verification

**Files:**
- Modify: `HANDOFF.md`, `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.ja.md`, `README.ko.md`, `README.zh.md`, `README.zht.md`

- [ ] Update HANDOFF top summary: human authorization now supports「始终允许」remembered globally by connection + tool + read/write in plugin `approvals` Store, host dock/toast/fallback all expose it, server correlates `permission.asked`/`replied` for `decision`, settings lists/revokes/clears remembered grants, deleting a connection clears its grants, read-only write denial and forced-`ask` evaluate hook unchanged.
- [ ] Update all 8 READMEs in their matching language where write confirmation/approval behavior is described: mention「始终允许」per connection + tool + read/write scope (also in OS background notification), revocable/clearable in settings, read-only connections still reject writes.
- [ ] Run `node --check src/server.js gui/app.js gui/init.js gui/lib/commands.js` and full `node --test`; fix any failures; count passing tests and update HANDOFF test count to the actual number.
- [ ] **Commit** `git add HANDOFF.md README*.md` then `git commit -m "docs: document always-allow approval behavior"`.
