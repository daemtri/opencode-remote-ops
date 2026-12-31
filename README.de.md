# opencode-remote-ops

**Remote-Operations-Plugin für OpenCode Desktop**: SSH-, MySQL-, PostgreSQL-, Redis- und S3-Verbindungen im rechten Panel verwalten und die KI über kontrollierte Tools Remote-Operationen ausführen lassen.

[English](README.md) | [简体中文](README.zh.md) | [繁體中文](README.zht.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | Deutsch | [Español](README.es.md) | [Français](README.fr.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Funktionen

- **Konten-Import/Export**: Auf der Remote-Ops-Einstellungsseite lassen sich alle oder ausgewählte Verbindungen (SSH, MySQL, PostgreSQL, Redis, S3) samt OS-Schlüsselbund-Zugangsdaten (SSH-Private Schlüssel/Passphrasen/Passwörter, DB-/Redis-Passwörter, S3 Secret Access Key/Session Token) als passphrasen-verschlüsselte JSON-Datei (scrypt + AES-256-GCM) in den Downloads exportieren. Bei einer ausgewählten DB-/Redis-Verbindung mit SSH-Tunnel wird die zugehörige SSH-Verbindung automatisch einbezogen und gesperrt; der Import zeigt eine zugangsdatenfreie Vorschau und wendet bei gleichartigen Namenskonflikten Überspringen oder Überschreiben an (Überschreiben trennt die Verbindung und ersetzt Metadaten und Zugangsdaten vollständig); ein lokaler (gleicher Rechner) OpenCode-Server ist erforderlich.
- **Einheitliche Verbindungsverwaltung**: Das Seitenpanel wechselt zwischen **Vorgänge** und **Verbindungen**; die Verbindungsansicht bietet Suche nach Name, Host oder Tags, Filter nach Protokoll und Tags sowie Verwaltung von SSH-, MySQL-, PostgreSQL-, Redis- und S3-Verbindungen. Erstellen/Bearbeiten erfolgt in einem eigenen Dialog; Verbindungs-Genehmigungsumfang (globale Einstellung übernehmen, Standard / nur Schreibvorgänge / alle Vorgänge; bei Übernahme gilt der globale Umfang, sonst der strengere) und globaler Genehmigungsumfang, globale Genehmigung durch (manuell / automatisches Modell) sowie schreibgeschützte Verbindungen werden unterstützt.
- **Mehrsprachige Oberfläche**: Oberflächentexte folgen der Spracheinstellung von OpenCode; enthalten sind vereinfachtes Chinesisch, traditionelles Chinesisch, Englisch, Japanisch, Koreanisch, Deutsch, Spanisch und Französisch; andere Sprachen fallen auf Englisch zurück, bei Sprachwechsel werden Panel und Dialoge sofort aktualisiert.
- **KI-Tool-Integration**: 16 Tools für das Hinzufügen/Aktualisieren von Verbindungen (fehlende Zugangsdaten werden in einem sicheren Dialog abgefragt, Speichern erst nach bestandenem Verbindungstest), SSH-Ausführung, SSH-Datei-Upload/Download, SQL-Abfragen, SQL-Datei-Export/Import (Datenbank oder Tabellenauswahl als `.sql`-Datei exportieren; `.sql`-Importe gehen bei erforderlicher Genehmigung direkt zur manuellen Bestätigung statt zum Genehmigungsmodell), Tabellenstrukturansicht, Redis-Befehle und S3-Objektoperationen. Registriert außerdem einen kurzen `remote-ops`-Skill, der die KI anweist, zuerst `remote_list_connections` aufzurufen, wenn ein LAN-/Remote-Server, eine Datenbank oder eine gespeicherte Verbindung erwähnt wird.
- **Integrierte Treiber**: Die Server-Seite nutzt `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client` aus der in OpenCode Desktop mitgelieferten Bun-Laufzeit und `ssh2` für SSH/SFTP/Tunnel (kein lokales `ssh`/`scp`). Datenbank-Clients, Redis-CLI, AWS CLI oder eine OpenSSH-Installation sind nicht erforderlich.
- **Sichere Zugangsdaten**: Private Schlüssel, Passwörter und S3 Secret Access Key / Session Token werden nur im OS-Schlüsselbund gespeichert; sie werden nicht in Stores, Logs, Audits oder Tool-Ergebnissen geschrieben.
- **Bestätigung für Schreibvorgänge**: Schreibbefehle, schreibendes SQL, Redis-Schreib-/sensible Befehle sowie S3-Schreib- und Löschvorgänge erfordern eine ausdrückliche Bestätigung. **Immer erlauben** schreibt eine Allow-Regel in die Berechtigungen der aktuellen Sitzung (neue Sitzungen fragen erneut; der Host kann für die Dialog-Schaltfläche nebenbei seinen eigenen projektbezogenen Eintrag ablegen, aber der evaluate-Hook des Plugins ignoriert ihn und erzwingt eine Bestätigung, solange keine Sitzungsregel passt; in Plugin-Stores wird kein Genehmigungsstatus geschrieben). Schreibgeschützte Verbindungen lehnen Schreibvorgänge weiterhin direkt ab.
- **Echtzeit-Operationsstream und Audit**: Das rechte Panel zeigt Status, Dauer und Ausgabe der aktuellen Sitzung (Unteragenten-Sitzungen eingeschlossen); Filter nach Verbindung / nur Schreibvorgänge; laufende Vorgänge können im Operationsstream manuell abgebrochen werden (Abbrechen-Schaltfläche oder Kontextmenü), wobei Schreibvorgänge vor dem Abbruch nachfragen und ein Abbruch bereits Ausgeführtes nicht rückgängig macht; Audit-Einträge werden redigiert und auf die letzten 500 begrenzt.
- **Explizite Sicherheitsgrenze**: Die integrierten Datenbank-/Redis-/S3-Treiber sind nur aktiv, wenn Server und Desktop auf derselben Maschine laufen und die Laufzeit sie unterstützt (fail-closed); S3 ignoriert Umgebungsvariablen für Zugangsdaten.

## Unterstützte Tools

| Tool | Lesen/Schreiben | Beschreibung |
|---|---|---|
| `remote_list_connections` | Schreibgeschützt | Sichere Metadaten gespeicherter Verbindungen auflisten, damit die KI eine `connectionId` erhält. |
| `remote_save_connection` | Schreiben (Zugangsdaten-Dialog + Test) | Eine gespeicherte SSH-/MySQL-/PostgreSQL-/Redis-/S3-Verbindung hinzufügen oder aktualisieren. Ohne `connectionId` wird hinzugefügt; mit `connectionId` werden nur übergebene Felder aktualisiert (`kind` ist Pflicht und unveränderlich, ausgelassene Felder behalten ihren Wert, ausgelassene/leere Zugangsdaten verwenden die Keychain-Werte, Dialog/Formular öffnet sich nur bei fehlenden neuen Zugangsdaten). Die Verbindung wird nur nach bestandenem Verbindungstest gespeichert. |
| `ssh_exec` | Lesen/Schreiben | Befehl auf einer SSH-Verbindung ausführen; Schreibbefehle erfordern Bestätigung. `timeoutSec` 1..3600. |
| `ssh_upload` | Schreiben (Bestätigung) | Eine einzelne lokale Datei per integriertem `ssh2`-SFTP auf einen entfernten SSH-Pfad hochladen; relative lokale Pfade werden unter dem aktuellen Arbeitsbereich aufgelöst; bei schreibgeschützten Verbindungen abgelehnt. `timeoutSec` 1..3600, Standard 300. |
| `ssh_download` | Lesen (schreibt lokal, Bestätigung) | Eine einzelne entfernte SSH-Datei per integriertem `ssh2`-SFTP auf einen lokalen Pfad herunterladen; relative lokale Pfade werden unter dem aktuellen Arbeitsbereich aufgelöst; bei schreibgeschützten Verbindungen erlaubt, erfordert aber weiterhin Bestätigung. `timeoutSec` 1..3600, Standard 300. |
| `db_query` | Lesen/Schreiben | SQL auf MySQL-/PostgreSQL-Verbindungen ausführen; schreibendes SQL erfordert Bestätigung. `maxRows` 1..200. |
| `db_schema` | Schreibgeschützt | Tabellenliste oder Tabellenspalten für MySQL / PostgreSQL anzeigen. |
| `db_export` | Lesen (schreibt lokal, Bestätigung) | Eine gespeicherte MySQL-/PostgreSQL-Verbindung in eine einzelne `.sql`-Datei exportieren (gesamte Datenbank oder `tables`-Auswahl mit bis zu 200 Tabellennamen). Schreibgeschützter Vorgang, der aber lokal schreibt und gemäß der aktuellen Genehmigungsrichtlinie bestätigt werden muss; bei schreibgeschützten Verbindungen erlaubt. `localPath` optional (relativ zum Arbeitsbereich; Standard `db-export-YYYYMMDD-HHMMSS-<4-Hex>.sql`); `includeSchema` / `includeData` standardmäßig `true`; `timeoutSec` 1..3600, Standard 600; Dateilimit 1 GiB; überschreibt keine vorhandenen Dateien. |
| `db_import` | Schreiben (nur menschliche Prüfung, kein Genehmigungsmodell) | Importiert eine lokale `.sql`-Datei in eine gespeicherte MySQL-/PostgreSQL-Verbindung, indem Anweisungen gestreamt, geteilt und einzeln ausgeführt werden; stoppt beim ersten Fehler. Es verwendet nie das Genehmigungsmodell: Wenn eine Genehmigung nötig ist, geht es direkt zur manuellen Bestätigung; gespeicherte „Immer erlauben“-Regeln und die Schaltfläche „Immer erlauben“ funktionieren wie bei anderen Vorgängen. Schreibgeschützte Verbindungen werden abgelehnt. Ein Preflight-Scan meldet Größe, Anweisungszahl, Kategoriezählungen und destruktive Anweisungen vor der Bestätigung; bei Fehlern werden Anweisungsnummer und Zeile gemeldet; PostgreSQL `COPY ... FROM stdin` und psql-Metabefehle werden abgelehnt; 1 GiB Datei- / 64M-Zeichen-Anweisungslimit; Dateiinhalte gelangen nie in Tool-Ergebnisse, Snapshots, den Vorgangsstream oder das Audit. |
| `redis_command` | Lesen/Schreiben | Einen einzelnen Redis-Befehl ausführen; `args` ist das Array aus Befehlsname und Argumenten; lesende Whitelist-Befehle ohne Bestätigung, alle anderen mit Bestätigung; Abonnement-/Blockier-/Transaktionsbefehle werden abgelehnt. |
| `s3_list` | Schreibgeschützt | Objekte in einem S3 Bucket auflisten (`prefix`, `maxKeys` 1..200, `startAfter`). |
| `s3_stat` | Schreibgeschützt | Objektgröße, ETag, Content-Type und Änderungszeit anzeigen. |
| `s3_read` | Schreibgeschützt | Objekt bereichsweise lesen (`offset`, `maxBytes` 1..65536); gültiges UTF-8 wird als Text zurückgegeben, sonst eine Hex-Vorschau von bis zu 256 Bytes. |
| `s3_write` | Schreiben (Bestätigung) | UTF-8-Textobjekt schreiben (bis zu 256K Zeichen), optional mit `contentType`. |
| `s3_delete` | Schreiben (Bestätigung) | Einzelnes S3-Objekt löschen. |
| `s3_presign` | Schreibgeschützt | Vorab signierte URL für GET/HEAD erzeugen (Standard GET, `expiresIn` 60..604800 Sekunden). |

## Voraussetzungen

- **OpenCode Desktop 2.6.x** (Plugin-Vertrag `1.22`, verifiziert mit 2.6.7).
- **SSH / SFTP / SSH-Tunnel**: werden vom integrierten `ssh2`-Treiber übernommen; weder System-`ssh`/`scp` noch eine OpenSSH-Installation sind erforderlich.
- **MySQL / PostgreSQL / Redis / S3**: keine Installation von `mysql.exe`, `psql`, `redis-cli`, `aws` oder `mc` erforderlich; dies übernimmt die Bun-Laufzeit, die im OpenCode-Server enthalten ist.
- **Node.js >= 20** wird nur für Entwicklung und Tests benötigt.

## Installation

### Option 1: Installation über npm (empfohlen)

Auf npm veröffentlicht: <https://www.npmjs.com/package/opencode-remote-ops>

```bash
opencode plugin add opencode-remote-ops@latest
```

`@latest` prüft beim Start von OpenCode automatisch auf Updates; alternativ können Sie eine Version festlegen (z. B. `opencode-remote-ops@0.11.0`) oder mit `opencode plugin update` manuell aktualisieren.

Oder direkt in `opencode.jsonc` eintragen:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-remote-ops"]
}
```

### Option 2: Lokales Plugin-Verzeichnis (Repository klonen)

Das Repository in das lokale Plugin-Verzeichnis von OpenCode legen; der Verzeichnisname muss `opencode-remote-ops` lauten:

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

Nach der Installation oder Aktualisierung (bei lokalen Klonen nach `git pull` erneut `npm install --omit=dev` ausführen):

1. OpenCode Desktop neu starten oder unter **Einstellungen → Erweiterungen → Plugins** auf **Neu laden** klicken (Plugins neu einlesen).
2. Falls die Berechtigungsabfrage „Plugin Remote Ops aktivieren?“ erscheint, auf **Aktivieren** klicken.
3. Mit `opencode api plugin.list` in der OpenCode CLI prüfen, ob das Plugin geladen ist (unter Windows Desktop kann `opencode-cli.exe api plugin.list` aus dem Installationsverzeichnis verwendet werden).

Die Ausgabe sollte `id: "remote-ops"`, `features: { server: true, gui: true }` und `state.status: "active"` enthalten.

> Bei einer lokalen Kopie `git pull` im Plugin-Verzeichnis ausführen und anschließend neu starten bzw. das Plugin neu laden. Das Überschreiben von Dateien im laufenden Betrieb lädt die GUI-Hälfte nicht unbedingt neu.

## Verwendung

### 1. Verbindung erstellen

Das rechte Panel **„Remote Ops“** öffnen, zu **Verbindungen** wechseln und auf **Neue Verbindung** klicken (alternativ in der Befehlspalette `Remote Ops: Verbindungen verwalten` ausführen).

| Typ | Felder | Hinweise |
|---|---|---|
| **SSH** | Host, Port, Benutzername, Authentifizierungsmethode (PEM-Privatschlüssel / Passwort), Passphrase des privaten Schlüssels (optional) | Standardport 22. |
| **MySQL / PostgreSQL** | Host, Port, Datenbankname, Benutzername, Passwort, SSH-Tunnel (optional) | Standardports 3306 / 5432. |
| **Redis** | Host, Port (Standard 6379), Datenbanknummer (Standard 0), Benutzername (optional), Passwort (optional), SSH-Tunnel (optional) | Erfordert Redis 7.2+. |
| **S3** | Endpoint (optional), Region (Standard `us-east-1`), Bucket, Access Key ID, Secret Access Key, Session Token (optional), Virtual Hosted Style | Direkte Verbindung zu Endpoint, kein SSH-Tunnel. |

S3-Konfigurationshinweise:

- **AWS S3**: Endpoint leer lassen, Region auf die AWS-Region setzen; Virtual Hosted Style je nach Zugriffsart aktivieren.
- **Alibaba Cloud OSS**: Endpoint auf `https://oss-cn-shanghai.aliyuncs.com` setzen (durch die eigene Region ersetzen), Region auf `oss-cn-shanghai` und **Virtual Hosted Style aktivieren** (Zugriff über `<bucket>.oss-cn-shanghai.aliyuncs.com`).
- **MinIO / R2 / andere S3-kompatible Dienste**: Endpoint auf die vom Anbieter angegebene `https://...`-Adresse setzen und Virtual Hosted Style entsprechend der Anbieterdokumentation wählen.

Weitere Regeln:

- Verbindungsnamen müssen innerhalb desselben Typs (SSH / MySQL / PostgreSQL / Redis / S3) eindeutig sein (Leerraum am Anfang/Ende und Groß-/Kleinschreibung werden ignoriert); gleiche Namen über verschiedene Typen hinweg sind zulässig.
- Bleibt ein sensibles Feld beim Bearbeiten leer, wird der bisherige Wert beibehalten; das Löschen einer Verbindung löscht auch die zugehörigen Zugangsdaten im Schlüsselbund.
- Ist **Schreibgeschützte Verbindung** aktiviert, werden Schreibvorgänge für diese Verbindung direkt abgelehnt, ohne Bestätigungsdialog.
- Es gibt keine Schaltflächen zum manuellen Verbinden/Trennen: KI-Tool-Aufrufe verbinden automatisch, das Panel zeigt nur den Verbindungsstatus an.

### 2. KI arbeiten lassen

Die KI ruft zuerst `remote_list_connections` auf, um die `connectionId` zu erhalten, und dann das passende Tool. Beispiele:

- SSH: `ssh_exec(connectionId, command, timeoutSec?)`
- SSH-Dateien: `ssh_upload(connectionId, localPath, remotePath, timeoutSec?)`, `ssh_download(connectionId, remotePath, localPath, timeoutSec?)`
- Datenbank: `db_query(connectionId, sql, maxRows?)`, `db_schema(connectionId, table?)`, `db_export(connectionId, localPath?, tables?, includeSchema?, includeData?, timeoutSec?)`, `db_import(connectionId, localPath, timeoutSec?)`
- Redis: `redis_command(connectionId, args, timeoutSec?)`, z. B. `["GET", "key"]`
- S3: `s3_list(connectionId, prefix?, maxKeys?, startAfter?, timeoutSec?)`, `s3_read(connectionId, key, offset?, maxBytes?, timeoutSec?)`, `s3_presign(connectionId, key, method?, expiresIn?, timeoutSec?)`
- Verbindung: `remote_save_connection(kind, name, ...)` zum Hinzufügen (nicht direkt angegebene Zugangsdaten auslassen; das Plugin fragt per sicherem Dialog bzw. vorbefülltem Formular für SSH-Schlüssel ab) oder `remote_save_connection(connectionId, kind, ...)` zum Aktualisieren (nur übergebene Felder ändern, ausgelassene Zugangsdaten verwenden Keychain-Werte, Dialog/Formular nur bei neuen Zugangsdaten); gespeichert wird erst nach bestandenem Verbindungstest.

Je nach wirksamem Genehmiger und Umfang werden Vorgänge direkt ausgeführt, vom konfigurierten Genehmigungsmodell geprüft (automatische Genehmigung) oder öffnen eine Bestätigung und laufen erst nach **Ausführen**. Der Host-Berechtigungsdialog (In-App-Dock oder OS-Hintergrundbenachrichtigung) bietet **Immer erlauben**, was eine Allow-Regel in die Berechtigungen der aktuellen Sitzung schreibt (neue Sitzungen fragen erneut; passende Sitzungsregeln überspringen sowohl manuelle Bestätigung als auch Genehmigungsmodell); der Host kann für die Dialog-Schaltfläche nebenbei seinen eigenen projektbezogenen Eintrag ablegen, aber der evaluate-Hook ignoriert Host-Genehmigungen und erzwingt stets eine manuelle Bestätigung, wenn keine Sitzungsregel passt. Lese- und Schreibumfang schalten sich nie gegenseitig frei, schreibgeschützte Verbindungen lehnen Schreibvorgänge vor jeder Genehmigungsprüfung ab. Der Ausweich-Bestätigungsdialog bietet ebenfalls **Immer erlauben** (in Sitzungsregeln gespeichert). Die automatische Genehmigung kann risikoarme Vorgänge automatisch freigeben; risikoarme Fehler oder Prüfungsfehler öffnen eine Bestätigung mit Begründung. **Ablehnen** oder die Schließen-Schaltfläche wird im Audit protokolliert; Klicken außerhalb oder Esc lässt die Bestätigung offen.

### 3. Panel und Audit

- **Hauptpanel**: Zusammenfassung des Verbindungsstatus, einzelne Umschalttaste zwischen Operationsstream und Verbindungen, sitzungsbezogener Operationsstream mit Filtern nach Verbindung / nur Schreibvorgänge, Anzeige leeren und eine Schaltfläche „Einstellungen“, die die Remote-Ops-Einstellungsseite direkt öffnet.
- **Verbindungsansicht**: Suche nach Name, Host oder Tag; Filter nach Protokoll und Tags; Verbindungskarten mit Typ-Badges, Zieladressen und Tags; Bearbeiten/Löschen (Löschen mit Bestätigung), Erstellen/Bearbeiten in einem eigenen Dialog sowie eine Schaltfläche „Einstellungen“ im Fußbereich, die die Remote-Ops-Einstellungsseite direkt öffnet.
- **Remote-Ops-Einstellungsseite**: Die Einstellungs-Schaltflächen in der Fußzeile des Hauptpanels und des Verbindungsmanagers öffnen direkt die offizielle OpenCode-Einstellungsseite über `Layout.OpenSettings("remote-ops")` (kein separater Einstellungsdialog). Sie bietet globalen Genehmiger (Mensch / automatisch), Genehmigungsumfang (nur Schreibvorgänge / alle Vorgänge), Genehmigungsmodell (bei automatischer Genehmigung), Schalter „Geschwärzte Ausgabezusammenfassung im Audit speichern“ und Audit-Einträge löschen (mit Bestätigung). Das Plugin speichert oder listet keine gemerkten Genehmigungen und speichert auch keine projektbezogenen Genehmigungen; „Immer erlauben“-Regeln leben in der aktuellen Sitzung.
- **Leeren** im Operationsstream entfernt nur die Anzeige und Filter der aktuellen Sitzung (einschließlich ihrer Unteragenten-Sitzungen) im Speicher; Audit-Einträge werden nicht gelöscht. Standardmäßig bleiben pro Sitzung die letzten 200 Vorgänge erhalten (die globale Obergrenze folgt der Sitzungseinstellung) und das Audit behält maximal 500 Einträge; beides ist in den Einstellungen änderbar (Vorgänge pro Sitzung: 100/200/500/1000; Audit-Einträge: 200/500/1000/2000), und ein Verringern kürzt vorhandene Historieneinträge sofort.

### 4. Konten-Import/Export

Die Remote-Ops-Einstellungsseite enthält den Abschnitt **Konten-Import/Export**. **Exportieren** öffnet einen Auswahldialog (standardmäßig sind alle exportierbaren Verbindungen ausgewählt; bei einer DB-/Redis-Verbindung mit SSH-Tunnel wird die SSH-Verbindung automatisch ausgewählt und gesperrt; Verbindungen mit nicht auflösbarem Tunnelziel sind blockiert). Nach Bestätigung wird die Verschlüsselungs-Passphrase zweimal abgefragt (8–1024 Zeichen); danach wird die verschlüsselte Hülle als `remote-ops-accounts-YYYYMMDD-HHMMSS.json` in den Downloads gespeichert. Die Datei enthält private Schlüssel und Passwörter – Datei und Passphrase sicher aufbewahren.

**Import** wählt eine Export-JSON-Datei, fragt die Passphrase ab und zeigt eine Vorschau mit Name, Typ, Ziel, Zugangsdatenstatus und Status (neu, Namenskonflikt oder ungültig mit Grund) je Verbindung. Wähle **Vorhandene überspringen (lokal behalten)** oder **Vorhandene überschreiben**; Überschreiben behält lokale Verbindungs-ID und Position, trennt eine aktive Laufzeit und ersetzt Metadaten und Zugangsdaten vollständig (fehlende optionale oder alte Auth-Geheimnisse werden gelöscht). Vorhandene Host-Genehmigungen oder Sitzungsregeln werden vom Plugin nicht gelöscht. Ungültige Einträge werden übersprungen, Fehler im Hinweis der Einstellungsseite gemeldet; der Import testet oder verbindet Verbindungen nie automatisch.

### 5. SQL-Datei-Export/Import

**Export** (`db_export`) schreibt eine einzelne Klartext-UTF-8-`.sql`-Datei aus einer gespeicherten MySQL-/PostgreSQL-Verbindung, standardmäßig mit Struktur und Daten. `localPath` ist optional: relative Pfade werden unter dem aktuellen Arbeitsbereich aufgelöst, und ohne Angabe (oder bei leerer Zeichenkette) wird `db-export-YYYYMMDD-HHMMSS-<4-Hex>.sql` im Arbeitsbereichsstamm erzeugt. `tables` (bis zu 200 Tabellennamen) beschränkt den Export auf diese Tabellenauswahl; andernfalls wird die gesamte aktuelle Datenbank (PostgreSQL: aktuelles Schema) exportiert. `includeSchema` und `includeData` sind standardmäßig `true`, mindestens eines muss `true` bleiben; `timeoutSec` ist 1..3600 Sekunden (Standard 600). Vorhandene Zieldateien werden nie überschrieben: Die Ausgabe erfolgt zuerst in eine temporäre Datei und wird bei Erfolg atomar umbenannt. Die MySQL-Ausgabe enthält Sitzungs-`SET`-Header/Footer, `SHOW CREATE TABLE` und – bei Schema-Export der gesamten Datenbank – Views, Routinen, Trigger und Events; die PostgreSQL-Ausgabe wird in `BEGIN;`/`COMMIT;` eingeschlossen und enthält Enums, Sequenzen, Tabellen, Constraints/Indizes und Kommentare des aktuellen Schemas (Funktionen, Views und Trigger sind nur beim Schema-Export der gesamten Datenbank enthalten). Das Tool gibt nur Dateipfad, Byteanzahl sowie Tabellen-/Zeilen-/Anweisungsstatistiken zurück, niemals SQL-Inhalte.

**Import** (`db_import`) streamt eine UTF-8-`.sql`-Datei (relative Pfade beziehen sich auf den aktuellen Arbeitsbereich, der für relative Pfade erforderlich ist) und führt Anweisungen einzeln gegen die Verbindung aus, wobei beim ersten Fehler gestoppt wird. Vor jeder Bestätigungsaufforderung validiert ein Preflight-Scan die Datei (normale Datei, ≤ 1 GiB, striktes UTF-8 ohne NUL, Anweisungen ≤ 64M Zeichen, nicht leer) und erstellt eine im Bestätigungsdialog und Vorgangsstream angezeigte Zusammenfassung: Dateipfad und -größe, Gesamtanweisungen, Zählungen nach Kategorie (CREATE / INSERT / ALTER / DROP / TRUNCATE / DELETE / UPDATE / SELECT / sonstige) und Anzahl destruktiver Anweisungen (DROP, TRUNCATE, DELETE, ALTER). PostgreSQL-`COPY ... FROM stdin`-Datenblöcke und psql-Metabefehle (wie `\connect`, `\restrict`, `\.`) werden im Preflight mit Zeilennummer abgelehnt. **Importe verwenden nie das Genehmigungsmodell**: Wenn eine Genehmigung nötig ist, gehen sie direkt zur manuellen Bestätigung, und in der aktuellen Sitzung gespeicherte „Immer erlauben“-Regeln sowie die Option „Immer erlauben“ funktionieren wie bei anderen Vorgängen; schreibgeschützte Verbindungen lehnen Importe vor dem Preflight ab. Bei Fehlern meldet das Ergebnis die fehlgeschlagene Anweisungsnummer, ihre Startzeile und die ausgeführte Anzahl; der Datenbankfehler wird geschwärzt (Zugangsdaten entfernt) und auf ≤ 1000 Zeichen gekürzt, und das Plugin hängt nie SQL-Anweisungstext an. Die Datei wird zur Ausführungszeit erneut validiert, falls sie sich nach der Bestätigung geändert hat. Bei Erfolg liefert das Tool nur Pfad, Bytes, Anweisungs-/Ausführungs-/betroffene Zeilen-Zählungen — nie SQL-Inhalt.

## Sicherheitsmodell

- **Zugangsdaten leben nur im OS-Schlüsselbund** (Windows Credential Manager / macOS Keychain / Linux Secret Service). Stores enthalten nur nicht-sensitive Verbindungsmetadaten (ID, Name, Typ, Tags, Schreibschutz, Ziel, `sshTunnel`, nicht-sensitive Redis-/S3-Felder usw.), Audit-Einträge und Einstellungen; das Plugin speichert keine Genehmigungen.
- **Die KI hat keinen Zugriff auf Zugangsdaten**: Bei Probes/Operationen der integrierten Treiber übergibt die GUI das aktuelle Passwort, den privaten Schlüssel oder das S3-Geheimnis vorübergehend per lokalem RPC (`dbRun` / `redisRun` / `s3Run` / `ssh*`) an den Serverprozess; nach Abschluss, Timeout oder Abbruch werden sie freigegeben, nicht auf Datenträger geschrieben und nicht in Logs/Audits erfasst; Fehlermeldungen werden redigiert.
- **Prüfung auf gleicher Maschine**: Die integrierten Treiber werden nur aktiviert, wenn `Servers.Endpoint().sameMachine === true`; ist dies nicht bestätigbar oder läuft der Server auf einer anderen Maschine, schlägt die Verbindung fail-closed fehl, statt auf System-Clients zurückzufallen.
- **Automatisches Verbinden**: Bei der ersten Nutzung einer Verbindung durch die KI wird automatisch verbunden; Schreibvorgänge erfordern weiterhin vorher eine Bestätigung. Bei Verbindungsfehlern wird ein redigierter Fehler angezeigt und beim nächsten KI-Vorgang automatisch erneut versucht.
- **Schreibbestätigung und Schreibschutz**: `classifyCommand` / `classifySql` / `classifyRedisCommand` behandeln unbekannte Operationen konservativ als Schreib-/sensible Operation; `s3_write` / `s3_delete` erfordern immer eine Bestätigung. Die Schreibschutz-Klassifizierung ist nur eine Bestätigungsrichtlinie, keine Sandbox; verwenden Sie Konten mit minimalen Berechtigungen.
- **Genehmigung durch und Umfang**: Wer genehmigt, wird global festgelegt (Mensch oder konfiguriertes Modell); der Genehmigungsumfang (globale Einstellung übernehmen, nur Schreibvorgänge oder alle Vorgänge) wird pro Verbindung und global gesetzt; bei Übernahme gilt der globale Umfang, sonst der strengere. Die automatische Genehmigung ruft das konfigurierte Modell über die zustandslose `experimental.generate`-API des Server-Plugins auf (ohne Verlauf oder Tools) und sendet nur Vorgangsmetadaten sowie redigierte Befehls-/SQL-Details, niemals Zugangsdaten. Das Modell kann Vorgänge mit geringem Risiko automatisch genehmigen, aber nicht stellvertretend für den Benutzer ablehnen; bei hohem Risiko, fehlendem Modell, Timeout, RPC-Fehler oder ungültigem Ergebnis wird auf manuelle Bestätigung mit Begründung im Dialog umgeschaltet; schreibgeschützte Verbindungen lehnen Schreibvorgänge weiterhin sofort ab. Die Begründung für die manuelle Bestätigung wird in der aktuellen OpenCode-Oberflächensprache angefordert.
- **Wie „Immer erlauben“ gemerkt wird**: Das Plugin speichert keine Genehmigungen und speichert nie projektbezogene Genehmigungen. **Immer erlauben** (Host-Dialog oder Ausweichdialog) schreibt über `ctx.session.update` eine Regel `{ action: "remote_ops", resource: scopeKey, effect: "allow" }` in `Session.Info.permissions`; Genehmigungsprüfungen lesen zuerst die Sitzungsregeln und überspringen bei exakter Übereinstimmung sowohl menschliche als auch KI-Genehmigung; der evaluate-Hook lässt nur passende Sitzungsregeln durch und erzwingt sonst `ask` (er verlässt sich für `remote_ops` nicht auf Host-Standards oder Host-Genehmigungen). Die Host-Berechtigungsanfrage sendet `resources: [scopeKey]` und `save: [scopeKey]`, damit der Host-Dialog die Schaltfläche **Immer erlauben** anzeigt; eine dabei vom Host angelegte projektbezogene Genehmigung wird vom evaluate-Hook ignoriert und schaltet keine künftigen Sitzungen frei. Lese- und Schreibumfang schalten sich nie gegenseitig frei; schreibgeschützte Verbindungen lehnen Schreibvorgänge vor jeder Prüfung ab; alte `approvals`-Store-Daten werden nicht migriert.
- **Redis**: Lesende Whitelist-Befehle ohne Bestätigung, alle übrigen mit Bestätigung; Abonnement-/Blockier-/Transaktionssteuerungsbefehle werden direkt abgelehnt; das Passwort darf leer sein.
- **S3**: Secret Access Key / Session Token werden im Schlüsselbund gespeichert; S3-Zugangsdatenmuster sowie `X-Amz-Signature` / `X-Amz-Credential` / `X-Amz-Security-Token` werden in Zusammenfassungen/Audits redigiert; die von `s3_presign` zurückgegebene vorab signierte URL wird unverändert wie angefordert angezeigt, die Audit-Zusammenfassung bleibt jedoch redigiert. Der S3-Client erhält Verbindungsparameter explizit und liest weder `S3_*`- / `AWS_*`-Umgebungsvariablen noch `.env` im Arbeitsverzeichnis (cwd).
- **SSH**: Verbindungsdaten und Zugangsdaten pro Operation werden über lokales RPC vorübergehend an den server-seitigen integrierten `ssh2`-Treiber übergeben (nur Server auf derselben Maschine); Hostschlüssel werden gegen `known_hosts` im Plugin-Datenverzeichnis geprüft, unbekannte Hosts werden per accept-new akzeptiert und zurückgeschrieben; keine temporären Dateien für private Schlüssel und kein System-OpenSSH.
- **SSH-Dateiübertragung**: Verwendet integriertes `ssh2`-SFTP (kein lokales `scp`); Uploads schreiben remote, erfordern eine Bestätigung und werden bei schreibgeschützten Verbindungen abgelehnt; Downloads lesen remote und schreiben lokal, erfordern eine Bestätigung und sind bei schreibgeschützten Verbindungen erlaubt; relative lokale Pfade werden unter dem aktuellen Arbeitsbereich aufgelöst und der Bestätigungsdialog zeigt die vollständigen lokalen/entfernten Pfade; nur einzelne Dateien.
- **SQL-Datei-Export/Import**: `db_import` verwendet nie das Genehmigungsmodell — wenn eine Genehmigung nötig ist, geht es direkt zur manuellen Bestätigung, und „Immer erlauben“ folgt denselben Sitzungsregeln wie andere Vorgänge (Sitzungsregeln können die Prüfung abkürzen, der Ausweichdialog folgt `allowAlways`, und `save` wird gesendet, damit der Host-Dialog die Schaltfläche „Immer erlauben“ anzeigt); schreibgeschützte Verbindungen lehnen Importe vor dem Preflight ab. Das Plugin schreibt nie SQL-Dateiinhalte (Importanweisungen/-datenzeilen und exportiertes SQL) in Tool-Ergebnisse, Snapshots, `summary`/`command`/`stdout`/`stderr` des Vorgangsstreams, Audit-Einträge (einschließlich Ausgabezusammenfassungen), Benachrichtigungen oder eigene Fehlermeldungen; nur Pfade, Byte-Zählungen, Anweisungs-/Zeilen-/Klassifizierungsstatistiken, Anweisungsnummern/-zeilen und geschwärzte Fehler werden offengelegt (von der Datenbank erzeugte Fehlermeldungen werden erst nach Zugangsdaten-Schwärzung und Kürzung durchgereicht), und Preflight-Fehler enthalten keinen SQL-Text. Der Export schreibt eine reine UTF-8-`.sql`-Datei in den gewählten Arbeitsbereichspfad und verweigert das Überschreiben vorhandener Dateien; bewahre exportierte Dateien selbst sicher auf. Beide Tools laufen nur über den integrierten Treiber auf demselben Rechner, benötigen eine gespeicherte Verbindung und für relative oder Standardpfade ein Arbeitsbereichsverzeichnis.
- **Audit-Redaktion**: Umfasst gängige Passwort-/Token-/URL-Zugangsdaten, PEM-Schlüsselblöcke, SQL `IDENTIFIED BY`, Redis-Authentifizierungsparameter, AWS/S3-Zugangsdaten und Signaturen in vorab signierten Abfrage-URLs.
- **Konten-Import/Export**: Exportdateien werden mit einer Benutzer-Passphrase verschlüsselt (scrypt N=32768/r=8/p=1 + AES-256-GCM mit authentifiziertem Header) und enthalten nur Chiffretext sowie Format-/KDF-Metadaten. Die Passphrase wird nie gespeichert, protokolliert, auditiert oder in Snapshots/Hinweise aufgenommen; Klartext-Zugangsdaten existieren nur im OS-Schlüsselbund, im App-Half-Speicher (nach Abschluss/Abbruch/Fehler geleert) und als kurzlebige lokale RPC-Parameter an Server-`vaultSeal`/`vaultOpen` (`node:crypto`), die nur nach Bestätigung von `Servers.Endpoint().sameMachine === true` durch die GUI aufgerufen werden. Die Window-Hälfte liest keine Klartext-Geheimnisse aus dem Schlüsselbund; der Import-Vorschau-Snapshot enthält weder Zugangsdaten noch Dateipfade. Import/Export schreiben keine Audit-Einträge und stellen keine KI-Tools bereit.

## Bekannte Einschränkungen

- **SSH**: Der integrierte `ssh2`-Treiber liest `~/.ssh/config` nicht und unterstützt weder ssh-agent noch ProxyJump oder Hardware-Schlüssel; die Dateiübertragung unterstützt nur einzelne Dateien per SFTP.
- **Redis**: Hängt vom nativen `Bun.RedisClient` ab und erfordert Redis 7.2+; keine Unterstützung für Sentinel, Cluster, TLS-Konfiguration, Pub/Sub-/Blocking-Warteschlangen-Konsum oder Transaktionsorchestrierung; nur einzelne Befehle.
- **S3**: Kein Erstellen/Löschen von Buckets, keine Bucket-übergreifenden Operationen, keine mehrteiligen Uploads großer Dateien, keine Binärschreibvorgänge, kein Kopieren/Verschieben von Objekten, keine Versionierung/ACL/Tags/SSE, kein benutzerdefiniertes TLS-CA und kein SSH-Tunnel; `s3_read` liefert standardmäßig höchstens 64KB, `s3_write` akzeptiert bis zu 256K Zeichen, `s3_presign` unterstützt nur GET/HEAD. `Bun.S3Client` bietet keine Schnittstelle zum Schließen/Abbrechen; nach Timeout/Abbruch kann die zugrunde liegende HTTP-Anfrage serverseitig noch abgeschlossen werden.
- **MySQL**: Bei direkten Verbindungen zu remote MySQL 8 mit `caching_sha2_password` ohne TLS kann die Authentifizierung fehlschlagen, da `allowPublicKeyRetrieval` bewusst deaktiviert ist, um RSA-Public-Key-Substitution zu vermeiden; verwenden Sie einen SSH-Tunnel oder ein `mysql_native_password`-Konto. Derzeit keine TLS-CA-UI.
- **Schreibschutz-Klassifizierung**: Basiert auf einer heuristischen Whitelist und dient nur der Entscheidung, ob eine Bestätigung erforderlich ist; keine Sandbox. Schreibgeschützte Verbindungen lehnen als Schreibvorgang klassifizierte Operationen ab, Leseoperationen können jedoch weiterhin sensible Daten lesen und der KI anzeigen. Die KI-Genehmigung ist eine unterstützende Prüfung, keine Garantie, und sendet Vorgangsdetails (ohne Zugangsdaten) an den gewählten Modellanbieter.
- **Mehrere Arbeitsbereiche**: Ohne Fenster-Polling schlagen Aufgaben nach dem Timeout für nicht abgeholte Aufgaben fehl und fordern zum Öffnen des Panels auf.
- **Konten-Import/Export**: erfordert einen lokalen (gleicher Rechner) OpenCode-Server; Exporte gehen immer in die Downloads (keine Ortsauswahl) im festen verschlüsselten `.json`-Umschlagformat; eine vergessene Passphrase kann nicht wiederhergestellt werden; Klartext-Export wird nicht angeboten; globale Einstellungen, Host-Genehmigungen, Sitzungsregeln, Audit-Einträge und known_hosts werden nicht übertragen; Importe testen Verbindungen nie (bitte separat prüfen).
- **SQL-Datei-Export/Import**: keine `mysqldump`-/`pg_dump`-/`mysql`-/`psql`-CLIs (nur integrierter Treiber); PostgreSQL-`COPY ... FROM stdin`-Blöcke und psql-Metabefehle werden abgelehnt (stattdessen `pg_dump --inserts` oder die `db_export`-Ausgabe dieses Plugins verwenden); MySQL-Spatial-/unbekannte Spaltentypen (`geometry`, `point` usw.) lassen den Datenexport mit einer Fehlermeldung fehlschlagen, die Tabelle und Spalte nennt (Rein-Struktur-Export mit `includeData=false` funktioniert); implizite Commits von MySQL-DDL führen dazu, dass bei einem fehlgeschlagenen Import frühere Anweisungen angewendet bleiben können; der PostgreSQL-Schema-Export schlägt fehl, wenn eine Spalte einen benutzerdefinierten Typ außer Enums (domain/composite/range) verwendet (Datenexport mit `includeSchema=false` funktioniert); die Angabe einer Partitionstabelle in `tables` führt zu einem Fehler, während der Export der gesamten Datenbank Partitionstabellen stillschweigend ausschließt; Materialized-View-Daten werden nicht exportiert (Materialized Views werden nur als Definition mit `WITH NO DATA` exportiert); und nur das aktuelle Schema wird exportiert/importiert (keine schemaübergreifende Unterstützung); große Tabellen ohne Primärschlüssel nutzen langsamere `LIMIT`/`OFFSET`-Paginierung (konsistente MySQL-Snapshots erfordern InnoDB); vorhandene Exportdateien werden nie überschrieben; Exportdateien sind Klartext-SQL ohne Komprimierung/Verschlüsselung; Dateien sind auf 1 GiB und einzelne Anweisungen auf 64M Zeichen begrenzt; es gibt keine GUI-Schaltflächen für manuellen Export/Import (nur KI-Tools); ein Import kennt keinen „Bei Fehler fortfahren“-Modus und keine Wiederholung auf Anweisungsebene; eine gespeicherte Verbindung und ein Arbeitsbereichsverzeichnis (für relative/Standardpfade) sind erforderlich; in der MySQL-Exportreihenfolge werden Views vor Routinen ausgegeben, daher kann eine View, die eine gespeicherte Funktion aufruft, beim Import zuerst die Routinen benötigen.
- **Kompatibilität**: Verifiziert mit OpenCode Desktop 2.6.7 (Bun 1.4.4) unter Windows; POSIX-Privatschlüsselberechtigungen und Keychain-/Secret-Service-Backends unter macOS/Linux sind gemäß Dienstvertrag implementiert, wurden aber nicht einzeln auf echter Hardware verifiziert.

## Projektstruktur

```text
src/
  index.js              Server-Plugin-Einstieg (@opencode/plugin)
  server.js             Tool-Registrierung, RPC, Aufgabenwarteschlange/Timeouts/Formatierung
  lib/
    approval.js         Aufbau des Genehmigungs-Prompts und striktes Parsen der Modellantwort
    classify.js         Lese-/Schreibklassifizierung für SSH/SQL/Redis
    db-driver.js        Integrierter Bun.SQL-Treiber (MySQL/PostgreSQL)
    redis-driver.js     Integrierter Bun.RedisClient-Treiber
    s3-driver.js        Integrierter Bun.S3Client-Treiber
    ssh-driver.js       Integrierter ssh2-Treiber (SSH-Ausführung/SFTP/Tunnel)
    sql-dump.js         SQL-Export-Dialekthelfer (Bezeichner/Literale/INSERT/Header-Footer)
    sql-file.js         Streaming-SQL-Dateisplitter, Klassifizierer und Vorab-Scanner
    vault-crypto.js     Passphrasen-verschlüsselte Konten-Export-Hülle (scrypt + AES-256-GCM)
    parse.js            Ergebnisformatierung und -kürzung
    jobs.js             Aufgabenwarteschlange
    schema-sql.js       SQL-Erzeugung für Tabellenstrukturen
    secrets.js          Aufteilung privater Schlüssel
gui/
  plugin.toml           GUI-Manifest (contract 1.22, capabilities: secrets/server-rpc)
  app.js                App-Hälfte: Verbindungen/Tunnel/Zugangsdaten/Audit/RPC-Polling/integrierte Treiber
  init.js               Window-Hälfte: Panel, Verbindungsverwaltung, Einstellungsseite-Einstieg, Bestätigungsdialoge
  locales/              Oberflächentexte zh / zht / en / ja / ko / de / es / fr (folgen der OpenCode-Spracheinstellung)
  lib/                  Reine GUI-CJS-Logik (secrets/redact/audit/commands/schema/parse/messages/vault)
test/                   Unit-Tests und Host-Simulationstests (444 Tests, 26 Dateien)
test-support/           Test-Hilfen (I18n-Mock)
docs/                   Design-Spezifikationen und Implementierungspläne
```

## Entwicklung und Tests

```bash
npm test
# oder
node --test
```

Tests decken Lese-/Schreibklassifizierung, integrierte Treiber (einschließlich Regressionstests zur Umgebungsisolation von echtem Bun S3 sowie ssh2-Hostschlüssel-/Ausführungs-/SFTP-/Tunnel-Treiber), RPC-Validierung/-Schwärzung, GUI-Verbindungsmodell und Formulare, Eingabeaufforderungen für Zugangsdaten beim Hinzufügen/Aktualisieren, Bearbeitungsformular-Unterstützung und Formular-Speicherschutz, Genehmigungsmethode/-umfang und Modellentscheidungen, „Immer erlauben“-Regeln in Sitzungsberechtigungen, Lokalisierung und Nachrichtenkataloge sowie hostsimulierte Ausführung/Bestätigung/Abbruch/Audit ab. SQL-Datei-Export/Import-Tests decken den Streaming-Splitter/Klassifizierer/Preflight-Scanner, Dialekt-Dump-Helfer, Treiber-Export/-Import, RPC-/Tool-Validierung sowie GUI-Preflight, direkte manuelle Bestätigung bei erforderlicher Genehmigung und „Immer erlauben“-Behandlung. Derzeit bestehen `444/444` Tests. Tests für Konten-Import/Export decken den verschlüsselten Vault-Umschlag, Teil-Exportauswahl, Import-Vorschauvalidierung und hostsimulierte Anwendung/Rollback ab.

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

### Lokale RPC-Schnittstelle (Entwicklerreferenz)

GUI und Server-Seite kommunizieren über das RPC `remoteops`:

- `poll` / `finish`: Aufgaben übernehmen und Ergebnisse zurückmelden
- `driverStatus`: Verfügbarkeit integrierter Treiber erkennen (`mysql`/`postgres`/`redis`/`s3`/`ssh`)
- `dbRun` / `dbCancel`: MySQL-/PostgreSQL-Abfragen
- `dbImportScan` / `dbExportRun` / `dbImportRun`: Vorab-Scan und Export-/Import-Läufe für SQL-Dateien (über `operationStart`/`operationPoll`; Abbruch von Export/Import über `dbCancel`; Vorab-Scan ist nicht abbrechbar)
- `redisRun` / `redisCancel`: Redis-Befehle
- `s3Run` / `s3Cancel`: S3-Objektoperationen
- `sshProbe` / `sshExec` / `sshTransfer` / `sshCancel`: SSH-Sonde, Befehlsausführung und SFTP-Übertragungen
- `sshTunnelStart` / `sshTunnelStop` / `sshTunnelStatus`: SSH-Tunnel für lokale Portweiterleitung
- `vaultSeal` / `vaultOpen`: Konten-Export-Payload versiegeln / eine passphrasen-verschlüsselte Konten-Exportdatei lesen und entschlüsseln (Server `node:crypto`; nur gleicher Rechner)

## Mitwirken

Issues und Pull Requests sind willkommen. Vor dem Einreichen:

1. `node --test` ausführen und sicherstellen, dass alle Tests bestehen.
2. Drittanbieter-Laufzeitabhängigkeiten auf `ssh2` beschränken (und `@opencode/plugin` für Paketmetadaten); keine externen CLIs für Datenbank-/Redis-/S3-/SSH-Operationen aufrufen.
3. Zugangsdaten niemals in Stores, Logs, Test-Snapshots oder Dokumentation schreiben.
4. Oberflächentexte knapp halten: nur funktionale Beschriftungen, Status und Fehlermeldungen.
5. Bei Änderungen an Hauptfunktionen alle sprachlichen READMEs gemeinsam aktualisieren.

## Lizenz

Dieses Projekt steht unter der [MIT License](LICENSE).
