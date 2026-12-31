# opencode-remote-ops

**Plugin d'opérations distantes pour OpenCode Desktop** : gérez les connexions SSH, MySQL, PostgreSQL, Redis et S3 depuis le panneau latéral et laissez l'IA exécuter des opérations distantes contrôlées.

[English](README.md) | [简体中文](README.zh.md) | [繁體中文](README.zht.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Deutsch](README.de.md) | [Español](README.es.md) | Français

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Fonctionnalités

- **Import/export de comptes** : depuis la page de paramètres Remote Ops, exportez tout ou partie des connexions (SSH, MySQL, PostgreSQL, Redis, S3) avec leurs identifiants du trousseau de l'OS (clés privées/phrases secrètes/mots de passe SSH, mots de passe DB/Redis, S3 Secret Access Key/Session Token) vers un fichier JSON chiffré par phrase secrète (scrypt + AES-256-GCM) dans Téléchargements. Sélectionner une connexion DB/Redis tunnelisée inclut et verrouille automatiquement sa connexion SSH ; l'import affiche un aperçu sans identifiants et applique les entrées nouvelles/en conflit avec ignorer ou écraser (écraser déconnecte et remplace entièrement les métadonnées et les identifiants) ; nécessite un serveur OpenCode local (même machine).
- **Gestion unifiée des connexions** : le panneau latéral bascule entre **Opérations** et **Connexions** ; la vue Connexions permet de rechercher par nom, hôte ou étiquette, de filtrer par protocole et étiquettes et de gérer les connexions SSH, MySQL, PostgreSQL, Redis et S3. La création/modification s'effectue dans une boîte de dialogue séparée ; la portée d'approbation par connexion (suivre le paramètre global, par défaut / écritures uniquement / toutes les opérations ; si elle suit le global, la portée globale s'applique, sinon la plus stricte) et la portée globale, l'approbateur global (humain / modèle automatique), les connexions en lecture seule et la connexion automatique sont pris en charge.
- **Interface multilingue** : les textes de l'interface suivent la langue d'OpenCode ; langues intégrées : chinois simplifié, chinois traditionnel, anglais, japonais, coréen, allemand, espagnol et français ; les autres langues basculent vers l'anglais, et les panneaux et boîtes de dialogue ouverts se mettent à jour en temps réel lors du changement de langue.
- **Intégration des outils IA** : 16 outils couvrant l'ajout/la mise à jour de connexions (les identifiants manquants sont demandés dans une boîte de dialogue sécurisée, l'enregistrement n'a lieu qu'après réussite du test de connexion), l'exécution SSH, l'envoi/téléchargement de fichiers SSH, les requêtes SQL, l'export/import de fichiers SQL (exporter une base de données ou un sous-ensemble de tables vers un fichier `.sql` ; les imports `.sql` passent directement à la confirmation humaine lorsqu'une autorisation est requise, sans le modèle d'approbation), l'inspection de schéma de tables, les commandes Redis et les opérations sur les objets S3. Enregistre aussi une courte compétence `remote-ops` qui demande à l'IA d'appeler d'abord `remote_list_connections` lorsqu'un serveur LAN/distant, une base de données ou une connexion enregistrée est mentionné.
- **Pilotes intégrés** : la moitié serveur utilise `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client` du runtime Bun fourni avec OpenCode Desktop et `ssh2` pour SSH/SFTP/tunnels (sans `ssh`/`scp` locaux). Aucun client de base de données, Redis CLI, AWS CLI ni installation d'OpenSSH n'est nécessaire.
- **Sécurité des identifiants** : les clés privées, mots de passe et S3 Secret Access Key / Session Token sont stockés uniquement dans le keychain de l'OS ; ils ne sont jamais écrits dans les Stores, journaux, audits ni résultats d'outils.
- **Confirmation des écritures** : les commandes d'écriture, le SQL d'écriture, les commandes Redis d'écriture/sensibles ainsi que les écritures et suppressions S3 exigent une confirmation explicite. **Toujours autoriser** enregistre une règle allow dans les permissions de la session actuelle (les nouvelles sessions redemandent ; l'hôte peut au passage enregistrer sa propre entrée au niveau du projet pour le bouton de la boîte de dialogue, mais le hook evaluate du plugin l'ignore et force la confirmation tant qu'aucune règle de session ne correspond ; aucun état d'autorisation n'est écrit dans les Stores du plugin). Les connexions en lecture seule refusent toujours directement les écritures.
- **Flux d'opérations en temps réel et audit** : le panneau latéral affiche l'état, la durée et la sortie de la session en cours (sessions de sous-agents incluses) ; filtrage par connexion / écritures uniquement ; les opérations en cours peuvent être annulées manuellement depuis le flux (bouton d'annulation ou menu contextuel), les opérations d'écriture demandent confirmation et l'annulation ne rétablit pas ce qui a déjà été exécuté ; les enregistrements d'audit sont masqués et limités aux 500 derniers.
- **Frontière de sécurité explicite** : les pilotes intégrés de base de données/Redis/S3 ne sont activés que si le serveur et le bureau sont sur la même machine et que le runtime les prend en charge (fail-closed) ; S3 ignore les identifiants issus des variables d'environnement.

## Outils disponibles

| Outil | Lecture/écriture | Description |
|---|---|---|
| `remote_list_connections` | Lecture seule | Liste les métadonnées sûres des connexions enregistrées afin que l'IA obtienne un `connectionId`. |
| `remote_save_connection` | Écriture (boîte d'identifiants + test) | Ajoute ou met à jour une connexion enregistrée SSH / MySQL / PostgreSQL / Redis / S3. Omettre `connectionId` pour ajouter ; le fournir pour ne mettre à jour que les champs transmis (`kind` est obligatoire et immuable, les champs omis conservent leur valeur, les identifiants omis ou vides réutilisent ceux du keychain et la boîte/le formulaire ne s'ouvre que si de nouveaux identifiants manquent). La connexion n'est enregistrée qu'après réussite du test de connexion. |
| `ssh_exec` | Lecture/écriture | Exécute une commande sur une connexion SSH ; les commandes d'écriture nécessitent une confirmation. `timeoutSec` 1..3600. |
| `ssh_upload` | Écriture (confirmation) | Envoie un seul fichier local vers un chemin SSH distant via SFTP intégré de `ssh2` ; les chemins locaux relatifs sont résolus dans l'espace de travail courant ; refusé sur les connexions en lecture seule. `timeoutSec` 1..3600, 300 par défaut. |
| `ssh_download` | Lecture (écrit localement, confirmation) | Télécharge un seul fichier SSH distant vers un chemin local via SFTP intégré de `ssh2` ; les chemins locaux relatifs sont résolus dans l'espace de travail courant ; autorisé sur les connexions en lecture seule mais demande toujours une confirmation. `timeoutSec` 1..3600, 300 par défaut. |
| `db_query` | Lecture/écriture | Exécute du SQL sur les connexions MySQL / PostgreSQL ; le SQL d'écriture nécessite une confirmation. `maxRows` 1..200. |
| `db_schema` | Lecture seule | Affiche la liste des tables ou les colonnes d'une table pour MySQL / PostgreSQL. |
| `db_export` | Lecture (écrit en local, confirmation) | Exporte une connexion MySQL / PostgreSQL enregistrée vers un unique fichier `.sql` (base entière ou sous-ensemble `tables` jusqu'à 200 noms de tables). Opération en lecture seule qui écrit un fichier local et requiert une confirmation selon la politique d'approbation en vigueur ; autorisée sur les connexions en lecture seule. `localPath` est facultatif (relatif à l'espace de travail ; par défaut `db-export-YYYYMMDD-HHMMSS-<4-hex>.sql`) ; `includeSchema` / `includeData` valent `true` par défaut ; `timeoutSec` 1..3600, 600 par défaut ; limite de fichier 1 GiB ; ne remplace jamais un fichier existant. |
| `db_import` | Écriture (revue humaine uniquement, sans modèle d'approbation) | Importe un fichier `.sql` local dans une connexion MySQL / PostgreSQL enregistrée en le lisant en flux, en le découpant et en exécutant les instructions une par une ; s'arrête à la première erreur. N'utilise jamais le modèle d'approbation : lorsqu'une autorisation est requise, passe directement à la confirmation humaine, tandis que les règles « Toujours autoriser » enregistrées et le bouton « Toujours autoriser » fonctionnent comme pour les autres opérations. Refusé sur les connexions en lecture seule. Une analyse préalable indique la taille, le nombre d'instructions, les compteurs par catégorie et les instructions destructives avant la confirmation ; en cas d'erreur, indique le numéro d'instruction et la ligne ; rejette `COPY ... FROM stdin` PostgreSQL et les méta-commandes psql ; limites 1 Gio de fichier / 64M caractères par instruction ; le contenu du fichier n'entre jamais dans les résultats d'outils, instantanés, le flux d'opérations ou l'audit. |
| `redis_command` | Lecture/écriture | Exécute une seule commande Redis ; `args` est le tableau du nom de commande et de ses arguments ; les commandes en lecture seule de la liste blanche ne demandent pas de confirmation, les autres oui ; les commandes d'abonnement/blocage/transaction sont refusées. |
| `s3_list` | Lecture seule | Liste les objets d'un Bucket S3 (`prefix`, `maxKeys` 1..200, `startAfter`). |
| `s3_stat` | Lecture seule | Affiche la taille, l'ETag, le Content-Type et la date de modification de l'objet. |
| `s3_read` | Lecture seule | Lit un objet par plage (`offset`, `maxBytes` 1..65536) ; un UTF-8 valide est renvoyé en texte, sinon un aperçu hexadécimal de 256 octets maximum. |
| `s3_write` | Écriture (confirmation) | Écrit un objet texte UTF-8 (jusqu'à 256K caractères), avec `contentType` en option. |
| `s3_delete` | Écriture (confirmation) | Supprime un seul objet S3. |
| `s3_presign` | Lecture seule | Génère une URL pré-signée pour GET/HEAD (GET par défaut, `expiresIn` 60..604800 secondes). |

## Prérequis

- **OpenCode Desktop 2.6.x** (contrat de plugin `1.22`, vérifié sur 2.6.7).
- **SSH / SFTP / tunnels SSH** : gérés par le pilote intégré `ssh2` ; ni `ssh`/`scp` système ni installation d'OpenSSH ne sont requis.
- **MySQL / PostgreSQL / Redis / S3** : aucune installation de `mysql.exe`, `psql`, `redis-cli`, `aws` ou `mc` n'est nécessaire ; le runtime Bun fourni par le serveur OpenCode s'en charge.
- **Node.js >= 20** n'est requis que pour le développement et les tests.

## Installation

### Option 1 : installation via npm (recommandée)

Publié sur npm : <https://www.npmjs.com/package/opencode-remote-ops>

```bash
opencode plugin add opencode-remote-ops@latest
```

`@latest` vérifie les mises à jour au démarrage d'OpenCode ; vous pouvez aussi épingler une version (par exemple `opencode-remote-ops@0.11.0`) ou mettre à jour manuellement avec `opencode plugin update`.

Ou l'ajouter directement dans `opencode.jsonc` :

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-remote-ops"]
}
```

### Option 2 : répertoire de plugins local (cloner le dépôt)

Placez le dépôt dans le répertoire de plugins local d'OpenCode en conservant le nom de répertoire `opencode-remote-ops` :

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

Après l'installation ou la mise à jour (pour les copies locales, exécutez à nouveau `npm install --omit=dev` après `git pull`) :

1. Redémarrez OpenCode Desktop ou cliquez sur **Recharger** dans **Paramètres → Extensions → Plugins** (redécouverte des plugins).
2. Si la demande d'autorisation « Activer le plugin Remote Ops ? » apparaît, cliquez sur **Activer**.
3. Vérifiez dans la CLI OpenCode que le plugin est chargé : `opencode api plugin.list` (sous Windows Desktop, vous pouvez utiliser `opencode-cli.exe api plugin.list` depuis le répertoire d'installation).

La sortie doit contenir `id: "remote-ops"`, `features: { server: true, gui: true }` et `state.status: "active"`.

> Pour mettre à jour une copie locale, exécutez `git pull` dans le répertoire du plugin, puis redémarrez ou rechargez le plugin. Écraser les fichiers de la moitié GUI en place pendant l'exécution ne suffit pas toujours à la recharger.

## Utilisation

### 1. Créer une connexion

Ouvrez le panneau **« Remote Ops »** à droite, passez à **Connexions** et cliquez sur **Nouvelle connexion** (vous pouvez aussi exécuter `Remote Ops: Gérer les connexions` depuis la palette de commandes).

| Type | Champs | Remarques |
|---|---|---|
| **SSH** | Hôte, port, nom d'utilisateur, méthode d'authentification (clé PEM / mot de passe), phrase secrète de la clé privée (facultatif) | Port par défaut 22. |
| **MySQL / PostgreSQL** | Hôte, port, nom de la base de données, nom d'utilisateur, mot de passe, tunnel SSH (facultatif) | Ports par défaut 3306 / 5432. |
| **Redis** | Hôte, port (6379 par défaut), numéro de base de données (0 par défaut), nom d'utilisateur (facultatif), mot de passe (facultatif), tunnel SSH (facultatif) | Nécessite Redis 7.2+. |
| **S3** | Endpoint (facultatif), Region (`us-east-1` par défaut), Bucket, Access Key ID, Secret Access Key, Session Token (facultatif), Virtual Hosted Style | Connexion directe à l'Endpoint, sans tunnel SSH. |

Conseils de configuration S3 :

- **AWS S3** : laissez Endpoint vide et indiquez la région AWS dans Region ; activez Virtual Hosted Style selon votre mode d'accès.
- **Alibaba Cloud OSS** : indiquez `https://oss-cn-shanghai.aliyuncs.com` dans Endpoint (à remplacer selon votre région), `oss-cn-shanghai` dans Region, et **activez Virtual Hosted Style** (accès via `<bucket>.oss-cn-shanghai.aliyuncs.com`).
- **MinIO / R2 / autres services compatibles S3** : indiquez l'adresse `https://...` fournie par le fournisseur dans Endpoint et choisissez Virtual Hosted Style selon sa documentation.

Autres règles :

- Les noms de connexion doivent être uniques pour un même type (SSH / MySQL / PostgreSQL / Redis / S3), sans tenir compte des espaces en début/fin ni de la casse ; un même nom est autorisé entre types différents.
- Laisser vide un champ sensible lors de la modification conserve sa valeur existante ; supprimer une connexion supprime aussi ses identifiants du keychain.
- Si l'option **Connexion en lecture seule** est activée, les écritures sur cette connexion sont refusées directement, sans boîte de confirmation.
- Il n'y a pas de bouton de connexion/déconnexion manuelle : les appels d'outils de l'IA se connectent automatiquement et le panneau affiche uniquement l'état de connexion.

### 2. Laisser l'IA opérer

L'IA appelle d'abord `remote_list_connections` pour obtenir `connectionId`, puis l'outil correspondant. Par exemple :

- SSH : `ssh_exec(connectionId, command, timeoutSec?)`
- Fichiers SSH : `ssh_upload(connectionId, localPath, remotePath, timeoutSec?)`, `ssh_download(connectionId, remotePath, localPath, timeoutSec?)`
- Base de données : `db_query(connectionId, sql, maxRows?)`, `db_schema(connectionId, table?)`, `db_export(connectionId, localPath?, tables?, includeSchema?, includeData?, timeoutSec?)`, `db_import(connectionId, localPath, timeoutSec?)`
- Redis : `redis_command(connectionId, args, timeoutSec?)`, par exemple `["GET", "key"]`
- S3 : `s3_list(connectionId, prefix?, maxKeys?, startAfter?, timeoutSec?)`, `s3_read(connectionId, key, offset?, maxBytes?, timeoutSec?)`, `s3_presign(connectionId, key, method?, expiresIn?, timeoutSec?)`
- Connexion : `remote_save_connection(kind, name, ...)` pour ajouter (omettre les identifiants que l'utilisateur n'a pas fournis directement ; le plugin les demande dans une boîte sécurisée ou ouvre un formulaire prérempli pour les clés SSH) ou `remote_save_connection(connectionId, kind, ...)` pour mettre à jour uniquement les champs transmis (les identifiants omis réutilisent ceux du keychain et la boîte/le formulaire ne s'ouvre que si de nouveaux identifiants manquent) ; la connexion n'est enregistrée qu'après réussite du test de connexion.

Selon l'approbateur et la portée effectifs, les opérations s'exécutent directement, sont examinées par le modèle d'approbation configuré (approbation automatique), ou ouvrent une confirmation et ne s'exécutent qu'après **Exécuter**. La boîte de permissions de l'hôte (dock intégré ou notification d'arrière-plan de l'OS) propose **Toujours autoriser**, qui écrit une règle allow dans les permissions de la session actuelle (les nouvelles sessions redemandent ; les règles de session correspondantes contournent la confirmation humaine et le modèle d'approbation) ; l'hôte peut au passage enregistrer sa propre entrée au niveau du projet pour le bouton de la boîte de dialogue, mais le hook evaluate ignore les autorisations enregistrées de l'hôte et force toujours la confirmation humaine lorsqu'aucune règle de session ne correspond. Les portées lecture et écriture ne s'autorisent jamais mutuellement, et les connexions en lecture seule refusent les écritures avant toute vérification d'approbation. La boîte de confirmation de secours propose également **Toujours autoriser** (enregistré dans les règles de session). L'approbation automatique peut approuver les opérations à faible risque ; les opérations à haut risque ou les échecs d'examen ouvrent une confirmation avec le motif. Cliquer sur **Refuser** ou fermer la boîte enregistre le refus dans l'audit ; cliquer à l'extérieur ou appuyer sur Échap garde la confirmation ouverte.

### 3. Panneau et audit

- **Panneau principal** : résumé de l'état des connexions, un seul bouton pour basculer entre le flux d'opérations et Connexions, flux d'opérations de la session en cours avec filtres par connexion / écritures uniquement, effacement de l'affichage et un bouton Paramètres qui ouvre directement la page de paramètres Remote Ops.
- **Vue Connexions** : recherche par nom, hôte ou étiquette ; filtres par protocole et étiquettes ; cartes de connexion avec badges de type, adresses cibles et étiquettes ; modification/suppression (suppression avec confirmation), avec une boîte de dialogue séparée pour créer/modifier et un bouton Paramètres en bas qui ouvre directement la page de paramètres Remote Ops.
- **Page de paramètres Remote Ops** : les boutons Paramètres du pied du panneau principal et du gestionnaire de connexions ouvrent directement la page officielle des paramètres OpenCode via `Layout.OpenSettings("remote-ops")` (pas de boîte de paramètres séparée). Elle propose l'approbateur global (humain / automatique), la portée d'approbation (écritures uniquement / toutes les opérations), le modèle d'approbation (affiché pour l'approbation automatique), l'option « Enregistrer le résumé de sortie masqué dans l'audit » et l'effacement des entrées d'audit (avec confirmation). Le plugin n'enregistre plus ni ne liste les approbations mémorisées et n'enregistre jamais d'autorisation au niveau du projet ; les règles « Toujours autoriser » vivent dans la session actuelle.
- **Effacer** dans le flux d'opérations ne vide que l'affichage en mémoire et les filtres de la session en cours (sous-agents inclus), sans supprimer l'audit ; par défaut chaque session conserve les 200 dernières opérations (la limite globale suit le réglage par session) et l'audit conserve au maximum 500 entrées ; les deux se règlent dans les paramètres (opérations par session : 100/200/500/1000 ; entrées d'audit : 200/500/1000/2000), et baisser une limite tronque immédiatement l'historique existant.

### 4. Import/export de comptes

La page de paramètres Remote Ops comporte une section **Import/export de comptes**. **Exporter** ouvre une boîte de sélection (toutes les connexions exportables sont sélectionnées par défaut ; sélectionner une connexion BD/Redis avec tunnel SSH sélectionne et verrouille automatiquement sa connexion SSH ; les connexions dont la cible de tunnel est introuvable sont bloquées). Après confirmation, la phrase de passe de chiffrement est demandée deux fois (8 à 1024 caractères), puis l'enveloppe chiffrée est enregistrée dans Téléchargements sous `remote-ops-accounts-YYYYMMDD-HHMMSS.json`. Le fichier contient des clés privées et des mots de passe : conservez le fichier et la phrase de passe en lieu sûr.

**Importer** choisit un fichier JSON d'export, demande sa phrase secrète et affiche un aperçu avec le nom, le type, la cible, la présence d'identifiants et le statut (nouveau, conflit de nom ou invalide avec raison) de chaque connexion. Choisissez **Ignorer les existantes (garder local)** ou **Écraser les existantes** ; écraser conserve l'ID et la position de la connexion locale, déconnecte un runtime actif et remplace entièrement les métadonnées et les identifiants (les secrets optionnels absents ou d'ancienne authentification sont effacés). Les autorisations enregistrées de l'hôte ou les règles de session existantes ne sont pas effacées par le plugin. Les entrées invalides sont ignorées, les échecs sont signalés dans l'avis des paramètres et l'import ne teste ni ne connecte jamais automatiquement les connexions.

### 5. Export/import de fichiers SQL

**Export** (`db_export`) écrit un unique fichier `.sql` UTF-8 en texte clair depuis une connexion MySQL / PostgreSQL enregistrée, avec structure et données par défaut. `localPath` est facultatif : les chemins relatifs sont résolus dans l'espace de travail courant, et s'il est omis (ou passé vide), `db-export-YYYYMMDD-HHMMSS-<4-hex>.sql` est créé à la racine de l'espace de travail. `tables` (jusqu'à 200 noms de tables) limite l'export à ce sous-ensemble ; sinon toute la base courante (PostgreSQL : le schéma courant) est exportée. `includeSchema` et `includeData` valent `true` par défaut et au moins l'un doit rester `true` ; `timeoutSec` vaut 1..3600 secondes (600 par défaut). Les fichiers cibles existants ne sont jamais remplacés : la sortie est d'abord écrite dans un fichier temporaire puis renommée atomiquement en cas de succès. La sortie MySQL inclut les en-têtes/pieds `SET` de session, `SHOW CREATE TABLE` et — pour les exports de schéma de base entière — vues, routines, déclencheurs et événements ; la sortie PostgreSQL est encapsulée dans `BEGIN;`/`COMMIT;` et inclut enums, séquences, tables, contraintes/index et commentaires du schéma courant (les fonctions, vues et déclencheurs ne sont inclus que pour les exports de schéma de base entière). L'outil ne renvoie que le chemin du fichier, le nombre d'octets et les statistiques tables/lignes/instructions, jamais le contenu SQL.

**Importer** (`db_import`) lit en flux un fichier `.sql` UTF-8 (les chemins relatifs sont résolus dans l'espace de travail courant, requis pour les chemins relatifs) et exécute les instructions une par une sur la connexion, en s'arrêtant à la première erreur. Avant toute confirmation, une analyse préalable valide le fichier (fichier régulier, ≤ 1 Gio, UTF-8 strict sans NUL, instructions ≤ 64M caractères, non vide) et construit un résumé affiché dans la boîte de confirmation et le flux d'opérations : chemin et taille du fichier, total d'instructions, compteurs par catégorie (CREATE / INSERT / ALTER / DROP / TRUNCATE / DELETE / UPDATE / SELECT / autres) et nombre d'instructions destructives (DROP, TRUNCATE, DELETE, ALTER). Les blocs de données `COPY ... FROM stdin` PostgreSQL et les méta-commandes psql (telles que `\connect`, `\restrict`, `\.`) sont rejetés pendant l'analyse préalable avec un numéro de ligne. **Les imports n'utilisent jamais le modèle d'approbation** : lorsqu'une autorisation est requise, ils passent directement à la confirmation humaine, et les règles « Toujours autoriser » enregistrées dans la session ainsi que l'option « Toujours autoriser » fonctionnent comme pour les autres opérations ; les connexions en lecture seule rejettent les imports avant l'analyse préalable. En cas d'échec, le résultat indique le numéro de l'instruction échouée, sa ligne de départ et le nombre exécuté ; l'erreur de base de données est masquée (identifiants supprimés) et tronquée à ≤ 1000 caractères, et le plugin n'ajoute jamais de texte d'instruction SQL. Le fichier est revalidé au moment de l'exécution au cas où il aurait changé après la confirmation. En cas de succès, l'outil ne renvoie que chemin, octets et compteurs d'instructions/exécutées/lignes affectées — jamais le contenu SQL.

## Modèle de sécurité

- **Les identifiants vivent uniquement dans le trousseau de l'OS** (Windows Credential Manager / macOS Keychain / Linux Secret Service). Les Stores ne contiennent que des métadonnées de connexion non sensibles (id, nom, type, tags, indicateur de lecture seule, cible, `sshTunnel`, champs Redis/S3 non sensibles, etc.), des entrées d'audit et des paramètres ; le plugin n'enregistre aucune autorisation.
- **L'IA n'accède pas aux identifiants** : lorsque les pilotes intégrés effectuent des sondages/opérations, la GUI transmet temporairement le mot de passe, la clé privée ou le secret S3 au processus serveur via le RPC local (`dbRun` / `redisRun` / `s3Run` / `ssh*`) ; ils sont libérés à la fin, en cas de délai dépassé ou d'annulation, ne sont jamais écrits sur disque, dans les journaux ou l'audit, et les messages d'erreur sont masqués.
- **Vérification sur la même machine** : les pilotes intégrés ne sont activés que si `Servers.Endpoint().sameMachine === true` ; s'il est impossible de le confirmer ou si le serveur est sur une autre machine, l'opération échoue en fail-closed au lieu de se rabattre sur les clients système.
- **Connexion automatique** : la première utilisation d'une connexion par l'IA se connecte automatiquement ; les écritures nécessitent toujours une confirmation préalable. En cas d'échec, une erreur masquée s'affiche et la tentative est relancée automatiquement à l'opération IA suivante.
- **Confirmation des écritures et lecture seule** : `classifyCommand` / `classifySql` / `classifyRedisCommand` considèrent prudemment les opérations inconnues comme des écritures/sensibles ; `s3_write`/`s3_delete` nécessitent toujours une confirmation. La classification lecture seule n'est qu'une politique de confirmation, pas un sandbox ; utilisez des comptes à privilèges minimaux.
- **Approbateur et portée** : l'approbateur est configuré globalement (humain ou modèle configuré), tandis que la portée d'approbation (suivre le paramètre global, écritures uniquement ou toutes les opérations) se règle par connexion et globalement ; en suivant le global, la portée globale s'applique, sinon la plus stricte. L'approbation automatique appelle le modèle configuré via l'API sans état `experimental.generate` du plugin serveur (sans historique ni outils) en n'envoyant que les métadonnées de l'opération et les détails de commande/SQL masqués, jamais les identifiants. Le modèle peut approuver automatiquement les opérations à faible risque mais ne refuse jamais à la place de l'utilisateur : un verdict à haut risque, l'absence de modèle, un timeout, une erreur RPC ou une sortie invalide ouvrent la confirmation manuelle en affichant le motif dans la boîte ; les connexions en lecture seule refusent toujours les écritures. Le motif de la confirmation manuelle est demandé dans la langue d'interface actuelle d'OpenCode.
- **Mémorisation de « Toujours autoriser »** : le plugin ne conserve aucune autorisation et n'enregistre jamais d'autorisation au niveau du projet. **Toujours autoriser** (boîte de l'hôte ou de secours) écrit `{ action: "remote_ops", resource: scopeKey, effect: "allow" }` dans `Session.Info.permissions` via `ctx.session.update` ; les vérifications lisent d'abord les règles de session et contournent la confirmation humaine/l'approbation IA en cas de correspondance exacte ; le hook evaluate ne laisse passer que les règles de session correspondantes et force `ask` sinon (il ne s'appuie pas sur les valeurs par défaut de l'hôte ni sur les autorisations enregistrées de l'hôte pour `remote_ops`). La demande de permission de l'hôte envoie `resources: [scopeKey]` et `save: [scopeKey]` pour que la boîte de dialogue de l'hôte affiche le bouton **Toujours autoriser** ; toute autorisation au niveau de l'hôte ainsi créée est ignorée par le hook evaluate et ne débloque jamais les sessions futures. Les portées lecture et écriture ne s'autorisent jamais mutuellement ; les connexions en lecture seule refusent les écritures avant toute vérification ; les anciennes données du Store `approvals` ne sont pas migrées.
- **Redis** : les commandes en lecture seule de la liste blanche ne demandent pas de confirmation, les autres oui ; les commandes d'abonnement/blocage/contrôle de transaction sont refusées directement ; le mot de passe peut être vide.
- **S3** : Secret Access Key / Session Token sont stockés dans le keychain ; les motifs d'identifiants S3 et `X-Amz-Signature` / `X-Amz-Credential` / `X-Amz-Security-Token` sont masqués dans les résumés/audits ; l'URL pré-signée renvoyée par `s3_presign` est affichée telle quelle selon la demande, mais le résumé d'audit reste masqué. Le client S3 reçoit explicitement les paramètres de connexion et ne lit ni les variables d'environnement `S3_*` / `AWS_*` ni le fichier `.env` du répertoire courant (cwd).
- **SSH** : les détails de connexion et les identifiants de chaque opération sont transmis temporairement au pilote intégré `ssh2` côté serveur via le RPC local (serveur sur la même machine uniquement) ; les clés d'hôte sont vérifiées par rapport au fichier `known_hosts` du répertoire de données du plugin, avec accept-new pour les hôtes inconnus réécrit ; aucun fichier temporaire de clé privée et aucun OpenSSH système.
- **Transfert de fichiers SSH** : utilise le SFTP intégré de `ssh2` (sans `scp` local) ; les envois écrivent à distance, demandent une confirmation et sont refusés sur les connexions en lecture seule ; les téléchargements lisent à distance et écrivent localement, demandent une confirmation et sont autorisés sur les connexions en lecture seule ; les chemins locaux relatifs sont résolus dans l'espace de travail courant et la boîte de confirmation affiche les chemins locaux/distants complets ; fichiers uniques uniquement.
- **Export/import de fichiers SQL** : `db_import` n'utilise jamais le modèle d'approbation — lorsqu'une autorisation est requise, il passe directement à la confirmation humaine, et « Toujours autoriser » suit les mêmes règles de session que les autres opérations (les règles de session peuvent court-circuiter, la boîte de secours suit `allowAlways` et `save` est envoyé pour que la boîte de dialogue de l'hôte affiche le bouton « Toujours autoriser ») ; les connexions en lecture seule rejettent les imports avant l'analyse préalable. Le plugin n'écrit jamais le contenu des fichiers SQL (instructions d'import/lignes de données et SQL exporté) dans les résultats d'outils, instantanés, `summary`/`command`/`stdout`/`stderr` du flux d'opérations, les entrées d'audit (y compris les résumés de sortie), les notifications ou ses propres messages d'erreur ; seuls chemins, compteurs d'octets, statistiques d'instructions/lignes/classification, numéros d'instruction/ligne et erreurs masquées sont exposés (les messages d'erreur générés par la base de données ne sont transmis qu'après masquage des identifiants et troncature), et les erreurs d'analyse préalable ne contiennent aucun texte SQL. L'export écrit un fichier `.sql` UTF-8 en texte clair dans le chemin d'espace de travail choisi et refuse d'écraser les fichiers existants ; conservez vous-même les fichiers exportés en sécurité. Les deux outils ne s'exécutent que via le pilote intégré de la même machine, nécessitent une connexion enregistrée et un répertoire d'espace de travail pour les chemins relatifs ou par défaut.
- **Masquage d'audit** : couvre les identifiants courants de type mot de passe/token/URL, les blocs de clés privées, SQL `IDENTIFIED BY`, les arguments d'authentification Redis, les identifiants AWS/S3 et les signatures de requête des URL pré-signées.
- **Import/export de comptes** : les fichiers d'export sont chiffrés avec une phrase de passe utilisateur (scrypt N=32768/r=8/p=1 + AES-256-GCM avec en-tête authentifié) et ne contiennent que le texte chiffré et les métadonnées de format/KDF. La phrase de passe n'est jamais enregistrée, journalisée, auditée ni placée dans les instantanés ou avis ; les identifiants en clair n'existent que dans le trousseau de l'OS, la mémoire de la moitié app (libérée après fin/annulation/échec) et comme arguments RPC locaux transitoires vers `vaultSeal`/`vaultOpen` du serveur (`node:crypto`), appelés uniquement après confirmation par la GUI que `Servers.Endpoint().sameMachine === true`. La moitié fenêtre ne lit jamais les identifiants en clair du trousseau, et l'instantané d'aperçu d'import ne contient ni identifiants ni chemins de fichiers. L'import/export n'écrit pas d'entrées d'audit et n'expose aucun outil IA.

## Limitations connues

- **SSH** : le pilote intégré `ssh2` ne lit pas `~/.ssh/config`, n'utilise ni ssh-agent, ni ProxyJump, ni clés matérielles ; le transfert de fichiers ne prend en charge que le SFTP fichier par fichier.
- **Redis** : repose sur le `Bun.RedisClient` natif et exige Redis 7.2+ ; pas de prise en charge de Sentinel, Cluster, options TLS, consommation pub/sub/files bloquantes ni orchestration de transactions ; commandes uniques uniquement.
- **S3** : pas de création/suppression de buckets, d'opérations entre buckets, d'envoi multipart de gros fichiers, d'écriture binaire, de copie/déplacement d'objets, de versioning/ACL/tags/SSE, d'autorité CA TLS personnalisée ni de tunnel SSH ; `s3_read` renvoie au maximum 64KB par défaut, `s3_write` accepte jusqu'à 256K caractères et `s3_presign` ne prend en charge que GET/HEAD. `Bun.S3Client` n'a pas d'interface de fermeture/annulation ; après un délai dépassé ou une annulation, la requête HTTP sous-jacente peut encore se terminer côté serveur.
- **MySQL** : pour les connexions directes à un MySQL 8 distant utilisant `caching_sha2_password` sans TLS, l'authentification peut échouer car `allowPublicKeyRetrieval` est volontairement désactivé afin d'éviter la substitution de clé publique RSA ; utilisez un tunnel SSH ou un compte `mysql_native_password`. Aucune interface de CA TLS n'est proposée actuellement.
- **Classification lecture seule** : liste blanche heuristique servant uniquement à décider si une confirmation est nécessaire ; ce n'est pas un sandbox. Les connexions en lecture seule refusent les opérations classées en écriture, mais les lectures peuvent tout de même lire des données sensibles et les montrer à l'IA. L'approbation automatique par IA est un contrôle indicatif, pas une garantie, et envoie les détails de l'opération (sans identifiants) au fournisseur du modèle sélectionné.
- **Multi-espaces de travail** : sans sondage de fenêtre, les tâches échouent après le délai d'attente des tâches non réclamées et invitent à ouvrir le panneau.
- **Import/export de comptes** : nécessite un serveur OpenCode local (même machine) ; les exports vont toujours dans Téléchargements (pas de sélecteur d'emplacement) et utilisent le format d'enveloppe chiffrée `.json` fixe ; une phrase secrète oubliée ne peut être récupérée ; l'export en clair n'est pas proposé ; les paramètres globaux, les autorisations enregistrées de l'hôte, les règles de session, les entrées d'audit et known_hosts ne sont pas transférés ; les imports ne testent jamais les connexions (vérifiez-les séparément).
- **Export/import de fichiers SQL** : aucune CLI `mysqldump` / `pg_dump` / `mysql` / `psql` n'est utilisée (pilote intégré uniquement) ; les blocs `COPY ... FROM stdin` de PostgreSQL et les méta-commandes psql sont refusés (utilisez `pg_dump --inserts` ou la sortie `db_export` de ce plugin) ; les colonnes de types spatiaux ou inconnus MySQL (`geometry`, `point`, etc.) font échouer l'export des données avec une erreur indiquant la table et la colonne (l'export structure seule avec `includeData=false` fonctionne) ; les commits implicites du DDL MySQL font qu'un import échoué peut laisser des instructions antérieures appliquées ; l'export de schéma PostgreSQL échoue si une colonne utilise un type défini par l'utilisateur autre qu'un enum (domain/composite/range) (l'export de données seul avec `includeSchema=false` fonctionne), indiquer une table partitionnée dans `tables` provoque une erreur tandis que l'export de toute la base exclut silencieusement les tables partitionnées, et les données des vues matérialisées ne sont pas exportées (les vues matérialisées sont exportées uniquement en définition avec `WITH NO DATA`) ; seul le schéma courant est exporté/importé (pas de prise en charge inter-schémas) ; les grandes tables sans clé primaire utilisent une pagination `LIMIT`/`OFFSET` plus lente (les instantanés cohérents MySQL exigent InnoDB) ; les fichiers d'export existants ne sont jamais remplacés ; les fichiers d'export sont du SQL en texte clair sans compression ni chiffrement ; les fichiers sont limités à 1 GiB et les instructions individuelles à 64M caractères ; il n'y a pas de boutons GUI pour un export/import manuel (outils IA uniquement) ; un import n'a pas de mode « continuer en cas d'erreur » ni de nouvelle tentative par instruction ; une connexion enregistrée et un répertoire d'espace de travail (pour les chemins relatifs/par défaut) sont requis ; dans l'ordre d'export MySQL, les vues sont exportées avant les routines, donc une vue qui appelle une fonction stockée peut nécessiter que les routines soient créées d'abord lors de l'import.
- **Compatibilité** : vérifié sur OpenCode Desktop 2.6.7 (Bun 1.4.4) sous Windows ; les permissions POSIX des clés privées et les backends Keychain/Secret Service sous macOS/Linux sont implémentés selon le contrat d'interface, mais n'ont pas été vérifiés individuellement sur ces plateformes.

## Structure du projet

```text
src/
  index.js              point d'entrée du plugin serveur (@opencode/plugin)
  server.js             enregistrement des outils, RPC, file de tâches/délais/formatage
  lib/
    approval.js         construction du prompt d'approbation et analyse stricte de la réponse
    classify.js         classification lecture/écriture SSH/SQL/Redis
    db-driver.js        pilote intégré Bun.SQL (MySQL/PostgreSQL)
    redis-driver.js     pilote intégré Bun.RedisClient
    s3-driver.js        pilote intégré Bun.S3Client
    ssh-driver.js       pilote intégré ssh2 (exécution SSH/SFTP/tunnels)
    sql-dump.js         aides de dialecte pour l'export SQL (identificateurs/littéraux/INSERT/en-tête-pied)
    sql-file.js         découpeur, classificateur et scanner de préanalyse de fichiers SQL en streaming
    vault-crypto.js     enveloppe chiffrée d'export de comptes (scrypt + AES-256-GCM)
    parse.js            formatage et troncature des résultats
    jobs.js             file de tâches
    schema-sql.js       construction du SQL de schéma de tables
    secrets.js          découpage des clés privées
gui/
  plugin.toml           manifeste GUI (contract 1.22, capabilities: secrets/server-rpc)
  app.js                moitié app : connexions/tunnels/identifiants/audit/sondage RPC/pilotes intégrés
  init.js               moitié window : panneau, gestion des connexions, accès à la page de paramètres, boîtes de confirmation
  locales/              textes d'interface zh / zht / en / ja / ko / de / es / fr (suivent la langue d'OpenCode)
  lib/                  logique pure CJS de la GUI (secrets/redact/audit/commands/schema/parse/messages/vault)
test/                   tests unitaires et tests de simulation d'hôte (444 tests, 26 fichiers)
test-support/           utilitaires de test (simulation I18n)
docs/                   spécifications de conception et plans d'implémentation
```

## Développement et tests

```bash
npm test
# ou
node --test
```

Les tests couvrent la classification lecture/écriture, les pilotes intégrés (y compris les régressions d'isolation d'environnement S3 avec le vrai Bun et les pilotes ssh2 clé d'hôte/exécution/SFTP/tunnel), la validation/le masquage RPC, le modèle et les formulaires de connexion GUI, les invites d'identifiants pour l'ajout/la mise à jour de connexion, l'assistance du formulaire d'édition et la garde d'enregistrement, l'approbateur/la portée d'approbation et les verdicts du modèle, les règles « Toujours autoriser » dans les permissions de session, la localisation et les catalogues de messages, et l'exécution/confirmation/annulation/audit simulés par l'hôte. Les tests d'export/import de fichiers SQL couvrent le découpeur/classificateur/analyseur de préflight en streaming, les helpers de dump par dialecte, le comportement d'export/import des pilotes, la validation RPC/outils et les contrôles de préflight GUI, confirmation humaine directe lorsqu'une autorisation est requise et gestion de « Toujours autoriser ». Actuellement `444/444` tests passent. Les tests d'import/export de comptes couvrent l'enveloppe cryptographique du coffre, la sélection partielle d'export, la validation de l'aperçu d'import et l'application/le rollback simulés par l'hôte.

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

### Interface RPC locale (référence développeur)

La GUI et la moitié serveur communiquent via le RPC `remoteops` :

- `poll` / `finish` : réclamation des tâches et renvoi des résultats
- `driverStatus` : détecte la disponibilité des pilotes intégrés (`mysql`/`postgres`/`redis`/`s3`/`ssh`)
- `dbRun` / `dbCancel` : requêtes MySQL/PostgreSQL
- `dbImportScan` / `dbExportRun` / `dbImportRun` : préanalyse et exécutions d'export/import de fichiers SQL (via `operationStart`/`operationPoll` ; l'annulation d'export/import utilise `dbCancel` ; la préanalyse n'est pas annulable)
- `redisRun` / `redisCancel` : commandes Redis
- `s3Run` / `s3Cancel` : opérations sur les objets S3
- `sshProbe` / `sshExec` / `sshTransfer` / `sshCancel` : sonde SSH, exécution de commandes et transferts SFTP
- `sshTunnelStart` / `sshTunnelStop` / `sshTunnelStatus` : tunnels SSH de redirection de ports locaux
- `vaultSeal` / `vaultOpen` : sceller la charge d'export des comptes / lire et déchiffrer un fichier d'export de comptes chiffré par phrase de passe (`node:crypto` côté serveur ; même machine uniquement)

## Contribution

Les Issues et Pull Requests sont les bienvenues. Avant de soumettre :

1. Exécutez `node --test` et assurez-vous que tous les tests passent.
2. Limitez les dépendances d'exécution tierces à `ssh2` (et `@opencode/plugin` pour les métadonnées du paquet) ; n'appelez pas de CLI externes pour les opérations de base de données/Redis/S3/SSH.
3. N'écrivez jamais d'identifiants dans les Stores, journaux, instantanés de test ou documentation.
4. Gardez les textes d'interface concis : uniquement des libellés fonctionnels, des états et des messages d'erreur.
5. Mettez à jour ensemble les README de toutes les langues lors de changements de fonctionnalités majeures.

## Licence

Ce projet est distribué sous la [MIT License](LICENSE).
