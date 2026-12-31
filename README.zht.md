# opencode-remote-ops

**OpenCode Desktop 遠端操作外掛**：在右側面板管理 SSH、MySQL、PostgreSQL、Redis 與 S3 連線，讓 AI 透過受控工具執行遠端操作。

[English](README.md) | [简体中文](README.zh.md) | 繁體中文 | [日本語](README.ja.md) | [한국어](README.ko.md) | [Deutsch](README.de.md) | [Español](README.es.md) | [Français](README.fr.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## 功能特性

- **帳號匯入匯出**：在 Remote Ops 設定頁可將全部或勾選的部分連線（SSH / MySQL / PostgreSQL / Redis / S3）連同系統鑰匙圈憑證（SSH 私密金鑰/金鑰口令/SSH 密碼、DB/Redis 密碼、S3 Secret Access Key/Session Token）匯出為口令加密的 JSON 檔案（scrypt + AES-256-GCM）並儲存到下載目錄；勾選使用 SSH 通道的 DB/Redis 連線會自動包含並鎖定其 SSH 連線。匯入顯示不含憑證的預覽，並對同類型同名連線選擇略過或覆寫（覆寫會中斷連線並完整替換中繼資料與憑證）；需要本機 OpenCode server。
- **統一的連線管理**：側邊面板可在「操作串流 / 連線管理」間切換；連線管理支援依名稱/主機/標籤搜尋、依協定與標籤篩選，SSH、MySQL、PostgreSQL、Redis、S3 集中管理，新增/編輯使用獨立彈窗；支援連線審批範圍（跟隨全域設定，預設 / 僅寫入操作 / 所有操作；跟隨全域時使用全域範圍，否則取較嚴格的一項）、全域審批方式（人工 / 自動審批模型）、唯讀連線與自動連線。
- **多語言介面**：介面文字跟隨 OpenCode 的語言設定，內建簡體中文、繁體中文、English、日本語、한국어、Deutsch、Español、Français；其他語言回退英文，切換語言時面板與彈窗即時重新整理。
- **AI 工具整合**：提供新增/修改連線（缺少憑證時以安全彈窗收集、儲存前必須測試通過）、SSH 執行、SSH 檔案上傳/下載、SQL 查詢、SQL 檔案匯出/匯入（將整庫或指定資料表匯出為 `.sql` 檔案；匯入 `.sql` 檔案需要授權時不走審批模型、直接人工確認）、資料表結構檢視、Redis 命令與 S3 物件操作共 16 個工具；並註冊簡短的 `remote-ops` skill，提示 AI 在使用者提到區域網路/遠端伺服器、資料庫或已儲存連線時先呼叫 `remote_list_connections`。
- **內建驅動程式**：server 半邊使用 OpenCode Desktop 內建 Bun 執行階段的 `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client`，SSH / SFTP / SSH 通道使用 `ssh2` 套件（不呼叫本機 `ssh`/`scp`）；不需要安裝資料庫用戶端、Redis 用戶端、AWS CLI 或 OpenSSH。
- **憑證安全**：私鑰、密碼、S3 Secret Access Key / Session Token 只儲存在 OS 鑰匙圈；不寫入 Store、日誌、稽核或工具結果。
- **寫入操作確認**：寫入命令、寫入 SQL、Redis 寫入/敏感命令、S3 寫入與刪除預設會彈出人工確認；「始終允許」由外掛之外儲存：**宿主預設（專案層級）** 依賴 OpenCode 的專案層級 saved approval，**僅目前工作階段** 會把授權寫入目前工作階段權限（新工作階段重新確認；兩種模式的授權都不會寫入外掛 Store）；唯讀連線仍直接拒絕寫入操作。
- **即時操作串流與稽核**：右側面板依目前工作階段顯示操作狀態、耗時與輸出（包含其子代理工作階段）；支援依連線/僅看寫入篩選；執行中的操作可在操作串流中手動終止（終止按鈕或右鍵選單），寫入操作終止前會再次確認且終止不會回滾已執行的內容；稽核記錄經遮蔽處理並保留最近 500 筆。
- **明確的安全邊界**：資料庫/Redis/S3 內建驅動程式僅在 server 與桌面同機且執行階段支援時啟用（fail-closed）；S3 忽略環境變數憑證。

## 支援的工具

| 工具 | 讀/寫 | 說明 |
|---|---|---|
| `remote_list_connections` | 唯讀 | 列出已儲存連線的安全中繼資料，供 AI 取得 `connectionId`。 |
| `remote_save_connection` | 寫入（憑證彈窗 + 測試） | 新增或修改已儲存的 SSH / MySQL / PostgreSQL / Redis / S3 連線；不傳 `connectionId` 為新增，傳入為修改（`kind` 必填且不可更改，只更新傳入欄位，未傳欄位保持原值，省略/留空敏感欄位沿用鑰匙圈舊值，僅缺新憑證時彈窗/開啟預填編輯表單）；連線必須測試通過才會儲存。 |
| `ssh_exec` | 讀/寫 | 在 SSH 連線執行命令；寫入命令需確認。`timeoutSec` 1..3600。 |
| `ssh_upload` | 寫入（需確認） | 透過內建 `ssh2` SFTP 將本機單一檔案上傳至 SSH 遠端路徑；相對本機路徑基於目前工作區；唯讀連線拒絕。`timeoutSec` 1..3600，預設 300。 |
| `ssh_download` | 讀取（寫入本機，需確認） | 透過內建 `ssh2` SFTP 將 SSH 遠端單一檔案下載至本機路徑；相對本機路徑基於目前工作區；唯讀連線允許但仍需確認。`timeoutSec` 1..3600，預設 300。 |
| `db_query` | 讀/寫 | 在 MySQL / PostgreSQL 連線執行 SQL；寫入 SQL 需確認。`maxRows` 1..200。 |
| `db_schema` | 唯讀 | 檢視 MySQL / PostgreSQL 資料表列表或資料表欄位。 |
| `db_export` | 讀取（寫入本機檔案，需確認） | 將已儲存的 MySQL / PostgreSQL 連線匯出為單一 `.sql` 檔案（整庫或 `tables` 指定的最多 200 個資料表子集）；唯讀操作但會寫入本機檔案，依目前審批策略確認，唯讀連線允許。`localPath` 選填（相對路徑基於工作區；預設產生 `db-export-YYYYMMDD-HHMMSS-<4位十六進位>.sql`）；`includeSchema` / `includeData` 預設皆為 `true`；`timeoutSec` 1..3600，預設 600；單檔上限 1 GiB；不覆寫現有檔案。 |
| `db_import` | 寫入（僅人工審核，不走審批模型） | 將本機 `.sql` 檔案串流切分並逐條匯入已儲存的 MySQL / PostgreSQL 連線，遇錯即停。需要授權時不走審批模型，直接進入人工確認；已儲存的「始終允許」規則與「始終允許」按鈕與其他操作一致。唯讀連線直接拒絕。確認前預檢掃描並顯示檔案大小、語句總數、分類計數與破壞性語句數量；失敗回傳語句序號與行號；不支援 PostgreSQL `COPY ... FROM stdin` 與 psql 中繼命令；檔案上限 1 GiB、單一語句 64M 字元；檔案內容不進入工具結果、快照、操作串流或稽核。 |
| `redis_command` | 讀/寫 | 執行單一 Redis 命令，`args` 為命令名稱與參數陣列；白名單唯讀命令免確認，其餘需確認；拒絕訂閱/阻塞/交易命令。 |
| `s3_list` | 唯讀 | 列出 S3 Bucket 物件（`prefix`、`maxKeys` 1..200、`startAfter`）。 |
| `s3_stat` | 唯讀 | 檢視物件大小、ETag、Content-Type 與修改時間。 |
| `s3_read` | 唯讀 | 範圍讀取物件（`offset`、`maxBytes` 1..65536）；有效 UTF-8 傳回文字，否則傳回最多 256 位元組十六進位預覽。 |
| `s3_write` | 寫入（需確認） | 寫入 UTF-8 文字物件（最多 256K 字元），可選 `contentType`。 |
| `s3_delete` | 寫入（需確認） | 刪除單一 S3 物件。 |
| `s3_presign` | 唯讀 | 產生 GET/HEAD 預先簽署 URL（預設 GET，`expiresIn` 60..604800 秒）。 |

## 環境需求

- **OpenCode Desktop 2.6.x**（外掛契約 `1.22`，已於 2.6.7 驗證）。
- **SSH / SFTP / SSH 通道**：由內建 `ssh2` 驅動程式提供，不依賴系統 `ssh`/`scp`，不需要安裝 OpenSSH。
- **MySQL / PostgreSQL / Redis / S3**：無需安裝 `mysql.exe`、`psql`、`redis-cli`、`aws` 或 `mc`；由 OpenCode server 內建的 Bun 執行階段驅動。
- 僅開發與測試需要 **Node.js >= 20**。

## 安裝

### 方式一：透過 npm 安裝（推薦）

已發布至 npm：<https://www.npmjs.com/package/opencode-remote-ops>

```bash
opencode plugin add opencode-remote-ops@latest
```

`@latest` 會在 OpenCode 啟動時自動檢查更新；也可以固定版本（如 `opencode-remote-ops@0.10.0`）或透過 `opencode plugin update` 手動更新。

也可以直接寫入 `opencode.jsonc`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-remote-ops"]
}
```

### 方式二：本機外掛目錄（複製儲存庫）

將專案放到 OpenCode 的本機外掛目錄，目錄名稱維持 `opencode-remote-ops`：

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

安裝或更新後（本機複製更新後需再次執行 `npm install --omit=dev`）：

1. 重新啟動 OpenCode Desktop，或在 **設定 → 擴充功能 → 外掛** 中點擊 **重新載入**（重新探索外掛）。
2. 如彈出「啟用外掛 Remote Ops？」能力確認，請點擊 **啟用**。
3. 在 OpenCode CLI 中確認外掛已載入：`opencode api plugin.list`（Windows 桌面版可使用安裝目錄下的 `opencode-cli.exe api plugin.list`）。

輸出應包含 `id: "remote-ops"`、`features: { server: true, gui: true }` 與 `state.status: "active"`。

> 更新本機目錄時，請在外掛目錄執行 `git pull`，接著重新啟動或重新載入外掛。GUI 半邊執行中時原地覆寫檔案不一定會重新載入。

## 使用

### 1. 建立連線

開啟右側 **「遠端操作」** 面板，切換到 **連線管理**，點擊 **新增連線**（也可在命令面板執行 `Remote Ops: 管理連線`）。

| 類型 | 欄位 | 說明 |
|---|---|---|
| **SSH** | 主機、連接埠、使用者名稱、驗證方式（PEM 私鑰 / 密碼）、私鑰通行碼（選填） | 預設連接埠 22。 |
| **MySQL / PostgreSQL** | 主機、連接埠、資料庫名稱、使用者名稱、密碼、SSH 通道（選填） | 預設連接埠 3306 / 5432。 |
| **Redis** | 主機、連接埠（預設 6379）、資料庫索引（預設 0）、使用者名稱（選填）、密碼（選填）、SSH 通道（選填） | 需要 Redis 7.2+。 |
| **S3** | Endpoint（選填）、Region（預設 `us-east-1`）、Bucket、Access Key ID、Secret Access Key、Session Token（選填）、Virtual Hosted Style | 直連 Endpoint，不使用 SSH 通道。 |

S3 設定提示：

- **AWS S3**：Endpoint 留空，Region 填寫 AWS 區域；是否啟用 Virtual Hosted Style 取決於存取方式。
- **阿里雲 OSS**：Endpoint 填寫 `https://oss-cn-shanghai.aliyuncs.com`（依地域替換），Region 填寫 `oss-cn-shanghai`，**開啟 Virtual Hosted Style**（使用 `<bucket>.oss-cn-shanghai.aliyuncs.com` 存取）。
- **MinIO / R2 / 其他 S3 相容服務**：Endpoint 填寫服務商提供的 `https://...` 位址，依服務商文件選擇是否開啟 Virtual Hosted Style。

