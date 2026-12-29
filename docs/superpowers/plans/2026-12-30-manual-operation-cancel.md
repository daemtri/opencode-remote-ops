# Manual Operation Cancellation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let the user cancel a running remote operation from the operation stream, with confirmation for write operations and consistent cancelled operation/audit/tool-result state.

**Architecture:** The window half renders a stop button and a right-click menu item only for `running` operations, asks for confirmation when `op.write === true`, then sends `cancelOperation { id }` through the existing snapshot request channel. The app half routes that request into the existing `cancelJob()`/`finalizeCancelled()` pipeline, which already calls `dbCancel`/`redisCancel`/`s3Cancel`/`sshCancel` and returns `cancelled: true` to the tool call.

**Tech Stack:** GUI window/app halves in CommonJS + Psychoscript UI (`@opencode/ui`), Node built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-30-manual-operation-cancel-design.md`

## Global Constraints

- Only `status === "running"` operations get a cancel button or cancel menu item.
- Read operations (`op.write !== true`) cancel directly after one click; write operations (`op.write === true`) require `Dialog.ConfirmAsync` with `destructive: true`.
- Re-check the latest snapshot before sending `cancelOperation`; do not send if the operation is missing or no longer `running`.
- Before sending `cancelOperation`, verify the operation is still `running` in the latest snapshot.
- Locale catalogs are flat JSON objects; all 8 files (`en`, `zh`, `zht`, `ja`, `ko`, `de`, `es`, `fr`) must contain matching keys and placeholders.
- Do not change RPC protocols, `src/server.js`, or driver cancellation implementations.
- No new dependencies; GUI files stay CommonJS with no npm imports.
- Full test command is `npm test`; syntax checks are `node --check gui/init.js` and `node --check gui/app.js`.

## Review Focus

- Clicking the stop button must not toggle the operation row's expanded state (the button must be a sibling of the clickable row header, not nested inside it).
- Cancelling a write operation and answering No in the confirmation dialog must send nothing; confirming after the operation already finished must also send nothing.
- Unknown/missing operation ids and repeated `cancelOperation` requests must be safe no-ops and must not send duplicate driver cancel RPCs.
- Only running operations show the cancel entry; completed, failed, cancelled, timeout, or waiting-confirm operations must not.
- Cancelled operations must end in `cancelled` status, write an audit entry, and return `cancelled: true` with the manual-cancel error message in the finish result.

---

### Task 1: App-half cancel request and locale keys

**Files:**
- Modify: `gui/app.js`
- Modify: `gui/locales/en.json`, `gui/locales/zh.json`, `gui/locales/zht.json`, `gui/locales/ja.json`, `gui/locales/ko.json`, `gui/locales/de.json`, `gui/locales/es.json`, `gui/locales/fr.json`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Consumes: existing `request(kind, payload)` switch in `gui/app.js`; existing `cancelJob(id, reason)` and its running-phase `builtinRequestId` cancel RPC routing; existing `finalizeCancelled()`.
- Produces:
  - `request("cancelOperation", { id })` in `gui/app.js`: trims `id`; when non-empty calls `cancelJob(id, t("errors.cancelledByUser"))`; unknown/finished/empty ids are ignored safely.
  - New locale keys in all 8 catalogs: `op.cancel`, `confirm.cancelOperationTitle`, `confirm.cancelOperationBody`, `confirm.cancelOperationConfirm`, `errors.cancelledByUser`.

- [ ] **Step 1: Add the five locale keys to all 8 catalogs**

Insert these keys next to the existing `op.*`, `confirm.*`, and `errors.cancelled` keys (same key order in each file):

| Key | en | zh | zht | ja | ko | de | es | fr |
|---|---|---|---|---|---|---|---|---|
| `op.cancel` | `Cancel operation` | `终止操作` | `終止操作` | `操作を中止` | `작업 중지` | `Vorgang abbrechen` | `Cancelar operación` | `Annuler l'opération` |
| `confirm.cancelOperationTitle` | `Cancel operation?` | `终止操作？` | `終止操作？` | `操作を中止しますか？` | `작업을 중지할까요?` | `Vorgang abbrechen?` | `¿Cancelar la operación?` | `Annuler l'opération ?` |
| `confirm.cancelOperationBody` | `This write operation may have partially taken effect; cancelling does not roll back what was already executed. Cancel it?` | `该写操作可能已部分生效，终止不会回滚已执行的内容。确定要终止吗？` | `此寫入操作可能已部分生效，終止不會回滾已執行的內容。確定要終止嗎？` | `この書き込み操作は既に一部実行済みの可能性があります。中止しても実行済みの内容はロールバックされません。中止しますか？` | `이 쓰기 작업은 이미 일부 적용되었을 수 있으며, 중지해도 이미 실행된 내용은 롤백되지 않습니다. 중지할까요?` | `Dieser Schreibvorgang wurde möglicherweise teilweise wirksam; ein Abbruch macht bereits Ausgeführtes nicht rückgängig. Vorgang abbrechen?` | `Esta operación de escritura puede haberse aplicado parcialmente; cancelar no revierte lo ya ejecutado. ¿Cancelarla?` | `Cette opération d'écriture a peut-être déjà pris partiellement effet ; l'annulation ne rétablit pas ce qui a déjà été exécuté. L'annuler ?` |
| `confirm.cancelOperationConfirm` | `Cancel operation` | `终止` | `終止` | `中止` | `중지` | `Abbrechen` | `Cancelar` | `Annuler` |
| `errors.cancelledByUser` | `Cancelled by user` | `已手动终止` | `已手動終止` | `ユーザーによって中止されました` | `사용자가 중지했습니다` | `Vom Benutzer abgebrochen` | `Cancelada por el usuario` | `Annulée par l'utilisateur` |

