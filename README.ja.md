# opencode-remote-ops

**OpenCode Desktop 向けリモート操作プラグイン**：右側パネルから SSH、MySQL、PostgreSQL、Redis、S3 接続を管理し、AI が制御されたツールでリモート操作を実行できるようにします。

[English](README.md) | [简体中文](README.zh.md) | [繁體中文](README.zht.md) | 日本語 | [한국어](README.ko.md) | [Deutsch](README.de.md) | [Español](README.es.md) | [Français](README.fr.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## 機能

- **アカウントのインポート/エクスポート**: Remote Ops 設定ページから、すべてまたは選択した接続（SSH / MySQL / PostgreSQL / Redis / S3）と OS キーチェーンの認証情報（SSH 秘密鍵/パスフレーズ/パスワード、DB/Redis パスワード、S3 Secret Access Key/Session Token）をパスフレーズで暗号化した JSON ファイル（scrypt + AES-256-GCM）としてダウンロードにエクスポートできます。SSH トンネルを使う DB/Redis 接続を選ぶと、依存する SSH 接続が自動的に含まれてロックされます。インポートでは認証情報を含まないプレビューを表示し、同じ種類・同じ名前の競合に対してスキップまたは上書きを選べます（上書きは切断、認証情報の完全置換、記憶した承認の削除を行います）。ローカル（同一マシン）の OpenCode server が必要です。
- **統合された接続管理**：サイドパネルを「操作 / 接続管理」で切り替え、接続管理では名前・ホスト・タグでの検索、プロトコル別・タグ別の絞り込み、SSH、MySQL、PostgreSQL、Redis、S3 の一括管理に対応。新規作成/編集は独立したダイアログで行います。接続別の承認範囲（グローバル設定に従う（既定）/ 書き込み操作のみ / すべての操作）とグローバル承認範囲（従う場合はグローバル範囲、それ以外は厳しい方を採用）、グローバルの承認方法（手動 / 自動承認モデル）、読み取り専用接続、自動接続に対応。
- **多言語 UI**：OpenCode の言語設定に従い、簡体字中国語・繁体字中国語・English・日本語・한국어・Deutsch・Español・Français のカタログを提供。その他の言語は英語にフォールバックし、言語変更時はパネルとダイアログが即座に更新されます。
- **AI ツール連携**：接続の追加/更新（不足している認証情報は安全なダイアログで入力、接続テスト成功後にのみ保存）、SSH コマンド実行、SSH ファイルアップロード/ダウンロード、SQL クエリ、SQL ファイルのエクスポート/インポート（データベース全体または指定テーブルを `.sql` ファイルへエクスポート、`.sql` ファイルのインポートは毎回人間による承認が必須）、スキーマ確認、Redis コマンド、S3 オブジェクト操作の計 16 ツールを提供。また、LAN/リモートサーバー、データベース、保存済み接続に言及されたら最初に `remote_list_connections` を呼び出すよう案内する短い `remote-ops` スキルも登録します。
- **内蔵ドライバー**：server 側は OpenCode Desktop 同梱 Bun ランタイムの `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client` を使用し、SSH / SFTP / SSH トンネルには `ssh2` を使用（ローカルの `ssh`/`scp` は呼び出しません）。データベースクライアント、Redis CLI、AWS CLI、OpenSSH の追加インストールは不要です。
- **認証情報の保護**：秘密鍵、パスワード、S3 Secret Access Key / Session Token は OS キーチェーンにのみ保存。Store、ログ、監査、ツール結果には書き込みません。
- **書き込み確認**：書き込みコマンド、書き込み SQL、Redis の書き込み/機密コマンド、S3 の書き込み・削除は実行前に確認します。「常に許可」を選ぶと 接続 + ツール + 読み取り/書き込み の範囲でグローバルに承認を記憶し（プラグインの `approvals` Store に保存、OS のバックグラウンド通知でも利用可能）、設定から個別に取り消しまたはクリアできます。読み取り専用接続では引き続き書き込みを即座に拒否します。
- **リアルタイム操作ストリームと監査**：右側パネルは現在のセッション（サブエージェントセッションを含む）の操作状態、所要時間、出力を表示。接続別・書き込みのみのフィルターに対応。監査は機密情報をマスクし最新 500 件を保持。
- **明確なセキュリティ境界**：データベース/Redis/S3 の内蔵ドライバーは、server とデスクトップが同一マシンでランタイムが対応している場合のみ有効（fail-closed）。S3 は環境変数の認証情報を無視します。

## 対応ツール

| ツール | 読み書き | 説明 |
|---|---|---|
| `remote_list_connections` | 読み取り専用 | 保存済み接続の安全なメタデータを一覧表示し、AI が `connectionId` を取得します。 |
| `remote_save_connection` | 書き込み（認証情報ダイアログ + テスト） | 保存済みの SSH / MySQL / PostgreSQL / Redis / S3 接続を追加または更新。`connectionId` を省略すると追加、指定すると渡したフィールドのみ更新（`kind` は必須で変更不可、省略したフィールドは既存値、省略/空の認証情報はキーチェーンの既存値を使用し、新しい認証情報が必要な場合のみダイアログ/編集フォームを開く）。接続テストに成功した場合のみ保存します。 |
| `ssh_exec` | 読み書き | SSH 接続でコマンドを実行。書き込みコマンドは確認が必要。`timeoutSec` 1..3600。 |
| `ssh_upload` | 書き込み（要確認） | 内蔵 `ssh2` SFTP でローカル単一ファイルを SSH リモートパスへアップロード。相対ローカルパスは現在のワークスペース基準。読み取り専用接続では拒否。`timeoutSec` 1..3600、既定 300。 |
| `ssh_download` | 読み取り（ローカル書き込み・要確認） | 内蔵 `ssh2` SFTP で SSH リモートの単一ファイルをローカルパスへダウンロード。相対ローカルパスは現在のワークスペース基準。読み取り専用接続でも許可されるが確認は必要。`timeoutSec` 1..3600、既定 300。 |
| `db_query` | 読み書き | MySQL / PostgreSQL 接続で SQL を実行。書き込み SQL は確認が必要。`maxRows` 1..200。 |
| `db_schema` | 読み取り専用 | MySQL / PostgreSQL のテーブル一覧またはカラム情報を表示。 |
| `db_export` | 読み取り（ローカル書き込み・要確認） | 保存済みの MySQL / PostgreSQL 接続を単一の `.sql` ファイルへエクスポート（データベース全体、または `tables` で最大 200 テーブルのサブセット）。読み取り専用操作だがローカルファイルへ書き込むため現在の承認ポリシーで確認し、読み取り専用接続でも許可。`localPath` は任意（相対パスはワークスペース基準、省略時は `db-export-YYYYMMDD-HHMMSS-<4桁16進>.sql` を生成）。`includeSchema` / `includeData` は既定で `true`。`timeoutSec` 1..3600、既定 600。ファイル上限 1 GiB。既存ファイルは上書きしない。 |
| `db_import` | 書き込み（毎回人間による承認が必須） | ローカルの `.sql` ファイルをストリーミングで分割し、保存済みの MySQL / PostgreSQL 接続へ 1 文ずつ実行（最初のエラーで停止）。毎回のインポートに人間の確認が必要（承認モデル不使用、「常に許可」の記憶を無視、「常に許可」ボタンなし）。読み取り専用接続では拒否。確認前に事前スキャンでファイルサイズ・文数・分類別件数・破壊的ステートメント数を表示。失敗時はステートメント番号と行番号を返す。PostgreSQL の `COPY ... FROM stdin` と psql メタコマンドは非対応。ファイル上限 1 GiB、単一ステートメント 64M 文字。ファイル内容はツール結果・スナップショット・操作ストリーム・監査に入らない。 |
| `redis_command` | 読み書き | `args`（コマンド名と引数の配列）で Redis コマンドを 1 件実行。ホワイトリストの読み取り専用コマンドは確認不要、その他は確認が必要。購読/ブロッキング/トランザクション系コマンドは拒否。 |
| `s3_list` | 読み取り専用 | S3 バケット内のオブジェクト一覧（`prefix`、`maxKeys` 1..200、`startAfter`）。 |
| `s3_stat` | 読み取り専用 | オブジェクトのサイズ、ETag、Content-Type、最終更新日時を表示。 |
| `s3_read` | 読み取り専用 | オブジェクトを範囲読み取り（`offset`、`maxBytes` 1..65536）。有効な UTF-8 はテキスト、それ以外は最大 256 バイトの 16 進プレビュー。 |
| `s3_write` | 書き込み（要確認） | UTF-8 テキストオブジェクトを書き込み（最大 256K 文字）。`contentType` 任意。 |
| `s3_delete` | 書き込み（要確認） | S3 オブジェクトを 1 件削除。 |
| `s3_presign` | 読み取り専用 | GET/HEAD 用の署名付き URL を生成（既定 GET、`expiresIn` 60..604800 秒）。 |

## 動作要件

- **OpenCode Desktop 2.6.x**（プラグイン契約 `1.22`、2.6.7 で検証済み）。
- **SSH / SFTP / SSH トンネル**：内蔵 `ssh2` ドライバーで処理します。システムの `ssh`/`scp` や OpenSSH のインストールは不要です。
- **MySQL / PostgreSQL / Redis / S3**：`mysql.exe`、`psql`、`redis-cli`、`aws`、`mc` のインストールは不要。OpenCode server 同梱の Bun ランタイムで動作します。
- **Node.js >= 20** は開発・テスト時のみ必要です。

## インストール

### 方法 1：npm からインストール（推奨）

npm で公開しています：<https://www.npmjs.com/package/opencode-remote-ops>

```bash
opencode plugin add opencode-remote-ops@latest
```

`@latest` は OpenCode 起動時に更新を自動確認します。バージョン固定（例: `opencode-remote-ops@0.10.0`）や `opencode plugin update` での手動更新も可能です。

`opencode.jsonc` に直接記載する方法：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-remote-ops"]
}
```

### 方法 2：ローカルプラグインディレクトリ（リポジトリをクローン）

このリポジトリを OpenCode のローカルプラグインディレクトリに `opencode-remote-ops` という名前で配置します。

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

インストールまたは更新後（ローカルクローンでは `git pull` 後に `npm install --omit=dev` を再実行してください）：

1. OpenCode Desktop を再起動するか、**設定 → 拡張 → プラグイン** で **再読み込み** をクリックします（ローカルプラグインを再検出）。
2. 「プラグイン Remote Ops を有効にしますか？」という権限確認が表示されたら **有効にする** をクリックします。
3. `opencode api plugin.list` でプラグインの読み込みを確認します（Windows デスクトップ版ではインストールディレクトリの `opencode-cli.exe api plugin.list` を利用できます）。

出力に `id: "remote-ops"`、`features: { server: true, gui: true }`、`state.status: "active"` が含まれていれば正常です。

> ローカルディレクトリ更新時はプラグインディレクトリで `git pull` を実行し、プラグインを再起動または再読み込みしてください。Desktop 実行中に GUI ファイルを上書きしても GUI 側が再読み込みされない場合があります。

## 使い方

### 1. 接続を作成する

右側の **「リモート操作」** パネルを開き、**接続管理** に切り替えて **新規接続** をクリックします（コマンドパレットの `Remote Ops: 接続を管理` からも開けます）。

| 種類 | 入力項目 | 備考 |
|---|---|---|
| **SSH** | ホスト、ポート、ユーザー名、認証方式（PEM 秘密鍵 / パスワード）、パスフレーズ（任意） | 既定ポート 22。 |
| **MySQL / PostgreSQL** | ホスト、ポート、データベース名、ユーザー名、パスワード、SSH トンネル（任意） | 既定ポート 3306 / 5432。 |
| **Redis** | ホスト、ポート（既定 6379）、DB 番号（既定 0）、ユーザー名（任意）、パスワード（任意）、SSH トンネル（任意） | Redis 7.2 以上が必要。 |
| **S3** | Endpoint（任意）、Region（既定 `us-east-1`）、Bucket、Access Key ID、Secret Access Key、Session Token（任意）、Virtual Hosted Style | Endpoint へ直接接続し、SSH トンネルは使用しません。 |

S3 設定のヒント：

- **AWS S3**：Endpoint は空欄、Region に AWS リージョンを指定。Virtual Hosted Style はアクセス方式に応じて選択します。
- **Alibaba Cloud OSS**：Endpoint に `https://oss-cn-shanghai.aliyuncs.com`（リージョンに合わせて変更）、Region に `oss-cn-shanghai` を指定し、**Virtual Hosted Style を有効** にします（`<bucket>.oss-cn-shanghai.aliyuncs.com` でアクセス）。
- **MinIO / R2 / その他の S3 互換サービス**：Endpoint にサービス提供元の `https://...` URL を指定し、提供元のドキュメントに従って Virtual Hosted Style を選択します。