其他規則：

- 同一類型（SSH / MySQL / PostgreSQL / Redis / S3）下連線名稱不可重複（忽略前後空白與大小寫）；不同類型允許同名。
- 敏感欄位在編輯時留空表示維持原值；刪除連線會一併刪除鑰匙圈中的憑證。
- 開啟「唯讀連線」開關後，該連線的寫入操作會被直接拒絕，不彈出確認。
- 介面沒有手動連線/中斷連線按鈕：AI 呼叫工具時會自動連線，面板只顯示連線狀態。

### 2. 讓 AI 操作

AI 會先呼叫 `remote_list_connections` 取得 `connectionId`，再呼叫對應工具。例如：

- SSH：`ssh_exec(connectionId, command, timeoutSec?)`
- SSH 檔案：`ssh_upload(connectionId, localPath, remotePath, timeoutSec?)`、`ssh_download(connectionId, remotePath, localPath, timeoutSec?)`
- 資料庫：`db_query(connectionId, sql, maxRows?)`、`db_schema(connectionId, table?)`、`db_export(connectionId, localPath?, tables?, includeSchema?, includeData?, timeoutSec?)`、`db_import(connectionId, localPath, timeoutSec?)`
- Redis：`redis_command(connectionId, args, timeoutSec?)`，如 `["GET", "key"]`
- S3：`s3_list(connectionId, prefix?, maxKeys?, startAfter?, timeoutSec?)`、`s3_read(connectionId, key, offset?, maxBytes?, timeoutSec?)`、`s3_presign(connectionId, key, method?, expiresIn?, timeoutSec?)`
- 新增/修改連線：`remote_save_connection(kind, name, ...)` 新增（省略使用者未直接提供的憑證欄位，由外掛彈窗/SSH 私鑰預填表單收集），或 `remote_save_connection(connectionId, kind, ...)` 修改（只傳要改欄位，省略敏感欄位沿用鑰匙圈舊值，僅缺新憑證時彈窗/開啟預填編輯表單）；連線測試通過後才會儲存。