- [ ] **Step 2: Write failing app-half tests in `test/gui-app.test.js`**

Add a new test after `"builtin query timeout, cancellation and errors map to operation states"`:

```js
test("cancelOperation cancels a running operation, is idempotent and ignores invalid ids", async () => {
  const host = start({
    platform: "windows",
    driverStatusResponse: { builtin: true, mysql: true, postgres: true, runtime: "bun", version: "1.4.4" },
  });
  try {
    let resolvePending = null;
    host.rpc.dbRunHandler = () =>
      new Promise((resolve) => {
        resolvePending = resolve;
      });
    host.latest.request("saveConnection", {
      name: "cancel-db",
      kind: "mysql",
      readOnly: false,
      dbHost: "db.local",
      dbPort: "3306",
      dbName: "app",
      dbUser: "app",
      dbPassword: "pw",
      sshTunnel: "",
    });
    await waitFor(() => host.latest.connections.length === 1);
    const conn = host.latest.connections[0];
    host.latest.request("connect", { id: conn.id });
    await waitFor(() => {
      const c = host.latest.connections.find((x) => x.id === conn.id);
      return c && c.status === "connected";
    });

    host.rpc.incoming.push(
      makeReq({
        id: "job-user-cancel",
        action: "db_query",
        connectionId: conn.id,
        payload: { sql: "SELECT slow", maxRows: 200, timeoutSec: 10 },
        needsConfirm: false,
        meta: { readOnly: true },
      })
    );
    await waitFor(() => typeof resolvePending === "function");
    const runCall = host.rpc.calls.find((c) => c.method === "dbRun" && c.input.sql === "SELECT slow");
    assert.ok(runCall);
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-user-cancel" && op.status === "running")
    );

    host.latest.request("cancelOperation", { id: "job-user-cancel" });
    host.latest.request("cancelOperation", { id: "job-user-cancel" });
    await waitFor(() => host.rpc.dbCancelCalls.length > 0);
    assert.equal(host.rpc.dbCancelCalls[0].input.requestId, runCall.input.requestId);
    assert.equal(host.rpc.dbCancelCalls.length, 1);

    resolvePending({ columns: [], rows: [], affectedRows: 0, error: "", cancelled: true, timedOut: false });
    await waitFor(() => host.rpc.finishCalls.some((f) => f.input.id === "job-user-cancel"));
    const finish = host.rpc.finishCalls.find((f) => f.input.id === "job-user-cancel");
    assert.equal(finish.input.result.cancelled, true);
    assert.equal(finish.input.result.error, "已手动终止");
    await waitFor(() =>
      host.latest.operations.some((op) => op.id === "job-user-cancel" && op.status === "cancelled")
    );
    const audit = host.storeValues.audit.find((e) => e.id === "job-user-cancel");
    assert.equal(audit.status, "cancelled");

    assert.doesNotThrow(() => host.latest.request("cancelOperation", {}));
    assert.doesNotThrow(() => host.latest.request("cancelOperation", { id: "missing-job" }));
    assert.doesNotThrow(() => host.latest.request("cancelOperation", { id: "job-user-cancel" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(host.rpc.dbCancelCalls.length, 1);
  } finally {
    cleanupHost(host);
  }
});
```