その他のルール：

- 同じ種類（SSH / MySQL / PostgreSQL / Redis / S3）内で接続名は重複できません（前後空白と大文字小文字を無視）。種類が異なれば同じ名前でも構いません。
- 編集時に機密項目を空欄のままにすると既存値を保持します。接続を削除するとキーチェーンの認証情報も削除されます。
- 「読み取り専用接続」を有効にすると、その接続の書き込みは確認なしで即座に拒否されます。
- 手動の接続/切断ボタンはありません。AI のツール呼び出し時に自動接続し、パネルは接続状態のみを表示します。

### 2. AI に操作させる

AI はまず `remote_list_connections` を呼び出して `connectionId` を取得し、対応するツールを呼び出します。例：

- SSH：`ssh_exec(connectionId, command, timeoutSec?)`
- SSH ファイル：`ssh_upload(connectionId, localPath, remotePath, timeoutSec?)`、`ssh_download(connectionId, remotePath, localPath, timeoutSec?)`
- データベース：`db_query(connectionId, sql, maxRows?)`、`db_schema(connectionId, table?)`、`db_export(connectionId, localPath?, tables?, includeSchema?, includeData?, timeoutSec?)`、`db_import(connectionId, localPath, timeoutSec?)`
- Redis：`redis_command(connectionId, args, timeoutSec?)`（例：`["GET", "key"]`）
- S3：`s3_list(connectionId, prefix?, maxKeys?, startAfter?, timeoutSec?)`、`s3_read(connectionId, key, offset?, maxBytes?, timeoutSec?)`、`s3_presign(connectionId, key, method?, expiresIn?, timeoutSec?)`
- 接続の追加/更新：`remote_save_connection(kind, name, ...)` で追加（ユーザーが直接提供していない認証情報は省略するとプラグインが安全なダイアログ、SSH 秘密鍵は入力済みフォームで入力を求めます）、`remote_save_connection(connectionId, kind, ...)` で更新（渡したフィールドのみ変更、省略した認証情報はキーチェーンの既存値を使用、新しい認証情報が必要な場合のみダイアログ/編集フォームを開く）。接続テストに合格した場合のみ保存されます。