依實際生效的審批方式與範圍，操作會直接執行、交給審批模型判斷（自動審批），或彈出確認視窗等待點擊 **執行**。宿主權限彈窗（應用內 dock 或系統背景通知）提供「始終允許」，儲存方式在設定頁「『始終允許』的儲存方式」中選擇：**宿主預設（專案層級）** 依賴 OpenCode 的專案層級已儲存授權；**僅目前工作階段** 會把 allow 規則寫入目前工作階段權限（新工作階段重新確認；命中的工作階段規則會跳過人工確認與審批模型）。讀/寫範圍互不放行，唯讀連線仍會在任何審批檢查前直接拒絕寫入操作；回退確認視窗僅在工作階段模式下提供「始終允許」。自動審批可自動批准低風險操作，遇到高風險操作或審批失敗時會彈出確認視窗並說明原因；點擊 **拒絕** 或彈窗右上角關閉按鈕會記入稽核；點擊彈窗外部或按 Esc 不會關閉確認，會繼續保持等待確認。

### 3. 面板與稽核

- **主面板**：連線狀態摘要、操作串流與連線管理之間透過單一按鈕切換、依目前工作階段顯示操作串流並支援依連線/僅看寫入篩選、清除顯示、「設定」按鈕（直接開啟 Remote Ops 設定頁）。
- **連線管理檢視**：依名稱、主機或標籤搜尋，依協定與標籤篩選；連線卡片顯示類型標籤、目標位址與標籤；支援編輯/刪除（刪除需確認），新增/編輯在獨立彈窗中完成；底部「設定」按鈕直接開啟 Remote Ops 設定頁。
- **Remote Ops 設定頁**：主面板底部與連線管理底部的設定按鈕透過 OpenCode 官方設定頁（`Layout.OpenSettings("remote-ops")`）直接開啟（不再使用獨立設定彈窗）；提供全域審批方式（人工 / 自動）、審批範圍（僅寫入操作 / 所有操作）、「始終允許」儲存方式（宿主預設專案層級 / 僅目前工作階段）、審批模型（自動審批時顯示）、開關「稽核時儲存遮蔽後的輸出摘要」與清除稽核記錄（需確認）；外掛不再儲存或列出已記住的授權，專案層級授權由 OpenCode 管理，工作階段規則隨工作階段儲存。
- 操作串流「清除」只清除目前工作階段（含其子代理工作階段）記憶體中的顯示並重設其篩選，不刪除稽核；預設每個工作階段保留最近 200 筆操作（全域上限隨各工作階段設定聯動），稽核保留最近 500 筆；可在設定中調整檔位（每工作階段操作數 100/200/500/1000，稽核筆數 200/500/1000/2000），調低會立即裁剪既有歷史。

