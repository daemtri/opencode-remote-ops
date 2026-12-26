# Settings Page Entry Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the cramped small settings dialog and route the panel and connection-manager settings buttons directly to the plugin's existing OpenCode settings page via official `Layout.OpenSettings("remote-ops")`.

**Architecture:** The window half already registers `ctx.AddSettingsPage({ id: "remote-ops", ... })` rendering `buildSettingsPage`. Both settings buttons call a new `openSettingsPage(fromManager)` helper that closes the connection manager when needed and calls `Layout.OpenSettings("remote-ops")`; the duplicate `SETTINGS_DIALOG_ID` dialog and its dialog-only builders/state are deleted. Tests migrate dialog-control assertions onto the settings page and assert no settings dialog exists.

**Tech Stack:** GUI window half CommonJS + Psychoscript UI (`@opencode/ui`), Node built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-26-settings-page-entry-design.md`

## Global Constraints

- No new dependencies; GUI stays CommonJS with no npm imports.
- Only official host APIs: `Layout.OpenSettings("remote-ops")` opens the registered settings page (`ctx.AddSettingsPage({ id: "remote-ops" })`); no old settings dialog fallback is kept.
- Settings behavior/content and app/server contracts stay unchanged; do not reorder or redesign `buildSettingsPage` sections, and do not add/remove locale keys.
- All settings controls currently in the dialog must remain reachable and covered through `host.settingsPage.render(view, {})`: approval approver/scope/model/extra prompt, remembered approvals revoke/clear, retention presets, audit summary/export/clear, empty-state disabled controls, connection list.
- Local git commits only; never push. Full test command is `node --test`.

## Review Focus

- `Layout.OpenSettings` missing or throwing must not throw out of the click handler, open an old settings dialog, or break the panel; the handler silently ignores it.
- Clicking settings from the connection manager must close the manager dialog first, then call `Layout.OpenSettings("remote-ops")`, leaving no dialog open.
- The old `remote-ops-settings` dialog must no longer be registered (`host.dialogs["remote-ops-settings"]` undefined) or referenced by panel/settings-page rendering.
- After the dialog removal, every settings control and disabled state listed in Global Constraints must still work from the official settings page with the same request payloads and confirmation prompts.
- Live interface-language switching must still re-render the settings page content in the new locale.

---

### Task 1: Replace settings dialog entry with official settings page

**Files:**
- Modify: `gui/init.js`, `test/gui-init.test.js`

**Interfaces:**
- Consumes: existing `ctx.AddSettingsPage({ id: "remote-ops", render })`, existing `buildSettingsPage(view, snap)`, existing `closeConnectionsDialog()`, existing `Layout` service.
- Produces:
  - `openSettingsPage(fromManager) -> void` in `gui/init.js`: when `fromManager === true`, calls `closeConnectionsDialog()`; then inside try/catch calls `Layout.OpenSettings("remote-ops")` only when `Layout && typeof Layout.OpenSettings === "function"`; failures ignored.
  - Panel footer `remote-ops-open-settings` button and connections-manager footer `remote-ops-open-settings` button call `openSettingsPage(false)` / `openSettingsPage(true)` respectively.
  - Removed from `gui/init.js`: `SETTINGS_DIALOG_ID`, `settingsOpenedFromManager`, `openSettingsDialog`, `closeSettingsDialog`, `buildSettingsDialog`, `buildApprovalSettingsSection`, `buildRetentionSettingsSection`, and the `ctx.AddDialog({ id: SETTINGS_DIALOG_ID, ... })` registration.

- [ ] **Step 1: Update test host Layout mock and write failing tests in `test/gui-init.test.js`**
  - Add `host.settingsOpens = []`, `host.layout = null`, `host.settingsOpenThrows = false` to `createInitHost`; add `OpenSettings(pageId) { if (host.settingsOpenThrows) throw new Error("no settings"); host.settingsOpens.push(pageId); }` to the `Layout` service mock and assign `host.layout = services.Layout`.
  - Update `"panel keeps the operation stream..."`: replace `assert.equal(host.dialogs["remote-ops-settings"].id, "remote-ops-settings")` with `assert.equal(host.dialogs["remote-ops-settings"], undefined)`.
  - Add `"settings buttons open the official settings page"`:
    - Start window with a connection; render panel; press `remote-ops-open-settings`; assert `host.settingsOpens` is `["remote-ops"]`, `host.openDialogId` is `""`, and no dialog with id `remote-ops-settings` opened.
    - Open connections manager, render dialog, press its `remote-ops-open-settings`; assert `host.openDialogId` is `""` (manager closed) and `host.settingsOpens` is `["remote-ops", "remote-ops"]`.
    - Set `host.settingsOpenThrows = true`; press panel settings button again; assert no throw and `host.settingsOpens` unchanged.
    - Temporarily set `host.layout.OpenSettings = undefined`; set `host.settingsOpenThrows = false`; press panel settings button; assert no throw and no settings dialog opened; restore `host.layout.OpenSettings`.
  - Migrate dialog-dependent tests to the official settings page:
    - `"system settings page lays out plugin settings above the connection list"`: ensure it asserts the audit controls previously covered via the dialog: summary switch sends `{ saveOutputSummary: true }`, export press sends `exportAudit`, clear press with `host.confirmQueue.push(true)` confirms plus sends `clearAudit`, and an empty snapshot (auditCount 0) renders `remote-ops-export-audit` / `remote-ops-clear-audit` disabled.
    - `"settings page and dialog list remembered approvals..."`: render only `host.settingsPage.render(view, {})` (remove dialog render/divider expectations and the dialog surface from loops); pressing panel settings button records `settingsOpens`.
    - `"panel empty states guide first-run users and the settings dialog keeps audit controls"`: replace the settings dialog portion with settings page rendering (`host.settingsPage.render(view, {})`), asserting summary toggle, permission-details switch, retention selects, export and clear behavior; pressing `remote-ops-open-settings` records `settingsOpens`.
    - `"settings dialog configures global approver, scope and model"` (rename to `"settings page configures global approver, scope and model"`): render `host.settingsPage.render(view, {})` instead of `host.dialogs["remote-ops-settings"]`; keep all approver/scope/model/extra-prompt assertions (note settings page keys are `settings-page-*` where different; use existing `buildSettingsPageApprovalSection` keys `remote-ops-approval-approver`, etc.).
    - `"window UI follows the OpenCode interface language and updates live"`: replace `host.dialogs["remote-ops-settings"].title` assertion with `host.settingsPage.title === "Remote Ops"`; after switching to `ja`, render `host.settingsPage.render(view, {})` and assert a Japanese settings-page string (e.g. `findByText(..., "リモート操作")`).
- [ ] **Step 2: Run `node --test test/gui-init.test.js`** — expected FAIL (settings dialog still opens / `host.settingsOpens` empty / migrated assertions mismatch).
- [ ] **Step 3: Implement in `gui/init.js`**
  - Add `openSettingsPage(fromManager)` as specified; replace both `openSettingsDialog(true)` and `openSettingsDialog(false)` call sites.
  - Delete `SETTINGS_DIALOG_ID`, `settingsOpenedFromManager`, `openSettingsDialog`, `closeSettingsDialog`, `buildSettingsDialog`, `buildApprovalSettingsSection`, `buildRetentionSettingsSection`, and the settings `ctx.AddDialog` registration. Keep `syncApprovalPromptEditor` and `saveApprovalExtraPromptFromEditor` (still used by the settings page and editor blur handler).
  - Keep `buildSettingsPage` and all its sub-builders/content unchanged.
- [ ] **Step 4: Run `node --test test/gui-init.test.js`** — expected PASS. Then run full `node --test` — all pass (update expected count accordingly).
- [ ] **Step 5: Commit** `git add gui/init.js test/gui-init.test.js` then `git commit -m "feat: open plugin settings in the official settings page"`.

---

### Task 2: Docs and full verification

**Files:**
- Modify: `HANDOFF.md`, `README.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `README.ja.md`, `README.ko.md`, `README.zh.md`, `README.zht.md`

- [ ] Update HANDOFF top summary and relevant mentions (settings dialog wording -> official settings page reached from panel/connection manager settings button via `Layout.OpenSettings("remote-ops")`; remove mention of separate settings dialog); update line 4 summary, settings bullet lines, and file-inventory row for `gui/init.js`.
- [ ] Update all 8 READMEs in matching language wherever the settings dialog/弹窗 is described (replace with settings page wording; mention the panel/connection-manager settings button opens the Remote Ops settings page directly). Update test count/files in HANDOFF and READMEs to the actual final `node --test` result.
- [ ] Run `node --check gui/init.js` and full `node --test`; verify all pass and docs test counts match actual output.
- [ ] **Commit** `git add HANDOFF.md README*.md` then `git commit -m "docs: document settings page entry"`.