- [ ] **Step 3: Run the new test to verify it fails**

Run: `node --test --test-name-pattern "cancelOperation cancels a running operation" test/gui-app.test.js`
Expected: FAIL because `cancelOperation` is treated as an unknown contract request and `dbCancelCalls` stays empty.

- [ ] **Step 4: Implement `cancelOperation` in `gui/app.js`**

In `request(kind, payload)`, add a branch after `cancelAddConnection`:

```js
} else if (kind === "cancelOperation") {
  const jobId = typeof p.id === "string" ? p.id.trim() : "";
  if (jobId) cancelJob(jobId, t("errors.cancelledByUser"));
}
```

- [ ] **Step 5: Run the app test file and locale consistency test**

Run: `node --test test/gui-app.test.js test/gui-locales.test.js`
Expected: PASS (including the new cancel test and matching locale keys).

- [ ] **Step 6: Commit**

```bash
git add gui/app.js gui/locales test/gui-app.test.js
git commit -m "feat: handle manual operation cancel requests in the app half"
```

---

### Task 2: Operation stream cancel button, context menu and write confirmation

**Files:**
- Modify: `gui/init.js`
- Test: `test/gui-init.test.js`

**Interfaces:**
- Consumes: `send(kind, payload)`, `apiNow()`, `Dialog.ConfirmAsync(opts)`, `Menu.OpenAsync(spec)`, `kids(list)`, existing `buildOperationRow(view, op, state)`, `openOperationMenu(op, ev)`, locale keys added in Task 1.
- Produces:
  - `confirmCancelOperation(op) -> void` in `gui/init.js`: ignores non-running ops; re-checks latest snapshot before sending; read ops call `send("cancelOperation", { id: op.id })` directly; write ops call `Dialog.ConfirmAsync({ title: t("confirm.cancelOperationTitle"), body: t("confirm.cancelOperationBody"), confirmLabel: t("confirm.cancelOperationConfirm"), destructive: true })` then re-check and send.
  - `buildOperationRow`: running ops render `ui.iconButton` with key `op.id + "-cancel"`, icon `"stop"`, label/help `t("op.cancel")`, `size: "small"`, `variant: "ghost"`, `color: "status-danger"`, as a sibling of the clickable `op.id + "-toggle"` column inside a new `op.id + "-head-row"` row.
  - `openOperationMenu`: running ops include `{ id: "cancel-operation", title: t("op.cancel"), icon: "stop" }`; picking it calls `confirmCancelOperation(latest)`.

- [ ] **Step 1: Update the existing right-click menu test expectation and add the new failing UI test in `test/gui-init.test.js`**

In `"operation list right-click menu copies command and output"`, update the first menu items assertion to include the running-op cancel item first:

```js
[
  ["copy-command", "复制命令", true],
  ["copy-output", "复制输出", true],
  ["cancel-operation", "终止操作", true],
]
```