### 4. 帳號匯入匯出

Remote Ops 設定頁提供「帳號匯入匯出」區段。點擊**匯出**會開啟連線選擇視窗（預設全選可匯出連線；勾選使用 SSH 通道的 DB/Redis 連線會自動選取並鎖定其 SSH 連線；通道目標無法解析的連線會被阻擋）。確認後兩次輸入加密口令（8–1024 個字元），隨後加密信封儲存到下載目錄，檔名為 `remote-ops-accounts-YYYYMMDD-HHMMSS.json`。檔案包含私密金鑰與密碼，請妥善保管檔案與口令。

**匯入**會先選擇匯出 JSON 檔案、輸入解密口令，再顯示預覽（每個連線的名稱、類型、目標、是否含憑證，以及狀態：新增、同名衝突或無效及原因）。可選擇**略過同名（保留本機）**或**覆寫同名**；覆寫會保留本機連線 ID 與位置、中斷作用中的執行階段、完整替換中繼資料與憑證（檔案中沒有的選用憑證或舊認證方式殘留會清除），但不會清除已有的宿主專案層級授權或工作階段規則。無效項目會被略過，失敗原因顯示在設定頁通知中；匯入從不測試或自動連線。

### 5. SQL 檔案匯出/匯入

**匯出**（`db_export`）將已儲存的 MySQL / PostgreSQL 連線匯出為單一純文字 UTF-8 `.sql` 檔案，預設包含結構與資料。`localPath` 選填：相對路徑基於目前工作區，省略（或空字串）時在工作區根目錄產生 `db-export-YYYYMMDD-HHMMSS-<4位十六進位>.sql`。`tables`（最多 200 個資料表名稱）只匯出該資料表子集；省略則匯出目前整庫（PostgreSQL 為目前 schema）。`includeSchema` 與 `includeData` 預設皆為 `true`，且至少保留一個為 `true`；`timeoutSec` 為 1..3600 秒（預設 600）。不會覆寫現有的目標檔案：先寫入暫存檔，成功後原子重新命名。MySQL 匯出包含工作階段 `SET` 頭尾、`SHOW CREATE TABLE`，整庫結構匯出還包含檢視表、常式、觸發程序與事件；PostgreSQL 匯出以 `BEGIN;`/`COMMIT;` 包裹，包含目前 schema 的 enum、序列、資料表、約束/索引與註解（函式、檢視表與觸發程序僅在整庫結構匯出時包含）。工具只回傳檔案路徑、位元組數與資料表/列/語句統計，絕不回傳 SQL 內容。

