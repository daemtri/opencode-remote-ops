# opencode-remote-ops

**Plugin de operaciones remotas para OpenCode Desktop**: gestiona conexiones SSH, MySQL, PostgreSQL, Redis y S3 desde el panel lateral y permite que la IA ejecute operaciones remotas controladas.

[English](README.md) | [简体中文](README.zh.md) | [繁體中文](README.zht.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Deutsch](README.de.md) | Español | [Français](README.fr.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Funciones

- **Importar/exportar cuentas**: desde la página de ajustes de Remote Ops se pueden exportar todas o las conexiones seleccionadas (SSH, MySQL, PostgreSQL, Redis, S3) junto con sus credenciales del llavero del SO (claves privadas/frases de acceso/contraseñas SSH, contraseñas DB/Redis, S3 Secret Access Key/Session Token) a un archivo JSON cifrado con contraseña (scrypt + AES-256-GCM) en Descargas. Seleccionar una conexión DB/Redis con túnel SSH incluye y bloquea automáticamente su conexión SSH; la importación muestra una vista previa sin credenciales y aplica entradas nuevas/en conflicto con omitir o sobrescribir (sobrescribir desconecta y reemplaza por completo metadatos y credenciales); requiere un servidor OpenCode local (misma máquina).
- **Gestión unificada de conexiones**: el panel lateral alterna entre **Operaciones** y **Conexiones**; la vista de conexiones permite buscar por nombre, host o etiqueta, filtrar por protocolo y etiquetas y gestionar conexiones SSH, MySQL, PostgreSQL, Redis y S3. Crear/editar se abre en un diálogo independiente; se admiten alcance de aprobación por conexión (seguir la configuración global, predeterminado / solo escrituras / todas las operaciones; si sigue la global usa el alcance global, si no el más estricto) y alcance global, tipo de aprobación global (humano / modelo automático), conexiones de solo lectura y conexión automática.
- **Interfaz multilingüe**: los textos de la interfaz siguen la configuración de idioma de OpenCode e incluyen chino simplificado, chino tradicional, inglés, japonés, coreano, alemán, español y francés; otros idiomas usan el inglés como respaldo y los paneles y diálogos abiertos se actualizan en tiempo real al cambiar el idioma.
- **Integración de herramientas de IA**: 16 herramientas para añadir o actualizar conexiones (las credenciales no proporcionadas se piden en un diálogo seguro y solo se guarda tras superar la prueba de conexión), ejecución SSH, carga/descarga de archivos SSH, consultas SQL, exportación/importación de archivos SQL (exportar una base de datos o un subconjunto de tablas a un archivo `.sql`; las importaciones `.sql` pasan directamente a confirmación humana cuando se necesita autorización, sin el modelo de aprobación), inspección de esquemas de tablas, comandos Redis y operaciones de objetos S3. También registra una breve skill `remote-ops` que indica a la IA que llame primero a `remote_list_connections` cuando se mencione un servidor LAN/remoto, una base de datos o una conexión guardada.
- **Controladores integrados**: la mitad servidor usa `Bun.SQL` / `Bun.RedisClient` / `Bun.S3Client` del entorno de ejecución Bun incluido en OpenCode Desktop y `ssh2` para SSH/SFTP/túneles (sin `ssh`/`scp` locales). No hace falta instalar clientes de base de datos, Redis CLI, AWS CLI ni OpenSSH.
- **Seguridad de credenciales**: las claves privadas, contraseñas y S3 Secret Access Key / Session Token solo se guardan en el llavero del sistema operativo; no se escriben en Stores, registros, auditoría ni resultados de herramientas.
- **Confirmación de escrituras**: los comandos de escritura, SQL de escritura, comandos Redis de escritura/sensibles y las escrituras y eliminaciones de S3 requieren confirmación explícita. **Permitir siempre** se guarda fuera del plugin: **Predeterminado del host (proyecto)** usa la aprobación guardada a nivel de proyecto de OpenCode, mientras **Solo sesión actual** guarda una regla allow en los permisos de la sesión actual (las sesiones nuevas preguntan de nuevo; ninguno de los dos modos guarda estado de aprobación en Stores del plugin). Las conexiones de solo lectura siguen rechazando escrituras directamente.
- **Flujo de operaciones en tiempo real y auditoría**: el panel lateral muestra el estado, la duración y la salida de la sesión actual (incluidas las sesiones de subagentes); filtros por conexión / solo escrituras; las operaciones en curso se pueden cancelar manualmente desde el flujo (botón de cancelar o menú contextual), las operaciones de escritura piden confirmación y cancelar no revierte lo ya ejecutado; los registros de auditoría se guardan redactados con las últimas 500 entradas.
- **Límite de seguridad explícito**: los controladores integrados de base de datos/Redis/S3 solo se habilitan cuando el servidor y el escritorio están en la misma máquina y el entorno de ejecución los admite (fail-closed); S3 ignora las credenciales de variables de entorno.

## Herramientas compatibles

| Herramienta | Lectura/escritura | Descripción |
|---|---|---|
| `remote_list_connections` | Solo lectura | Enumera metadatos seguros de las conexiones guardadas para que la IA obtenga `connectionId`. |
| `remote_save_connection` | Escritura (diálogo de credenciales + prueba) | Añade o actualiza una conexión guardada SSH / MySQL / PostgreSQL / Redis / S3. Omite `connectionId` para añadir; indícalo para actualizar solo los campos enviados (`kind` es obligatorio e inmutable, los campos omitidos conservan su valor, las credenciales omitidas o vacías reutilizan las del llavero y el diálogo/formulario solo se abre si faltan credenciales nuevas). La conexión solo se guarda tras superar la prueba de conexión. |
| `ssh_exec` | Lectura/escritura | Ejecuta un comando en una conexión SSH; los comandos de escritura requieren confirmación. `timeoutSec` 1..3600. |
| `ssh_upload` | Escritura (confirmar) | Sube un solo archivo local a una ruta remota SSH mediante SFTP integrado de `ssh2`; las rutas locales relativas se resuelven bajo el espacio de trabajo actual; se rechaza en conexiones de solo lectura. `timeoutSec` 1..3600, predeterminado 300. |
| `ssh_download` | Lectura (escribe local, confirmar) | Descarga un solo archivo SSH remoto a una ruta local mediante SFTP integrado de `ssh2`; las rutas locales relativas se resuelven bajo el espacio de trabajo actual; permitido en conexiones de solo lectura pero aún requiere confirmación. `timeoutSec` 1..3600, predeterminado 300. |
| `db_query` | Lectura/escritura | Ejecuta SQL en conexiones MySQL / PostgreSQL; el SQL de escritura requiere confirmación. `maxRows` 1..200. |
| `db_schema` | Solo lectura | Muestra la lista de tablas o las columnas de una tabla en MySQL / PostgreSQL. |
| `db_export` | Lectura (escribe local, confirmar) | Exporta una conexión MySQL / PostgreSQL guardada a un único archivo `.sql` (base de datos completa o subconjunto `tables` de hasta 200 nombres de tabla). Operación de solo lectura que escribe un archivo local y requiere confirmación según la política de aprobación vigente; permitida en conexiones de solo lectura. `localPath` es opcional (relativo al espacio de trabajo; por defecto `db-export-YYYYMMDD-HHMMSS-<4-hex>.sql`); `includeSchema` / `includeData` por defecto `true`; `timeoutSec` 1..3600, predeterminado 600; límite de archivo 1 GiB; nunca sobrescribe archivos existentes. |
| `db_import` | Escritura (solo revisión humana, sin modelo de aprobación) | Importa un archivo `.sql` local a una conexión MySQL / PostgreSQL guardada transmitiendo, dividiendo y ejecutando sentencias una a una; se detiene en el primer error. Nunca usa el modelo de aprobación: cuando se necesita autorización pasa directamente a confirmación humana, mientras que las reglas «Permitir siempre» guardadas y el botón «Permitir siempre» funcionan como en otras operaciones. Se rechaza en conexiones de solo lectura. Un escaneo previo informa tamaño, número de sentencias, recuentos por categoría y sentencias destructivas antes de la confirmación; en caso de error informa del número de sentencia y la línea; rechaza `COPY ... FROM stdin` de PostgreSQL y metacomandos de psql; límites de archivo 1 GiB / 64M caracteres por sentencia; el contenido del archivo nunca entra en resultados de herramientas, instantáneas, el flujo de operaciones ni la auditoría. |
| `redis_command` | Lectura/escritura | Ejecuta un único comando Redis; `args` es el arreglo con el nombre del comando y sus argumentos; los comandos de solo lectura en lista blanca no requieren confirmación y el resto sí; se rechazan comandos de suscripción/bloqueo/transacción. |
| `s3_list` | Solo lectura | Enumera objetos de un Bucket S3 (`prefix`, `maxKeys` 1..200, `startAfter`). |
| `s3_stat` | Solo lectura | Muestra el tamaño, ETag, Content-Type y la hora de modificación del objeto. |
| `s3_read` | Solo lectura | Lee un objeto por rangos (`offset`, `maxBytes` 1..65536); si es UTF-8 válido devuelve texto; en caso contrario, una vista previa hexadecimal de hasta 256 bytes. |
| `s3_write` | Escritura (confirmar) | Escribe un objeto de texto UTF-8 (hasta 256K caracteres), con `contentType` opcional. |
| `s3_delete` | Escritura (confirmar) | Elimina un único objeto S3. |
| `s3_presign` | Solo lectura | Genera una URL prefirmada para GET/HEAD (GET por defecto, `expiresIn` 60..604800 segundos). |

## Requisitos

- **OpenCode Desktop 2.6.x** (contrato de complemento `1.22`, verificado en 2.6.7).
- **SSH / SFTP / túneles SSH**: los gestiona el controlador integrado `ssh2`; no se necesita `ssh`/`scp` del sistema ni instalar OpenSSH.
- **MySQL / PostgreSQL / Redis / S3**: no hace falta instalar `mysql.exe`, `psql`, `redis-cli`, `aws` ni `mc`; los controla el entorno de ejecución Bun incluido en el servidor de OpenCode.
- **Node.js >= 20** solo es necesario para desarrollo y pruebas.

## Instalación

### Opción 1: instalar desde npm (recomendado)

Publicado en npm: <https://www.npmjs.com/package/opencode-remote-ops>

```bash
opencode plugin add opencode-remote-ops@latest
```

`@latest` comprueba si hay actualizaciones al iniciar OpenCode; también se puede fijar una versión (por ejemplo, `opencode-remote-ops@0.10.0`) o actualizar manualmente con `opencode plugin update`.

También se puede añadir directamente a `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-remote-ops"]
}
```

### Opción 2: directorio local de complementos (clonar el repositorio)

Coloca el repositorio en el directorio local de complementos de OpenCode manteniendo el nombre de directorio `opencode-remote-ops`:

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

Tras instalar o actualizar (en clones locales, vuelve a ejecutar `npm install --omit=dev` después de `git pull`):

1. Reinicia OpenCode Desktop o haz clic en **Recargar** en **Configuración → Extensiones → Complementos** (redescubre los complementos).
2. Si aparece la confirmación de capacidad «¿Habilitar el complemento Remote Ops?», haz clic en **Habilitar**.
3. Confirma que el complemento está cargado en la CLI de OpenCode: `opencode api plugin.list` (en Windows Desktop se puede usar `opencode-cli.exe api plugin.list` desde el directorio de instalación).

La salida debe incluir `id: "remote-ops"`, `features: { server: true, gui: true }` y `state.status: "active"`.

> Para actualizar un directorio local, ejecuta `git pull` en el directorio del complemento y luego reinicia o recarga el complemento. Sobrescribir los archivos de la mitad GUI en el lugar mientras está en ejecución puede no recargarla.

## Uso

### 1. Crear una conexión

Abre el panel **«Remote Ops»** de la derecha, cambia a **Conexiones** y haz clic en **Nueva conexión** (también puedes ejecutar `Remote Ops: Gestionar conexiones` desde la paleta de comandos).

| Tipo | Campos | Notas |
|---|---|---|
| **SSH** | Host, puerto, usuario, método de autenticación (clave PEM / contraseña), frase de contraseña de la clave privada (opcional) | Puerto predeterminado 22. |
| **MySQL / PostgreSQL** | Host, puerto, nombre de base de datos, usuario, contraseña, túnel SSH (opcional) | Puertos predeterminados 3306 / 5432. |
| **Redis** | Host, puerto (predeterminado 6379), número de base de datos (predeterminado 0), usuario (opcional), contraseña (opcional), túnel SSH (opcional) | Requiere Redis 7.2+. |
| **S3** | Endpoint (opcional), Region (predeterminado `us-east-1`), Bucket, Access Key ID, Secret Access Key, Session Token (opcional), Virtual Hosted Style | Se conecta directamente a Endpoint, sin túnel SSH. |

Consejos de configuración de S3:

- **AWS S3**: deja Endpoint vacío e indica la región de AWS en Region; activa Virtual Hosted Style según la forma de acceso.
- **Alibaba Cloud OSS**: indica `https://oss-cn-shanghai.aliyuncs.com` en Endpoint (sustituye por tu región), `oss-cn-shanghai` en Region y **activa Virtual Hosted Style** (acceso mediante `<bucket>.oss-cn-shanghai.aliyuncs.com`).
- **MinIO / R2 / otros servicios compatibles con S3**: indica la URL `https://...` proporcionada por el proveedor en Endpoint y elige Virtual Hosted Style según su documentación.

Otras reglas:

- Los nombres de conexión no pueden repetirse dentro del mismo tipo (SSH / MySQL / PostgreSQL / Redis / S3), ignorando espacios al principio y al final y mayúsculas/minúsculas; sí se permite el mismo nombre en tipos distintos.
- Si dejas vacío un campo sensible al editar, se conserva el valor anterior; eliminar una conexión también elimina sus credenciales del llavero.
- Si activas **Conexión de solo lectura**, las operaciones de escritura de esa conexión se rechazan directamente, sin diálogo de confirmación.
- No hay botones para conectar/desconectar manualmente: las llamadas a herramientas de IA se conectan automáticamente y el panel solo muestra el estado de conexión.

### 2. Dejar que la IA opere

La IA llama primero a `remote_list_connections` para obtener `connectionId` y después a la herramienta correspondiente. Por ejemplo:

- SSH: `ssh_exec(connectionId, command, timeoutSec?)`
- Archivos SSH: `ssh_upload(connectionId, localPath, remotePath, timeoutSec?)`, `ssh_download(connectionId, remotePath, localPath, timeoutSec?)`
- Base de datos: `db_query(connectionId, sql, maxRows?)`, `db_schema(connectionId, table?)`, `db_export(connectionId, localPath?, tables?, includeSchema?, includeData?, timeoutSec?)`, `db_import(connectionId, localPath, timeoutSec?)`
- Redis: `redis_command(connectionId, args, timeoutSec?)`, por ejemplo `["GET", "key"]`
- S3: `s3_list(connectionId, prefix?, maxKeys?, startAfter?, timeoutSec?)`, `s3_read(connectionId, key, offset?, maxBytes?, timeoutSec?)`, `s3_presign(connectionId, key, method?, expiresIn?, timeoutSec?)`
- Conexión: `remote_save_connection(kind, name, ...)` para añadir (omite las credenciales que el usuario no haya dado directamente; el plugin las pide en un diálogo seguro o abre un formulario precargado para claves SSH) o `remote_save_connection(connectionId, kind, ...)` para actualizar solo los campos enviados (las credenciales omitidas reutilizan las del llavero y el diálogo/formulario solo se abre si faltan credenciales nuevas); la conexión solo se guarda tras superar la prueba de conexión.

Según el aprobador y alcance efectivos, las operaciones se ejecutan directamente, las revisa el modelo de aprobación configurado (aprobación automática), o abren una confirmación y se ejecutan solo tras pulsar **Ejecutar**. El diálogo de permisos del host (dock en la app o notificación en segundo plano del SO) ofrece **Permitir siempre**, configurado en Cómo guardar «Permitir siempre» en Ajustes: **Predeterminado del host (proyecto)** usa la aprobación guardada a nivel de proyecto de OpenCode, mientras **Solo sesión actual** escribe una regla allow en los permisos de la sesión actual (las sesiones nuevas preguntan de nuevo; las reglas de sesión coincidentes omiten la confirmación humana y el modelo de aprobación). Los alcances de lectura y escritura nunca se desbloquean entre sí, y las conexiones de solo lectura rechazan escrituras antes de cualquier comprobación de aprobación. El diálogo de confirmación alternativo ofrece **Permitir siempre** solo en modo sesión. La aprobación automática puede aprobar operaciones de bajo riesgo; las de alto riesgo o fallos de revisión abren una confirmación con el motivo. Pulsar **Rechazar** o cerrar el diálogo registra el rechazo en la auditoría; pulsar fuera o Esc mantiene la confirmación abierta.

### 3. Panel y auditoría

- **Panel principal**: resumen del estado de las conexiones, un único botón para alternar entre el flujo de operaciones y Conexiones, flujo de operaciones de la sesión actual con filtros por conexión / solo escrituras, limpiar vista y un botón Configuración que abre directamente la página de configuración de Remote Ops.
- **Vista de conexiones**: búsqueda por nombre, host o etiqueta; filtros por protocolo y etiquetas; tarjetas de conexión con etiquetas de tipo, direcciones de destino y etiquetas; editar/eliminar (eliminar pide confirmación), con un diálogo independiente para crear/editar y un botón Configuración en la parte inferior que abre directamente la página de configuración de Remote Ops.
- **Página de ajustes de Remote Ops**: los botones Ajustes del pie del panel principal y del gestor de conexiones abren directamente la página oficial de ajustes de OpenCode mediante `Layout.OpenSettings("remote-ops")` (sin diálogo de ajustes aparte). Ofrece aprobador global (humano / automático), alcance de aprobación (solo escrituras / todas las operaciones), almacenamiento de **Permitir siempre** (predeterminado del host por proyecto / solo sesión actual), modelo de aprobación (se muestra con aprobación automática), interruptor «Guardar resumen de salida redactado en auditoría» y borrar registros de auditoría (con confirmación). El plugin ya no almacena ni lista aprobaciones recordadas; las aprobaciones guardadas a nivel de proyecto las gestiona OpenCode y las reglas de sesión viven en la sesión.
- **Limpiar** en el flujo de operaciones solo borra la visualización en memoria y los filtros de la sesión actual (incluidos sus subagentes), sin eliminar la auditoría; por defecto cada sesión conserva las últimas 200 operaciones (el máximo global sigue el ajuste por sesión) y la auditoría conserva como máximo 500 entradas; ambos se pueden cambiar en Configuración (operaciones por sesión: 100/200/500/1000; entradas de auditoría: 200/500/1000/2000), y reducir un límite recorta el historial existente al instante.

### 4. Importar/exportar cuentas

La página de ajustes de Remote Ops incluye la sección **Importar/exportar cuentas**. **Exportar** abre un diálogo de selección (de forma predeterminada se seleccionan todas las conexiones exportables; al seleccionar una conexión de BD/Redis con túnel SSH se selecciona y bloquea automáticamente su conexión SSH; las conexiones con túnel no resoluble quedan bloqueadas). Al confirmar se pide dos veces la frase de contraseña de cifrado (8–1024 caracteres) y el sobre cifrado se guarda en Descargas como `remote-ops-accounts-YYYYMMDD-HHMMSS.json`. El archivo contiene claves privadas y contraseñas; guarda el archivo y la frase de contraseña de forma segura.

**Importar** elige un archivo JSON exportado, pide su frase de contraseña y muestra una vista previa con nombre, tipo, destino, si incluye credenciales y estado (nuevo, conflicto de nombre o inválido con motivo) de cada conexión. Elige **Omitir existentes (mantener local)** o **Sobrescribir existentes**; sobrescribir mantiene el ID y la posición de la conexión local, desconecta un entorno activo y reemplaza por completo metadatos y credenciales (los secretos opcionales ausentes o de autenticación antigua se borran). El plugin no borra aprobaciones guardadas del host ni reglas de sesión existentes. Las entradas inválidas se omiten, los fallos se informan en el aviso de ajustes y la importación nunca prueba ni conecta automáticamente las conexiones.

### 5. Exportación/importación de archivos SQL

**Exportación** (`db_export`) escribe un único archivo `.sql` UTF-8 de texto plano desde una conexión MySQL / PostgreSQL guardada, con estructura y datos de forma predeterminada. `localPath` es opcional: las rutas relativas se resuelven bajo el espacio de trabajo actual y, si se omite (o se pasa una cadena vacía), se crea `db-export-YYYYMMDD-HHMMSS-<4-hex>.sql` en la raíz del espacio de trabajo. `tables` (hasta 200 nombres de tabla) limita la exportación a ese subconjunto; si se omite, se exporta toda la base de datos actual (PostgreSQL: el esquema actual). `includeSchema` e `includeData` son `true` por defecto y al menos uno debe seguir siendo `true`; `timeoutSec` es 1..3600 segundos (predeterminado 600). Los archivos de destino existentes nunca se sobrescriben: la salida se escribe primero en un archivo temporal y se renombra de forma atómica al tener éxito. La salida de MySQL incluye cabeceras/pies `SET` de sesión, `SHOW CREATE TABLE` y —en exportaciones de esquema de toda la base de datos— vistas, rutinas, disparadores y eventos; la salida de PostgreSQL se envuelve en `BEGIN;`/`COMMIT;` e incluye enums, secuencias, tablas, restricciones/índices y comentarios del esquema actual (las funciones, vistas y disparadores se incluyen solo en exportaciones de esquema de toda la base de datos). La herramienta devuelve solo la ruta del archivo, el número de bytes y las estadísticas de tablas/filas/sentencias, nunca el contenido SQL.

**Importar** (`db_import`) transmite un archivo `.sql` UTF-8 (las rutas relativas se resuelven bajo el espacio de trabajo actual, obligatorio para rutas relativas) y ejecuta las sentencias una a una contra la conexión, deteniéndose en el primer error. Antes de cualquier confirmación, un escaneo previo valida el archivo (archivo regular, ≤ 1 GiB, UTF-8 estricto sin NUL, sentencias ≤ 64M caracteres, no vacío) y crea un resumen mostrado en el diálogo de confirmación y en el flujo de operaciones: ruta y tamaño del archivo, total de sentencias, recuentos por categoría (CREATE / INSERT / ALTER / DROP / TRUNCATE / DELETE / UPDATE / SELECT / otros) y número de sentencias destructivas (DROP, TRUNCATE, DELETE, ALTER). Los bloques de datos `COPY ... FROM stdin` de PostgreSQL y los metacomandos de psql (como `\connect`, `\restrict`, `\.`) se rechazan durante el escaneo previo con número de línea. **Las importaciones nunca usan el modelo de aprobación**: cuando se necesita autorización pasan directamente a confirmación humana, y las reglas «Permitir siempre» guardadas (aprobaciones del host o reglas de sesión) y la opción «Permitir siempre» funcionan como en otras operaciones; las conexiones de solo lectura rechazan las importaciones antes del escaneo previo. En caso de error, el resultado informa del número de sentencia fallida, su línea inicial y el recuento ejecutado; el error de la base de datos se redacta (se eliminan credenciales) y se trunca a ≤ 1000 caracteres, y el plugin nunca añade texto de sentencias SQL. El archivo se revalida en el momento de ejecución por si cambió tras la confirmación. En caso de éxito, la herramienta devuelve solo ruta, bytes y recuentos de sentencias/ejecutadas/filas afectadas — nunca contenido SQL.

## Modelo de seguridad

- **Las credenciales viven solo en el llavero del SO** (Windows Credential Manager / macOS Keychain / Linux Secret Service). Los Stores contienen solo metadatos no sensibles de conexiones (id, nombre, tipo, etiquetas, indicador de solo lectura, destino, `sshTunnel`, campos no sensibles de Redis/S3, etc.), registros de auditoría y ajustes; el plugin no guarda concesiones de aprobación.
- **La IA no toca las credenciales**: cuando el controlador integrado realiza sondeos/operaciones, la GUI pasa temporalmente la contraseña, la clave privada o el secreto S3 al proceso servidor mediante RPC local (`dbRun` / `redisRun` / `s3Run` / `ssh*`); se liberan al finalizar, agotar el tiempo de espera o cancelar, no se escriben en disco ni en registros/auditoría, y los mensajes de error se redactan.
- **Verificación en la misma máquina**: los controladores integrados solo se habilitan cuando `Servers.Endpoint().sameMachine === true`; si no se puede confirmar o la máquina es distinta, falla de forma fail-closed en lugar de recurrir a clientes del sistema.
- **Conexión automática**: la primera vez que la IA usa una conexión se conecta automáticamente; las escrituras siguen requiriendo confirmación previa. Si falla la conexión se muestra un error redactado y se reintenta automáticamente en la siguiente operación de la IA.
- **Confirmación de escritura y solo lectura**: `classifyCommand` / `classifySql` / `classifyRedisCommand` tratan de forma conservadora las operaciones desconocidas como escritura/sensibles; `s3_write`/`s3_delete` siempre requieren confirmación. La clasificación de solo lectura es solo una política de confirmación, no un sandbox; usa cuentas con privilegios mínimos.
- **Aprobador y alcance**: quién aprueba se configura globalmente (humano o modelo configurado), mientras que el alcance de aprobación (seguir la configuración global, solo escrituras o todas las operaciones) se configura por conexión y globalmente; al seguir la global se usa el alcance global, si no el más estricto. La aprobación automática llama al modelo configurado mediante la API sin estado `experimental.generate` del plugin de servidor (sin historial ni herramientas) enviando solo metadatos de la operación y detalles redactados de comando/SQL, nunca credenciales. El modelo puede aprobar automáticamente operaciones de bajo riesgo pero nunca deniega en nombre del usuario: una evaluación de alto riesgo, la falta de modelo, un timeout, un fallo RPC o una salida inválida abren la confirmación manual mostrando el motivo en el diálogo; las conexiones de solo lectura siguen rechazando escrituras. El motivo de la confirmación manual se solicita en el idioma de interfaz actual de OpenCode.
- **Almacenamiento de Permitir siempre**: el plugin no guarda concesiones de aprobación. En modo **Predeterminado del host (proyecto)**, **Permitir siempre** pasa la clave de alcance (`connectionId|tool|read` o `connectionId|tool|write`) como `resources` y `save`, por lo que OpenCode guarda su aprobación a nivel de proyecto; el hook evaluate deja intacto el `allow` del host (las reglas allow de `remote_ops` configuradas también pasan) pero fuerza a `ask` las operaciones `forceManual` como `db_import`. En modo **Solo sesión actual**, **Permitir siempre** (diálogo del host o alternativo) escribe `{ action: "remote_ops", resource: scopeKey, effect: "allow" }` en `Session.Info.permissions` mediante `ctx.session.update`; las comprobaciones leen primero las reglas de sesión y omiten la aprobación humana/IA si coinciden exactamente; el hook evaluate solo deja pasar reglas de sesión coincidentes y fuerza `ask` en caso contrario. Los alcances de lectura y escritura nunca se desbloquean entre sí; las conexiones de solo lectura rechazan escrituras antes de cualquier comprobación; los datos antiguos del Store `approvals` no se migran.
- **Redis**: los comandos de solo lectura en lista blanca no requieren confirmación, el resto sí; los comandos de suscripción/bloqueo/control de transacciones se rechazan directamente; la contraseña puede estar vacía.
- **S3**: Secret Access Key / Session Token se guardan en el llavero; los patrones de credenciales S3 y `X-Amz-Signature` / `X-Amz-Credential` / `X-Amz-Security-Token` se redactan en resúmenes/auditoría; la URL prefirmada que devuelve `s3_presign` se muestra tal cual se solicitó, pero el resumen de auditoría sigue redactado. El cliente S3 recibe explícitamente los parámetros de conexión y no lee las variables de entorno `S3_*` / `AWS_*` ni el archivo `.env` del directorio actual (cwd).
- **SSH**: los datos de conexión y las credenciales de cada operación se pasan temporalmente al controlador integrado `ssh2` del servidor mediante RPC local (solo servidor en la misma máquina); las claves de host se verifican contra `known_hosts` del directorio de datos del complemento, con accept-new para hosts desconocidos escrito de vuelta; sin archivos temporales de clave privada y sin OpenSSH del sistema.
- **Transferencia de archivos SSH**: usa SFTP integrado de `ssh2` (sin `scp` local); las cargas escriben en remoto, requieren confirmación y se rechazan en conexiones de solo lectura; las descargas leen en remoto y escriben en local, requieren confirmación y se permiten en conexiones de solo lectura; las rutas locales relativas se resuelven bajo el espacio de trabajo actual y el diálogo de confirmación muestra las rutas locales/remotas completas; solo archivos individuales.
- **Exportación/importación de archivos SQL**: `db_import` nunca usa el modelo de aprobación — cuando se necesita autorización pasa directamente a confirmación humana, y «Permitir siempre» sigue las mismas reglas de almacenamiento/sesión que otras operaciones (se envía `save`, las reglas de sesión pueden omitir la confirmación y el diálogo alternativo sigue `allowAlways`); las conexiones de solo lectura rechazan las importaciones antes del escaneo previo. El plugin nunca escribe contenido de archivos SQL (sentencias de importación/filas de datos y SQL exportado) en resultados de herramientas, instantáneas, `summary`/`command`/`stdout`/`stderr` del flujo de operaciones, registros de auditoría (incluidos resúmenes de salida), notificaciones o sus propios mensajes de error; solo se exponen rutas, recuentos de bytes, estadísticas de sentencias/filas/clasificación, números de sentencia/línea y errores redactados (los mensajes de error generados por la base de datos se pasan solo después de redactar credenciales y truncar), y los errores de escaneo previo no contienen texto SQL. La exportación escribe un archivo `.sql` UTF-8 en texto plano en la ruta del espacio de trabajo elegido y se niega a sobrescribir archivos existentes; guarda tú mismo los archivos exportados de forma segura. Ambas herramientas solo se ejecutan mediante el controlador integrado en la misma máquina, requieren una conexión guardada y necesitan un directorio de espacio de trabajo para rutas relativas o predeterminadas.
- **Redacción de auditoría**: cubre credenciales comunes de contraseñas/tokens/URL, bloques de claves privadas, SQL `IDENTIFIED BY`, argumentos de autenticación de Redis, credenciales de AWS/S3 y firmas de consulta de URL prefirmadas.
- **Importar/exportar cuentas**: los archivos de exportación se cifran con una frase de contraseña del usuario (scrypt N=32768/r=8/p=1 + AES-256-GCM con cabecera autenticada) y solo contienen texto cifrado y metadatos de formato/KDF. La frase de contraseña nunca se guarda, registra, audita ni se incluye en instantáneas o avisos; las credenciales en claro solo existen en el llavero del SO, en la memoria de la mitad app (se limpia al terminar/cancelar/fallar) y como argumentos RPC locales transitorios a `vaultSeal`/`vaultOpen` del servidor (`node:crypto`), que solo se llaman tras confirmar la GUI `Servers.Endpoint().sameMachine === true`. La mitad ventana nunca lee credenciales del llavero y la instantánea de vista previa de importación no contiene credenciales ni rutas de archivo. La importación/exportación no escribe entradas de auditoría ni expone herramientas de IA.

## Limitaciones conocidas

- **SSH**: el controlador integrado `ssh2` no lee `~/.ssh/config`, no usa ssh-agent, ProxyJump ni claves de hardware; la transferencia de archivos solo admite SFTP de un solo archivo.
- **Redis**: depende del `Bun.RedisClient` nativo y requiere Redis 7.2+; no admite Sentinel, Cluster, opciones TLS, consumo de pub/sub/colas bloqueantes ni orquestación de transacciones; solo comandos individuales.
- **S3**: no ofrece creación/eliminación de buckets, operaciones entre buckets, carga multiparte de archivos grandes, escritura binaria, copia/movimiento de objetos, versionado/ACL/etiquetas/SSE, CA TLS personalizada ni túnel SSH; `s3_read` devuelve como máximo 64KB por defecto, `s3_write` admite hasta 256K caracteres y `s3_presign` solo admite GET/HEAD. `Bun.S3Client` no tiene interfaz de cierre/aborto, por lo que tras un tiempo de espera/cancelación la solicitud HTTP subyacente podría completarse en el servidor.
- **MySQL**: en conexiones directas a MySQL 8 remoto con `caching_sha2_password` sin TLS, la autenticación puede fallar porque `allowPublicKeyRetrieval` está deshabilitado deliberadamente para evitar la sustitución de la clave pública RSA; usa un túnel SSH o una cuenta `mysql_native_password`. Actualmente no hay interfaz para CA TLS.
- **Clasificación de solo lectura**: se basa en una lista blanca heurística y solo decide si se pide confirmación; no es un sandbox. Las conexiones de solo lectura rechazan operaciones clasificadas como escritura, pero las operaciones de lectura aún pueden leer datos sensibles y mostrarlos a la IA. La aprobación automática de IA es una comprobación auxiliar, no una garantía, y envía detalles de la operación (sin credenciales) al proveedor del modelo seleccionado.
- **Múltiples espacios de trabajo**: sin sondeo de ventana, las tareas fallan tras el tiempo de espera de tareas no reclamadas y piden abrir el panel.
- **Importar/exportar cuentas**: requiere un servidor OpenCode local (misma máquina); las exportaciones siempre van a Descargas (sin selector de ubicación) y usan el formato de sobre cifrado fijo `.json`; una frase de contraseña olvidada no se puede recuperar; no se ofrece exportación en texto plano; los ajustes globales, las aprobaciones guardadas del host, las reglas de sesión, los registros de auditoría y known_hosts no se transfieren; las importaciones nunca prueban conexiones (verifícalas por separado).
- **Exportación/importación de archivos SQL**: no se usan las CLI `mysqldump` / `pg_dump` / `mysql` / `psql` (solo el controlador integrado); los bloques `COPY ... FROM stdin` de PostgreSQL y los meta comandos psql se rechazan (usa `pg_dump --inserts` o la salida de `db_export` de este complemento); las columnas de tipos espaciales o desconocidos de MySQL (`geometry`, `point`, etc.) hacen que la exportación de datos falle con un error que indica la tabla y la columna (la exportación solo de esquema con `includeData=false` funciona); los commits implícitos del DDL de MySQL hacen que una importación fallida pueda dejar aplicadas sentencias anteriores; la exportación de esquema de PostgreSQL falla si una columna usa un tipo definido por el usuario que no es enum (domain/composite/range) (la exportación solo de datos con `includeSchema=false` funciona), indicar una tabla particionada en `tables` da error mientras que la exportación de toda la base de datos excluye silenciosamente las tablas particionadas, y los datos de vistas materializadas no se exportan (las vistas materializadas se exportan solo como definición con `WITH NO DATA`); solo se exporta/importa el esquema actual (sin soporte entre esquemas); las tablas grandes sin clave primaria usan paginación `LIMIT`/`OFFSET` más lenta (las instantáneas consistentes de MySQL requieren InnoDB); los archivos de exportación existentes nunca se sobrescriben; los archivos de exportación son SQL en texto plano sin compresión ni cifrado; los archivos están limitados a 1 GiB y las sentencias individuales a 64M caracteres; no hay botones GUI para exportar/importar manualmente (solo herramientas de IA); una importación no tiene modo "continuar en caso de error" ni reintento por sentencia; se requiere una conexión guardada y un directorio de espacio de trabajo (para rutas relativas/predeterminadas); en el orden de exportación de MySQL las vistas se exportan antes que las rutinas, por lo que una vista que llama a una función almacenada puede requerir que las rutinas se creen primero al importar.
- **Compatibilidad**: verificado en OpenCode Desktop 2.6.7 (Bun 1.4.4) en Windows; los permisos POSIX de claves privadas y los backends Keychain/Secret Service en macOS/Linux se implementan según el contrato de la interfaz, pero no se han verificado individualmente en esas máquinas.

## Estructura del proyecto

```text
src/
  index.js              entrada del complemento de servidor (@opencode/plugin)
  server.js             registro de herramientas, RPC, cola de tareas/tiempos de espera/formato
  lib/
    approval.js         construcción del prompt de aprobación y análisis estricto de la respuesta
    classify.js         clasificación lectura/escritura de SSH/SQL/Redis
    db-driver.js        controlador integrado Bun.SQL (MySQL/PostgreSQL)
    redis-driver.js     controlador integrado Bun.RedisClient
    s3-driver.js        controlador integrado Bun.S3Client
    ssh-driver.js       controlador integrado ssh2 (ejecución SSH/SFTP/túneles)
    sql-dump.js         ayudas de dialecto para exportación SQL (identificadores/literales/INSERT/cabecera-pie)
    sql-file.js         divisor, clasificador y escáner previo de archivos SQL en streaming
    vault-crypto.js     sobre cifrado de exportación de cuentas (scrypt + AES-256-GCM)
    parse.js            formato y truncado de resultados
    jobs.js             cola de tareas
    schema-sql.js       generación de SQL de esquema de tablas
    secrets.js          división de claves privadas
gui/
  plugin.toml           manifiesto GUI (contract 1.22, capabilities: secrets/server-rpc)
  app.js                mitad app: conexiones/túneles/credenciales/auditoría/sondeo RPC/controladores integrados
  init.js               mitad window: panel, gestión de conexiones, acceso a la página de configuración, diálogos de confirmación
  locales/              textos de interfaz zh / zht / en / ja / ko / de / es / fr (siguen el idioma de OpenCode)
  lib/                  lógica pura CJS de GUI (secrets/redact/audit/commands/schema/parse/messages/vault)
test/                   pruebas unitarias y pruebas de simulación de host (444 pruebas, 26 archivos)
test-support/           ayudas de prueba (simulación de I18n)
docs/                   especificaciones de diseño y planes de implementación
```

## Desarrollo y pruebas

```bash
npm test
# o
node --test
```

Las pruebas cubren la clasificación lectura/escritura, los controladores integrados (incluidas regresiones de aislamiento de entorno de S3 con Bun real y controladores ssh2 de clave de host/ejecución/SFTP/túnel), validación/redacción de RPC, modelo y formularios de conexión GUI, solicitudes de credenciales al añadir/actualizar conexiones, asistencia de formulario de edición y protección de guardado, aprobador/alcance de aprobación y veredictos del modelo, modos de almacenamiento de aprobaciones (aprobaciones guardadas del host y reglas de permisos de sesión), localización y catálogos de mensajes, y ejecución/confirmación/cancelación/auditoría simuladas en el host. Las pruebas de exportación/importación de archivos SQL cubren el divisor/clasificador/escáner de preflight en streaming, helpers de volcado por dialecto, comportamiento de exportación/importación de controladores, validación de RPC/herramientas y controles de preflight en GUI, confirmación humana directa cuando se necesita autorización y manejo de «Permitir siempre». Actualmente pasan `444/444` pruebas. Las pruebas de importación/exportación de cuentas cubren el sobre criptográfico de la bóveda, selección parcial de exportación, validación de vista previa de importación y aplicación/rollback simulados en el host.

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

### Interfaz RPC local (referencia para desarrolladores)

Las mitades GUI y servidor se comunican mediante el RPC `remoteops`:

- `poll` / `finish`: reclamo de tareas y devolución de resultados
- `driverStatus`: detecta la disponibilidad de los controladores integrados (`mysql`/`postgres`/`redis`/`s3`/`ssh`)
- `dbRun` / `dbCancel`: consultas MySQL/PostgreSQL
- `dbImportScan` / `dbExportRun` / `dbImportRun`: escaneo previo y ejecuciones de exportación/importación de archivos SQL (mediante `operationStart`/`operationPoll`; la cancelación de exportación/importación usa `dbCancel`; el escaneo previo no es cancelable)
- `redisRun` / `redisCancel`: comandos Redis
- `s3Run` / `s3Cancel`: operaciones de objetos S3
- `sshProbe` / `sshExec` / `sshTransfer` / `sshCancel`: sondeo SSH, ejecución de comandos y transferencias SFTP
- `sshTunnelStart` / `sshTunnelStop` / `sshTunnelStatus`: túneles SSH de reenvío de puertos locales
- `vaultSeal` / `vaultOpen`: sellar la carga de exportación de cuentas / leer y descifrar un archivo de exportación de cuentas cifrado con frase de contraseña (`node:crypto` en servidor; solo misma máquina)

## Contribución

Se aceptan Issues y Pull Requests. Antes de enviar:

1. Ejecuta `node --test` y asegúrate de que todas las pruebas pasen.
2. Limita las dependencias de ejecución de terceros a `ssh2` (y `@opencode/plugin` para los metadatos del paquete); no invoques CLI externas para operaciones de base de datos/Redis/S3/SSH.
3. No escribas credenciales en Stores, registros, instantáneas de pruebas ni documentación.
4. Mantén los textos de la interfaz concisos: solo etiquetas funcionales, estados y mensajes de error.
5. Actualiza conjuntamente los README de todos los idiomas al cambiar funciones principales.

## Licencia

Este proyecto se distribuye bajo la [MIT License](LICENSE).
