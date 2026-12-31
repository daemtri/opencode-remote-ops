# Readable Permission Prompts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep Remote Ops host permission prompts short by default while retaining full sanitized operation details in OpenCode's collapsed Details section.

**Architecture:** `gui/app.js` will put the existing sanitized operation text in `metadata.input`. `src/server.js` will keep the host prompt message limited to target and confirmation reason instead of appending the operation text.

**Tech Stack:** JavaScript ES modules, OpenCode V2 plugin API, Node.js built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-31-readable-permission-prompts-design.md`

## Global Constraints

- Preserve permission `action`, `resources`, `save`, `source`, and approval behavior.
- Use `job.op.command` as the operation detail; it is already secret-redacted and capped at 65,536 characters.
- Keep details inside `metadata.input`; do not rely on undocumented top-level metadata aliases.
- Keep the host-provided Details section and do not add a custom confirmation UI.

## Review Focus

- A command longer than the old 4,000-character message limit but within 65,536 characters must remain complete in `metadata.input`; pin this in the GUI app test.
- Secret-bearing command text must remain redacted in `metadata.input`; pin this in the GUI app test.
- Summary-backed operations must still provide useful Details content; cover a non-shell action through the shared request builder.
- The permission message must not contain the full command or SQL; pin target/reason-only output in the server hook test.
- Allow, deny, saved-scope, and fallback behavior must not change; retain and run existing host-permission tests.

---

### Task 1: Keep the host permission message concise

**Files:**
- Modify: `src/server.js`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: `PermissionEvaluation.metadata` fields `connectionName`, `tool`, and `reason`.
- Produces: `event.message` containing the target and reason, without `metadata.command` or `metadata.summary`.

- [ ] **Step 1: Write the failing hook assertions**

Update the existing `permissionAssert delegates to host permission dialog and supports async operations` test:
- For metadata `{ connectionName: "prod-web", tool: "ssh_exec", reason: "高风险操作", command: "rm -rf /tmp/x" }`, expect `event.message` to equal `prod-web · ssh_exec\n高风险操作`.
- For metadata `{ reason: "确认一下", summary: "sql: DROP TABLE t" }`, expect only `确认一下`.
- Keep the no-reason/no-target case without a message.

- [ ] **Step 2: Run the server test and verify it fails**

Run: `node --test test/server.test.js`

Expected: the message assertions fail because the current hook appends the command or summary.

- [ ] **Step 3: Implement target-and-reason-only formatting**

In the `permission.hook("evaluate")` handler in `src/server.js`, stop appending `command` and `summary` to `event.message`. Preserve target, reason, and all permission-effect logic.

- [ ] **Step 4: Run the server test and verify it passes**

Run: `node --test test/server.test.js`

Expected: all server tests pass.

- [ ] **Step 5: Commit the isolated task**

```bash
git add src/server.js test/server.test.js
git commit -m "keep permission prompt messages concise"
```

### Task 2: Put complete sanitized operation details in the collapsible input

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Consumes: `job.op.command` (the sanitized, bounded operation text), falling back to `job.summary` if empty.
- Produces: `metadata.input = { operation: <full operation text> }` from `buildHostPermissionRequest`.
- Preserves: existing top-level metadata fields and permission protocol fields.

- [ ] **Step 1: Write failing GUI request assertions**

Update `host permission requests use the scope key as target and keep the command for the message`:
- Expect `metadata.input.operation` to equal the SSH command.
- Add a command longer than 4,000 characters and assert its full value appears in `metadata.input.operation`, while `metadata.command` keeps its existing compatibility limit.
- Assert that a command containing `password=hunter2` is represented only with `[REDACTED]` in `metadata.input.operation`.
- Cover one summary-backed non-shell operation and assert its operation summary is placed in `metadata.input.operation`.
- Keep assertions for action, resources, save, source, connection name, and approval behavior unchanged.

- [ ] **Step 2: Run the focused GUI app test and verify it fails**

Run: `node --test test/gui-app.test.js`

Expected: the new `metadata.input.operation` assertions fail because `input` is currently absent.

- [ ] **Step 3: Build the input detail from the sanitized operation**

In `buildHostPermissionRequest` in `gui/app.js`, use the existing bounded `job.op.command` (falling back to `job.summary`) as `metadata.input.operation`. Keep `metadata.command`, `metadata.summary`, and the other current metadata for compatibility; the server hook no longer puts the full operation into the message.

- [ ] **Step 4: Run focused and full verification**

Run: `node --test test/gui-app.test.js`

Expected: all GUI app tests pass.

Run: `npm test`

Expected: the complete test suite passes.

- [ ] **Step 5: Commit the isolated task**

```bash
git add gui/app.js test/gui-app.test.js
git commit -m "show full permission details in collapsible input"
```
