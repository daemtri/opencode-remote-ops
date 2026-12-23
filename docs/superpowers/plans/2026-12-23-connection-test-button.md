# Connection Test Button Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a Test connection button to the new/edit connection dialog that probes the current form values without saving.

**Architecture:** The window half sends a `testConnection` request with a unique `testId` and form payload to the app half. The app half resolves stored secrets when editing, runs the relevant built-in driver probe (using a temporary SSH tunnel for tunneled databases/Redis when needed), cancels on request, and publishes `connectionTest` state in the contract snapshot. The window renders status/error inline and disables the button while testing.

**Tech Stack:** JavaScript GUI halves (Psychoscript window, CommonJS app), local RPC, OS keychain via existing secret helpers, Node test runner.

**Spec:** `docs/superpowers/specs/2026-12-23-connection-test-button-design.md`

## Global Constraints

- Do not persist or mutate connection metadata/runtime state during a test.
- Redact credentials from test errors.
- Keep all 8 locale catalogs in sync.
- Do not call external CLIs.

## Review Focus

- Editing a saved connection with blank secret fields must use keychain values.
- An in-flight test cancelled by closing/back navigation must cancel the RPC probe and stop any temporary tunnel.
- Tunneled database/Redis tests must always stop the temporary tunnel after success or failure.
- Stale test results must hide after editing form fields or changing connection type/options.
- Error messages must not contain raw typed or stored secrets.

---

### Task 1: App-half connection test flow

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- Produces snapshot field `connectionTest: { id, status: "testing"|"ok"|"error", message } | null`.
- Handles requests `testConnection { testId, payload }` and `clearConnectionTest { testId? }`.

- [x] Test SSH new/edit payload probing, saved-secret fallback, redaction, invalid input.
- [x] Test S3, tunneled MySQL/Redis, temporary tunnel cleanup, and cancellation.
- [x] Implement `handleTestConnection`, `handleClearConnectionTest`, probe helpers, snapshot state, cleanup.

### Task 2: Dialog button and status UI

**Files:**
- Modify: `gui/init.js`
- Modify: `gui/locales/*.json`
- Test: `test/gui-init.test.js`

**Interfaces:**
- Consumes `connectionTest` snapshot state.
- Sends `testConnection` / `clearConnectionTest`.

- [x] Test action row button, validation block, testing/success/error states, edit payload, stale-result clearing.
- [x] Add translations: `common.testConnection`, `form.testing`, `form.testSuccess`, `errors.testSubmitFailed`.
- [x] Implement button, result line, local validation, clear on back/close/dismiss/field changes.

### Task 3: Verification

- [x] Run `node --test` (255/255) and `node --check gui/app.js gui/init.js`.
- [x] Sync local plugin and reload.