**匯入**（`db_import`）串流讀取 UTF-8 `.sql` 檔案（相對路徑基於目前工作區，使用相對路徑時必須提供工作區）並逐條執行，遇錯即停。在彈出確認視窗之前會先進行預檢掃描（一般檔案、≤1 GiB、嚴格 UTF-8 且無 NUL、單一語句 ≤64M 字元、非空），並在確認視窗與操作串流中顯示摘要：檔案路徑與大小、語句總數、各分類計數（CREATE / INSERT / ALTER / DROP / TRUNCATE / DELETE / UPDATE / SELECT / 其他）以及破壞性語句（DROP、TRUNCATE、DELETE、ALTER）數量。PostgreSQL `COPY ... FROM stdin` 資料區塊與 psql 中繼命令（如 `\connect`、`\restrict`、`\.`）會在預檢階段帶行號拒絕。**匯入從不使用審批模型**：需要授權時直接進入人工確認，已儲存的「始終允許」規則（宿主 saved approval 或工作階段規則）與「始終允許」選項與其他操作一致；唯讀連線在預檢前直接拒絕。失敗時回傳失敗語句序號、起始行號與已執行筆數；資料庫錯誤經遮蔽（去除憑證）並截斷至 ≤1000 字元，外掛不會附加 SQL 語句文字；執行時會重新驗證檔案（以防確認後檔案被替換）。成功時只回傳路徑、位元組數、語句/已執行/影響列數統計，絕不回傳 SQL 內容。

## 安全模型