有効な承認方法と範囲に応じて、操作は直接実行、承認モデルによる判定（自動承認）、または確認ダイアログで **実行** をクリックするまで待機します。ホストの権限ダイアログ（アプリ内 dock または OS のバックグラウンド通知）とフォールバック確認ダイアログでも **常に許可** を選べます。接続 + ツール + 読み取り/書き込み の範囲でグローバルに承認を記憶し（読み取りと書き込みの範囲は互いに解放されません）、記憶されるのは **常に許可** を選んだ場合だけで、単回実行や拒否では記憶されません。記憶した承認は設定から個別に取り消すかクリアでき、読み取り専用接続は承認確認より前に書き込みを拒否します。自動承認は低リスク操作を自動承認できますが、高リスク操作や承認失敗時は理由を示す確認ダイアログを開きます。**拒否** またはダイアログの閉じるボタンをクリックすると実行されず、監査に記録されます。ダイアログ外をクリックするか Esc を押しても確認は閉じず、待機状態が続きます。

### 3. パネルと監査

- **メインパネル**：接続状態の概要、操作ストリームと接続管理を 1 つのボタンで切り替え、現在のセッションの操作ストリームと接続別/書き込みのみフィルター、表示クリア、Remote Ops 設定ページを直接開く設定ボタン。
- **接続管理ビュー**：名前・ホスト・タグでの検索、プロトコル別・タグ別フィルター、接続カード（種類バッジ、接続先、タグ）、編集/削除（削除は確認あり）。新規作成/編集は独立したダイアログで行い、下部の設定ボタンから Remote Ops 設定ページを直接開けます。
- **Remote Ops 設定ページ**：メインパネル下部と接続管理下部の設定ボタンが OpenCode 公式設定ページ（`Layout.OpenSettings("remote-ops")`）を直接開きます（独立した設定ダイアログはありません）。グローバル承認方法（手動 / 自動）、承認範囲（書き込み操作のみ / すべての操作）、承認モデル（自動承認時に表示）、「監査にマスク済み出力サマリーを保存」の切替、監査履歴のクリア（確認あり）を提供します。また記憶した承認の一覧を表示し、項目ごとの **取り消し** と **記憶した承認をクリア**（確認あり）ができます。接続を削除すると、その接続の記憶した承認も削除されます。
- 操作ストリームの「クリア」は現在のセッション（サブエージェントセッションを含む）のメモリ上の表示とフィルターのみをクリアし、監査は削除しません。既定では各セッションは最新 200 件の操作（全体上限はセッションごとの設定に連動）を保持し、監査は最新 500 件を保持します。設定で変更できます（セッションあたりの操作数 100/200/500/1000、監査件数 200/500/1000/2000）。下げると既存の履歴を即時にトリムします。

