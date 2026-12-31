# opencode-remote-ops

**Remote operations plugin for OpenCode Desktop**: manage SSH, MySQL, PostgreSQL, Redis, and S3 connections from the side panel and let AI run controlled remote operations.

English | [简体中文](README.zh.md) | [繁體中文](README.zht.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Deutsch](README.de.md) | [Español](README.es.md) | [Français](README.fr.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Features

- **Account import/export**: from the Remote Ops settings page, export all or selected connections (SSH, MySQL, PostgreSQL, Redis, S3) with their OS-keychain credentials (SSH private keys/passphrases/passwords, DB/Redis passwords, S3 Secret Access Key/Session Token) to a passphrase-encrypted JSON file (scrypt + AES-256-GCM) in Downloads. Selecting a tunneled DB/Redis connection automatically includes and locks its SSH connection; import shows a credential-free preview and applies new/conflicting entries with skip-or-overwrite (overwrite disconnects and fully replaces metadata and credentials); requires a local (same-machine) OpenCode server.
- **Unified connection management**: switch the side panel between **Operations** and **Connections**; search by name, host, or tag, filter by protocol and tags, and manage SSH, MySQL, PostgreSQL, Redis, and S3 connections. New/edit opens in a separate dialog; per-connection approval scope (follow global setting by default / writes only / all operations), a global approval approver (human / automatic model) and scope (inherit uses global; otherwise the stricter scope applies), and read-only connections are supported.
- **Localized UI**: interface text follows OpenCode's language setting with Simplified Chinese, Traditional Chinese, English, Japanese, Korean, German, Spanish, and French catalogs; other languages fall back to English, and open panels and dialogs refresh when the language changes.
- **AI tool integration**: 16 tools covering connection creation and update (secure credential prompt for missing secrets, saved only after a passing connection test), SSH commands, SSH file upload/download, SQL queries, SQL file export/import (export a database or table subset to a `.sql` file; `.sql` imports skip the AI approver and go directly to human confirmation when authorization is needed), schema inspection, Redis commands, and S3 object operations. Also registers a short `remote-ops` skill that tells AI to call `remote_list_connections` first when a LAN/remote server, database, or saved connection is mentioned.
- **Built-in drivers**: the server half uses `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client` from OpenCode Desktop's bundled Bun runtime and `ssh2` for SSH/SFTP/tunnels (no local `ssh`/`scp`). No database clients, Redis CLI, AWS CLI, or OpenSSH installation is required.
- **Credential security**: private keys, passwords, and S3 Secret Access Key / Session Token live only in the OS keychain; they are never written to Stores, logs, audit records, or tool results.
- **Write confirmation**: write commands, write SQL, Redis write/sensitive commands, S3 writes, and S3 deletes require explicit confirmation. Choosing **Always allow** is stored outside the plugin: **Host default (project)** relies on OpenCode's project-level saved approval, while **Current session only** saves an allow rule in the current session's permissions (new sessions ask again; neither mode writes approval state to plugin Stores). Read-only connections still reject writes outright.
- **Live operation stream and audit**: the side panel shows operation status, duration, and output for the current session (subagent sessions included); filter by connection or writes only; running operations can be cancelled from the stream (stop button or right-click menu), with write operations asking for confirmation and cancellation never rolling back work already executed; audit records are redacted and capped at the latest 500 entries.
- **Explicit security boundary**: built-in database/Redis/S3 drivers are enabled only when the server is on the same machine as Desktop and the runtime supports them (fail-closed). S3 ignores ambient credential environment variables.

## Supported tools

| Tool | Access | Description |
|---|---|---|
| `remote_list_connections` | Read-only | List safe metadata for saved connections so AI can obtain a `connectionId`. |
| `remote_save_connection` | Write (credential prompt + test) | Add or update a saved SSH / MySQL / PostgreSQL / Redis / S3 connection. Omit `connectionId` to add; pass it to update only the fields you send (`kind` must match and cannot change; omitted fields keep existing values; omitted secrets reuse keychain values, and prompts open only when new credentials are needed). The connection is tested and saved only after the test passes. |
| `ssh_exec` | Read/write | Run a command on an SSH connection; writes require confirmation. `timeoutSec` 1..3600. |
| `ssh_upload` | Write (confirm) | Upload one local file via built-in `ssh2` SFTP to a remote SSH path; relative local paths resolve under the current workspace; rejected on read-only connections. `timeoutSec` 1..3600, default 300. |
| `ssh_download` | Read (writes local, confirm) | Download one remote SSH file via built-in `ssh2` SFTP to a local path; relative local paths resolve under the current workspace; allowed on read-only connections but still requires confirmation. `timeoutSec` 1..3600, default 300. |
| `db_query` | Read/write | Run SQL on MySQL / PostgreSQL connections; write SQL requires confirmation. `maxRows` 1..200. |
| `db_schema` | Read-only | List tables or inspect columns for MySQL / PostgreSQL. |
| `db_export` | Read (writes local file, confirm) | Export a saved MySQL / PostgreSQL connection to a single `.sql` file (whole database, or a `tables` subset of up to 200 table names). Read-only operation that writes a local file and requires confirmation under the current approval policy; allowed on read-only connections. `localPath` is optional (relative to the workspace; defaults to `db-export-YYYYMMDD-HHMMSS-<4-hex>.sql`); `includeSchema` / `includeData` default to `true`; `timeoutSec` 1..3600, default 600; 1 GiB file limit; refuses to overwrite existing files. |
| `db_import` | Write (human review only, no AI approver) | Import a local `.sql` file into a saved MySQL / PostgreSQL connection by streaming, splitting, and executing statements one by one; stops on the first error. It never uses the approval model: when authorization is needed it goes directly to human confirmation, while stored "Always allow" rules and the "Always allow" button work like other operations. Rejected on read-only connections. A preflight scan reports size, statement count, category counts, and destructive statements before confirmation; reports the failed statement number and line on error; rejects PostgreSQL `COPY ... FROM stdin` and psql meta commands; 1 GiB file / 64M-character statement limits; file contents never enter tool results, snapshots, the operation stream, or audit. |
| `redis_command` | Read/write | Run one Redis command with `args` as `[command, ...args]`; whitelisted read-only commands skip confirmation, others require it; subscription/blocking/transaction commands are rejected. |
| `s3_list` | Read-only | List objects in an S3 bucket (`prefix`, `maxKeys` 1..200, `startAfter`). |
| `s3_stat` | Read-only | Inspect object size, ETag, Content-Type, and last modified time. |
| `s3_read` | Read-only | Range-read an object (`offset`, `maxBytes` 1..65536); valid UTF-8 returns text, otherwise a hex preview of up to 256 bytes. |
| `s3_write` | Write (confirm) | Write a UTF-8 text object (up to 256K characters), optionally with `contentType`. |
| `s3_delete` | Write (confirm) | Delete a single S3 object. |
| `s3_presign` | Read-only | Generate a presigned URL for GET/HEAD (default GET, `expiresIn` 60..604800 seconds). |

## Requirements

- **OpenCode Desktop 2.6.x** (plugin contract `1.22`; verified on 2.6.7).
- **SSH / SFTP / SSH tunnels**: handled by the built-in `ssh2` driver; no system `ssh`/`scp` or OpenSSH installation is required.
- **MySQL / PostgreSQL / Redis / S3**: no `mysql.exe`, `psql`, `redis-cli`, `aws`, or `mc` installation is required; they run on the Bun runtime bundled with OpenCode server.
- **Node.js >= 20** is required only for development and tests.

## Installation

### Option 1: Install from npm (recommended)

Published on npm: <https://www.npmjs.com/package/opencode-remote-ops>

```bash
opencode plugin add opencode-remote-ops@latest
```

`@latest` checks for updates on startup; you can also pin a version (for example `opencode-remote-ops@0.10.0`) or update manually with `opencode plugin update`.

Or add it directly to `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-remote-ops"]
}
```

### Option 2: Local plugin directory (clone the repository)

Place this repository in OpenCode's local plugin directory with the directory name `opencode-remote-ops`:

```bash
# macOS / Linux / Git Bash
mkdir -p ~/.config/opencode/plugins
git clone https://github.com/daemtri/opencode-remote-ops.git ~/.config/opencode/plugins/opencode-remote-ops
cd ~/.config/opencode/plugins/opencode-remote-ops
npm install --omit=dev
```

```powershell
# Windows PowerShell
$dir = "$env:USERPROFILE\.config\opencode\plugins\opencode-remote-ops"
New-Item -ItemType Directory -Force (Split-Path $dir) | Out-Null
git clone https://github.com/daemtri/opencode-remote-ops.git $dir
Set-Location $dir
npm install --omit=dev
```

After installing or updating (for local checkouts, run `npm install --omit=dev` again after `git pull`):

1. Restart OpenCode Desktop, or click **Reload** in **Settings → Extensions → Plugins** (re-discover local plugins).
2. If the **"Enable plugin Remote Ops?"** capability prompt appears, click **Enable**.
3. Confirm the plugin is loaded with `opencode api plugin.list` (on Windows Desktop you can use `opencode-cli.exe api plugin.list` from the installation directory).

The output should include `id: "remote-ops"`, `features: { server: true, gui: true }`, and `state.status: "active"`.

> To update a local checkout, run `git pull` in the plugin directory, then restart or reload the plugin. Overwriting GUI files in place while Desktop is running may not reload the GUI half.

## Usage

### 1. Create a connection

Open the **Remote Ops** panel on the right, switch to **Connections**, and click **New connection** (or run `Remote Ops: Manage connections` from the command palette).

| Type | Fields | Notes |
|---|---|---|
| **SSH** | Host, port, username, auth method (PEM key / password), optional passphrase | Default port 22. |
| **MySQL / PostgreSQL** | Host, port, database, username, password, optional SSH tunnel | Default ports 3306 / 5432. |
| **Redis** | Host, port (default 6379), database index (default 0), optional username, optional password, optional SSH tunnel | Requires Redis 7.2+. |
| **S3** | Optional Endpoint, Region (default `us-east-1`), Bucket, Access Key ID, Secret Access Key, optional Session Token, Virtual Hosted Style | Connects directly to Endpoint; no SSH tunnel. |

S3 configuration tips:

- **AWS S3**: leave Endpoint empty and set Region to the AWS region; enable Virtual Hosted Style depending on how you access the bucket.
- **Alibaba Cloud OSS**: set Endpoint to `https://oss-cn-shanghai.aliyuncs.com` (replace with your region), Region to `oss-cn-shanghai`, and **enable Virtual Hosted Style** (access via `<bucket>.oss-cn-shanghai.aliyuncs.com`).
- **MinIO / R2 / other S3-compatible services**: set Endpoint to the provider's `https://...` URL and choose Virtual Hosted Style according to the provider's documentation.

Other rules:

- Connection names must be unique within the same type (SSH / MySQL / PostgreSQL / Redis / S3), ignoring surrounding whitespace and case; the same name is allowed across different types.
- Leaving a sensitive field blank while editing keeps its existing value; deleting a connection also deletes its keychain secrets.
- Enabling **Read-only connection** rejects writes for that connection outright without a confirmation prompt.
- There are no manual connect/disconnect buttons: AI tool calls connect automatically, and the panel only reports connection status.

### 2. Let AI operate

AI first calls `remote_list_connections` to obtain a `connectionId`, then calls the appropriate tool. Examples:

- SSH: `ssh_exec(connectionId, command, timeoutSec?)`
- SSH files: `ssh_upload(connectionId, localPath, remotePath, timeoutSec?)`, `ssh_download(connectionId, remotePath, localPath, timeoutSec?)`
- Database: `db_query(connectionId, sql, maxRows?)`, `db_schema(connectionId, table?)`, `db_export(connectionId, localPath?, tables?, includeSchema?, includeData?, timeoutSec?)`, `db_import(connectionId, localPath, timeoutSec?)`
- Redis: `redis_command(connectionId, args, timeoutSec?)`, e.g. `["GET", "key"]`
- S3: `s3_list(connectionId, prefix?, maxKeys?, startAfter?, timeoutSec?)`, `s3_read(connectionId, key, offset?, maxBytes?, timeoutSec?)`, `s3_presign(connectionId, key, method?, expiresIn?, timeoutSec?)`
- Connection: `remote_save_connection(kind, name, ...)` to add (omit secrets the user did not provide directly; the plugin prompts in a secure dialog or opens a prefilled form for SSH keys), or `remote_save_connection(connectionId, kind, ...)` to update only the fields you send (omitted fields keep existing values, omitted secrets reuse keychain values, prompts open only when new credentials are needed); the connection is saved only after the connection test passes.

Depending on the effective approver and scope, operations run directly, are reviewed by the configured approval model (auto-approval), or open a confirmation prompt and run only after choosing **Run**. The host permission prompt (in-app dock or OS background notification) offers **Always allow**, configured by Always allow storage in Settings: **Host default (project)** relies on OpenCode's project-level saved approval, while **Current session only** writes an allow rule into the current session's permissions (new sessions ask again; matching session rules skip both human confirmation and the approval model). Read and write scopes never unlock each other, and read-only connections still reject writes before any approval check. The fallback confirmation dialog offers **Always allow** only in session mode. Auto-approval may approve low-risk operations automatically; high-risk operations or review failures open a confirmation dialog that shows the reason. Clicking **Deny** or the dialog's close button records the denial in the audit log; clicking outside or pressing Esc keeps the confirmation open.

### 3. Panel and audit

- **Main panel**: connection status summary, a single toggle button switching between the operation stream and Connections, current-session operation filters by connection / writes only, clear display, and a Settings button that opens the Remote Ops settings page directly.
- **Connections view**: search by name, host, or tag; filter by protocol and tags; connection cards show type badges, target addresses, and tags; edit/delete (delete asks for confirmation), with a separate new/edit dialog and a Settings button that opens the Remote Ops settings page directly.
- **Remote Ops settings page**: the Settings buttons in the main panel footer and connection manager footer open the plugin's official OpenCode settings page directly via `Layout.OpenSettings("remote-ops")` (no separate settings dialog). It provides global approver (human / automatic), approval scope (writes only / all operations), Always allow storage (host default project-level / current session only), approval model (shown for automatic approval), toggle "Save redacted output summary in audit", and clear audit records (with confirmation). The plugin no longer stores or lists remembered approvals; project-level saved approvals are managed by OpenCode, and session rules live in the session.
- **Clear** in the operation stream only clears the current session's in-memory display (including its subagent sessions) and resets its filters; it does not delete audit entries. By default each session keeps the latest 200 operations (the global cap follows the per-session setting) and audit retains the latest 500 entries; both can be changed in Settings (operations per session: 100/200/500/1000; audit entries: 200/500/1000/2000), and lowering a limit trims existing history immediately.

### 4. Account import/export

The Remote Ops settings page includes an **Account import/export** section. **Export** opens a selection dialog (all exportable connections are selected by default; selecting a tunneled DB/Redis connection auto-selects and locks its SSH connection; connections with an unresolvable tunnel are blocked). Confirm to enter the encryption passphrase twice (8–1024 characters), then the envelope is saved to Downloads as `remote-ops-accounts-YYYYMMDD-HHMMSS.json`. The file contains private keys and passwords; keep it and its passphrase safe.

**Import** picks an export JSON file, prompts for its passphrase, and shows a preview with each connection's name, type, target, whether credentials are included, and status (new, same-name conflict, or invalid with reason). Choose **Skip existing (keep local)** or **Overwrite existing**; overwriting keeps the local connection ID and position, disconnects an active runtime, and fully replaces metadata and credentials (absent optional or old-auth secrets are cleared). Existing host saved approvals or session rules are not cleared by the plugin. Invalid entries are skipped, failures are reported in the settings notice, and import never tests or auto-connects connections.

### 5. SQL file export/import

**Export** (`db_export`) writes a single plaintext UTF-8 `.sql` file from a saved MySQL / PostgreSQL connection, with structure and data by default. `localPath` is optional: relative paths resolve under the current workspace, and omitting it (or passing an empty string) creates `db-export-YYYYMMDD-HHMMSS-<4-hex>.sql` in the workspace root. `tables` (up to 200 table names) limits the export to that table subset; otherwise the whole current database (PostgreSQL: current schema) is exported. `includeSchema` and `includeData` default to `true` and at least one must stay `true`; `timeoutSec` is 1..3600 seconds (default 600). Existing target files are never overwritten: output goes to a temporary file first and is atomically renamed on success. MySQL output includes session `SET` headers/footers, `SHOW CREATE TABLE`, and — for whole-database schema exports — views, routines, triggers, and events; PostgreSQL output wraps the dump in `BEGIN;`/`COMMIT;` and includes enums, sequences, tables, constraints/indexes, and comments in the current schema (functions, views, and triggers are included for whole-database schema exports). The tool returns only the file path, byte count, and table/row/statement statistics, never SQL content.

**Import** (`db_import`) streams a UTF-8 `.sql` file (relative paths resolve under the current workspace, which is required for relative paths) and executes statements one by one against the connection, stopping at the first error. Before any confirmation prompt, a preflight scan validates the file (regular file, ≤ 1 GiB, strict UTF-8 without NUL, statements ≤ 64M characters, non-empty) and builds a summary shown in the confirmation dialog and operation stream: file path and size, total statements, counts by category (CREATE / INSERT / ALTER / DROP / TRUNCATE / DELETE / UPDATE / SELECT / other), and the number of destructive statements (DROP, TRUNCATE, DELETE, ALTER). PostgreSQL `COPY ... FROM stdin` data blocks and psql meta commands (such as `\connect`, `\restrict`, `\.`) are rejected during preflight with a line number. **Imports never use the approval model**: when authorization is needed they go directly to human confirmation, and stored "Always allow" rules (host saved approvals or session rules) and the "Always allow" choice work like other operations; read-only connections reject imports before preflight. On failure the result reports the failed statement number, its starting line, and the executed count; the database error is redacted (credentials removed) and truncated to ≤ 1000 characters, and the plugin never appends SQL statement text. The file is re-validated at execution time in case it changed after confirmation. On success the tool returns only path, bytes, statement/executed/affected-row counts — never SQL content.

## Security model

- **Credentials live only in the OS keychain** (Windows Credential Manager / macOS Keychain / Linux Secret Service). Stores contain only non-sensitive connection metadata (id, name, type, tags, read-only flag, target, `sshTunnel`, non-sensitive Redis/S3 fields, etc.), audit entries, and settings; the plugin stores no approval grants.
- **AI never sees credentials**: for built-in driver probes/operations, the GUI passes the password, private key, or S3 secret transiently to the server process over local RPC (`dbRun` / `redisRun` / `s3Run` / `ssh*`); secrets are released after completion/timeout/cancel, never written to disk, logs, or audit, and error messages are redacted.
- **Same-machine check**: built-in drivers are enabled only when `Servers.Endpoint().sameMachine === true`; if it cannot be confirmed or the server is remote, connections fail closed instead of falling back to system clients.
- **Automatic connection**: the first AI use of a saved connection connects automatically; writes still require confirmation first. Connection failures show a redacted error and retry on the next AI operation.
- **Write confirmation and read-only**: `classifyCommand` / `classifySql` / `classifyRedisCommand` conservatively treat unknown operations as writes/sensitive; `s3_write` / `s3_delete` always require confirmation. Read-only classification is a confirmation policy, not a sandbox; use least-privilege accounts.
- **Approval approver and scope**: who approves is configured globally (human or the configured model), while the approval scope (follow global setting, writes only, or all operations) is set on each connection and globally; inherit uses global, otherwise the stricter scope applies. Auto-approval calls the configured model through the server plugin's stateless `experimental.generate` API (no session history or tools) using only operation metadata and redacted command/SQL details, never credentials. The model may approve low-risk operations automatically but never denies on the user's behalf: high-risk results, missing model, timeout, RPC error or malformed output open manual confirmation with the reason shown in the dialog; read-only connections still reject writes outright. The confirmation reason is requested in the OpenCode interface language.
- **Always allow storage**: the plugin keeps no approval grants. In **Host default (project)** mode, **Always allow** passes the scope key (`connectionId|tool|read` or `connectionId|tool|write`) as both `resources` and `save`, so OpenCode stores its project-level saved approval; the evaluate hook leaves host `allow` decisions intact (configured `remote_ops` allow rules also pass) while forcing `forceManual` operations such as `db_import` to `ask`. In **Current session only** mode, **Always allow** (host prompt or fallback dialog) writes `{ action: "remote_ops", resource: scopeKey, effect: "allow" }` into `Session.Info.permissions` via `ctx.session.update`; approval checks read the session rules first and skip human/AI approval on an exact match; the evaluate hook only lets matching session rules through and forces `ask` otherwise. Read and write scopes never unlock each other; read-only connections reject writes before any check; old `approvals` store data is not migrated.
- **Redis**: whitelisted read-only commands skip confirmation; subscription/blocking/transaction-control commands are rejected; password may be empty.
- **S3**: Secret Access Key / Session Token are stored in the keychain; S3 credential patterns and `X-Amz-Signature` / `X-Amz-Credential` / `X-Amz-Security-Token` are redacted in summaries/audit; the presigned URL returned by `s3_presign` is shown as requested, while audit summaries still redact it. S3 clients receive explicit options and do not read `S3_*` / `AWS_*` environment variables or `cwd .env`.
- **SSH**: connection details and per-operation credentials are passed transiently to the server-side built-in `ssh2` driver over local RPC (same-machine server only); host keys are verified against the plugin data directory's `known_hosts`, with accept-new for unknown hosts written back; no temporary private key files and no system OpenSSH.
- **SSH file transfer**: uses built-in `ssh2` SFTP (no local `scp`); uploads write remotely, require confirmation, and are rejected on read-only connections; downloads read remotely and write locally, require confirmation, and are allowed on read-only connections; relative local paths resolve under the current workspace and the confirmation dialog shows the full local/remote paths; single files only.
- **SQL file export/import**: `db_import` never uses the approval model — when authorization is needed it goes directly to human confirmation, and "Always allow" follows the same storage/session rules as other operations (`save` is sent, session rules can short-circuit, and the fallback dialog follows `allowAlways`); read-only connections reject imports before preflight. the plugin never writes SQL file contents (import statements/data rows and exported SQL) into tool results, snapshots, operation-stream `summary`/`command`/`stdout`/`stderr`, audit records (including output summaries), notifications, or its own error messages; only paths, byte counts, statement/row/classification statistics, statement numbers/line numbers, and redacted errors are exposed (database-generated error messages are passed through only after credential redaction and truncation), and preflight errors contain no SQL text. Export writes a plaintext UTF-8 `.sql` file to the chosen workspace path and refuses to overwrite existing files; keep exported files safe yourself. Both tools run only through the same-machine built-in driver, require a saved connection, and need a workspace directory for relative or default paths.
- **Audit redaction**: covers common password/token/URL credentials, PEM key blocks, SQL `IDENTIFIED BY`, Redis auth arguments, AWS/S3 credentials, and presigned URL query signatures.
- **Account import/export**: export files are encrypted with a user passphrase (scrypt N=32768/r=8/p=1 + AES-256-GCM with an authenticated header) and contain only ciphertext plus format/KDF metadata. The passphrase is never stored, logged, audited, or placed in snapshots or notices; plaintext credentials exist only in the OS keychain, app-half memory (cleared after finish/cancel/failure), and transient local RPC arguments to server `vaultSeal`/`vaultOpen` (`node:crypto`), which are called only after the GUI confirms `Servers.Endpoint().sameMachine === true`. The window half never reads keychain plaintext, and the import preview snapshot contains no credentials or file paths. Export/import write no audit entries and expose no AI tools.

## Known limitations

- **SSH**: the built-in `ssh2` driver does not read `~/.ssh/config`, use ssh-agent, ProxyJump, or hardware keys; file transfer supports single-file SFTP only.
- **Redis**: relies on native `Bun.RedisClient` and requires Redis 7.2+; no Sentinel, Cluster, TLS settings, pub/sub/blocking consumption, or transactions; single-command mode only.
- **S3**: no bucket create/delete, cross-bucket operations, multipart large uploads, binary writes, copy/move, versioning/ACL/tags/SSE, custom TLS CA, or SSH tunnel; `s3_read` returns at most 64KB by default, `s3_write` accepts up to 256K characters, and `s3_presign` supports GET/HEAD only. `Bun.S3Client` has no close/abort API, so an underlying HTTP request may finish server-side after timeout/cancel.
- **MySQL**: direct remote MySQL 8 connections using `caching_sha2_password` without TLS may fail because `allowPublicKeyRetrieval` is deliberately disabled to avoid RSA public-key substitution; use an SSH tunnel or a `mysql_native_password` account. No TLS CA UI is provided.
- **Read-only classification**: heuristic whitelist only; it decides whether confirmation is required, not a sandbox. Read-only connections reject write-classified operations, but read operations may still read sensitive data and show it to AI. AI auto-approval is an advisory check, not a guarantee, and sends operation details (not credentials) to the selected model provider.
- **Multi-workspace**: without a window polling, jobs fail after the unclaimed timeout and ask the user to open the panel.
- **Account import/export**: requires a local (same-machine) OpenCode server; exports always go to Downloads (no save-location picker) and use the fixed `.json` encrypted envelope format; a forgotten passphrase cannot be recovered; plaintext export is not offered; global settings, host saved approvals, session rules, audit entries, and known_hosts are not transferred; imports never test connections (verify them separately).
- **SQL file export/import**: no `mysqldump` / `pg_dump` / `mysql` / `psql` CLIs are used (built-in driver only); PostgreSQL `COPY ... FROM stdin` blocks and psql meta commands are rejected (use `pg_dump --inserts` or this plugin's `db_export` output instead); MySQL spatial/unknown column types (`geometry`, `point`, etc.) make data export fail with an error naming the table and column (schema-only export with `includeData=false` works); MySQL DDL implicit commits mean a failed import may leave earlier statements applied; PostgreSQL schema export fails when a column uses a non-enum user-defined type (domain/composite/range) (data-only export with `includeSchema=false` works), selecting a partitioned table in `tables` errors while whole-database export silently excludes partitioned tables, and materialized-view data is not exported (materialized views are exported as definition only with `WITH NO DATA`); only the current schema is exported/imported (no cross-schema support); large tables without a primary key use slower `LIMIT`/`OFFSET` pagination (MySQL consistent snapshots require InnoDB); existing export files are never overwritten; export files are plaintext SQL with no compression or encryption; files are limited to 1 GiB and single statements to 64M characters; there are no GUI buttons for manual export/import (AI tools only); an import has no "continue on error" or statement-level retry mode; a saved connection and a workspace directory (for relative/default paths) are required; MySQL views are exported before routines in the generated order, so a view that calls a stored function may require routines to be created first on import.
- **Compatibility**: verified on OpenCode Desktop 2.6.7 (Bun 1.4.4) on Windows; POSIX private-key permissions and Keychain/Secret Service backends on macOS/Linux are implemented to the service contract but have not been individually verified on those platforms.

## Project structure

```text
src/
  index.js              server plugin entry (@opencode/plugin)
  server.js             tool registration, RPC, job queue/timeouts/formatting
  lib/
    approval.js         approval prompt construction and strict verdict parsing
    classify.js         SSH/SQL/Redis read-write classification
    db-driver.js        Bun.SQL built-in driver (MySQL/PostgreSQL)
    redis-driver.js     Bun.RedisClient built-in driver
    s3-driver.js        Bun.S3Client built-in driver
    ssh-driver.js       ssh2 built-in driver (SSH exec/SFTP/tunnels)
    sql-dump.js         SQL export dialect helpers (identifiers/literals/INSERT/header/footer)
    sql-file.js         streaming SQL file splitter, classifier, and preflight scanner
    vault-crypto.js     scrypt + AES-256-GCM account export envelope
    parse.js            result formatting and truncation
    jobs.js             job queue
    schema-sql.js       schema SQL builder
    secrets.js          private key chunking
gui/
  plugin.toml           GUI manifest (contract 1.22, capabilities: secrets/server-rpc)
  app.js                app half: connections/tunnels/credentials/audit/RPC polling/drivers
  init.js               window half: panel, connection manager, settings page entry, confirm dialogs
  locales/              zh / zht / en / ja / ko / de / es / fr interface catalogs (follow OpenCode language)
  lib/                  GUI CJS logic (secrets/redact/audit/commands/schema/parse/messages/vault)
test/                   unit tests and host simulation tests (444 tests, 26 files)
test-support/           test helpers (I18n mock)
docs/                   design specs and implementation plans
```

## Development and testing

```bash
npm test
# or
node --test
```

Tests cover read/write classification, built-in drivers (including real-Bun S3 environment isolation regressions and ssh2 host-key/exec/SFTP/tunnel drivers), RPC validation/redaction, GUI connection model and forms, add/update connection credential prompts, edit-form assist and form save guard, approval approver/scope and model verdict handling, approval memory modes (host saved approvals and session permission rules), localization and message catalogs, and host-simulated execution/confirmation/cancellation/audit. SQL file export/import tests cover the streaming splitter/classifier/preflight scanner, dialect dump helpers, driver export/import behavior, RPC/tool validation, and GUI preflight, human-confirmation routing and always-allow handling for imports. Currently `444/444` tests pass. Account import/export tests cover the vault crypto envelope, partial export selection, import preview validation, and host-simulated apply/rollback.

```bash
node --check src/server.js
node --check src/lib/s3-driver.js
node --check src/lib/ssh-driver.js
node --check src/lib/vault-crypto.js
node --check src/lib/sql-file.js
node --check src/lib/sql-dump.js
node --check gui/app.js
node --check gui/init.js
node --check gui/lib/vault.js
```

### Local RPC methods (developer reference)

The GUI and server halves communicate over the `remoteops` RPC:

- `poll` / `finish`: job claiming and result reporting
- `driverStatus`: detect built-in driver availability (`mysql`/`postgres`/`redis`/`s3`/`ssh`)
- `dbRun` / `dbCancel`: MySQL/PostgreSQL queries
- `dbImportScan` / `dbExportRun` / `dbImportRun`: SQL file preflight scan and export/import runs (via `operationStart`/`operationPoll`; export/import cancellation uses `dbCancel`; preflight scanning is not cancellable)
- `redisRun` / `redisCancel`: Redis commands
- `s3Run` / `s3Cancel`: S3 object operations
- `sshProbe` / `sshExec` / `sshTransfer` / `sshCancel`: SSH probe, command execution and SFTP transfers
- `sshTunnelStart` / `sshTunnelStop` / `sshTunnelStatus`: SSH local port forwarding tunnels
- `vaultSeal` / `vaultOpen`: seal an account export payload / read and decrypt a passphrase-encrypted account export file (server `node:crypto`; same-machine only)

## Contributing

Issues and pull requests are welcome. Before submitting:

1. Run `node --test` and make sure all tests pass.
2. Keep third-party runtime dependencies to `ssh2` (and `@opencode/plugin` for package metadata); do not invoke external CLIs for database/Redis/S3/SSH operations.
3. Never write credentials into Stores, logs, test snapshots, or documentation.
4. Keep UI copy concise: functional labels, status, and error messages only.
5. Update all language READMEs together when changing major features.

## License

Licensed under the [MIT License](LICENSE).