- **憑證只存於 OS 鑰匙圈**（Windows Credential Manager / macOS Keychain / Linux Secret Service）。Store 只儲存非敏感連線中繼資料（id、名稱、類型、標籤、唯讀標記、目標、`sshTunnel`、Redis/S3 非敏感欄位等）、稽核與設定；外掛不儲存任何授權。
- **AI 不接觸憑證**：內建驅動程式執行探測/操作時，GUI 透過本機 RPC `dbRun` / `redisRun` / `s3Run` / `ssh*` 暫時傳遞本次密碼、私鑰或 S3 金鑰；查詢結束或逾時/取消後釋放，不寫入磁碟、不寫入日誌/稽核，錯誤訊息經遮蔽處理。
- **同機檢查**：內建驅動程式僅在 `Servers.Endpoint().sameMachine === true` 時啟用；無法確認或非同機時以 fail-closed 報錯，不回退至系統用戶端。
- **自動連線**：AI 首次使用某個連線時自動連線；寫入操作仍需先確認。連線失敗會顯示遮蔽後的錯誤，下次 AI 操作時自動重試。
- **寫入確認與唯讀**：`classifyCommand` / `classifySql` / `classifyRedisCommand` 保守地將未知操作視為寫入/敏感操作；`s3_write`/`s3_delete` 固定需要確認。唯讀分類僅為確認策略，並非沙箱，請使用最小權限帳號。
- **審批方式與範圍**：審批方式由全域設定決定（人工或自動模型），審批範圍在每個連線與全域設定中選擇（跟隨全域設定 / 僅寫入操作 / 所有操作），跟隨全域時使用全域範圍，否則取較嚴格的一項。自動審批透過 server 插件的無會話 `experimental.generate` 介面呼叫全域審批模型（無歷史、無工具），只傳送操作中繼資料與遮蔽後的命令/SQL，不傳送憑證；模型可自動批准低風險操作，但不能替人拒絕；判定為高風險、未設定模型、逾時、RPC 失敗或回傳格式錯誤時轉人工確認，並在彈窗中顯示原因；唯讀連線仍直接拒絕寫入操作。轉人工確認的原因依 OpenCode 目前介面語言回傳。
- **「始終允許」的儲存方式**：外掛不儲存授權。**宿主預設（專案層級）** 模式下，外掛把範圍鍵（`connectionId|tool|read` 或 `connectionId|tool|write`）同時作為 `resources` 與 `save`，由 OpenCode 儲存專案層級 saved approval；evaluate hook 保留宿主 `allow`（設定的 `remote_ops` allow 規則也會放行），但 `db_import` 等 `forceManual` 操作始終強制 `ask`。**僅目前工作階段** 模式下，宿主或回退視窗中的「始終允許」會透過 `ctx.session.update` 向 `Session.Info.permissions` 追加 `{ action: "remote_ops", resource: scopeKey, effect: "allow" }`；審批前讀取工作階段規則，精確命中時跳過人工確認與 AI 審批模型；evaluate hook 只放行符合的工作階段規則，其餘強制 `ask`。讀/寫範圍互不放行，唯讀連線寫入拒絕先於任何檢查；舊 `approvals` Store 資料不遷移。
- **Redis**：白名單唯讀命令免確認，其餘命令需確認；訂閱/阻塞/交易控制命令直接拒絕；密碼可為空。
- **S3**：Secret Access Key / Session Token 可選用鑰匙圈；S3 憑證模式及 `X-Amz-Signature` / `X-Amz-Credential` / `X-Amz-Security-Token` 在摘要/稽核中經遮蔽；`s3_presign` 傳回的預先簽署 URL 依請求原樣顯示，但稽核摘要仍會遮蔽。S3 用戶端明確傳入連線參數，不讀取 `S3_*` / `AWS_*` 環境變數或 cwd `.env`。
- **SSH**：連線位址與本次憑證透過本機 RPC 暫時傳給 server 端內建 `ssh2` 驅動程式（僅同機 server）；主機金鑰依外掛資料目錄 `known_hosts` 驗證，未知主機按 accept-new 寫回；不產生暫存私鑰檔案、不呼叫系統 OpenSSH。
- **SSH 檔案傳輸**：使用內建 `ssh2` SFTP（不呼叫本機 `scp`）；上傳會寫入遠端，需確認且唯讀連線拒絕；下載會讀取遠端並寫入本機，需確認但唯讀連線允許；本機相對路徑基於目前工作區解析，確認視窗顯示完整本機/遠端路徑；僅支援單一檔案。
- **SQL 檔案匯出/匯入**：`db_import` 從不使用審批模型——需要授權時直接進入人工確認，「始終允許」與其他操作遵循相同的儲存/工作階段規則（會傳 `save`、可命中工作階段規則，回退彈窗按 `allowAlways` 顯示）；唯讀連線在預檢前直接拒絕匯入。外掛不會把 SQL 檔案內容（匯入語句/資料列與匯出內容）寫入工具結果、快照、操作串流 `summary`/`command`/`stdout`/`stderr`、稽核（含輸出摘要）、通知或自身錯誤訊息；只暴露路徑、位元組數、語句/列數/分類統計、語句序號/行號與遮蔽後的錯誤（資料庫自身傳回的錯誤訊息僅經憑證遮蔽與截斷後透出），預檢錯誤不含 SQL 文字。匯出會依選定的工作區路徑寫入純文字 UTF-8 `.sql` 檔案並拒絕覆寫現有檔案，請自行妥善保管匯出檔案。匯出與匯入僅經同機內建驅動程式執行，需要已儲存連線；相對路徑或預設匯出路徑還需要工作區目錄。
- **稽核遮蔽**：涵蓋常見密碼/Token/URL 憑證、私鑰區塊、SQL `IDENTIFIED BY`、Redis 驗證參數、AWS/S3 憑證與預先簽署查詢簽章。
- **帳號匯入匯出**：匯出檔案使用使用者口令加密（scrypt N=32768/r=8/p=1 + AES-256-GCM，檔案標頭參與認證），只含密文與格式/KDF 中繼資料。口令不會儲存、寫入日誌/稽核，也不會進入快照或通知；明文憑證只存在於系統鑰匙圈、app 半邊記憶體（完成/取消/失敗後清除）以及 server `vaultSeal`/`vaultOpen` 的瞬時本機 RPC 參數（`node:crypto`），並且只有在 GUI 確認 `Servers.Endpoint().sameMachine === true` 後才會呼叫。視窗半邊從不讀取鑰匙圈明文，匯入預覽快照不含憑證或檔案路徑。匯入匯出不寫稽核項目，也不提供 AI 工具。