### 4. アカウントのインポート/エクスポート

Remote Ops 設定ページには **アカウントのインポート/エクスポート** セクションがあります。**エクスポート** を押すと接続選択ダイアログが開きます（既定ではエクスポート可能な接続をすべて選択。SSH トンネルを使う DB/Redis 接続を選ぶと依存する SSH 接続が自動選択されロックされます。トンネル先を解決できない接続はブロックされます）。確定後に暗号化パスフレーズを 2 回入力（8～1024 文字）すると、暗号化されたエンベロープが `remote-ops-accounts-YYYYMMDD-HHMMSS.json` としてダウンロードに保存されます。秘密鍵やパスワードが含まれるため、ファイルとパスフレーズは安全に保管してください。

**インポート** ではエクスポート JSON ファイルを選び、パスフレーズを入力すると、各接続の名前・種類・対象・認証情報の有無・状態（新規、名前の競合、無効と理由）を示すプレビューが表示されます。**同じ名前をスキップ（ローカルを保持）** または **同じ名前を上書き** を選べます。上書きはローカルの接続 ID と位置を保持し、稼働中のランタイムを切断し、メタデータと認証情報を完全に置換（ファイルにない任意の認証情報や旧認証方式の残存は削除）し、成功後にのみその接続の記憶した承認を削除します。無効なエントリはスキップされ、失敗は設定ページの通知に表示されます。インポートは接続をテストしたり自動接続したりしません。

### 5. SQL ファイルのエクスポート/インポート

