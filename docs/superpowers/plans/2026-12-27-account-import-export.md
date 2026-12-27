# Account Import/Export Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add passphrase-encrypted account (connection) export/import to the Remote Ops settings page, including keychain credentials, partial export with SSH-tunnel dependency locking, safe import preview, and skip/overwrite conflict handling.

**Architecture:** Server `node:crypto` helper (`src/lib/vault-crypto.js`) seals/opens scrypt + AES-256-GCM JSON envelopes via new `remoteops` RPC methods `vaultSeal`/`vaultOpen` (only called after the GUI confirms a same-machine server). GUI pure logic (`gui/lib/vault.js`) builds export payloads, resolves partial-export tunnel dependencies, validates/previews import payloads, and plans add/overwrite/skip actions. The app half owns plaintext/keychain work and contract requests; the window half adds settings rows, an export selection dialog, passphrase prompts, and an import preview dialog. Snapshots expose only `vaultBusy` and a credential-free `vaultImport` preview.

**Tech Stack:** OpenCode plugin server half (ESM, Node `node:crypto`, local RPC), GUI app/window halves (CommonJS + Psychoscript UI), Node built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-27-account-import-export-design.md`

## Global Constraints

- Server runtime deps stay `ssh2` + `@opencode/plugin`; GUI halves stay CommonJS with no npm imports; no new dependencies; `gui/plugin.toml` capabilities stay `["secrets", "server-rpc", "workspace-write"]`.
- Never write credentials or passphrases to Stores, snapshots, operation stream, audit, logs, toasts, notices, or errors; redact error details; clear plaintext import candidates on finish/cancel/failure/dispose.
- Plaintext credentials exist only in the OS keychain, app-half memory, and transient local-RPC arguments to `vaultSeal`/`vaultOpen`; both RPCs are called only when `Servers.Endpoint().sameMachine === true` (fail closed).
- Envelope format exact values: format `remote-ops.accounts.encrypted`, version `1`, kdf `{algorithm:"scrypt", N:32768, r:8, p:1}` with 16-byte Base64 salt (`maxmem` 64 MiB), cipher `{algorithm:"aes-256-gcm"}` with 12-byte IV, 16-byte tag, non-empty Base64 data; AAD = canonical header JSON as specified.
- Plaintext payload exact values: format `remote-ops.accounts`, version `1`, `exportedAt` ISO, `connections` array ≤ 500; per-secret ≤ 65536 chars; payload UTF-8 ≤ 4 MiB; file bytes ≤ 8 MiB; passphrase length 8..1024 chars, never trimmed; `vaultOpen` errors codes `BAD_INPUT`, `BAD_FORMAT`, `BAD_PASSPHRASE`, `FILE_TOO_LARGE`, `READ_FAILED`, `TOO_LARGE`, `INTERNAL`.
- Import validation always requires credentials present in the file (`validateConnectionInput(formPayload, null)`), never falls back to local keychain values. Overwrite keeps existing ID/position, disconnects the runtime, fully replaces credentials (clears absent optional/old-auth secrets with rollback), and clears remembered approvals only after success. Import never tests/connects added connections.
- All user-facing copy lives in all 8 `gui/locales/*.json` catalogs (`en`, `zh`, `zht`, `ja`, `ko`, `de`, `es`, `fr`) with matching keys and `{{placeholders}}`.
- Local git commits only; never push. Full test command is `node --test` (`npm test`).

## Review Focus

- Partial export with SSH tunnel dependencies: selecting a tunneled DB/Redis connection auto-selects and locks its SSH connection; `sshTunnel` missing/non-SSH blocks export; "none" clears dependencies; app re-resolves against current connections so deleted/blocked ids are ignored and auto-deps restored.
- Overwrite full replacement and rollback: absent optional credentials (SSH passphrase, S3 Session Token, Redis password) and old-auth chunks are removed; keychain write failure restores old metadata and secrets; remembered approvals are cleared only for a successful overwrite; other connections' approvals remain.
- Wrong passphrase/tampered envelope/unsupported envelope or payload formats and oversized files/payloads produce generic localized errors before/without leaking passphrase, secrets, paths, or ciphertext; malformed envelopes and KDF bounds are rejected before derivation.
- Stale/concurrent vault requests: `vaultBusy` rejects overlapping export/decrypt/apply; new decrypt replaces a pending preview; apply/cancel with wrong `id`/`windowId` are ignored; cancel during apply is ignored; snapshot never contains plaintext credentials or file paths.
- Apply-time tunnel target failures and file-internal invalid entries: when the target SSH entry fails to persist, dependent DB/Redis entries are not written; duplicate file IDs/names, invalid IDs, too-long secrets, missing file credentials, and unresolvable tunnels are marked invalid and counted failed.

---

### Task 1: Server vault crypto module

**Files:**
- Create: `src/lib/vault-crypto.js`
- Test: `test/vault-crypto.test.js`

**Interfaces:**
- Constants: `VAULT_ENVELOPE_FORMAT = "remote-ops.accounts.encrypted"`, `VAULT_ENVELOPE_VERSION = 1`, `MAX_VAULT_SECRET_CHARS = 65536`, `MAX_VAULT_PAYLOAD_BYTES = 4194304`, `MAX_VAULT_FILE_BYTES = 8388608`, `MIN_VAULT_PASSPHRASE_CHARS = 8`, `MAX_VAULT_PASSPHRASE_CHARS = 1024`.
- `export class VaultError extends Error` with string `.code` in `BAD_INPUT | BAD_FORMAT | BAD_PASSPHRASE | TOO_LARGE`; `.message` never contains input secrets/passphrase.
- `export function isValidVaultPassphrase(value): boolean` — `typeof value === "string"` and `8 <= value.length <= 1024`, no trimming.
- `export async function sealVaultPayload(payloadJson, passphrase): Promise<string>` — rejects with `VaultError("BAD_INPUT")` for non-string payload or invalid passphrase; `VaultError("TOO_LARGE")` when UTF-8 payload bytes > `MAX_VAULT_PAYLOAD_BYTES`; returns pretty (`JSON.stringify(envelope, null, 2) + "\n"`) envelope JSON exactly:
  `{ format, version, kdf: { algorithm: "scrypt", N: 32768, r: 8, p: 1, salt: base64(16 random bytes) }, cipher: { algorithm: "aes-256-gcm", iv: base64(12 random bytes), tag: base64(16-byte auth tag), data: base64(ciphertext) } }`.
- AAD (UTF-8 bytes of this exact `JSON.stringify` field order, identical in seal/open): `JSON.stringify({ format, version, kdf: { algorithm, N, r, p, salt }, cipher: { algorithm, iv } })`.
- Key derivation: async `crypto.scrypt(passphraseUtf8, salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 })` (promisified/`util.promisify` or wrapper); cache no keys.
- `export async function openVaultText(envelopeText, passphrase): Promise<string>` — rejects `BAD_INPUT` for non-string envelope/passphrase or invalid passphrase; parse/validate strict shape (`format`, `version`, kdf exact algorithm/N/r/p, cipher exact algorithm, strict Base64 regex `^[A-Za-z0-9+/]*={0,2}$` with length divisible by 4, decoded salt/iv/tag exact 16/12/16 bytes, non-empty data; ignore extra unknown fields) else `BAD_FORMAT`; reconstruct the same AAD; GCM auth/decrypt failure → `BAD_PASSPHRASE`; decrypted bytes > `MAX_VAULT_PAYLOAD_BYTES` → `TOO_LARGE`; return UTF-8 string.

- [ ] **Step 1: Write failing tests in `test/vault-crypto.test.js`**
  - `isValidVaultPassphrase("12345678") === true`, 1024 chars true, 7 chars false, 1025 chars false, non-strings false, 8 spaces true (no trim); exported limit constants equal the exact values above.
  - Round trip: seal `payload = JSON.stringify({ format: "remote-ops.accounts", version: 1, connections: [{ name: "生产", secrets: { sshKey: "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----\n" } }] })` with passphrase `"pässwörd-密码"`; parse envelope: exact format/version/kdf values, salt 16 bytes, iv 12 bytes, tag 16 bytes, non-empty data; text ends with `\n`; `await openVaultText(envelope, passphrase) === payload`.
  - Randomness: two seals of identical payload/passphrase have different `kdf.salt`, `cipher.iv`, `cipher.data`.
  - Wrong passphrase rejects `VaultError` with `code === "BAD_PASSPHRASE"`; message/JSON does not include the passphrase or a plaintext secret.
  - Tamper: mutate `cipher.data`, `cipher.tag`, `kdf.salt`, `cipher.iv` (valid Base64/length) → `BAD_PASSPHRASE`; mutate `format`, `version: 2`, `kdf.N: 16384`, `kdf.r: 9`, `kdf.p: 2`, `kdf.algorithm`, `cipher.algorithm`, non-Base64, wrong salt/iv/tag lengths, empty data, non-JSON text → `BAD_FORMAT`.
  - Limits: seal non-string payload or invalid passphrase → `BAD_INPUT`; seal `"a".repeat(MAX_VAULT_PAYLOAD_BYTES + 1)` and `"你".repeat(Math.ceil(MAX_VAULT_PAYLOAD_BYTES / 3) + 1)` → `TOO_LARGE`; open non-string/invalid passphrase → `BAD_INPUT`; oversized decrypted plaintext → `TOO_LARGE` using a local test helper that builds a valid envelope with `node:crypto` around `Buffer.alloc(MAX_VAULT_PAYLOAD_BYTES + 1, 0x61)` using the same AAD/header rules.
- [ ] **Step 2: Run `node --test test/vault-crypto.test.js`** — expected FAIL (module missing).
- [ ] **Step 3: Implement `src/lib/vault-crypto.js`** with the interfaces above; use `node:crypto` `randomBytes`, `scrypt`, `createCipheriv`/`createDecipheriv`; no logging, no storage.
- [ ] **Step 4: Run `node --test test/vault-crypto.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add src/lib/vault-crypto.js test/vault-crypto.test.js` then `git commit -m "feat: add vault encryption module for account export"`.

---

### Task 2: Server RPC methods `vaultSeal` / `vaultOpen`

**Files:**
- Modify: `src/server.js`
- Test: `test/server.test.js`

**Interfaces:**
- Import `stat, readFile` from `node:fs/promises`; import `VaultError`, `isValidVaultPassphrase`, `sealVaultPayload`, `openVaultText`, `MAX_VAULT_FILE_BYTES` from `./lib/vault-crypto.js`.
- `rpcDefinition.methods.vaultSeal`: input `{ type:"object", properties:{ payload:{type:"string"}, passphrase:{type:"string"} }, required:["payload","passphrase"], additionalProperties:false }`; output properties `ok` (boolean), `envelope`, `code`, `error` (strings), `required:["ok"]`, `additionalProperties:false`.
- `rpcDefinition.methods.vaultOpen`: input `{ path:{type:"string"}, passphrase:{type:"string"} }`, same required/additionalProperties; output properties `ok`, `payload`, `code`, `error`, `required:["ok"]`, `additionalProperties:false`.
- `rpcHandlers.vaultSeal(input)`: validate both fields are strings and passphrase valid (`BAD_INPUT`, static message) else `await sealVaultPayload(payload, passphrase)` → `{ ok:true, envelope }`; map `VaultError.code` to `{ ok:false, code, error }` with static per-code message; unknown error → `{ ok:false, code:"INTERNAL", error:"vault internal error" }`. Never include input values in `error` or logs.
- `rpcHandlers.vaultOpen(input)`: validate `path` is string, non-empty, ≤ 4096 chars, no `/[\x00-\x1f\x7f]/`, passphrase string and `isValidVaultPassphrase`, else `BAD_INPUT`; `stat(path)` must be a regular file (`READ_FAILED`) with `size <= MAX_VAULT_FILE_BYTES` (`FILE_TOO_LARGE`); `readFile(path)` as Buffer in try/catch → `READ_FAILED`; re-check `buffer.length <= MAX_VAULT_FILE_BYTES` (`FILE_TOO_LARGE`); `openVaultText(buffer.toString("utf8"), passphrase)` → `{ ok:true, payload }`; catch `stat`/`readFile` errors → `READ_FAILED`, let `VaultError` codes pass through, unknown → `INTERNAL`. Static error strings only.
- Do not add either method to `operationStart` allowed methods.

- [ ] **Step 1: Write failing tests in `test/server.test.js`**
  - Update the sorted method-keys assertion at `"setup registers fourteen tools and the remoteops RPC"` to include `"vaultOpen"` and `"vaultSeal"` after `"sshTunnelStop"`.
  - Assert schemas: `vaultSeal.input.required` is `["payload","passphrase"]`, `vaultOpen.input.required` is `["path","passphrase"]`, both `additionalProperties:false`, output `required` `["ok"]`, output `additionalProperties:false`.
  - `"vaultSeal seals a payload and validates input without echoing secrets"`: `createRemoteOps`; `rpc.handlers.vaultSeal({ payload:'{"a":1}', passphrase:"secret-pass-1" })` → `ok:true`, envelope parses with format `remote-ops.accounts.encrypted`, `openVaultText(envelope,"secret-pass-1") === '{"a":1}'`; invalid passphrase `"short"`, missing fields, oversized payload → `ok:false` with `BAD_INPUT`/`TOO_LARGE`; `JSON.stringify(result)` contains neither payload text nor passphrase.
  - `"vaultOpen reads and decrypts a file and maps file errors"` (use `mkdtemp(join(tmpdir(), "remote-ops-vault-"))` + `writeFile`, clean with `rm(dir, { recursive: true, force: true })`): sealed valid file + correct passphrase → `{ ok:true, payload }`; wrong passphrase → `BAD_PASSPHRASE`; garbage file → `BAD_FORMAT`; missing path and directory path → `READ_FAILED`; file of `Buffer.alloc(MAX_VAULT_FILE_BYTES + 1, 0x20)` → `FILE_TOO_LARGE`; invalid paths (`""`, control char, 4097 chars) → `BAD_INPUT`; error results never contain passphrase or payload.
- [ ] **Step 2: Run `node --test test/server.test.js`** — expected FAIL.
- [ ] **Step 3: Implement RPC schema + handlers in `src/server.js`** per Interfaces; keep error strings static.
- [ ] **Step 4: Run `node --test test/server.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add src/server.js test/server.test.js` then `git commit -m "feat: add vault seal and open RPC methods"`.

---

### Task 3: GUI pure vault logic (`gui/lib/vault.js`)

**Files:**
- Create: `gui/lib/vault.js`
- Test: `test/gui-vault.test.js`

**Interfaces:**
- Requires `./commands.js` and `./secrets.js` (`utf8ByteLength`); exports:
  - Constants `ACCOUNTS_FORMAT = "remote-ops.accounts"`, `ACCOUNTS_VERSION = 1`, `MAX_VAULT_CONNECTIONS = 500`, `MAX_VAULT_SECRET_CHARS = 65536`, `MAX_VAULT_PAYLOAD_BYTES = 4194304`, `MIN_VAULT_PASSPHRASE_CHARS = 8`, `MAX_VAULT_PASSPHRASE_CHARS = 1024`.
  - `vaultExportFileName(nowMs = Date.now()) -> string` — UTC `remote-ops-accounts-YYYYMMDD-HHMMSS.json` (same pad2/date rules as `auditExportFileName`).
  - `isValidVaultPassphrase(passphrase) -> boolean` — string length 8..1024, no trim.
  - `resolveExportSelection(connections, selectedIds) -> { selectedIds: string[], lockedIds: string[], blockedIds: string[] }` — dedupe input ids; drop unknown ids; a mysql/postgres/redis connection with non-empty `sshTunnel` whose target is not an existing `kind === "ssh"` connection is added to `blockedIds` and excluded from selection (ssh/s3 never blocked); for selected mysql/postgres/redis with a valid ssh tunnel target, auto-add that ssh id and include it in `lockedIds`; return ids in original `connections` order.
  - `buildExportPayload(connections, secretsById, nowMs = Date.now()) -> { ok:true, payload, payloadJson } | { ok:false, code:"TOO_MANY", limit } | { ok:false, code:"SECRET_TOO_LONG", limit, names } | { ok:false, code:"TOO_LARGE" }` — `secretsById` is a plain object keyed by connection id with `{ sshKey, sshPassphrase, sshPassword, dbPassword, s3SecretAccessKey, s3SessionToken }`; entry = `commands.sanitizeConnection(conn)` without `sshKeyChunks`, plus `secrets` containing only relevant non-empty strings: SSH key auth → `sshKey` required + optional `sshPassphrase`; SSH password auth → `sshPassword`; mysql/postgres → `dbPassword`; redis → `dbPassword` optional (omit empty); s3 → `s3SecretAccessKey` + optional `s3SessionToken`. Checks: `connections.length > 500` → `TOO_MANY`; any included secret `.length > 65536` → `SECRET_TOO_LONG` with offending connection display names (`name || id`) in order; UTF-8 bytes of `payloadJson = JSON.stringify(payload)` > 4 MiB → `TOO_LARGE`; payload is `{ format: ACCOUNTS_FORMAT, version: 1, exportedAt: new Date(nowMs).toISOString(), connections: entries }`.
  - `buildImportPreview(payload, existingConnections, t) -> { ok:false } | { ok:true, entries, counts, candidates }`:
    - Shape: plain object, `format === ACCOUNTS_FORMAT`, `version === 1`, `Array.isArray(connections)`, length ≤ 500; else `{ ok:false }`.
    - Per entry (index in file order): non-object → invalid `t("vault.invalidEntry")`, name `""`, kind `""`, target `""`, hasSecrets false; otherwise build `formPayload`: `const meta = commands.sanitizeConnection(raw); delete meta.sshKeyChunks;` spread `{ sshKey:"", sshPassphrase:"", sshPassword:"", dbPassword:"", s3SecretAccessKey:"", s3SessionToken:"" }`; from `raw.secrets` object (non-array object else `{}`) take string values only: SSH key auth (`meta.auth === "key"`) sets `sshKey`/`sshPassphrase`; SSH password auth sets `sshPassword`; s3 sets `s3SecretAccessKey`/`s3SessionToken`; mysql/postgres/redis set `dbPassword`; normalize `formPayload.sshTunnel = String(formPayload.sshTunnel || "").trim()` for DB kinds. `tunnelExportId = formPayload.sshTunnel`.
    - `name = String(raw.name ?? "").trim()`; `kind = formPayload.kind`; `exportedId`: `raw.id` string trimmed, non-empty, ≤128 chars, no control chars else invalid `t("vault.invalidId")`.
    - Duplicates (tracked across all entries in file order, even earlier invalid ones): repeated valid `exportedId` → `t("vault.duplicateId")`; repeated kind + normalized name (use `commands.findDuplicateConnectionName(fileSeen, { kind, name })` then push `{ kind, name }` when kind valid and name non-empty) → `t("vault.duplicateName")`.
    - Secret length: if any relevant secret string length > 65536 → `t("vault.secretTooLong", { max: 65536 })`. `hasSecrets` = any of the six form secret fields non-empty.
    - Validation: `commands.validateConnectionInput(formPayload, null)` (existing fixed null, requires file credentials); append its errors.
    - Tunnel resolution (second pass over entries without other reasons): for mysql/postgres/redis with non-empty `tunnelExportId` must match the `exportedId` of a valid SSH entry in this file OR an `id` of an existing `kind === "ssh"` connection; else append `t("errors.tunnelMissing")`.
    - `invalidReason = reasons.join(t("common.listSeparator"))`; valid when empty.
    - For valid entries conflict = `commands.findDuplicateConnectionName(existingConnections, { kind, name: formPayload.name })`; set `conflict: true`, `existingName: duplicate.name || duplicate.id`; invalid entries have `conflict: false` and no `existingName`.
    - Safe preview `entries[index] = { index, name, kind, target: kind valid ? commands.connectionTarget(formPayload) : "", hasSecrets, conflict, ...(existingName ? { existingName } : {}), ...(invalidReason ? { invalidReason } : {}) }` — must not contain secret fields or `existingId`.
    - `counts = { total, addable, conflict, invalid }` where addable = valid && !conflict, conflict = valid && conflict, invalid = invalidReason non-empty; `candidates[index] = { index, exportedId, name, kind, valid, invalidReason, formPayload: valid ? formPayload : null, tunnelExportId }`.
  - `planImportApply(preview, existingConnections, policy, makeId) -> { ok:false } | { ok:true, actions, failures }`:
    - `failures` = invalid preview entries mapped `{ index, name, kind, reason: candidate.invalidReason }`.
    - Re-evaluate conflicts against `existingConnections` using `findDuplicateConnectionName`: existing + `policy === "overwrite"` → `overwrite` action with `targetId = existing.id`, `existingId = existing.id`; existing + other policy → `skip` action with same targetId/existingId; no existing → `add` with `const id = String(makeId(usedSet) || "")`, throw `Error("import id allocation failed")` if empty or already in `usedSet`, add to `usedSet`; `usedSet` starts with all existing connection ids. Build `mapping: exportedId -> { targetId, exportedId, kind }` for every valid candidate (including skip).
    - For valid DB/redis candidates with non-empty `tunnelExportId`: if in `mapping`, payload `sshTunnel = mapped.targetId` and `tunnelTargetExportId = mapped.exportedId`; else if an existing `kind === "ssh"` connection has that id, payload `sshTunnel = tunnelExportId`, `tunnelTargetExportId = ""`; else action becomes `fail` with `reasonCode: "tunnelMissing"`. Non-tunnel payload `sshTunnel` = `formPayload.sshTunnel` (empty).
    - Actions order: all `kind === "ssh"` actions first, then the rest, each group stable file order. Action shapes: `{ index, action:"skip", exportedId, name, kind, targetId, existingId, tunnelTargetExportId:"" }`; `{ index, action:"add"|"overwrite", exportedId, name, kind, targetId, existingId, payload: { ...formPayload, ...(tunnel ? { sshTunnel: target } : {}) }, tunnelTargetExportId }`; `{ index, action:"fail", exportedId, name, kind, reasonCode }`. Never include `makeId` output in failures.

- [ ] **Step 1: Write failing tests in `test/gui-vault.test.js`** (CJS lib loaded via `createRequire`; set `messages.setTranslator` to a helper formatting `catalogs.en[key]` so validation/error text is predictable; `t` passed to preview uses the same helper).
  - File name: `vaultExportFileName(Date.UTC(2026, 11, 27, 8, 5, 9)) === "remote-ops-accounts-20261227-080509.json"`.
  - `resolveExportSelection`: connections `[ssh c1, mysql c2 tunnel c1, redis c3 tunnel "" , s3 c4, mysql c5 tunnel "missing"]`; all ids → `selectedIds [c1,c2,c3,c4]`, `lockedIds [c1]`, `blockedIds [c5]`; `[c2]` → selected `[c1,c2]`, locked `[c1]`; `[c1]` → locked `[]`; `[c5,"x",c2,c2]` → selected `[c1,c2]`, blocked `[c5]`; all blocked selection yields empty selectedIds.
  - `buildExportPayload`: all 5 kinds/secrets map → format/version/exportedAt ISO, no `sshKeyChunks`, secrets filtered per kind/auth (Redis empty password omitted and `secrets` has no `dbPassword`; S3 session included; SSH key with passphrase includes both; password-auth entry excludes key/passphrase); 501 entries → `TOO_MANY` limit 500; secret of length 65537 → `SECRET_TOO_LONG` limit 65536 names `["bad"]`; payload > 4 MiB via multibyte secrets (e.g. 22 connections with `"密".repeat(65536)`) → `TOO_LARGE`.
  - `buildImportPreview`: valid export payload of ssh key + mysql tunnel to it → `ok:true`, counts `{total:2, addable:2, conflict:0, invalid:0}`, entries only have allowed safe keys, targets from `connectionTarget`, hasSecrets true; conflict with existing same kind/name differing case/whitespace → `conflict:true`, `existingName`; Redis without password valid with `hasSecrets:false`; missing MySQL password / missing SSH key / missing S3 secret → invalid non-empty reason; invalid id (missing, 129 chars, control char) → invalid `vault.invalidId`; duplicate exported id and duplicate kind+name in file → later entry invalid `vault.duplicateId`/`vault.duplicateName`; tunnel to invalid SSH file entry or unknown id → invalid `errors.tunnelMissing`; tunnel to existing local ssh id → valid; secret 65537 chars → invalid `vault.secretTooLong`; bad shape (format, version 2, non-array, 501 entries) → `{ok:false}`.
  - `planImportApply`: build preview with existing `[{id:"e1",kind:"mysql",name:"app-db"}]` and payload containing new SSH `s1` (new), new MySQL `d1` tunnel `s1`, conflict MySQL `app-db` (with tunnel `s1`), new MySQL `d2` tunnel existing local SSH `e-ssh`, conflict S3, invalid entry; `makeId = (used) => { assert.ok(used.has("e1")); return "new-1"; }`; `policy "skip"`: actions order SSH first, skip action targetId `e1`, add d1 targetId `new-1` payload.sshTunnel `new-1` + tunnelTargetExportId `s1`, d2 payload.sshTunnel `e-ssh` + tunnelTargetExportId `""`, s3 skip exclusiveId? (assert skip targetId `e-s3`), failures contains invalid entry with its reason. `policy "overwrite"`: conflict actions `overwrite` with targetId existing ids and payload from file; d1 tunnel maps to `new-1`; s3 overwrite targetId `e-s3`. Re-evaluated conflict: preview computed with `[]`, plan called with existing same-name and policy overwrite → action overwrite. `makeId` returning duplicate/empty throws. `planImportApply({ok:false}, ...)` → `{ok:false}`.
- [ ] **Step 2: Run `node --test test/gui-vault.test.js`** — expected FAIL (module missing).
- [ ] **Step 3: Implement `gui/lib/vault.js`** per Interfaces.
- [ ] **Step 4: Run `node --test test/gui-vault.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add gui/lib/vault.js test/gui-vault.test.js` then `git commit -m "feat: add GUI vault export and import planning helpers"`.

---

### Task 4: Locale keys for vault UI and errors

**Files:**
- Modify: `gui/locales/{en,zh,zht,ja,ko,de,es,fr}.json`
- Test: `test/gui-locales.test.js`

**Interfaces:**
- Add these keys to every catalog (zh / en exact values; translate zht/ja/ko/de/es/fr naturally with identical `{{placeholders}}`):
  - `common.import`: `导入` / `Import`
  - `settings.vaultTitle`: `账号导入导出` / `Account import/export`
  - `settings.vaultExportTitle`: `导出账号` / `Export accounts`
  - `settings.vaultExportHint`: `导出所选连接及其凭据（私钥、口令、密码），文件使用口令加密。连接：{{count}}。` / `Export selected connections with their credentials (private keys, passphrases, passwords) in a passphrase-encrypted file. Connections: {{count}}.`
  - `settings.vaultImportTitle`: `导入账号` / `Import accounts`
  - `settings.vaultImportHint`: `从口令加密的导出文件导入连接和凭据。` / `Import connections and credentials from a passphrase-encrypted export file.`
  - `vault.exportTitle`: `导出账号` / `Export accounts`
  - `vault.exportHint`: `选择要导出的连接；使用 SSH 隧道的连接会自动包含并锁定它依赖的 SSH 连接。` / `Select connections to export. A connection using an SSH tunnel automatically includes and locks its SSH connection.`
  - `vault.exportAll`: `全选` / `Select all`
  - `vault.exportNone`: `全不选` / `Select none`
  - `vault.exportTunnelDependency`: `隧道依赖` / `Tunnel dependency`
  - `vault.exportConfirm`: `导出` / `Export`
  - `vault.exportPassphraseTitle`: `设置加密口令` / `Set encryption passphrase`
  - `vault.exportPassphraseBody`: `输入导出文件的口令（8–1024 个字符）。口令不会保存，忘记后无法解密导出文件。` / `Enter a passphrase for the export file (8–1024 characters). It is not saved and cannot be recovered.`
  - `vault.exportPassphraseConfirmLabel`: `继续` / `Continue`
  - `vault.exportConfirmPassphraseTitle`: `确认加密口令` / `Confirm encryption passphrase`
  - `vault.exportConfirmPassphraseBody`: `再次输入同一口令。` / `Enter the same passphrase again.`
  - `vault.exportConfirmPassphraseLabel`: `导出` / `Export`
  - `vault.importPickTitle`: `选择账号导出文件` / `Choose account export file`
  - `vault.importPassphraseTitle`: `输入解密口令` / `Enter decryption passphrase`
  - `vault.importPassphraseBody`: `输入导出该文件时设置的口令。` / `Enter the passphrase used when exporting this file.`
  - `vault.importDecrypt`: `解密` / `Decrypt`
  - `vault.importDialogTitle`: `导入账号` / `Import accounts`
  - `vault.importSummary`: `共 {{total}} 个连接：新增 {{addable}}，同名冲突 {{conflict}}，无效 {{invalid}}` / `{{total}} connections: {{addable}} new, {{conflict}} name conflicts, {{invalid}} invalid`
  - `vault.importContainsCredentials`: `含凭据` / `Includes credentials`
  - `vault.importStatusNew`: `新增` / `New`
  - `vault.importStatusConflict`: `同名冲突` / `Name conflict`
  - `vault.importStatusInvalid`: `无效` / `Invalid`
  - `vault.importWillSkip`: `将跳过` / `Will skip`
  - `vault.importWillOverwrite`: `将覆盖` / `Will overwrite`
  - `vault.importPolicyLabel`: `同名连接` / `Existing name conflicts`
  - `vault.importPolicySkip`: `跳过同名（保留本机）` / `Skip existing (keep local)`
  - `vault.importPolicyOverwrite`: `覆盖同名` / `Overwrite existing`
  - `vault.importConfirm`: `导入` / `Import`
  - `vault.importResult`: `新增 {{added}}，覆盖 {{overwritten}}，跳过 {{skipped}}，失败 {{failed}}` / `Added {{added}}, overwritten {{overwritten}}, skipped {{skipped}}, failed {{failed}}`
  - `vault.importFailedItem`: `{{name}}（{{reason}}）` / `{{name}} ({{reason}})`
  - `vault.importFailedNotice`: `导入完成：{{summary}}；失败：{{detail}}` / `Import finished: {{summary}}; failed: {{detail}}`
  - `vault.errorTooMany`: `一次最多导出 {{max}} 个连接` / `At most {{max}} connections can be exported at once`
  - `vault.errorSecretTooLong`: `以下连接的凭据超过 {{max}} 个字符：{{names}}` / `Credentials for these connections exceed {{max}} characters: {{names}}`
  - `vault.errorPayloadTooLarge`: `导出内容超过大小上限` / `Export content exceeds the size limit`
  - `vault.invalidEntry`: `条目格式无效` / `Invalid entry`
  - `vault.invalidId`: `连接 ID 无效` / `Invalid connection ID`
  - `vault.duplicateId`: `导出文件内连接 ID 重复` / `Duplicate connection ID in export file`
  - `vault.duplicateName`: `导出文件内同类型连接重名` / `Duplicate connection name for the same type in export file`
  - `vault.secretTooLong`: `凭据超过 {{max}} 个字符` / `Credential exceeds {{max}} characters`
  - `vault.tunnelTargetFailed`: `隧道目标导入失败` / `SSH tunnel target failed to import`
  - `vault.overwriteMissing`: `目标连接已不存在` / `Target connection no longer exists`
  - `toast.vaultExported`: `已导出 {{count}} 个账号到 {{path}}` / `Exported {{count}} accounts to {{path}}`
  - `errors.vaultBusy`: `已有账号导入导出任务正在进行` / `Another account import/export task is running`
  - `errors.vaultPassphraseTooShort`: `口令至少需要 {{min}} 个字符` / `Passphrase must be at least {{min}} characters`
  - `errors.vaultPassphraseTooLong`: `口令不能超过 {{max}} 个字符` / `Passphrase must be at most {{max}} characters`
  - `errors.vaultPassphraseMismatch`: `两次输入的口令不一致` / `Passphrases do not match`
  - `errors.vaultSameMachineRequired`: `账号导入导出需要本机 OpenCode server。` / `Account import/export requires a local OpenCode server.`
  - `errors.vaultExportEmpty`: `没有可导出的连接` / `No connections selected for export`
  - `errors.vaultExportSecrets`: `读取所选连接凭据失败：{{detail}}` / `Failed to read credentials for selected connections: {{detail}}`
  - `errors.vaultExportFailed`: `导出账号失败：{{detail}}` / `Failed to export accounts: {{detail}}`
  - `errors.vaultExportUnavailable`: `当前环境不支持保存导出文件` / `Saving export files is not available in this environment`
  - `errors.vaultBadFormat`: `不支持的导出文件格式或版本` / `Unsupported export file format or version`
  - `errors.vaultBadPassphrase`: `口令错误或文件损坏` / `Wrong passphrase or corrupted file`
  - `errors.vaultFileTooLarge`: `导出文件过大` / `Export file is too large`
  - `errors.vaultReadFailed`: `无法读取导出文件` / `Could not read the export file`
  - `errors.vaultTooLarge`: `导出内容过大` / `Export content is too large`
  - `errors.vaultPayloadInvalid`: `导出文件内容无效` / `Invalid export file content`
  - `errors.vaultFailed`: `账号导入导出失败` / `Account import/export failed`
  - `errors.vaultImportFailed`: `导入账号失败：{{detail}}` / `Failed to import accounts: {{detail}}`
  - `errors.vaultFilePickerUnavailable`: `当前环境无法选择文件` / `File picker is not available in this environment`

- [ ] **Step 1: Write failing locale test** in `test/gui-locales.test.js`: new test `"vault import/export labels are present in every locale catalog"` asserting every key above is a non-empty string in all 8 catalogs, placeholders match `en`, and exact zh/en values for `settings.vaultTitle`, `vault.exportTitle`, `vault.importPolicySkip`, `errors.vaultBadPassphrase`, `vault.importResult`, `toast.vaultExported`. Run `node --test test/gui-locales.test.js` — expected FAIL.
- [ ] **Step 2: Add all keys to all 8 catalogs** (keep JSON valid, 2-space indentation, existing key style).
- [ ] **Step 3: Run `node --test test/gui-locales.test.js`** — expected PASS.
- [ ] **Step 4: Commit** `git add gui/locales test/gui-locales.test.js` then `git commit -m "feat: add account import/export locale copy"`.

---

### Task 5: App half export flow

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- At top: `const vaultLib = require("./lib/vault.js");`.
- In setup closure add `let vaultBusy = false;`; `buildSnapshot()` adds `vaultBusy` (`vaultBusy === true`); `cleanupAll()` resets `vaultBusy = false`.
- `request(kind, payload)` adds `else if (kind === "vaultExport") handleVaultExport(p);`.
- `vaultErrorText(code) -> string`: `BAD_FORMAT` → `t("errors.vaultBadFormat")`, `BAD_PASSPHRASE` → `t("errors.vaultBadPassphrase")`, `FILE_TOO_LARGE` → `t("errors.vaultFileTooLarge")`, `READ_FAILED` → `t("errors.vaultReadFailed")`, `TOO_LARGE` → `t("errors.vaultTooLarge")`, everything else → `t("errors.vaultFailed")`.
- `handleVaultExport(payload): void` — synchronous checks in order:
  1. `vaultBusy` → `showToast("error", t("errors.vaultBusy"))`, return.
  2. `const passphrase = typeof p.passphrase === "string" ? p.passphrase : "";` length < 8 → `showToast("error", t("errors.vaultPassphraseTooShort", { min: 8 }))`; length > 1024 → `t("errors.vaultPassphraseTooLong", { max: 1024 })`; return.
  3. `!isSameMachineServer()` → `t("errors.vaultSameMachineRequired")`, return.
  4. `!secretsAvailable()` → `t("errors.secretsUnavailable")`, return.
  5. `const conns = readConnections(); const selection = vaultLib.resolveExportSelection(conns, Array.isArray(p.selectedIds) ? p.selectedIds : []);` if `!selection.selectedIds.length` → `t("errors.vaultExportEmpty")`, return.
  6. `!Workspace || typeof Workspace.SaveDownloadAsync !== "function"` → `t("errors.vaultExportUnavailable")`, return.
  7. set `vaultBusy = true; bump(true);` then `task.spawn(async () => { ... })`:
     - Resolve selected connections in id order; for each `await loadSecrets(conn)` (keychain read; existing throws localized missing messages). On failures, build detail items with `t("vault.importFailedItem", { name: conn.name || conn.id, reason: errorText(e) })`, then `showToast("error", t("errors.vaultExportSecrets", { detail: redactSecrets(items.join(t("common.listSeparator"))) }))` and return.
     - `const built = vaultLib.buildExportPayload(selected, secretsById, System.Now());` if `!built.ok`: `TOO_MANY` → `t("vault.errorTooMany", { max: built.limit || 500 })`; `SECRET_TOO_LONG` → `t("vault.errorSecretTooLong", { max: built.limit || 65536, names: (built.names || []).join(t("common.listSeparator")) })`; `TOO_LARGE` → `t("vault.errorPayloadTooLarge")`; else `t("errors.vaultFailed")`; `showToast("error", ...)`, return.
     - `const out = await rpcCall("vaultSeal", { payload: built.payloadJson, passphrase }, null, 30);` if `!out || out.ok !== true` → `showToast("error", vaultErrorText(out && out.code))`, return.
     - `const fileName = vaultLib.vaultExportFileName(System.Now()); const res = await Workspace.SaveDownloadAsync(fileName, out.envelope);` if `res && res.error` → `showToast("error", t("errors.vaultExportFailed", { detail: redactSecrets(String(res.error)) }))`, return.
     - success: `const path = res && res.path ? String(res.path) : fileName; showToast("success", t("toast.vaultExported", { count: selected.length, path }));`.
     - any thrown error → `showToast("error", t("errors.vaultExportFailed", { detail: redactSecrets(errorText(e)) }))`.
     - `finally`: `if (!disposed) { vaultBusy = false; bump(true); }`.
- `test/gui-app.test.js` harness changes: import `{ sealVaultPayload, openVaultText }` from `../src/lib/vault-crypto.js`; in `createHost` `host.rpc` add `vaultSealHandler: null, vaultOpenHandler: null`; expose `host.workspace = services.Workspace`; in `services.Server.RpcAsync` before the final throw handle `method === "vaultSeal"` and `"vaultOpen"` (push call to `host.rpc.calls`, call handler if function else return `{ ok:false, code:"INTERNAL", error:"vault rpc not mocked" }`, wrap in `{ ok:true, status:200, json:{ output }, text: JSON.stringify({output}) }`). In export tests set `host.rpc.vaultSealHandler = async (input) => ({ ok: true, envelope: await sealVaultPayload(input.payload, input.passphrase) })`.

- [ ] **Step 1: Write failing tests in `test/gui-app.test.js`** (seed connections via `host.latest.request("saveConnection", ...)` + `waitFor`; helper payloads exist: `sshPayload`, `mysqlPayload`, `redisPayload`, `s3Payload`; default locale zh):
  - `"vaultExport encrypts selected connections with credentials into Downloads"`: seed ssh (key + passphrase `"old-pass"`), mysql direct (password `"db-pass"`), s3 (secret `"s3-secret"`, session `"s3-session"`), redis (no password). Request `vaultExport` with `selectedIds: [s3.id]`, passphrase `"backup-pass-1"`. Wait for `host.downloadsWrites.length === 1` and success toast. Assert: filename matches `/^remote-ops-accounts-\d{8}-\d{6}\.json$/`; raw content does not contain `"s3-secret"`, `"s3-session"`, `"backup-pass-1"`; envelope format `remote-ops.accounts.encrypted`; `JSON.parse(await openVaultText(write.content, "backup-pass-1"))` has format `remote-ops.accounts`, version 1, ISO `exportedAt`, one connection id `s3.id`, no `sshKeyChunks`, `secrets.s3SecretAccessKey === "s3-secret"`, `secrets.s3SessionToken === "s3-session"`; success toast description contains `"1"` and `/downloads/` + filename; `host.latest.vaultBusy === false`; `JSON.stringify(host.latest)` lacks all secrets/passphrase; `host.storeValues.audit` empty; `host.rpc.calls` contains `vaultSeal` with payload JSON and passphrase only as RPC input.
  - `"vaultExport auto-includes SSH tunnel dependencies and ignores unselected or blocked connections"`: seed ssh `"bastion"` (key), mysql `"app-db"` with `sshTunnel: bastion.id`, mysql `"broken"` with password then delete `host.secrets.delete("conn." + broken.id + ".dbPassword")`; then add a dangling mysql connection by reading `const list = host.stores.connections.Get(); host.stores.connections.Set(list.concat([{ id: "c-dangling", name: "dangling", kind: "mysql", sshTunnel: "missing-ssh", dbHost: "10.0.0.9", dbPort: 3306, dbName: "app", dbUser: "app", dbPassword: "", tags: [], approvalScope: "inherit", readOnly: false }]));`. Request `vaultExport` with `selectedIds: [appDb.id, "missing-id", "c-dangling"]`, passphrase `"partial-pass"`. Decrypt written file: connection ids are `[bastion.id, appDb.id]` in that order; `appDb.sshTunnel === bastion.id`; no broken/dangling entries; count 2; busy false. Also selecting `[bastion.id]` only exports one connection with no DB (optional same test/second export).
  - `"vaultExport aborts without writing when any selected connection lacks keychain credentials"`: seed ssh + broken mysql (missing dbPassword); select both; wait error toast; assert no `downloadsWrites`, no `vaultSeal` call, toast contains broken connection name and keychain/缺 error text, `vaultBusy === false`.
  - `"vaultExport maps input, same-machine, keychain, workspace and RPC errors"`: short passphrase → toast `/口令至少需要 8/` no RPC; 1025-char passphrase → toast `/口令不能超过 1024/`; `host.serverEndpoint = { sameMachine: false }` → toast `/需要本机 OpenCode server/` no RPC; `host.secretsAvailable = false` → error toast description equals `catalogs.zh["errors.secretsUnavailable"]` and no RPC; reset `host.secretsAvailable = true`, empty `selectedIds` → toast `/没有可导出的连接/`; reset sameMachine true and set `host.workspace.SaveDownloadAsync = undefined` with a valid selection → toast `/不支持保存导出文件/`, no RPC (restore method afterwards); set `host.rpc.vaultSealHandler = async () => ({ ok:false, code:"TOO_LARGE" })` → toast `/导出内容过大/`, no download; set `host.saveDownloadHandler = () => ({ error: "disk full" })` with a working seal handler → error toast contains `disk full`, busy false; inject ssh connection with 33 chunks of 2000 chars by writing connections store + secrets `conn.<id>.sshKey` and `.1`..`.32` (meta `sshKeyChunks:33`) → export → error toast contains connection name and `65536`, no download (SECRET_TOO_LONG mapping).
  - `"vaultExport rejects overlapping requests while busy"`: `vaultSealHandler` returns a promise resolved manually; start export; waitFor `host.latest.vaultBusy === true`; call export again → error toast matching `errors.vaultBusy`, only one `vaultSeal` call; resolve with `{ ok:true, envelope: "enc" }`, waitFor busy false and toast.
- [ ] **Step 2: Run `node --test test/gui-app.test.js`** — expected FAIL.
- [ ] **Step 3: Implement export flow in `gui/app.js`** and harness additions in `test/gui-app.test.js`.
- [ ] **Step 4: Run `node --test test/gui-app.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add gui/app.js test/gui-app.test.js` then `git commit -m "feat: export accounts from the app half"`.

---

### Task 6: App half import decrypt/preview/apply/cancel

**Files:**
- Modify: `gui/app.js`
- Test: `test/gui-app.test.js`

**Interfaces:**
- State: `let vaultImport = null; let vaultImportCandidate = null; let vaultImportSeq = 0;` (candidate `{ id, payload }` plaintext memory only; never in snapshot). `buildSnapshot()` includes `vaultImport` (safe preview or null) and `vaultBusy`; `cleanupAll()` sets `vaultImport = null; vaultImportCandidate = null; vaultBusy = false;`.
- `generateConnectionId(usedIds)`: if `usedIds instanceof Set` use it, else existing ids Set from `readConnections()`; try 5 random `"c-" + safeRandomId().slice(0, 12)` not in set; fallback loop `c-${Date.now().toString(36)}-${++idCounter}` until not in set (increment idCounter each attempt).
- `persistConnection(payload, prev, options = {})`: `const id = prev ? prev.id : String(options.id || generateConnectionId());` `const replaceSecrets = options.replaceSecrets === true;`. Keep existing behavior when `replaceSecrets` false. When true, after handling the existing kind/auth branch, enforce full replacement (all within the existing backup/rollback `try` before metadata update):
  - SSH key auth: write provided key chunks (required by validation); if `payload.sshPassphrase` non-empty set it else delete `passphraseKey`; delete `sshPasswordKey`, `dbPasswordKey`, `s3SecretKey`, `s3SessionKey`.
  - SSH password auth: set `sshPasswordKey` when provided; delete key chunks for `prev` (`deleteKeyChunks(id, prev)`), `passphraseKey`, `dbPasswordKey`, `s3SecretKey`, `s3SessionKey`.
  - S3: set secret when provided; if `s3SessionToken` non-empty set it else delete `s3SessionKey`; delete SSH key chunks for `prev`, `passphraseKey`, `sshPasswordKey`, `dbPasswordKey`.
  - mysql/postgres/redis: if `dbPassword` non-empty set `dbPasswordKey` else delete `dbPasswordKey` (clears Redis password); delete SSH key chunks for `prev`, `passphraseKey`, `sshPasswordKey`, `s3SecretKey`, `s3SessionKey`.
  - All existing backup keys (`chunks 0..maxChunks-1`, `sshPassphrase`, `sshPassword`, `dbPassword`, `s3SecretAccessKey`, `s3SessionToken`) are restored by existing `restoreSecrets(backup)` on any thrown error; metadata remains unchanged on failure; explicit `options.id` used by `buildConnectionMeta`.
- Request routing adds `"vaultImportDecrypt" → handleVaultImportDecrypt(p)`, `"vaultImportApply" → handleVaultImportApply(p)`, `"vaultImportCancel" → handleVaultImportCancel(p)`.
- `handleVaultImportDecrypt(payload)`:
  1. Validate `vaultBusy` first → toast `errors.vaultBusy`, return (pending `vaultImport` does NOT block).
  2. `path` string non-empty (do not trim); `passphrase` string; windowId `typeof p.windowId === "string" ? p.windowId.slice(0, 128) : ""`. If passphrase invalid (`!isValidVaultPassphrase(passphrase)`) → toast `errors.vaultBadPassphrase`, return.
  3. `!isSameMachineServer()` → `errors.vaultSameMachineRequired`; `!secretsAvailable()` → `errors.secretsUnavailable`; return.
  4. Clear previous candidate/preview (`vaultImportCandidate = null; vaultImport = null;`), set `vaultBusy = true; bump(true);` spawn task:
     - `const out = await rpcCall("vaultOpen", { path, passphrase }, null, 30);` if `!out || out.ok !== true` → toast `vaultErrorText(out && out.code)`; return.
     - `JSON.parse(String(out.payload || ""))` catch → toast `errors.vaultPayloadInvalid`; return.
     - `const preview = vaultLib.buildImportPreview(parsed, readConnections(), t);` if `!preview.ok` → toast `errors.vaultPayloadInvalid`; return.
     - Set `const id = "vault-import-" + ++vaultImportSeq; vaultImportCandidate = { id, payload: parsed }; vaultImport = { id, windowId, entries: preview.entries, counts: preview.counts };`.
     - thrown errors → toast `errors.vaultImportFailed` with `redactSecrets(errorText(e))`; finally `if (!disposed) { vaultBusy = false; bump(true); }`.
- `handleVaultImportApply(payload)`:
  - `id`, `windowId` strings; `policy = p.policy === "overwrite" ? "overwrite" : "skip"`; if `!vaultImport || !vaultImportCandidate || vaultImport.id !== id || vaultImportCandidate.id !== id || vaultImport.windowId !== windowId` → silently return (stale). If `vaultBusy` → toast `errors.vaultBusy`, return.
  - Set `vaultBusy = true; bump(true);` spawn task; snapshot keeps current `vaultImport` during apply.
  - `const candidate = vaultImportCandidate;` Build counts `{ added:0, overwritten:0, skipped:0, failed:0 }`, `failures = []`.
  - `const conns = readConnections(); const preview = vaultLib.buildImportPreview(candidate.payload, conns, t);` if `!preview.ok` → set notice error `errors.vaultPayloadInvalid`, toast error same, finish. `const plan = vaultLib.planImportApply(preview, conns, policy, (used) => generateConnectionId(used));` if `!plan.ok` → same handling.
  - `const failedExportedIds = new Set();` seed `failures` from `plan.failures` (`counts.failed += plan.failures.length`; for each push `{ name, kind, reason }` and add `preview.candidates[f.index] && preview.candidates[f.index].exportedId` to `failedExportedIds` when non-empty).
  - Iterate `plan.actions` in order:
    - `skip`: `counts.skipped++`; continue.
    - `fail`: `counts.failed++`; reason = `action.reasonCode === "tunnelMissing" ? t("errors.tunnelMissing") : t("errors.vaultFailed")`; `failures.push({ name: action.name, kind: action.kind, reason })`; `failedExportedIds.add(action.exportedId)`; continue.
    - `if (action.tunnelTargetExportId && failedExportedIds.has(action.tunnelTargetExportId))` → `counts.failed++`; `failures.push({ name: action.name, kind: action.kind, reason: t("vault.tunnelTargetFailed") })`; `failedExportedIds.add(action.exportedId)`; continue.
    - try:
      - `overwrite`: `const prev = readConnections().find((c) => c.id === action.targetId) || null;` if `!prev` throw `new Error(t("vault.overwriteMissing"))`; if runtime status `connected`/`connecting` call `disconnectConnection(prev.id, "disconnected", "")`; `await persistConnection(action.payload, prev, { replaceSecrets: true });` then `forgetApprovalsForConnection(prev.id);` `counts.overwritten++`.
      - `add`: `await persistConnection(action.payload, null, { id: action.targetId });` `counts.added++`.
    - catch e: `counts.failed++`; `failures.push({ name: action.name, kind: action.kind, reason: redactSecrets(errorText(e)).slice(0, 200) })`; `failedExportedIds.add(action.exportedId)`.
  - For unexpected outer error: increment failed? Keep current counts; set `failures.push({ name: "", kind: "", reason: redactSecrets(errorText(e)).slice(0, 200) })` and `counts.failed++`.
  - finally: if `vaultImport && vaultImport.id === id` clear `vaultImport = null`; `vaultImportCandidate = null` (only if ids match current candidate); `vaultBusy = false`; compute `summary = t("vault.importResult", counts)`; if `counts.failed > 0`: detail = failures formatted `t("vault.importFailedItem", { name: f.name || t("common.unnamed"), reason: f.reason || t("errors.vaultFailed") })` joined by `t("common.listSeparator")`; `setNotice("error", t("vault.importFailedNotice", { summary, detail }))`; `showToast("error", summary)`; else `showToast("success", summary)`; then `if (!disposed) bump(true)` (setNotice already bumps when failed; calling bump again harmless but avoid publish ordering issue by clearing state before setNotice).
- `handleVaultImportCancel(payload)`: if `!vaultImport || !vaultImportCandidate` return; if `vaultBusy` return; `id`/`windowId` must equal `vaultImport.id`/`vaultImport.windowId` else return; `vaultImport = null; vaultImportCandidate = null; bump(true);`.
- Test harness additions in `test/gui-app.test.js`: add `host.rpc.vaultOpenHandler`; add `host.beforeSecretSet = null` and in `services.Secrets.SetAsync` `if (typeof host.beforeSecretSet === "function") await host.beforeSecretSet(key, value, host);` before existing failure checks (only awaited when hook set). Export `sealVaultPayload`/`openVaultText` already imported in Task 5; add helper `makeVaultOpenHandler(files)`:
  ```js
  host.rpc.vaultOpenHandler = async (input) => {
    try { return { ok: true, payload: await openVaultText(files.get(input.path), input.passphrase) }; }
    catch (e) { return { ok: false, code: e && e.code ? e.code : "BAD_FORMAT" }; }
  };
  ```
  and `requestVaultFile(host, payload, passphrase, windowId = "w1")` helper that seals, stores in files map, sends `vaultImportDecrypt`, and waits for `vaultImport`/toast.

- [ ] **Step 1: Write failing tests in `test/gui-app.test.js`**
  - `"vaultImport decrypts to a safe preview and applies overwrite with full credential replacement"`:
    - Seed existing: ssh `"bastion"` key auth + passphrase `"old-pass"` (connect it using existing ssh probe mock so status `connected`), s3 `"bucket"` secret `"old-s3"` + session `"old-session"`, redis `"cache"` password `"old-redis"`, and ssh `"keep"`; add remembered approvals entries (via `host.stores.approvals.Set`) for bastion, bucket, cache, and keep (`key: "<id>|ssh_exec|write"`, matching `connectionId`, `tool`, `write:true`, `createdAt:1`); record positions.
    - Payload entries: same-name ssh `"bastion"` (same exported id as existing or arbitrary; new host/key without passphrase), same-name s3 `"bucket"` (secret `"new-s3"`, no session token, endpoint changed), same-name redis `"cache"` (no dbPassword, dbName changed), new ssh `"new-bastion"` (key, no passphrase), new mysql `"new-db"` tunnel referencing new-bastion exported id, new redis `"new-cache"` tunnel referencing existing bastion exported id. `exportedAt` fixed.
    - Decrypt with windowId `"w1"`: waitFor `host.latest.vaultImport` truthy and `vaultBusy === false`. Assert: `windowId === "w1"`, counts `{total:6, addable:3, conflict:3, invalid:0}`, entries only allowed keys and no secret/id/path values; `JSON.stringify(host.latest)` contains none of the secret strings/passphrases/`"/tmp/accounts.json"`; busy false.
    - Apply `{ id, policy: "overwrite", windowId: "w1" }`: waitFor toast and `vaultImport === null`, busy false. Assert: overwritten connections keep original ids and list positions; bastion metadata updated and status `disconnected`; secrets: `conn.<bastion>.sshPassphrase` absent, new key chunks stored; `conn.<bucket>.s3SecretAccessKey === "new-s3"` and `conn.<bucket>.s3SessionToken` absent; `conn.<cache>.dbPassword` absent; `conn.<new-bastion>.sshKey` etc stored; new ids distinct; new mysql sshTunnel === new ssh id; new redis sshTunnel === existing bastion id; remembered approvals contain only the `keep` entry; toast success description equals `catalogs.zh["vault.importResult"]` with added 3/overwritten 3/skipped 0/failed 0 (`新增 3，覆盖 3，跳过 0，失败 0`); `host.latest.notice === null`; audit unchanged.
  - `"vaultImport apply skip imports only new entries and reports invalid failures"`:
    - Existing mysql `"app-db"` with password `"local-pass"`; payload: conflict mysql `"app-db"` (new fields/password), new ssh `"edge"`, new mysql `"edge-db"` tunnel to exported `edge` id, invalid s3 entry missing secret. Decrypt → counts `{total:4, addable:2, conflict:1, invalid:1}`. Apply `policy:"skip"` → existing `app-db` unchanged (metadata + local-pass); edge + edge-db added with tunnel mapped to new edge id; toast error summary `新增 2，覆盖 0，跳过 1，失败 1`; notice error contains invalid s3 entry name and localized credential error, and `JSON.stringify(host.latest.notice)` does not contain any secret from payload.
  - `"vaultImport applies tunnels in SSH-first order and fails dependents when the tunnel target fails"`:
    - Payload new ssh `"target"` + new mysql `"dep"` tunnel to it; decrypt; set `host.secretsSetFail = true` (all keychain writes fail) then apply overwrite? policy skip; wait result; connections unchanged; failed 2; notice lists both entries and includes `隧道目标导入失败` for `dep` (SSH failure reason from keychain write, dep reason tunnelTargetFailed). Also `host.secretCalls` after decrypt contains no `set` for `dbPassword` (dependent not attempted). Reset `secretsSetFail=false`.
    - Also test plan action with `reasonCode`? covered via preview invalid.
  - `"vaultImport errors, stale requests, cancel and busy guards"`:
    - Wrong passphrase via real handler (`vaultOpenHandler` default) → toast `/口令错误或文件损坏/`, `vaultImport === null`, busy false.
    - Invalid payload string `out.payload = "not json"` → toast `/导出文件内容无效/`; shape invalid `{format:"x",version:1,connections:[]}` → same.
    - sameMachine false → toast `/需要本机 OpenCode server/`, no vaultOpen call.
    - Empty/short import passphrase → toast `errors.vaultBadPassphrase`, no vaultOpen call.
    - Ready preview then: cancel with wrong id/window → vaultImport remains; cancel with both matching → vaultImport null, busy false, no connection/secret changes; subsequent stale apply ignored (no connections changed).
    - New decrypt replaces pending preview: first preview id `vi-a`, second decrypt → new `vaultImport.id !== "vi-a"`; stale apply/cancel with old id ignored, new preview remains.
    - Busy: hold `vaultOpenHandler` promise; while decrypting (busy true) request export/import → error toast `errors.vaultBusy`, no second RPC; resolve; ready.
    - Cancel during apply ignored: decrypt valid new entry; set `host.beforeSecretSet` returning a deferred promise for the first set (clear hook after first call or use a one-shot gate); start apply; waitFor `vaultBusy === true`; request `vaultImportCancel` with valid id/window and wrong id; assert vaultImport still present; release hook; wait complete → connection added, vaultImport null.
    - Cleanup: after ready preview, cancel; assert `vaultImport === null`, no field named `vaultImportCandidate` on snapshot, and a stale `vaultImportApply` with the old id/window causes no connection/secret changes and no new toast.
- [ ] **Step 2: Run `node --test test/gui-app.test.js`** — expected FAIL.
- [ ] **Step 3: Implement import flow and `persistConnection` import mode in `gui/app.js`**.
- [ ] **Step 4: Run `node --test test/gui-app.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add gui/app.js test/gui-app.test.js` then `git commit -m "feat: import accounts in the app half"`.

---

### Task 7: Window half settings section and export dialog

**Files:**
- Modify: `gui/init.js`
- Test: `test/gui-init.test.js`

**Interfaces:**
- `const vaultLib = require("./lib/vault.js");`; constants `VAULT_EXPORT_DIALOG_ID = "remote-ops-vault-export-dialog"`.
- Local state `const vaultExport = { selected: [] };`.
- Settings page section: add `buildSettingsPageVaultSection(view, snap)` returning `ui.col({ key: "settings-page-vault-section", w: "full", gap: 6 }, [ ui.text(t("settings.vaultTitle"), { key: "settings-page-vault-title", size: 12, weight: "semibold", color: "text-strong" }), ui.settingsList({ key: "settings-page-vault-list", w: "full" }, rows) ])` with one row now:
  - `ui.settingsRow({ key: "settings-page-vault-export-row", id: "remote-ops-vault-export", title: t("settings.vaultExportTitle"), description: t("settings.vaultExportHint", { count: conns.length }) }, ui.button({ key: "remote-ops-vault-export", text: t("common.export"), icon: "download", variant: "outline", size: "small", disabled: conns.length === 0 || snap.vaultBusy === true, onPress: view.Handler(() => openVaultExportDialog()) }))` where `conns = Array.isArray(snap.connections) ? snap.connections : []`.
  - Insert `buildSettingsPageVaultSection(view, snap)` in `buildSettingsPage` kids after the audit section and before the connections section.
- `openVaultExportDialog()`: `apiNow()` null → `engineNotReady()`; if `snap.vaultBusy === true` → toast error `t("errors.vaultBusy")`; else compute `vaultExport.selected = vaultLib.resolveExportSelection(conns, conns.map((c) => c.id)).selectedIds.slice()`, `rev.Fire()`, `Dialog.Open(VAULT_EXPORT_DIALOG_ID)` in try/catch.
- `buildVaultExportDialog(view)`: `snap = apiNow() || { connections: [] }`; `conns`, `resolved = vaultLib.resolveExportSelection(conns, vaultExport.selected)`; header/description `t("vault.exportHint")`; top text buttons keys `remote-ops-vault-export-all` (`t("vault.exportAll")`, sets `vaultExport.selected = resolve(conns, all ids).selectedIds`) and `remote-ops-vault-export-none` (`t("vault.exportNone")`, sets `[]`); list rows per connection: `blocked = resolved.blockedIds.includes(conn.id)`, `locked = resolved.lockedIds.includes(conn.id)`, `checked = resolved.selectedIds.includes(conn.id)`; row contains `ui.checkbox({ key: "remote-ops-vault-export-conn-" + conn.id, text: conn.name || conn.id, checked, disabled: blocked || locked, onChange: view.Handler((ev) => { if (blocked || locked) return; const next = (ev && ev.checked) ? resolved.selectedIds.concat([conn.id]) : resolved.selectedIds.filter((id) => id !== conn.id); vaultExport.selected = vaultLib.resolveExportSelection(conns, next).selectedIds; rev.Fire(); }) })`, kind badge, target text (`conn.target || commands.connectionTarget(conn)`), badge text `t("vault.exportTunnelDependency")` when `locked`, and text `t("errors.tunnelMissing")` when blocked; footer buttons: cancel key `remote-ops-vault-export-cancel` text `t("common.cancel")` closes dialog via `Dialog.Close()`; confirm key `remote-ops-vault-export-confirm` text `t("vault.exportConfirm")` disabled when `resolved.selectedIds.length === 0`, onPress captures `const ids = resolved.selectedIds.slice()`, calls `Dialog.Close()` then `task.spawn(() => startVaultExport(ids))` (or calls async helper directly).
- `async function startVaultExport(ids)`: first `Dialog.PromptAsync({ title: t("vault.exportPassphraseTitle"), body: t("vault.exportPassphraseBody"), secret: true, confirmLabel: t("vault.exportPassphraseConfirmLabel"), cancelLabel: t("common.cancel") })`; null/undefined → return; `!vaultLib.isValidVaultPassphrase(p1)`: length <8 → toast error `t("errors.vaultPassphraseTooShort", { min: 8 })`, else `t("errors.vaultPassphraseTooLong", { max: 1024 })`; return; second prompt `{ title: t("vault.exportConfirmPassphraseTitle"), body: t("vault.exportConfirmPassphraseBody"), secret: true, confirmLabel: t("vault.exportConfirmPassphraseLabel"), cancelLabel: t("common.cancel") }`; null/undefined → return; `p1 !== p2` → toast error `t("errors.vaultPassphraseMismatch")`, return; catch prompt errors → toast error `t("errors.vaultFailed")`; otherwise `send("vaultExport", { selectedIds: ids, passphrase: p1 })`.
- Register dialog:
  ```js
  ctx.AddDialog({
    id: VAULT_EXPORT_DIALOG_ID,
    title: t("vault.exportTitle"),
    size: "tall",
    render: (view) => { const version = [localeId(), live.State(), live.Generation(), rev.Version()].join("|"); return view.Memo("remote-ops-vault-export-dialog", version, () => buildVaultExportDialog(view)); },
    onDismiss: () => { vaultExport.selected = []; rev.Fire(); },
  });
  ```

- [ ] **Step 1: Write failing tests in `test/gui-init.test.js`**
  - Settings page: snapshot with `connections: [sshConnection, dbConnection]` → `host.settingsPage.render(view, {})` contains key `settings-page-vault-section`, title text `账号导入导出`, buttons `remote-ops-vault-export` (not disabled). With `connections: []` export button disabled. With `vaultBusy: true` export button disabled. Pressing export opens dialog (`host.openDialogId === "remote-ops-vault-export-dialog"`), `host.dialogs["remote-ops-vault-export-dialog"]` exists.
  - Export dialog selection: snapshot connections `[sshConnection c1, db tunnel c1 (set sshTunnel:"c1"), direct db c3, blocked db c4 sshTunnel:"missing"]`; press settings export; render dialog via `host.dialogs[...].render(view, {})`. Assert c1/c2/c3 checked, c4 unchecked+disabled and text includes `errors.tunnelMissing`; checkbox c1 disabled and row/badge contains `隧道依赖`. Uncheck c2 → rerender: c1 checked and not disabled; uncheck c1 → not checked. Re-check c2 → rerender: c1 checked+disabled again. Press `remote-ops-vault-export-none` → all unchecked, confirm disabled. Press `remote-ops-vault-export-all` → c1/c2/c3 checked (c4 still excluded), confirm enabled.
  - Confirm/prompts: with `host.promptQueue.push("secret-pass", "secret-pass")`, press confirm → `host.openDialogId === ""` (dialog closed), `await flush()`, assert two prompts with `secret: true` and titles `设置加密口令`/`确认加密口令`, request `vaultExport` payload `{ selectedIds: [...expected], passphrase: "secret-pass" }`. Cancel prompt queue `[null]` or `["secret-pass", null]` → no request, no toast. Mismatch `["secret-pass", "other-pass"]` → error toast `/两次输入的口令不一致/`, no request. Short `["short", "short"]` → error toast `/口令至少需要 8/`, no request.
- [ ] **Step 2: Run `node --test test/gui-init.test.js`** — expected FAIL.
- [ ] **Step 3: Implement settings export row, export dialog, prompts in `gui/init.js`**.
- [ ] **Step 4: Run `node --test test/gui-init.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add gui/init.js test/gui-init.test.js` then `git commit -m "feat: add account export selection dialog and passphrase prompts"`.

---

### Task 8: Window half import flow and preview dialog

**Files:**
- Modify: `gui/init.js`
- Test: `test/gui-init.test.js`

**Interfaces:**
- Constants `VAULT_IMPORT_DIALOG_ID = "remote-ops-vault-import-dialog"`; fetch optional `Workspace` service via `try { Workspace = ctx.GetService("Workspace"); } catch (e) { Workspace = null; }`; generate window id once at setup: `const windowId = "remote-ops-win-" + (System && typeof System.RandomId === "function" ? String(System.RandomId()).replace(/[^A-Za-z0-9]/g, "") : String(Math.random()).replace(/[^0-9]/g, "") + Date.now());` (unique per window; tests capture it from requests).
- State `const vaultImportState = { openedId: "", policy: "skip" };`.
- Append import row to `buildSettingsPageVaultSection` rows: `ui.settingsRow({ key: "settings-page-vault-import-row", id: "remote-ops-vault-import", title: t("settings.vaultImportTitle"), description: t("settings.vaultImportHint") }, ui.button({ key: "remote-ops-vault-import", text: t("common.import"), icon: "upload", variant: "outline", size: "small", disabled: snap.vaultBusy === true, onPress: view.Handler(() => { task.spawn(() => startVaultImportFlow()); }) }))`.
- `async function startVaultImportFlow()`: `snap = apiNow()`; null → `engineNotReady()`; `snap.vaultBusy === true` → toast `errors.vaultBusy`; `!Workspace || typeof Workspace.PickFileAsync !== "function"` → toast `errors.vaultFilePickerUnavailable`; `paths = await Workspace.PickFileAsync({ title: t("vault.importPickTitle"), extensions: ["json"] })` (catch → toast `errors.vaultFilePickerUnavailable`); `path = Array.isArray(paths) && typeof paths[0] === "string" ? paths[0] : ""`; empty → return; `passphrase = await Dialog.PromptAsync({ title: t("vault.importPassphraseTitle"), body: t("vault.importPassphraseBody"), secret: true, confirmLabel: t("vault.importDecrypt"), cancelLabel: t("common.cancel") })` (catch → null); null/undefined → return; `send("vaultImportDecrypt", { path, passphrase, windowId })`.
- `syncVaultImportDialog()`: `snap = apiNow(); pending = snap && snap.vaultImport ? snap.vaultImport : null; mine = pending && pending.windowId === windowId ? pending : null;` if mine: if `vaultImportState.openedId !== mine.id` set `openedId = id`, `policy = "skip"`, `rev.Fire()`, `Dialog.Open(VAULT_IMPORT_DIALOG_ID)` try/catch; return. If no mine and `vaultImportState.openedId`: capture `wasOpen = isDialogOpen(VAULT_IMPORT_DIALOG_ID)`; reset `openedId = ""`, `policy = "skip"`; `rev.Fire()`; if `wasOpen` `Dialog.Close()` try/catch. Call `syncVaultImportDialog()` **directly** in the existing `live.Changed.Connect` callback after `rev.Fire()` (so snapshot changes open/close the dialog synchronously for tests) and once in the initial `task.defer`.
- `confirmVaultImport()`: read snapshot pending matching windowId; if missing or `snap.vaultBusy === true` return; `policy = vaultImportState.policy === "overwrite" ? "overwrite" : "skip"`; `send("vaultImportApply", { id: pending.id, policy, windowId })`.
- `buildVaultImportDialog(view)`: read snapshot; if no pending matching windowId render empty `ui.col({ key: "remote-ops-vault-import-dialog", w: "full", gap: 0 }, [])`. Else: summary text `t("vault.importSummary", counts)`; policy select rendered when `counts.conflict > 0`: `ui.select({ key: "remote-ops-vault-import-policy", value: policy, options: [{ value: "skip", label: t("vault.importPolicySkip") }, { value: "overwrite", label: t("vault.importPolicyOverwrite") }], onChange: view.Handler((ev) => { vaultImportState.policy = ev && ev.value === "overwrite" ? "overwrite" : "skip"; rev.Fire(); }) })` plus label `t("vault.importPolicyLabel")`; entry rows (`ui.each` or map; row key `vault-import-row-${entry.index}`, child keys unique) show `entry.name || t("common.unnamed")`, kind badge, `entry.target`, badge `t("vault.importContainsCredentials")` when `entry.hasSecrets`, and status:
  - `entry.invalidReason` → badge/text `t("vault.importStatusInvalid")` + reason text;
  - else if `entry.conflict` → badge `t("vault.importStatusConflict")` + text `policy === "overwrite" ? t("vault.importWillOverwrite") : t("vault.importWillSkip")`;
  - else badge `t("vault.importStatusNew")`.
  Footer: cancel key `remote-ops-vault-import-cancel` text `t("common.cancel")` calls `Dialog.Close()` try/catch; confirm key `remote-ops-vault-import-confirm` text `t("vault.importConfirm")` with `disabled: snap.vaultBusy === true || importable === 0` where `importable = counts.addable + (policy === "overwrite" ? counts.conflict : 0)`; onPress `confirmVaultImport()`.
- Register dialog:
  ```js
  ctx.AddDialog({
    id: VAULT_IMPORT_DIALOG_ID,
    title: t("vault.importDialogTitle"),
    size: "tall",
    render: (view) => { const version = [localeId(), live.State(), live.Generation(), rev.Version(), vaultImportState.openedId, vaultImportState.policy].join("|"); return view.Memo("remote-ops-vault-import-dialog", version, () => buildVaultImportDialog(view)); },
    onDismiss: () => {
      const snap = apiNow();
      const pending = snap && snap.vaultImport;
      if (!pending || pending.windowId !== windowId || pending.id !== vaultImportState.openedId) return;
      if (snap.vaultBusy === true) return;
      send("vaultImportCancel", { id: pending.id, windowId });
      // keep openedId until snapshot clears/changes so the same preview cannot reopen
    },
  });
  ```
- `test/gui-init.test.js` harness: add `host.pickCalls = []`, `host.pickQueue = []`, `host.pickFileError = false`; add `services.Workspace = { async PickFileAsync(opts) { host.pickCalls.push(opts); if (host.pickFileError) throw new Error("picker failed"); const next = host.pickQueue.shift(); return next === undefined ? null : next; } };`.

- [ ] **Step 1: Write failing tests in `test/gui-init.test.js`**
  - Settings import button: present, enabled normally, disabled when `vaultBusy: true`; pressing with `host.pickQueue.push(["/tmp/accounts.json"])`, `host.promptQueue.push("import-pass-1")` → `await flush()`: `host.pickCalls[0].extensions` deep equals `["json"]`, title `选择账号导出文件`; prompt call `{ secret: true, title: "输入解密口令" }`; `host.requests` last `vaultImportDecrypt` payload has `path: "/tmp/accounts.json"`, `passphrase: "import-pass-1"`, non-empty `windowId` (capture as `wid`).
  - Picker cancel (`pickQueue.push(null)`) → no prompt, no request. Picker error (`pickFileError = true`) → error toast `/当前环境无法选择文件/`, no request. Prompt cancel (`["/tmp/a.json"]` + `promptQueue.push(null)`) → no request.
  - Preview open: after capturing `wid`, set snapshot `vaultImport: { id: "vi-1", windowId: wid, entries: [...], counts: { total: 3, addable: 1, conflict: 1, invalid: 1 } }`, `vaultBusy: false`; assert `host.openDialogId === "remote-ops-vault-import-dialog"`. With `windowId: "other-window"` no dialog opens.
  - Render preview dialog: entries new (hasSecrets true), conflict, invalid with `invalidReason: "缺少密码"` → tree has `新增`, `含凭据`, `同名冲突`, `将跳过`, `无效`, `缺少密码`, policy select `remote-ops-vault-import-policy` value `skip`; when only conflicts exist, confirm disabled under skip; change select `onChange({ value: "overwrite" })` → rerender shows `将覆盖` and confirm enabled; set snapshot with `vaultBusy: true` → rerender confirm disabled. Press confirm (with policy overwrite, busy false) → request `vaultImportApply` payload `{ id: "vi-1", policy: "overwrite", windowId: wid }`.
  - Cancel/dismiss: press cancel button → `host.openDialogId === ""`; then call `host.dialogs["remote-ops-vault-import-dialog"].onDismiss()` with snapshot pending + busy false → request `vaultImportCancel` `{ id: "vi-1", windowId: wid }`. With snapshot `vaultBusy: true`, `onDismiss()` sends no cancel request. After setting snapshot `vaultImport: null` → sync resets `openedId`; assert no reopen on next identical snapshot? Use dialogOpens count: set same `vaultImport` id again after clear → dialog opens again (openedId had been reset).
  - Snapshot clear closes dialog: with dialog open, `host.setSnapshot({ ...snap, vaultImport: null })` → `host.openDialogId === ""` and `host.dialogCloses` increments. New preview id with same windowId reopens dialog and resets policy to `skip` (change to overwrite first, then set new id snapshot, rerender shows `将跳过`).
- [ ] **Step 2: Run `node --test test/gui-init.test.js`** — expected FAIL.
- [ ] **Step 3: Implement import UI flow and dialog in `gui/init.js`** per Interfaces.
- [ ] **Step 4: Run `node --test test/gui-init.test.js`** — expected PASS.
- [ ] **Step 5: Commit** `git add gui/init.js test/gui-init.test.js` then `git commit -m "feat: add account import preview dialog and flow"`.

---

### Task 9: Documentation and full verification

**Files:**
- Modify: `README.md`, `README.zh.md`, `README.zht.md`, `README.ja.md`, `README.ko.md`, `README.de.md`, `README.es.md`, `README.fr.md`, `HANDOFF.md`

- [ ] **Step 1: Update all 8 READMEs consistently**
  - Feature bullet: account import/export in the settings page: partial/all export with SSH-tunnel dependency locking, passphrase-encrypted JSON file (scrypt + AES-256-GCM) saved to Downloads, import preview with name-conflict skip/overwrite, includes keys/passwords/S3 secrets in keychain; requires same-machine server.
  - Usage: add a subsection under Panel/audit or settings describing export selection + passphrase prompts, import picker + passphrase + preview dialog + conflict policy, overwrite semantics (disconnect, full credential replacement, clear remembered approvals), invalid entries skipped, no connection test on import.
  - Security model: add bullet for account import/export: passphrase not saved/logged; plaintext only in app-half memory + transient same-machine RPC `vaultSeal`/`vaultOpen`; window half never reads keychain plaintext; snapshot preview has no credentials/paths; export/import not audited and no AI tools.
  - Known limitations: add same-machine requirement, export saved to Downloads (no location picker), forgotten passphrase unrecoverable, no plaintext export, settings/approvals/audit/known_hosts not transferred, import never tests connections.
  - Project structure: add `src/lib/vault-crypto.js`, `gui/lib/vault.js`; update test counts/files to actual `node --test` result (22 test files) and test coverage sentence to mention vault crypto/import-export tests; local RPC methods list add `vaultSeal` / `vaultOpen`.
- [ ] **Step 2: Update `HANDOFF.md`** top summary (feature, files, RPC methods, limits, actual test counts) and file inventory/test rows; keep wording consistent with the spec.
- [ ] **Step 3: Run checks and full test suite**
  - `node --check src/lib/vault-crypto.js; node --check src/server.js; node --check gui/lib/vault.js; node --check gui/app.js; node --check gui/init.js` (PowerShell semicolons okay or separate commands) — no syntax errors.
  - `npm test` — all tests pass; record actual totals (e.g., `tests N / pass N / fail 0`) and update README/HANDOFF numbers if they differ from the values written in Step 1.
- [ ] **Step 4: Commit** `git add README*.md HANDOFF.md` (plus doc/test-count tweaks) then `git commit -m "docs: document account import and export"`.