## 已知限制

- **SSH**：內建 `ssh2` 驅動程式不讀取 `~/.ssh/config`，不支援 ssh-agent、ProxyJump 或硬體金鑰；檔案傳輸僅支援單一檔案 SFTP。
- **Redis**：依賴 Bun 原生 `Bun.RedisClient`，要求 Redis 7.2+；不支援 Sentinel、Cluster、TLS 設定項、發布訂閱/阻塞佇列消費或交易編排；僅支援單一命令。
- **S3**：不提供 Bucket 建立/刪除、跨 Bucket 操作、分段大檔案上傳、二進位寫入、物件複製/移動、版本控制/ACL/標籤/SSE、自訂 TLS CA 或 SSH 通道；`s3_read` 預設最多 64KB，`s3_write` 最多 256K 字元，`s3_presign` 僅支援 GET/HEAD。Bun `S3Client` 無關閉/中止介面，逾時/取消後底層 HTTP 請求可能仍在伺服器端完成。
- **MySQL**：直連遠端 MySQL 8 預設使用 `caching_sha2_password` 且未啟用 TLS 時，為避免 RSA 公鑰替換而不啟用 `allowPublicKeyRetrieval`，可能驗證失敗；請使用 SSH 通道或 `mysql_native_password` 帳號。目前不提供 TLS CA UI。
- **唯讀分類**：基於啟發式白名單，僅用於決定是否彈出確認；並非沙箱。唯讀連線拒絕寫入分類操作，但唯讀操作仍可能讀取敏感資料並展示給 AI。AI 自動審批僅為輔助判斷，不保證絕對安全，並會將操作內容（不含憑證）傳送給所選模型供應商。
- **多工作區**：無視窗輪詢時，工作會在未認領逾時後失敗並提示開啟面板。
- **帳號匯入匯出**：需要本機（同機）OpenCode server；匯出始終儲存到下載目錄（無位置選擇器），使用固定 `.json` 加密信封格式；忘記口令無法復原；不提供明文匯出；不傳遞全域設定、宿主 saved approval、工作階段規則、稽核記錄與 known_hosts；匯入從不測試連線（請自行驗證）。
- **SQL 檔案匯出/匯入**：不呼叫 `mysqldump` / `pg_dump` / `mysql` / `psql` CLI（只用內建驅動程式）；不支援 PostgreSQL `COPY ... FROM stdin` 資料區塊與 psql 中繼命令（請改用 `pg_dump --inserts` 或本外掛 `db_export` 的產物）；MySQL 空間/未知類型欄位（`geometry`、`point` 等）在包含資料時匯出會報錯並指出資料表與欄位（`includeData=false` 僅結構匯出可用）；MySQL DDL 隱式提交導致匯入失敗時前面語句可能已生效；PostgreSQL 結構匯出遇到非 enum 使用者自訂型別欄位（domain/composite/range）會報錯（`includeSchema=false` 僅資料匯出可用），`tables` 指定分割表會報錯而整庫匯出會靜默排除分割表，實體化檢視表資料不匯出（實體化檢視表只匯出 `WITH NO DATA` 定義）；僅匯出/匯入目前 schema（不支援跨 schema）；無主鍵大表使用較慢的 `LIMIT`/`OFFSET` 分頁（MySQL 一致性快照需要 InnoDB）；不覆寫現有匯出檔案；匯出檔案為純文字 SQL（無壓縮/加密）；檔案上限 1 GiB、單一語句上限 64M 字元；不提供 GUI 手動匯出/匯入按鈕（僅 AI 工具）；匯入沒有「遇錯繼續」或語句級重試模式；需要已儲存連線，相對/預設路徑還需要工作區目錄；MySQL 匯出順序中檢視表先於常式，呼叫預存函式的檢視表在匯入時可能需要先建立常式。
- **相容性**：已於 OpenCode Desktop 2.6.7（Bun 1.4.4）與 Windows 環境驗證；macOS/Linux 的 POSIX 私鑰權限、Keychain/Secret Service 後端依介面契約實作，尚未逐一於實機驗證。