**エクスポート**（`db_export`）は保存済みの MySQL / PostgreSQL 接続を、構造とデータを含む単一のプレーンテキスト UTF-8 `.sql` ファイルとして書き出します。`localPath` は任意で、相対パスは現在のワークスペース基準で解決され、省略（または空文字列）時はワークスペースルートに `db-export-YYYYMMDD-HHMMSS-<4桁16進>.sql` が生成されます。`tables`（最大 200 テーブル名）を指定するとそのテーブルサブセットのみをエクスポートし、省略時は現在のデータベース全体（PostgreSQL は現在の schema）をエクスポートします。`includeSchema` と `includeData` は既定で `true` で、少なくとも一方を `true` にする必要があります。`timeoutSec` は 1..3600 秒（既定 600）。既存の出力先ファイルは上書きされず、一時ファイルへ書き込んで成功後に原子的にリネームします。MySQL の出力にはセッション `SET` のヘッダー/フッター、`SHOW CREATE TABLE`、データベース全体の構造エクスポート時にはビュー・ルーチン・トリガー・イベントも含まれます。PostgreSQL の出力は `BEGIN;`/`COMMIT;` で囲まれ、現在の schema の enum・シーケンス・テーブル・制約/インデックス・コメントを含みます（関数・ビュー・トリガーはデータベース全体の構造エクスポート時にのみ含まれます）。ツールが返すのはファイルパス・バイト数・テーブル/行/ステートメント統計のみで、SQL 内容は返しません。

**インポート**（`db_import`）は UTF-8 の `.sql` ファイル（相対パスは現在のワークスペース基準、相対パスを使う場合はワークスペースが必要）をストリーミングで読み込み、1 文ずつ実行して最初のエラーで停止します。確認ダイアログを表示する前に事前スキャンでファイルを検証し（通常ファイル、≤1 GiB、NUL を含まない厳密な UTF-8、単一ステートメント ≤64M 文字、空でないこと）、確認ダイアログと操作ストリームに要約を表示します：ファイルパスとサイズ、総ステートメント数、分類別件数（CREATE / INSERT / ALTER / DROP / TRUNCATE / DELETE / UPDATE / SELECT / その他）、破壊的ステートメント（DROP、TRUNCATE、DELETE、ALTER）の件数。PostgreSQL の `COPY ... FROM stdin` データブロックと psql メタコマンド（`\connect`、`\restrict`、`\.` など）は事前スキャンで行番号付きで拒否されます。**インポートは毎回人間の確認が必須**です：承認モデルをスキップし、記憶した「常に許可」を無視し、ホストへ「常に許可」の選択肢を渡さず保存もしません（フォールバックダイアログではボタンを非表示）。読み取り専用接続では拒否されます。失敗時は失敗したステートメント番号・開始行番号・実行済み件数を返し、データベースエラーはマスクされ（認証情報を除去、≤1000 文字に切り詰め）、プラグインが SQL ステートメントのテキストを追加することはありません。確認後にファイルが変更された場合に備え、実行時に再検証します。成功時はパス・バイト数・ステートメント/実行済み/影響行数の統計のみを返し、SQL 内容は返しません。

## セキュリティモデル