Wait: `job-menu-a` in that test is an `ok` operation, not running; the running one is `job-menu-c`, whose menu is inspected at the end. Keep the first assertion unchanged for `job-menu-a`, and in the final `job-menu-c` assertion assert the menu contains `["cancel-operation", "终止操作", true]` (plus the existing copy-output disabled check). Add the new test:

```js
test("operation stream cancels running operations with a button and menu, confirming writes", async () => {
  const baseOps = [
    makeOperation({ id: "job-cancel-read", status: "running", exitCode: null, readOnly: true, write: false }),
    makeOperation({ id: "job-cancel-write", status: "running", exitCode: null, readOnly: false, write: true }),
    makeOperation({ id: "job-cancel-done", status: "ok" }),
    makeOperation({ id: "job-cancel-wait", status: "waiting_confirm", exitCode: null }),
  ];
  const host = startWindow({ connections: [sshConnection], operations: baseOps });
  try {
    let tree = host.panel.render(view, panelProps);
    assert.ok(findByKey(tree, "job-cancel-read-cancel"));
    assert.ok(findByKey(tree, "job-cancel-write-cancel"));
    assert.equal(findByKey(tree, "job-cancel-done-cancel"), null);
    assert.equal(findByKey(tree, "job-cancel-wait-cancel"), null);

    // The cancel button is a sibling of the clickable header, not nested inside it.
    const readRow = findByKey(tree, "job-cancel-read-row");
    const readToggle = findByKey(tree, "job-cancel-read-toggle");
    const readCancel = findByKey(tree, "job-cancel-read-cancel");
    assert.ok(allNodes(readRow).includes(readCancel));
    assert.equal(allNodes(readToggle).includes(readCancel), false);

    // Read operation cancels directly without a confirmation dialog.
    readCancel.props.onPress({ kind: "press" });
    assert.equal(host.confirmCalls.length, 0);
    assert.deepEqual(
      host.requests.filter((r) => r.kind === "cancelOperation").map((r) => r.payload),
      [{ id: "job-cancel-read" }]
    );

    // Write operation asks first; declining sends nothing.
    host.confirmQueue.push(false);
    findByKey(tree, "job-cancel-write-cancel").props.onPress({ kind: "press" });
    await flush();
    assert.equal(host.confirmCalls.length, 1);
    assert.equal(host.confirmCalls[0].title, "终止操作？");
    assert.equal(host.confirmCalls[0].confirmLabel, "终止");
    assert.equal(host.confirmCalls[0].destructive, true);
    assert.match(host.confirmCalls[0].body, /不会回滚/);
    assert.equal(host.requests.filter((r) => r.kind === "cancelOperation").length, 1);

    // Confirming sends the request; a stale confirmation after finish sends nothing.
    host.confirmQueue.push(true);
    findByKey(tree, "job-cancel-write-cancel").props.onPress({ kind: "press" });
    await flush();
    assert.deepEqual(
      host.requests.filter((r) => r.kind === "cancelOperation").map((r) => r.payload),
      [{ id: "job-cancel-read" }, { id: "job-cancel-write" }]
    );
    host.confirmQueue.push(true);
    findByKey(tree, "job-cancel-write-cancel").props.onPress({ kind: "press" });
    host.setSnapshot(
      makeSnapshot(host, {
        connections: [sshConnection],
        operations: [makeOperation({ id: "job-cancel-write", status: "ok" })],
      })
    );
    await flush();
    assert.equal(host.requests.filter((r) => r.kind === "cancelOperation").length, 2);
    host.setSnapshot(makeSnapshot(host, { connections: [sshConnection], operations: baseOps }));

    // Context menu: running op has the item and picking it cancels; finished op has no item.
    host.menuQueue.push(null);
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "job-cancel-done-row").props.onContextMenu({ kind: "context-menu", x: 1, y: 2 });
    await flush();
    assert.equal(host.menuOpens[host.menuOpens.length - 1].items.some((i) => i.id === "cancel-operation"), false);

    host.menuQueue.push("cancel-operation");
    tree = host.panel.render(view, panelProps);
    findByKey(tree, "job-cancel-read-row").props.onContextMenu({ kind: "context-menu", x: 1, y: 2 });
    await flush();
    assert.ok(host.menuOpens[host.menuOpens.length - 1].items.some((i) => i.id === "cancel-operation"));
    assert.equal(host.requests.filter((r) => r.kind === "cancelOperation").length, 3);
  } finally {
    cleanupWindow(host);
  }
});
```