## 專案結構

```text
src/
  index.js              server 外掛入口（@opencode/plugin）
  server.js             工具註冊、RPC、工作佇列/逾時/格式化
  lib/
    approval.js         審批 prompt 構造與模型結果嚴格解析
    classify.js         SSH/SQL/Redis 讀寫分類
    db-driver.js        Bun.SQL 內建驅動程式（MySQL/PostgreSQL）
    redis-driver.js     Bun.RedisClient 內建驅動程式
    s3-driver.js        Bun.S3Client 內建驅動程式
    ssh-driver.js       ssh2 內建驅動程式（SSH 執行/SFTP/通道）
    sql-dump.js         SQL 匯出方言輔助（識別字/常值/INSERT/頭尾）
    sql-file.js         串流 SQL 檔案切分、分類與預檢掃描
    vault-crypto.js     帳號匯出口令加密信封（scrypt + AES-256-GCM）
    parse.js            結果格式化與截斷
    jobs.js             工作佇列
    schema-sql.js       資料表結構 SQL 建構
    secrets.js          私鑰分片
gui/
  plugin.toml           GUI manifest（contract 1.22，capabilities: secrets/server-rpc）
  app.js                app 半邊：連線/通道/憑證/稽核/RPC 輪詢/內建驅動程式
  init.js               window 半邊：面板、連線管理、設定頁入口、確認彈窗
  locales/              zh / zht / en / ja / ko / de / es / fr 介面文字（跟隨 OpenCode 語言設定）
  lib/                  GUI CJS 純邏輯（secrets/redact/audit/commands/schema/parse/messages/vault）
test/                   單元測試與宿主模擬測試（444 個測試，26 個檔案）
test-support/           測試輔助（I18n 模擬）
docs/                   設計規格與實作計畫
```

## 開發與測試

```bash
npm test
# 或
node --test
```

測試涵蓋讀寫分類、內建驅動程式（含真實 Bun S3 環境隔離回歸與 ssh2 主機金鑰/執行/SFTP/通道驅動）、RPC 驗證/遮蔽、GUI 連線模型與表單、審批方式/範圍與模型結果處理、始終允許記憶模式（宿主 saved approval 與工作階段權限規則）、多語言介面與文案、宿主模擬執行/確認/取消/稽核等。SQL 檔案匯出/匯入測試涵蓋串流切分/分類/預檢掃描、方言匯出輔助、驅動匯出/匯入行為、RPC/工具驗證以及 GUI 預檢、需要授權時的人工確認與始終允許處理。目前 `444/444` 測試通過。 帳號匯入匯出測試涵蓋加密信封、部分匯出選擇、匯入預覽驗證以及宿主模擬的套用/回復。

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

### 本機 RPC 介面（開發者參考）

GUI 與 server 半邊透過 `remoteops` RPC 通訊：

- `poll` / `finish`：工作認領與結果回傳
- `driverStatus`：偵測內建驅動程式能力（`mysql`/`postgres`/`redis`/`s3`/`ssh`）
- `dbRun` / `dbCancel`：MySQL/PostgreSQL 查詢
- `dbImportScan` / `dbExportRun` / `dbImportRun`：SQL 檔案預檢掃描與匯出/匯入執行（經 `operationStart`/`operationPoll`；匯出/匯入取消沿用 `dbCancel`；預檢掃描無法取消）
- `redisRun` / `redisCancel`：Redis 命令
- `s3Run` / `s3Cancel`：S3 物件操作
- `sshProbe` / `sshExec` / `sshTransfer` / `sshCancel`：SSH 探測、命令執行與 SFTP 傳輸
- `sshTunnelStart` / `sshTunnelStop` / `sshTunnelStatus`：SSH 本機連接埠轉送通道
- `vaultSeal` / `vaultOpen`：封裝帳號匯出裝載 / 讀取並解密口令加密的帳號匯出檔案（server `node:crypto`；僅同機可用）

## 貢獻

歡迎提交 Issue 與 Pull Request。提交前請：

1. 執行 `node --test` 並確保全部通過。
2. 第三方執行階段相依僅限 `ssh2`（以及套件中繼資料的 `@opencode/plugin`），不呼叫外部 CLI 執行資料庫/Redis/S3/SSH 操作。
3. 不將憑證寫入 Store、日誌、測試快照或文件。
4. 修改介面文案時保持簡潔，僅保留功能性標籤、狀態與錯誤訊息。
5. 更新主要功能時同步更新各語言 README。

## 授權條款

本專案採用 [MIT License](LICENSE) 開源。