- **認証情報は OS キーチェーンのみに保存**（Windows Credential Manager / macOS Keychain / Linux Secret Service）。Store には非機密の接続メタデータ（id、名前、種類、タグ、読み取り専用フラグ、接続先、`sshTunnel`、Redis/S3 の非機密項目など）、監査、設定、および記憶した承認の範囲メタデータ（接続 + ツール + 読み取り/書き込みのみ。コマンド、SQL、認証情報、出力は保存しません）のみを保存します。
- **AI は認証情報に触れません**：内蔵ドライバーのプローブ/操作時、GUI はローカル RPC（`dbRun` / `redisRun` / `s3Run` / `ssh*`）で今回のパスワード、秘密鍵、S3 キーを一時的に server プロセスへ渡します。完了/タイムアウト/キャンセル後に解放し、ディスク・ログ・監査には残さず、エラーメッセージはマスクします。
- **同一マシン確認**：内蔵ドライバーは `Servers.Endpoint().sameMachine === true` の場合のみ有効。確認できない場合や別マシンの場合は fail-closed でエラーになり、システムクライアントへフォールバックしません。
- **自動接続**：保存済み接続を AI が初めて使うときに自動接続します。書き込みは先に確認が必要です。接続失敗時はマスク済みエラーを表示し、次回の AI 操作で再試行します。
- **書き込み確認と読み取り専用**：`classifyCommand` / `classifySql` / `classifyRedisCommand` は不明な操作を保守的に書き込み/機密操作として扱います。`s3_write` / `s3_delete` は常に確認が必要です。読み取り専用の分類は確認ポリシーでありサンドボックスではないため、最小権限のアカウントを使用してください。
- **承認方法と範囲**：承認方法はグローバル設定で決まり（手動または自動モデル）、承認範囲は接続ごと・グローバルに設定します（グローバル設定に従う / 書き込み操作のみ / すべての操作）。従う場合はグローバル範囲、それ以外は厳しい方が適用されます。自動承認は server プラグインのステートレスな `experimental.generate` で設定済みモデルを呼び出し（履歴・ツールなし）、操作メタデータとマスク済みコマンド/SQL のみを送信して認証情報は送りません。モデルは低リスク操作を自動承認できますが、ユーザーに代わって拒否することはありません。高リスク判定・モデル未設定・タイムアウト・RPC 失敗・不正な出力時は理由を表示する手動確認に切り替わります。読み取り専用接続は書き込みを引き続き即時拒否します。手動確認の理由は OpenCode の現在の表示言語で返されます。
- **記憶した承認**：**常に許可** はグローバルな `approvals` Store に `connectionId|tool|write` または `connectionId|tool|read` のキーで承認を保存します（最大 200 件、保存するのは `{ key, connectionId, tool, write, createdAt }` のみ）。コマンド、SQL、認証情報、秘密、出力は一切保存しません。ホストの権限ダイアログまたはフォールバックダイアログが `always` を返した場合のみ記憶し、`once`、`reject`、不明な decision、イベント関連付けが利用できない場合は単回承認として扱います。記憶した承認は読み取り専用接続の書き込み拒否の後にのみ確認され、読み取り/書き込みの範囲は互いに解放されません。`permission.evaluate` フックは引き続き `remote_ops` を `ask` に強制するため、ホスト側の保存済み権限でプラグインの承認ロジックが回避されることはありません。
- **Redis**：ホワイトリストの読み取り専用コマンドは確認不要、購読/ブロッキング/トランザクション制御コマンドは拒否、パスワードは空でも可。
- **S3**：Secret Access Key / Session Token はキーチェーンに保存。S3 認証情報パターンおよび `X-Amz-Signature` / `X-Amz-Credential` / `X-Amz-Security-Token` はサマリー/監査でマスクします。`s3_presign` が返す署名付き URL は要求どおりに表示しますが、監査サマリーではマスクされます。S3 クライアントには明示的にオプションを渡し、`S3_*` / `AWS_*` 環境変数やカレントディレクトリの `.env` は読み込みません。
- **SSH**：接続先と今回の認証情報はローカル RPC で server 側の内蔵 `ssh2` ドライバーへ一時的に渡されます（同一マシンの server のみ）。ホスト鍵はプラグインデータディレクトリの `known_hosts` で検証し、未知のホストは accept-new で書き戻します。一時秘密鍵ファイルの生成やシステム OpenSSH の呼び出しは行いません。
- **SSH ファイル転送**：内蔵 `ssh2` SFTP を使用（ローカルの `scp` は呼び出しません）。アップロードはリモートへ書き込むため確認が必要で読み取り専用接続では拒否、ダウンロードはリモートを読みローカルへ書き込むため確認が必要だが読み取り専用接続でも許可。相対ローカルパスは現在のワークスペース基準で解決し、確認ダイアログにはローカル/リモートのフルパスを表示。単一ファイルのみ対応。
- **SQL ファイルのエクスポート/インポート**：`db_import` は毎回人間の審査が必須で、承認モデルと記憶した承認をスキップし、ホスト権限リクエストに `save` を渡さず、「常に許可」を記録せず、フォールバックダイアログでも「常に許可」を非表示にします。読み取り専用接続は事前スキャン前にインポートを拒否します。プラグインは SQL ファイルの内容（インポートのステートメント/データ行とエクスポート内容）を、ツール結果、スナップショット、操作ストリームの `summary`/`command`/`stdout`/`stderr`、監査（出力サマリーを含む）、通知、自身のエラーメッセージに書き込みません。公開されるのはパス、バイト数、ステートメント/行/分類統計、ステートメント番号/行番号、マスク済みエラーのみです（データベース自身が返すエラーメッセージは認証情報のマスクと切り詰めのみを行ってから透過されます）。事前スキャンのエラーに SQL テキストは含まれません。エクスポートは選択したワークスペースパスへプレーンテキスト UTF-8 `.sql` ファイルを書き込み、既存ファイルの上書きを拒否します。エクスポートファイルは自身で安全に保管してください。エクスポートとインポートは同一マシンの内蔵ドライバーのみで実行され、保存済み接続が必要です。相対パスまたは既定のエクスポートパスにはワークスペースディレクトリも必要です。
- **監査マスク**：一般的なパスワード/トークン/URL 認証情報、PEM 秘密鍵ブロック、SQL `IDENTIFIED BY`、Redis 認証引数、AWS/S3 認証情報、署名付き URL のクエリ署名を対象にします。
- **アカウントのインポート/エクスポート**: エクスポートファイルはユーザーのパスフレーズで暗号化され（scrypt N=32768/r=8/p=1 + AES-256-GCM、ヘッダーを認証）、暗号文と形式/KDF メタデータのみを含みます。パスフレーズは保存・ログ出力・監査記録・スナップショット・通知に含まれません。平文の認証情報は OS キーチェーン、app ハーフのメモリ（完了/キャンセル/失敗後に解放）、および server の `vaultSeal`/`vaultOpen`（`node:crypto`）への一時的なローカル RPC 引数にのみ存在し、GUI が `Servers.Endpoint().sameMachine === true` を確認した後にだけ呼ばれます。ウィンドウハーフはキーチェーンの平文を読み取らず、インポートプレビューのスナップショットには認証情報もファイルパスも含まれません。インポート/エクスポートは監査項目を書かず、AI ツールも公開しません。