- [ ] **Step 2: Run the new test to verify it fails**

Run: `node --test --test-name-pattern "operation stream cancels running operations" test/gui-init.test.js`
Expected: FAIL because running operations have no cancel button/menu item.

- [ ] **Step 3: Implement `confirmCancelOperation(op)` and UI wiring in `gui/init.js`**

Add near the operation helpers:

```js
function latestOperation(op) {
  const snap = apiNow();
  const list = snap && Array.isArray(snap.operations) ? snap.operations : null;
  if (!list) return op;
  return list.find((item) => item && item.id === op.id) || null;
}

function confirmCancelOperation(op) {
  if (!op || op.status !== "running") return;
  const sendCancel = () => {
    const latest = latestOperation(op);
    if (!latest || latest.status !== "running") return;
    send("cancelOperation", { id: latest.id });
  };
  if (op.write !== true) {
    sendCancel();
    return;
  }
  task.spawn(async () => {
    let ok = false;
    try {
      ok = await Dialog.ConfirmAsync({
        title: t("confirm.cancelOperationTitle"),
        body: t("confirm.cancelOperationBody"),
        confirmLabel: t("confirm.cancelOperationConfirm"),
        destructive: true,
      });
    } catch (e) {
      ok = false;
    }
    if (ok) sendCancel();
  });
}
```

In `openOperationMenu`, build the items list dynamically and include the running-op cancel item first; after resolving `latest`, handle `picked === "cancel-operation"` before the copy branches (`confirmCancelOperation(latest); return;`).

In `buildOperationRow`, change the clickable column props from `w: "full"` to `grow: 1, minW: 0`, wrap it with the optional `op.id + "-cancel"` `ui.iconButton` in a `ui.row({ key: op.id + "-head-row", w: "full", gap: 4, align: "center", minW: 0 }, kids([...]))`, and use that row as the first element of `parts`.

- [ ] **Step 4: Run the init test file**

Run: `node --test test/gui-init.test.js`
Expected: PASS (all existing tests plus the new cancel test).

- [ ] **Step 5: Run full verification**

Run: `node --check gui/init.js && node --check gui/app.js && npm test`
Expected: syntax checks pass and all tests pass.

- [ ] **Step 6: Commit**

```bash
git add gui/init.js test/gui-init.test.js
git commit -m "feat: add manual cancel controls to the operation stream"
```

---

### Task 3: Documentation and final verification

**Files:**
- Modify: `HANDOFF.md`, `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.ja.md`, `README.ko.md`, `README.zh.md`, `README.zht.md`

- [ ] **Step 1: Update docs**

In `HANDOFF.md`, add to the progress summary that running operations in the operation stream can be manually cancelled (stop button + right-click menu; write operations ask for confirmation and do not roll back; app half routes `cancelOperation` into `cancelJob`). Update the README operation-stream feature bullet in all 8 languages to mention cancelling running operations from the operation stream (write operations require confirmation; cancelling does not roll back already executed work). Update the test count references in HANDOFF/READMEs to the actual final `npm test` result.

- [ ] **Step 2: Run final checks**

Run: `node --check gui/init.js; node --check gui/app.js; npm test`
Expected: both syntax checks exit 0 and the full test suite passes. Verify the documented test count matches the output.

- [ ] **Step 3: Commit docs**

```bash
git add HANDOFF.md README.md README.de.md README.es.md README.fr.md README.ja.md README.ko.md README.zh.md README.zht.md
git commit -m "docs: document manual cancellation in the operation stream"
```