## 既知の制限

- **SSH**：内蔵 `ssh2` ドライバーは `~/.ssh/config` を読み込まず、ssh-agent、ProxyJump、ハードウェアキーには対応していません。ファイル転送は単一ファイルの SFTP のみ対応です。
- **Redis**：ネイティブ `Bun.RedisClient` に依存し Redis 7.2 以上が必要。Sentinel、Cluster、TLS 設定、Pub/Sub・ブロッキング消費、トランザクション編成には非対応。単一コマンドのみ。
- **S3**：Bucket の作成/削除、Bucket をまたぐ操作、マルチパート大容量アップロード、バイナリ書き込み、オブジェクトのコピー/移動、バージョニング/ACL/タグ/SSE、カスタム TLS CA、SSH トンネルには非対応。`s3_read` は既定で最大 64KB、`s3_write` は最大 256K 文字、`s3_presign` は GET/HEAD のみ。`Bun.S3Client` には close/abort API がないため、タイムアウト/キャンセル後に基盤の HTTP リクエストがサーバー側で完了する可能性があります。
- **MySQL**：TLS なしのリモート MySQL 8 で `caching_sha2_password` を使う場合、RSA 公開鍵の差し替えを防ぐため `allowPublicKeyRetrieval` を意図的に無効にしているため認証に失敗する場合があります。SSH トンネルまたは `mysql_native_password` アカウントを使用してください。TLS CA の UI はありません。
- **読み取り専用分類**：ヒューリスティックなホワイトリストであり、確認の要否を決めるだけでサンドボックスではありません。読み取り専用接続は書き込み分類の操作を拒否しますが、読み取り操作は機密データを読んで AI に表示する可能性があります。AI 自動承認は補助的な判定であり安全を保証するものではなく、操作内容（認証情報を除く）を選択したモデルのプロバイダーに送信します。
- **マルチワークスペース**：ポーリングするウィンドウがない場合、未処理タイムアウト後にジョブが失敗しパネルを開くよう案内します。
- **アカウントのインポート/エクスポート**: ローカル（同一マシン）の OpenCode server が必要です。エクスポートは常にダウンロードに保存され（保存先選択なし）、固定の `.json` 暗号化エンベロープ形式を使います。パスフレーズを忘れると復元できません。平文エクスポートは提供しません。グローバル設定、記憶した承認、監査エントリ、known_hosts は転送されません。インポートは接続をテストしません（別途確認してください）。
- **SQL ファイルのエクスポート/インポート**：`mysqldump` / `pg_dump` / `mysql` / `psql` CLI は使用しません（内蔵ドライバーのみ）。PostgreSQL の `COPY ... FROM stdin` ブロックと psql メタコマンドは非対応です（`pg_dump --inserts` または本プラグインの `db_export` 出力を使用してください）。MySQL の空間型/未知の型のカラム（`geometry`、`point` など）はデータを含める場合エクスポートがエラーになり、テーブル名とカラム名が示されます（`includeData=false` の構造のみのエクスポートは可能）。MySQL の DDL は暗黙コミットのため、インポート途中の失敗で先行ステートメントが適用されたまま残る場合があります。PostgreSQL の構造エクスポートは enum 以外のユーザー定義型（domain/composite/range）のカラムがあるとエラーになります（`includeSchema=false` のデータのみのエクスポートは可能）。`tables` でパーティションテーブルを指定するとエラーになり、データベース全体のエクスポートではパーティションテーブルが黙って除外されます。マテリアライズドビューのデータはエクスポートされません（`WITH NO DATA` で定義のみエクスポート）。エクスポート/インポートは現在の schema のみで、クロス schema には対応しません。主キーのない大きなテーブルは遅い `LIMIT`/`OFFSET` ページングを使用します（MySQL の一貫したスナップショットには InnoDB が必要）。既存のエクスポートファイルは上書きしません。エクスポートファイルはプレーンテキスト SQL で圧縮・暗号化はありません。ファイル上限 1 GiB、単一ステートメント上限 64M 文字。GUI の手動エクスポート/インポートボタンはありません（AI ツールのみ）。インポートに「エラーでも続行」やステートメント単位の再試行はありません。保存済み接続と、相対/既定パスにはワークスペースディレクトリが必要です。MySQL の出力順ではビューがルーチンより先に出力されるため、ストアド関数を呼び出すビューはインポート時に先にルーチンを作成する必要がある場合があります。
- **互換性**：OpenCode Desktop 2.6.7（Bun 1.4.4）の Windows 環境で検証済み。macOS/Linux の POSIX 秘密鍵権限や Keychain/Secret Service バックエンドは契約に沿って実装されていますが、各環境での実機検証は行っていません。

## プロジェクト構成

```text
src/
  index.js              server プラグインエントリ（@opencode/plugin）
  server.js             ツール登録、RPC、ジョブキュー/タイムアウト/フォーマット
  lib/
    approval.js         承認プロンプトの構築とモデル出力の厳密な解析
    classify.js         SSH/SQL/Redis の読み書き分類
    db-driver.js        Bun.SQL 内蔵ドライバー（MySQL/PostgreSQL）
    redis-driver.js     Bun.RedisClient 内蔵ドライバー
    s3-driver.js        Bun.S3Client 内蔵ドライバー
    ssh-driver.js       ssh2 内蔵ドライバー（SSH 実行/SFTP/トンネル）
    sql-dump.js         SQL エクスポート用ダイアレクト補助（識別子/リテラル/INSERT/ヘッダー・フッター）
    sql-file.js         ストリーミング SQL ファイル分割・分類・事前スキャナー
    vault-crypto.js     アカウントエクスポート用パスフレーズ暗号化エンベロープ（scrypt + AES-256-GCM）
    parse.js            結果フォーマットと切り詰め
    jobs.js             ジョブキュー
    schema-sql.js       スキーマ SQL 生成
    secrets.js          秘密鍵の分割
gui/
  plugin.toml           GUI manifest（contract 1.22、capabilities: secrets/server-rpc）
  app.js                app 側：接続/トンネル/認証情報/監査/RPC ポーリング/内蔵ドライバー
  init.js               window 側：パネル、接続管理、設定ページへの入口、確認ダイアログ
  locales/              zh / zht / en / ja / ko / de / es / fr の UI カタログ（OpenCode の言語設定に追従）
  lib/                  GUI CJS ロジック（secrets/redact/audit/commands/schema/parse/messages/vault）
test/                   単体テストとホストシミュレーションテスト（436 テスト、26 ファイル）
test-support/           テスト補助（I18n モック）
docs/                   設計仕様と実装計画
```

## 開発とテスト

```bash
npm test
# または
node --test
```

テストは読み書き分類、内蔵ドライバー（実際の Bun を使った S3 環境分離の回帰テストおよび ssh2 のホスト鍵/実行/SFTP/トンネルドライバーを含む）、RPC 検証/マスク、GUI 接続モデルとフォーム、承認方法/範囲とモデル判定処理、多言語 UI とメッセージカタログ、ホストシミュレーションによる実行/確認/キャンセル/監査をカバーしています。SQL ファイルのエクスポート/インポートのテストは、ストリーミング分割/分類/事前スキャン、ダイアレクトのダンプ補助、ドライバーのエクスポート/インポート動作、RPC/ツール検証、GUI の事前スキャンと人間審査ゲート（「常に許可」の非表示と記憶しないことを含む）をカバーします。現在 `436/436` テスト成功。 アカウントのインポート/エクスポートのテストは、暗号化エンベロープ、部分エクスポート選択、インポートプレビュー検証、ホストシミュレーションの適用/ロールバックをカバーします。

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

### ローカル RPC インターフェース（開発者向け）

GUI 側と server 側は `remoteops` RPC で通信します：

- `poll` / `finish`：ジョブの取得と結果返却
- `driverStatus`：内蔵ドライバーの利用可否（`mysql`/`postgres`/`redis`/`s3`/`ssh`）
- `dbRun` / `dbCancel`：MySQL/PostgreSQL クエリ
- `dbImportScan` / `dbExportRun` / `dbImportRun`：SQL ファイルの事前スキャンとエクスポート/インポート実行（`operationStart`/`operationPoll` 経由、エクスポート/インポートのキャンセルは `dbCancel`、事前スキャンはキャンセル不可）
- `redisRun` / `redisCancel`：Redis コマンド
- `s3Run` / `s3Cancel`：S3 オブジェクト操作
- `sshProbe` / `sshExec` / `sshTransfer` / `sshCancel`：SSH プローブ、コマンド実行、SFTP 転送
- `sshTunnelStart` / `sshTunnelStop` / `sshTunnelStatus`：SSH ローカルポート転送トンネル
- `vaultSeal` / `vaultOpen`：アカウントエクスポートのペイロードを暗号化 / パスフレーズ暗号化されたアカウントエクスポートファイルを読み取って復号（server `node:crypto`；同一マシンのみ）

## コントリビューション

Issue および Pull Request を歓迎します。提出前に：

1. `node --test` を実行し、すべてのテストが成功することを確認してください。
2. サードパーティ実行時依存は `ssh2`（およびパッケージメタデータ用の `@opencode/plugin`）のみとし、データベース/Redis/S3/SSH 操作に外部 CLI を使用しないでください。
3. 認証情報を Store、ログ、テストスナップショット、ドキュメントに書き込まないでください。
4. UI 文言は簡潔にし、機能ラベル・状態・エラーメッセージのみにしてください。
5. 主要機能を変更する場合は各言語の README を同時に更新してください。

## ライセンス

本プロジェクトは [MIT License](LICENSE) で公開されています。
