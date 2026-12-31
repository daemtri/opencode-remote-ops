// Server-side plugin logic: registers the remote tools and the RPC bridge
// the desktop GUI half polls. Kept free of "@opencode/plugin" imports so it can
// be unit-tested with a mock context.

import { readFile, stat } from "node:fs/promises";
import { isAbsolute as isAbsolutePath } from "node:path";
import {
  buildApprovalPrompt,
  normalizeApprovalExtraPrompt,
  parseApprovalDecision,
} from "./lib/approval.js";
import { classifyCommand, classifySql, classifyRedisCommand } from "./lib/classify.js";
import { createDbDriver, redactError } from "./lib/db-driver.js";
import { createJobStore, UNCONNECTED_GRACE_MS } from "./lib/jobs.js";
import {
  formatDbResult,
  formatExecResult,
  formatRedisResult,
  formatS3Result,
  formatSshTransferResult,
  truncateText,
} from "./lib/parse.js";
import { createRedisDriver, redactRedisError } from "./lib/redis-driver.js";
import { createS3Driver, redactS3Error } from "./lib/s3-driver.js";
import { createSshDriver, redactSshError } from "./lib/ssh-driver.js";
import { scanSqlFile } from "./lib/sql-file.js";
import {
  MAX_VAULT_FILE_BYTES,
  VaultError,
  isValidVaultPassphrase,
  openVaultText,
  sealVaultPayload,
} from "./lib/vault-crypto.js";

const ADD_CONNECTION_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ADD_CONNECTION_SECRET_CHARS = 64 * 1024;
const ADD_CONNECTION_KINDS = new Set(["ssh", "mysql", "postgres", "redis", "s3"]);
const ADD_CONNECTION_APPROVAL_SCOPES = new Set(["inherit", "writes", "all"]);
const DEFAULT_PERMISSION_REPLY_WAIT_MS = 1000;
const SESSION_PERMISSION_ACTION = "remote_ops";
const MAX_SESSION_PERMISSION_RESOURCE_CHARS = 256;
const REMOTE_OPS_SKILL_ID = "remote-ops";
const REMOTE_OPS_SKILL_NAME = "Remote Ops";
const REMOTE_OPS_SKILL_DESCRIPTION =
  "当用户提到局域网/远程服务器、MySQL/PostgreSQL/Redis/S3、已保存连接或连接名称，或要求启动/重启/排查远程服务但未给出地址时使用：" +
  "先调用 remote_list_connections 匹配已保存连接，再用 remote-ops 工具操作，不要先翻本机 ssh 配置、shell 历史或猜测地址。";
const REMOTE_OPS_SKILL_CONTENT = `# Remote Ops 连接优先

当用户要求操作远程服务器、MySQL / PostgreSQL / Redis / S3，或启动、重启、排查远端服务时：

1. 先调用 \`remote_list_connections\`，按名称、标签、目标或协议匹配已保存连接，获取 \`connectionId\` 与 \`kind\`。不要把"局域网服务器"或数据库当作本机环境去翻本机 SSH 配置、shell 历史或猜测地址。
2. 匹配到连接后直接使用对应工具：SSH 用 \`ssh_exec\` / \`ssh_upload\` / \`ssh_download\`，数据库用 \`db_query\` / \`db_schema\` / \`db_export\` / \`db_import\`（SQL 文件导入每次都需要人工审核），Redis 用 \`redis_command\`，S3 用 \`s3_list\` / \`s3_stat\` / \`s3_read\` / \`s3_write\` / \`s3_delete\` / \`s3_presign\`。连接未连接时会自动连接；写操作会请求确认或按审批策略处理，按返回结果如实汇报。
3. 用户要求新增或修改连接时调用 \`remote_save_connection\`：先调用 \`remote_list_connections\` 检查同名或可复用连接。不传 \`connectionId\` 为新增；传 \`connectionId\` 为修改（必须同时传与已保存连接一致的 \`kind\`，类型不可更改，只传要改的字段，未传字段保持原值）。用户未直接给出的密码、私钥、口令或 S3 密钥等敏感字段必须省略：新增时插件会弹出安全输入框（SSH 私钥会打开预填连接表单）；修改时省略/留空敏感字段沿用钥匙串已存凭据，只有需要新凭据时才弹窗/打开预填编辑表单。不要在聊天里用 question 向用户索要密码；连接测试通过才会保存。
4. 工具结果返回 \`connectionId\` 后可直接用于后续操作。
`;
const DEFAULT_SSH_TIMEOUT_SEC = 60;
const DEFAULT_SSH_TRANSFER_TIMEOUT_SEC = 300;
const MAX_SSH_TIMEOUT_SEC = 3600;
const MAX_TRANSFER_PATH_CHARS = 4096;
const DEFAULT_DB_TIMEOUT_SEC = 60;
const TOOL_TIMEOUT_MARGIN_MS = 60000;
const DEFAULT_DB_MAX_ROWS = 200;
const MAX_OUTPUT_CHARS = 65536;
const MAX_DB_REQUEST_ID_CHARS = 128;
const MAX_DB_HOST_CHARS = 255;
const MAX_DB_IDENT_CHARS = 128;
const MAX_DB_SQL_CHARS = 512 * 1024;
const DEFAULT_SQL_FILE_TIMEOUT_SEC = 600;
const MAX_SQL_TABLES = 200;
const MAX_SQL_TABLE_NAME_CHARS = 128;
const MAX_REDIS_ARGS = 256;
const MAX_REDIS_ARGS_CHARS = 64 * 1024;
const MAX_S3_REQUEST_ID_CHARS = 128;
const MAX_S3_REGION_CHARS = 64;
const MAX_S3_BUCKET_CHARS = 255;
const MAX_S3_ACCESS_KEY_CHARS = 256;
const MAX_S3_KEY_CHARS = 1024;
const MAX_S3_CONTENT_CHARS = 256 * 1024;
const MAX_S3_CONTENT_TYPE_CHARS = 200;
const MAX_S3_LIST_KEYS = 200;
const MAX_S3_READ_BYTES = 64 * 1024;
const DEFAULT_S3_REGION = "us-east-1";
const S3_ACTIONS = new Set(["list", "stat", "read", "write", "delete", "presign"]);
const MAX_SSH_SECRET_CHARS = 64 * 1024;
const MAX_SSH_KNOWN_HOSTS_CHARS = 512 * 1024;
const MAX_SSH_COMMAND_CHARS = 64 * 1024;
const MAX_SSH_PATH_CHARS = 4096;
const SSH_SESSION_PROPERTIES = {
  requestId: { type: "string" },
  host: { type: "string" },
  port: { type: "integer" },
  username: { type: "string" },
  password: { type: "string" },
  privateKey: { type: "string" },
  passphrase: { type: "string" },
  knownHosts: { type: "string" },
  timeoutSec: { type: "integer" },
};
const S3_RUN_INPUT_FIELDS = new Set([
  "requestId",
  "action",
  "endpoint",
  "region",
  "bucket",
  "accessKeyId",
  "secretAccessKey",
  "sessionToken",
  "virtualHostedStyle",
  "timeoutSec",
  "key",
  "prefix",
  "maxKeys",
  "startAfter",
  "offset",
  "maxBytes",
  "content",
  "contentType",
  "method",
  "expiresIn",
]);

export const rpcDefinition = {
  id: "remoteops",
  methods: {
    poll: {
      input: {
        type: "object",
        properties: {
          clientId: { type: "string" },
          running: { type: "array", items: { type: "string" } },
          connected: { type: "array", items: { type: "string" } },
        },
        required: ["clientId", "running", "connected"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          requests: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                action: { type: "string" },
                connectionId: { type: "string" },
                payload: { type: "object", additionalProperties: true },
                needsConfirm: { type: "boolean" },
                meta: { type: "object", additionalProperties: true },
              },
              required: ["id", "action", "connectionId", "payload", "needsConfirm"],
              additionalProperties: true,
            },
          },
          cancelled: { type: "array", items: { type: "string" } },
        },
        required: ["requests", "cancelled"],
        additionalProperties: false,
      },
    },
    finish: {
      input: {
        type: "object",
        properties: {
          id: { type: "string" },
          result: { type: "object", additionalProperties: true },
        },
        required: ["id", "result"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    approveOperation: {
      input: {
        type: "object",
        properties: {
          model: {
            type: "object",
            properties: {
              providerId: { type: "string" },
              modelId: { type: "string" },
            },
            required: ["providerId", "modelId"],
            additionalProperties: false,
          },
          action: { type: "string" },
          connectionKind: { type: "string" },
          connectionName: { type: "string" },
          connectionReadOnly: { type: "boolean" },
          readOnly: { type: "boolean" },
          write: { type: "boolean" },
          locale: { type: "string" },
          summary: { type: "string" },
          command: { type: "string" },
          extraPrompt: { type: "string" },
        },
        required: [
          "model",
          "action",
          "connectionKind",
          "connectionReadOnly",
          "readOnly",
          "write",
          "summary",
          "command",
        ],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          decision: { type: "string" },
          reason: { type: "string" },
          error: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    permissionAssert: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          sessionID: { type: "string" },
          agent: { type: "string" },
          action: { type: "string" },
          resources: { type: "array", items: { type: "string" } },
          save: { type: "array", items: { type: "string" } },
          metadata: { type: "object", additionalProperties: true },
          source: {
            type: "object",
            properties: {
              type: { type: "string" },
              messageID: { type: "string" },
              id: { type: "string" },
            },
            required: ["type", "messageID", "id"],
            additionalProperties: false,
          },
        },
        required: ["requestId", "sessionID", "action", "resources"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          denied: { type: "boolean" },
          error: { type: "string" },
          decision: { type: "string", enum: ["once", "always"] },
        },
        required: ["ok", "denied", "error"],
        additionalProperties: false,
      },
    },
    permissionSessionCheck: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          resources: { type: "array", items: { type: "string" } },
        },
        required: ["sessionID", "resources"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          allowed: { type: "boolean" },
          error: { type: "string" },
        },
        required: ["ok", "allowed", "error"],
        additionalProperties: false,
      },
    },
    permissionSessionRemember: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          resource: { type: "string" },
        },
        required: ["sessionID", "resource"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          error: { type: "string" },
        },
        required: ["ok", "error"],
        additionalProperties: false,
      },
    },
    driverStatus: {
      input: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          builtin: { type: "boolean" },
          mysql: { type: "boolean" },
          postgres: { type: "boolean" },
          redis: { type: "boolean" },
          s3: { type: "boolean" },
          ssh: { type: "boolean" },
          runtime: { type: "string" },
          version: { type: "string" },
        },
        required: ["builtin", "mysql", "postgres", "redis", "s3", "ssh", "runtime", "version"],
        additionalProperties: false,
      },
    },
    dbRun: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          kind: { type: "string" },
          host: { type: "string" },
          port: { type: "integer" },
          username: { type: "string" },
          password: { type: "string" },
          database: { type: "string" },
          sql: { type: "string" },
          timeoutSec: { type: "integer" },
          maxRows: { type: "integer" },
        },
        required: [
          "requestId",
          "kind",
          "host",
          "port",
          "username",
          "password",
          "database",
          "sql",
          "timeoutSec",
        ],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          columns: { type: "array", items: { type: "string" } },
          rows: { type: "array", items: { type: "array" } },
          affectedRows: { type: "integer" },
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
          truncated: { type: "boolean" },
        },
        required: ["columns", "rows", "affectedRows", "error", "cancelled", "timedOut"],
        additionalProperties: false,
      },
    },
    dbCancel: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
        },
        required: ["requestId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    dbImportScan: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          kind: { type: "string" },
          path: { type: "string" },
        },
        required: ["requestId", "kind", "path"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          bytes: { type: "integer" },
          statements: { type: "integer" },
          counts: { type: "object", additionalProperties: true },
          destructive: { type: "boolean" },
          code: { type: "string" },
          error: { type: "string" },
        },
        required: ["ok", "bytes", "statements", "counts", "destructive", "code", "error"],
        additionalProperties: false,
      },
    },
    dbExportRun: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          kind: { type: "string" },
          host: { type: "string" },
          port: { type: "integer" },
          username: { type: "string" },
          password: { type: "string" },
          database: { type: "string" },
          localPath: { type: "string" },
          tables: { type: "array", items: { type: "string" } },
          includeSchema: { type: "boolean" },
          includeData: { type: "boolean" },
          timeoutSec: { type: "integer" },
        },
        required: [
          "requestId",
          "kind",
          "host",
          "port",
          "username",
          "password",
          "database",
          "localPath",
          "timeoutSec",
        ],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          localPath: { type: "string" },
          bytes: { type: "integer" },
          tables: { type: "integer" },
          rows: { type: "integer" },
          statements: { type: "integer" },
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
        },
        required: [
          "ok",
          "localPath",
          "bytes",
          "tables",
          "rows",
          "statements",
          "error",
          "cancelled",
          "timedOut",
        ],
        additionalProperties: false,
      },
    },
    dbImportRun: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          kind: { type: "string" },
          host: { type: "string" },
          port: { type: "integer" },
          username: { type: "string" },
          password: { type: "string" },
          database: { type: "string" },
          localPath: { type: "string" },
          timeoutSec: { type: "integer" },
        },
        required: [
          "requestId",
          "kind",
          "host",
          "port",
          "username",
          "password",
          "database",
          "localPath",
          "timeoutSec",
        ],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          localPath: { type: "string" },
          bytes: { type: "integer" },
          statements: { type: "integer" },
          executed: { type: "integer" },
          failedStatement: { type: "integer" },
          failedLine: { type: "integer" },
          affectedRows: { type: "integer" },
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
        },
        required: [
          "ok",
          "localPath",
          "bytes",
          "statements",
          "executed",
          "failedStatement",
          "failedLine",
          "affectedRows",
          "error",
          "cancelled",
          "timedOut",
        ],
        additionalProperties: false,
      },
    },
    redisRun: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          host: { type: "string" },
          port: { type: "integer" },
          username: { type: "string" },
          password: { type: "string" },
          database: { type: "string" },
          args: { type: "array", items: { type: "string" } },
          timeoutSec: { type: "integer" },
        },
        required: [
          "requestId",
          "host",
          "port",
          "username",
          "password",
          "database",
          "args",
          "timeoutSec",
        ],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          resultText: { type: "string" },
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
          truncated: { type: "boolean" },
        },
        required: ["resultText", "error", "cancelled", "timedOut"],
        additionalProperties: false,
      },
    },
    redisCancel: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
        },
        required: ["requestId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    s3Run: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          action: { type: "string" },
          endpoint: { type: "string" },
          region: { type: "string" },
          bucket: { type: "string" },
          accessKeyId: { type: "string" },
          secretAccessKey: { type: "string" },
          sessionToken: { type: "string" },
          virtualHostedStyle: { type: "boolean" },
          timeoutSec: { type: "integer" },
          key: { type: "string" },
          prefix: { type: "string" },
          maxKeys: { type: "integer" },
          startAfter: { type: "string" },
          offset: { type: "integer" },
          maxBytes: { type: "integer" },
          content: { type: "string" },
          contentType: { type: "string" },
          method: { type: "string" },
          expiresIn: { type: "integer" },
        },
        required: ["requestId", "action", "bucket", "accessKeyId", "secretAccessKey", "timeoutSec"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          resultText: { type: "string" },
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
          truncated: { type: "boolean" },
        },
        required: ["resultText", "error", "cancelled", "timedOut"],
        additionalProperties: false,
      },
    },
    s3Cancel: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
        },
        required: ["requestId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    sshProbe: {
      input: {
        type: "object",
        properties: { ...SSH_SESSION_PROPERTIES },
        required: ["requestId", "host", "port", "username", "timeoutSec"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
          hostKeyLine: { type: "string" },
        },
        required: ["ok", "error", "cancelled", "timedOut", "hostKeyLine"],
        additionalProperties: false,
      },
    },
    sshExec: {
      input: {
        type: "object",
        properties: {
          ...SSH_SESSION_PROPERTIES,
          command: { type: "string" },
        },
        required: ["requestId", "host", "port", "username", "command", "timeoutSec"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          stdout: { type: "string" },
          stderr: { type: "string" },
          exitCode: { type: "integer" },
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
          hostKeyLine: { type: "string" },
        },
        required: ["stdout", "stderr", "error", "cancelled", "timedOut", "hostKeyLine"],
        additionalProperties: false,
      },
    },
    sshTransfer: {
      input: {
        type: "object",
        properties: {
          ...SSH_SESSION_PROPERTIES,
          direction: { type: "string" },
          localPath: { type: "string" },
          remotePath: { type: "string" },
        },
        required: [
          "requestId",
          "host",
          "port",
          "username",
          "direction",
          "localPath",
          "remotePath",
          "timeoutSec",
        ],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          error: { type: "string" },
          cancelled: { type: "boolean" },
          timedOut: { type: "boolean" },
          hostKeyLine: { type: "string" },
        },
        required: ["error", "cancelled", "timedOut", "hostKeyLine"],
        additionalProperties: false,
      },
    },
    operationStart: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          method: { type: "string" },
          payload: { type: "object", additionalProperties: true },
        },
        required: ["requestId", "method", "payload"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          error: { type: "string" },
        },
        required: ["ok", "error"],
        additionalProperties: false,
      },
    },
    operationPoll: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
          waitSec: { type: "integer" },
        },
        required: ["requestId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          done: { type: "boolean" },
          result: { type: "string" },
        },
        required: ["done", "result"],
        additionalProperties: false,
      },
    },
    sshCancel: {
      input: {
        type: "object",
        properties: {
          requestId: { type: "string" },
        },
        required: ["requestId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    sshTunnelStart: {
      input: {
        type: "object",
        properties: {
          ...SSH_SESSION_PROPERTIES,
          targetHost: { type: "string" },
          targetPort: { type: "integer" },
        },
        required: [
          "requestId",
          "host",
          "port",
          "username",
          "targetHost",
          "targetPort",
          "timeoutSec",
        ],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          tunnelId: { type: "string" },
          port: { type: "integer" },
          error: { type: "string" },
          hostKeyLine: { type: "string" },
        },
        required: ["ok", "tunnelId", "port", "error", "hostKeyLine"],
        additionalProperties: false,
      },
    },
    sshTunnelStop: {
      input: {
        type: "object",
        properties: {
          tunnelId: { type: "string" },
        },
        required: ["tunnelId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    sshTunnelStatus: {
      input: {
        type: "object",
        properties: {
          tunnelId: { type: "string" },
        },
        required: ["tunnelId"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          status: { type: "string" },
          error: { type: "string" },
        },
        required: ["status", "error"],
        additionalProperties: false,
      },
    },
    vaultSeal: {
      input: {
        type: "object",
        properties: {
          payload: { type: "string" },
          passphrase: { type: "string" },
        },
        required: ["payload", "passphrase"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          envelope: { type: "string" },
          code: { type: "string" },
          error: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
    vaultOpen: {
      input: {
        type: "object",
        properties: {
          path: { type: "string" },
          passphrase: { type: "string" },
        },
        required: ["path", "passphrase"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          payload: { type: "string" },
          code: { type: "string" },
          error: { type: "string" },
        },
        required: ["ok"],
        additionalProperties: false,
      },
    },
  },
  events: {
    changed: {
      schema: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
        required: ["reason"],
        additionalProperties: true,
      },
    },
  },
};

const MAX_VAULT_PATH_CHARS = 4096;
const VAULT_ERROR_MESSAGES = {
  BAD_INPUT: "vault input invalid",
  BAD_FORMAT: "vault format invalid",
  BAD_PASSPHRASE: "vault passphrase or data invalid",
  FILE_TOO_LARGE: "vault file too large",
  READ_FAILED: "vault file read failed",
  TOO_LARGE: "vault payload too large",
  INTERNAL: "vault internal error",
};

function vaultErrorResult(code) {
  const safeCode = Object.prototype.hasOwnProperty.call(VAULT_ERROR_MESSAGES, code)
    ? code
    : "INTERNAL";
  return { ok: false, code: safeCode, error: VAULT_ERROR_MESSAGES[safeCode] };
}

function invalidDbResult(detail) {
  return {
    columns: [],
    rows: [],
    affectedRows: 0,
    error: "参数无效：" + detail,
    cancelled: false,
    timedOut: false,
  };
}

function invalidRedisResult(detail) {
  return {
    resultText: "",
    error: "参数无效：" + detail,
    cancelled: false,
    timedOut: false,
  };
}

function invalidS3Result(detail) {
  return {
    resultText: "",
    error: "参数无效：" + detail,
    cancelled: false,
    timedOut: false,
  };
}

function toNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function emptySqlScanResult(overrides) {
  return {
    ok: false,
    bytes: 0,
    statements: 0,
    counts: {},
    destructive: false,
    code: "",
    error: "",
    ...(overrides || {}),
  };
}

function emptySqlExportResult(overrides) {
  return {
    ok: false,
    localPath: "",
    bytes: 0,
    tables: 0,
    rows: 0,
    statements: 0,
    error: "",
    cancelled: false,
    timedOut: false,
    ...(overrides || {}),
  };
}

function emptySqlImportResult(overrides) {
  return {
    ok: false,
    localPath: "",
    bytes: 0,
    statements: 0,
    executed: 0,
    failedStatement: 0,
    failedLine: 0,
    affectedRows: 0,
    error: "",
    cancelled: false,
    timedOut: false,
    ...(overrides || {}),
  };
}

function validateApprovalInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const model =
    data.model && typeof data.model === "object" && !Array.isArray(data.model)
      ? data.model
      : {};
  const providerId = typeof model.providerId === "string" ? model.providerId.trim() : "";
  const modelId = typeof model.modelId === "string" ? model.modelId.trim() : "";
  if (!providerId || !modelId || providerId.length > 256 || modelId.length > 256) {
    return { ok: false, error: "model.providerId 和 model.modelId 不能为空" };
  }
  const action = typeof data.action === "string" ? data.action.trim() : "";
  if (!action || action.length > 128) return { ok: false, error: "action 无效" };
  const connectionKind =
    typeof data.connectionKind === "string" ? data.connectionKind.trim() : "";
  if (
    connectionKind !== "ssh" &&
    connectionKind !== "mysql" &&
    connectionKind !== "postgres" &&
    connectionKind !== "redis" &&
    connectionKind !== "s3"
  ) {
    return { ok: false, error: "connectionKind 无效" };
  }
  if (
    typeof data.connectionReadOnly !== "boolean" ||
    typeof data.readOnly !== "boolean" ||
    typeof data.write !== "boolean"
  ) {
    return { ok: false, error: "审批参数无效" };
  }
  const connectionName =
    typeof data.connectionName === "string" ? data.connectionName.slice(0, 200) : "";
  const rawLocale = typeof data.locale === "string" ? data.locale.trim() : "";
  const locale =
    rawLocale.length <= 35 && /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(rawLocale)
      ? rawLocale
      : "";
  const summary = typeof data.summary === "string" ? data.summary.slice(0, 2000) : "";
  const command = typeof data.command === "string" ? data.command.slice(0, 65536) : "";
  const extraPrompt = normalizeApprovalExtraPrompt(data.extraPrompt);
  return {
    ok: true,
    value: {
      model: { providerId, modelId },
      action,
      connectionKind,
      connectionName,
      connectionReadOnly: data.connectionReadOnly,
      readOnly: data.readOnly,
      write: data.write,
      locale,
      summary,
      command,
      extraPrompt,
    },
  };
}

function validateRedisRunInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
  if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) {
    return { ok: false, error: "requestId 不能为空且不能超过 128 个字符" };
  }
  const host = typeof data.host === "string" ? data.host.trim() : "";
  if (!host || host.length > MAX_DB_HOST_CHARS) {
    return { ok: false, error: "host 不能为空且不能超过 255 个字符" };
  }
  const port = data.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: "port 必须是 1..65535 的整数" };
  }
  const username = typeof data.username === "string" ? data.username.trim() : "";
  if (username.length > MAX_DB_IDENT_CHARS) {
    return { ok: false, error: "username 不能超过 128 个字符" };
  }
  if (/[\x00-\x1f\x7f]/.test(username)) {
    return { ok: false, error: "username 不能包含控制字符" };
  }
  if (typeof data.password !== "string") {
    return { ok: false, error: "password 必须是字符串" };
  }
  const databaseRaw = typeof data.database === "string" ? data.database.trim() : "";
  const database = databaseRaw || "0";
  if (!/^\d+$/.test(database) || Number(database) < 0 || Number(database) > 65535) {
    return { ok: false, error: "database 必须是 0..65535 的十进制整数字符串" };
  }
  if (!Array.isArray(data.args) || data.args.length < 1 || data.args.length > MAX_REDIS_ARGS) {
    return { ok: false, error: `args 必须包含 1..${MAX_REDIS_ARGS} 项` };
  }
  if (!data.args.every((item) => typeof item === "string")) {
    return { ok: false, error: "args 每一项都必须是字符串" };
  }
  const command = data.args[0].trim();
  if (!command) return { ok: false, error: "命令名不能为空" };
  if (/[\x00-\x20\x7f]/.test(command)) {
    return { ok: false, error: "命令名不能包含空白或控制字符" };
  }
  let totalChars = 0;
  for (const item of data.args) totalChars += item.length;
  if (totalChars > MAX_REDIS_ARGS_CHARS) {
    return { ok: false, error: "args 总长度不能超过 64K 字符" };
  }
  const timeoutSec = data.timeoutSec;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    return { ok: false, error: "timeoutSec 必须是 1..3600 的整数" };
  }
  return {
    ok: true,
    value: {
      requestId,
      host,
      port,
      username,
      password: data.password,
      database,
      args: data.args.slice(),
      timeoutSec,
    },
  };
}

function validateDbConnectionInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
  if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) {
    return { ok: false, error: "requestId 不能为空且不能超过 128 个字符" };
  }
  const kind = data.kind;
  if (kind !== "mysql" && kind !== "postgres") {
    return { ok: false, error: "kind 必须是 mysql 或 postgres" };
  }
  const host = typeof data.host === "string" ? data.host.trim() : "";
  if (!host || host.length > MAX_DB_HOST_CHARS) {
    return { ok: false, error: "host 不能为空且不能超过 255 个字符" };
  }
  const port = data.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: "port 必须是 1..65535 的整数" };
  }
  const username = typeof data.username === "string" ? data.username.trim() : "";
  if (!username || username.length > MAX_DB_IDENT_CHARS) {
    return { ok: false, error: "username 不能为空且不能超过 128 个字符" };
  }
  if (typeof data.password !== "string") {
    return { ok: false, error: "password 必须是字符串" };
  }
  const database = typeof data.database === "string" ? data.database.trim() : "";
  if (!database || database.length > MAX_DB_IDENT_CHARS) {
    return { ok: false, error: "database 不能为空且不能超过 128 个字符" };
  }
  const timeoutSec = data.timeoutSec;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    return { ok: false, error: "timeoutSec 必须是 1..3600 的整数" };
  }
  return {
    ok: true,
    value: {
      requestId,
      kind,
      host,
      port,
      username,
      password: data.password,
      database,
      timeoutSec,
    },
  };
}

function validateDbRunInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const base = validateDbConnectionInput(data);
  if (!base.ok) return base;
  if (typeof data.sql !== "string" || !data.sql.trim()) {
    return { ok: false, error: "sql 不能为空" };
  }
  if (data.sql.length > MAX_DB_SQL_CHARS) {
    return { ok: false, error: "sql 过长" };
  }
  let maxRows;
  if (data.maxRows !== undefined) {
    if (!Number.isInteger(data.maxRows) || data.maxRows < 1 || data.maxRows > DEFAULT_DB_MAX_ROWS) {
      return { ok: false, error: "maxRows 必须是 1..200 的整数" };
    }
    maxRows = data.maxRows;
  }
  const value = { ...base.value, sql: data.sql };
  if (maxRows !== undefined) value.maxRows = maxRows;
  return { ok: true, value };
}

function validateSqlFilePathValue(value, { field = "path", requireAbsolute = true } = {}) {
  if (typeof value !== "string") return `${field} 必须是字符串`;
  if (!value.trim()) return `${field} 不能为空`;
  if (/[\x00-\x1f\x7f]/.test(value)) return `${field} 不能包含控制字符`;
  if (value.length > MAX_TRANSFER_PATH_CHARS) {
    return `${field} 不能超过 ${MAX_TRANSFER_PATH_CHARS} 个字符`;
  }
  if (requireAbsolute && !isAbsolutePath(value)) return `${field} 必须是绝对路径`;
  return "";
}

function validateSqlTablesValue(value) {
  if (value === undefined) return { ok: true, value: [] };
  if (!Array.isArray(value)) return { ok: false, error: "tables 必须是数组" };
  if (value.length > MAX_SQL_TABLES) {
    return { ok: false, error: `tables 不能超过 ${MAX_SQL_TABLES} 项` };
  }
  const seen = new Set();
  const tables = [];
  for (const item of value) {
    if (typeof item !== "string") return { ok: false, error: "tables 每一项都必须是字符串" };
    const name = item.trim();
    if (!name) return { ok: false, error: "tables 不能包含空表名" };
    if (name.length > MAX_SQL_TABLE_NAME_CHARS) {
      return { ok: false, error: `表名不能超过 ${MAX_SQL_TABLE_NAME_CHARS} 个字符` };
    }
    if (/[\x00-\x1f\x7f]/.test(name)) return { ok: false, error: "表名不能包含控制字符" };
    if (seen.has(name)) continue;
    seen.add(name);
    tables.push(name);
  }
  return { ok: true, value: tables };
}

function validateSqlImportScanInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
  if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) {
    return { ok: false, error: "requestId 不能为空且不能超过 128 个字符" };
  }
  if (data.kind !== "mysql" && data.kind !== "postgres") {
    return { ok: false, error: "kind 必须是 mysql 或 postgres" };
  }
  const pathError = validateSqlFilePathValue(data.path, { field: "path", requireAbsolute: true });
  if (pathError) return { ok: false, error: pathError };
  return { ok: true, value: { requestId, kind: data.kind, path: data.path } };
}

function validateSqlExportRunInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const base = validateDbConnectionInput(data);
  if (!base.ok) return base;
  const pathError = validateSqlFilePathValue(data.localPath, {
    field: "localPath",
    requireAbsolute: true,
  });
  if (pathError) return { ok: false, error: pathError };
  const tables = validateSqlTablesValue(data.tables);
  if (!tables.ok) return tables;
  let includeSchema = true;
  if (data.includeSchema !== undefined) {
    if (typeof data.includeSchema !== "boolean") {
      return { ok: false, error: "includeSchema 必须是布尔值" };
    }
    includeSchema = data.includeSchema;
  }
  let includeData = true;
  if (data.includeData !== undefined) {
    if (typeof data.includeData !== "boolean") {
      return { ok: false, error: "includeData 必须是布尔值" };
    }
    includeData = data.includeData;
  }
  if (!includeSchema && !includeData) {
    return { ok: false, error: "includeSchema 和 includeData 不能同时为 false" };
  }
  return {
    ok: true,
    value: {
      ...base.value,
      localPath: data.localPath,
      tables: tables.value,
      includeSchema,
      includeData,
    },
  };
}

function validateSqlImportRunInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const base = validateDbConnectionInput(data);
  if (!base.ok) return base;
  const pathError = validateSqlFilePathValue(data.localPath, {
    field: "localPath",
    requireAbsolute: true,
  });
  if (pathError) return { ok: false, error: pathError };
  return { ok: true, value: { ...base.value, localPath: data.localPath } };
}

function validateS3Endpoint(value) {
  if (value === undefined || value === null) return { ok: true, value: "" };
  if (typeof value !== "string") return { ok: false, error: "endpoint 必须是字符串" };
  const raw = value.trim();
  if (!raw) return { ok: true, value: "" };
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    return { ok: false, error: "endpoint 不能包含控制字符" };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "endpoint 必须是合法的 http(s) URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "endpoint 仅支持 http:// 或 https://" };
  }
  if (!url.hostname) return { ok: false, error: "endpoint 缺少主机名" };
  const schemeIndex = raw.indexOf("://");
  const authority = raw.slice(schemeIndex + 3).split(/[/?#]/)[0];
  if (url.username || url.password || authority.includes("@")) {
    return { ok: false, error: "endpoint 不能包含用户信息" };
  }
  if (url.search || url.hash || raw.includes("?") || raw.includes("#")) {
    return { ok: false, error: "endpoint 不能包含查询参数或片段" };
  }
  return { ok: true, value: raw.replace(/\/+$/, "") };
}

function validateS3RunInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  for (const field of Object.keys(data)) {
    if (!S3_RUN_INPUT_FIELDS.has(field)) {
      return { ok: false, error: `不支持的参数 ${field}` };
    }
  }
  if (typeof data.requestId !== "string") {
    return { ok: false, error: "requestId 必须是字符串" };
  }
  const requestId = data.requestId.trim();
  if (!requestId || requestId.length > MAX_S3_REQUEST_ID_CHARS) {
    return { ok: false, error: "requestId 不能为空且不能超过 128 个字符" };
  }
  if (typeof data.action !== "string") {
    return { ok: false, error: "action 必须是字符串" };
  }
  const action = data.action.trim();
  if (!S3_ACTIONS.has(action)) {
    return { ok: false, error: "action 必须是 list/stat/read/write/delete/presign 之一" };
  }
  const endpointCheck = validateS3Endpoint(data.endpoint);
  if (!endpointCheck.ok) return endpointCheck;
  const endpoint = endpointCheck.value;

  let region = DEFAULT_S3_REGION;
  if (data.region !== undefined && data.region !== null) {
    if (typeof data.region !== "string") {
      return { ok: false, error: "region 必须是字符串" };
    }
    const trimmed = data.region.trim();
    if (trimmed) {
      if (trimmed.length > MAX_S3_REGION_CHARS) {
        return { ok: false, error: "region 不能超过 64 个字符" };
      }
      if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
        return { ok: false, error: "region 不能包含空白或控制字符" };
      }
      region = trimmed;
    }
  }

  if (typeof data.bucket !== "string") {
    return { ok: false, error: "bucket 必须是字符串" };
  }
  if (!data.bucket.trim()) return { ok: false, error: "bucket 不能为空" };
  if (/[\s\x00-\x1f\x7f]/.test(data.bucket)) {
    return { ok: false, error: "bucket 不能包含空白或控制字符" };
  }
  if (data.bucket.length > MAX_S3_BUCKET_CHARS) {
    return { ok: false, error: "bucket 不能超过 255 个字符" };
  }
  const bucket = data.bucket.trim();

  if (typeof data.accessKeyId !== "string") {
    return { ok: false, error: "accessKeyId 必须是字符串" };
  }
  const accessKeyId = data.accessKeyId.trim();
  if (!accessKeyId) return { ok: false, error: "accessKeyId 不能为空" };
  if (accessKeyId.length > MAX_S3_ACCESS_KEY_CHARS) {
    return { ok: false, error: "accessKeyId 不能超过 256 个字符" };
  }
  if (/[\s\x00-\x1f\x7f]/.test(accessKeyId)) {
    return { ok: false, error: "accessKeyId 不能包含空白或控制字符" };
  }

  if (typeof data.secretAccessKey !== "string" || !data.secretAccessKey.trim()) {
    return { ok: false, error: "secretAccessKey 必须是非空字符串" };
  }
  const secretAccessKey = data.secretAccessKey;

  let sessionToken = "";
  if (data.sessionToken !== undefined && data.sessionToken !== null) {
    if (typeof data.sessionToken !== "string") {
      return { ok: false, error: "sessionToken 必须是字符串" };
    }
    sessionToken = data.sessionToken.trim();
  }

  let virtualHostedStyle = false;
  if (data.virtualHostedStyle !== undefined && data.virtualHostedStyle !== null) {
    if (typeof data.virtualHostedStyle !== "boolean") {
      return { ok: false, error: "virtualHostedStyle 必须是布尔值" };
    }
    virtualHostedStyle = data.virtualHostedStyle;
  }

  const timeoutSec = data.timeoutSec;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 3600) {
    return { ok: false, error: "timeoutSec 必须是 1..3600 的整数" };
  }

  const params = {};
  if (action === "list") {
    let maxKeys = MAX_S3_LIST_KEYS;
    if (data.maxKeys !== undefined && data.maxKeys !== null) {
      if (!Number.isInteger(data.maxKeys) || data.maxKeys < 1 || data.maxKeys > MAX_S3_LIST_KEYS) {
        return { ok: false, error: "maxKeys 必须是 1..200 的整数" };
      }
      maxKeys = data.maxKeys;
    }
    params.maxKeys = maxKeys;
    for (const field of ["prefix", "startAfter"]) {
      const value = data[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== "string") {
        return { ok: false, error: `${field} 必须是字符串` };
      }
      if (value.length > MAX_S3_KEY_CHARS) {
        return { ok: false, error: `${field} 不能超过 1024 个字符` };
      }
      if (/[\x00-\x1f\x7f]/.test(value)) {
        return { ok: false, error: `${field} 不能包含控制字符` };
      }
      if (value) params[field] = value;
    }
  } else {
    if (typeof data.key !== "string" || !data.key.trim()) {
      return { ok: false, error: "key 不能为空" };
    }
    if (data.key.length > MAX_S3_KEY_CHARS) {
      return { ok: false, error: "key 不能超过 1024 个字符" };
    }
    if (/[\x00-\x1f\x7f]/.test(data.key)) {
      return { ok: false, error: "key 不能包含控制字符" };
    }
    params.key = data.key;
  }

  if (action === "read") {
    let offset = 0;
    if (data.offset !== undefined && data.offset !== null) {
      if (!Number.isSafeInteger(data.offset) || data.offset < 0) {
        return { ok: false, error: "offset 必须是非负整数" };
      }
      offset = data.offset;
    }
    let maxBytes = MAX_S3_READ_BYTES;
    if (data.maxBytes !== undefined && data.maxBytes !== null) {
      if (!Number.isInteger(data.maxBytes) || data.maxBytes < 1 || data.maxBytes > MAX_S3_READ_BYTES) {
        return { ok: false, error: "maxBytes 必须是 1..65536 的整数" };
      }
      maxBytes = data.maxBytes;
    }
    params.offset = offset;
    params.maxBytes = maxBytes;
  } else if (action === "write") {
    if (typeof data.content !== "string") {
      return { ok: false, error: "content 必须是字符串" };
    }
    if (data.content.length > MAX_S3_CONTENT_CHARS) {
      return { ok: false, error: "content 不能超过 262144 个字符" };
    }
    params.content = data.content;
    if (data.contentType !== undefined && data.contentType !== null) {
      if (typeof data.contentType !== "string") {
        return { ok: false, error: "contentType 必须是字符串" };
      }
      if (/[\x00-\x1f\x7f]/.test(data.contentType)) {
        return { ok: false, error: "contentType 不能包含控制字符" };
      }
      const contentType = data.contentType.trim();
      if (contentType.length > MAX_S3_CONTENT_TYPE_CHARS) {
        return { ok: false, error: "contentType 不能超过 200 个字符" };
      }
      if (contentType) params.contentType = contentType;
    }
  } else if (action === "presign") {
    let method = "GET";
    if (data.method !== undefined && data.method !== null && data.method !== "") {
      if (typeof data.method !== "string") {
        return { ok: false, error: "method 仅支持 GET 或 HEAD" };
      }
      method = data.method.trim().toUpperCase();
    }
    if (method !== "GET" && method !== "HEAD") {
      return { ok: false, error: "method 仅支持 GET 或 HEAD" };
    }
    let expiresIn = 3600;
    if (data.expiresIn !== undefined && data.expiresIn !== null) {
      if (!Number.isInteger(data.expiresIn) || data.expiresIn < 60 || data.expiresIn > 604800) {
        return { ok: false, error: "expiresIn 必须是 60..604800 的整数" };
      }
      expiresIn = data.expiresIn;
    }
    params.method = method;
    params.expiresIn = expiresIn;
  }

  return {
    ok: true,
    value: {
      requestId,
      action,
      endpoint,
      region,
      bucket,
      accessKeyId,
      secretAccessKey,
      sessionToken,
      virtualHostedStyle,
      timeoutSec,
      ...params,
    },
  };
}

function validateS3ToolCommon(data, defaultTimeoutSec) {
  const connectionId = typeof data.connectionId === "string" ? data.connectionId.trim() : "";
  if (!connectionId) {
    return {
      ok: false,
      error: "connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
    };
  }
  let timeoutSec = defaultTimeoutSec;
  if (data.timeoutSec !== undefined) {
    if (!Number.isInteger(data.timeoutSec) || data.timeoutSec < 1 || data.timeoutSec > 3600) {
      return { ok: false, error: "timeoutSec 必须是 1..3600 的整数。" };
    }
    timeoutSec = data.timeoutSec;
  }
  return { ok: true, connectionId, timeoutSec: Number(timeoutSec) };
}

function validateS3ToolKey(data) {
  if (typeof data.key !== "string" || !data.key.trim()) {
    return { ok: false, error: "key 不能为空。" };
  }
  if (data.key.length > MAX_S3_KEY_CHARS) {
    return { ok: false, error: "key 不能超过 1024 个字符。" };
  }
  if (/[\x00-\x1f\x7f]/.test(data.key)) {
    return { ok: false, error: "key 不能包含控制字符。" };
  }
  return { ok: true, value: data.key };
}

function buildS3ListPayload(data) {
  let maxKeys = MAX_S3_LIST_KEYS;
  if (data.maxKeys !== undefined && data.maxKeys !== null) {
    if (!Number.isInteger(data.maxKeys) || data.maxKeys < 1 || data.maxKeys > MAX_S3_LIST_KEYS) {
      return { ok: false, error: `maxKeys 必须是 1..${MAX_S3_LIST_KEYS} 的整数。` };
    }
    maxKeys = data.maxKeys;
  }
  const payload = { maxKeys };
  for (const field of ["prefix", "startAfter"]) {
    const value = data[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") {
      return { ok: false, error: `${field} 必须是字符串。` };
    }
    if (value.length > MAX_S3_KEY_CHARS) {
      return { ok: false, error: `${field} 不能超过 1024 个字符。` };
    }
    if (/[\x00-\x1f\x7f]/.test(value)) {
      return { ok: false, error: `${field} 不能包含控制字符。` };
    }
    if (value) payload[field] = value;
  }
  return { ok: true, payload };
}

function buildS3ReadPayload(data, key) {
  let offset = 0;
  if (data.offset !== undefined && data.offset !== null) {
    if (!Number.isSafeInteger(data.offset) || data.offset < 0) {
      return { ok: false, error: "offset 必须是非负整数。" };
    }
    offset = data.offset;
  }
  let maxBytes = MAX_S3_READ_BYTES;
  if (data.maxBytes !== undefined && data.maxBytes !== null) {
    if (
      !Number.isInteger(data.maxBytes) ||
      data.maxBytes < 1 ||
      data.maxBytes > MAX_S3_READ_BYTES
    ) {
      return { ok: false, error: `maxBytes 必须是 1..${MAX_S3_READ_BYTES} 的整数。` };
    }
    maxBytes = data.maxBytes;
  }
  return { ok: true, payload: { key, offset, maxBytes } };
}

function buildS3WritePayload(data, key) {
  if (typeof data.content !== "string") {
    return { ok: false, error: "content 必须是字符串。" };
  }
  if (data.content.length > MAX_S3_CONTENT_CHARS) {
    return { ok: false, error: "content 不能超过 262144 个字符。" };
  }
  const payload = { key, content: data.content };
  if (data.contentType !== undefined && data.contentType !== null) {
    if (typeof data.contentType !== "string") {
      return { ok: false, error: "contentType 必须是字符串。" };
    }
    if (/[\x00-\x1f\x7f]/.test(data.contentType)) {
      return { ok: false, error: "contentType 不能包含控制字符。" };
    }
    const contentType = data.contentType.trim();
    if (contentType.length > MAX_S3_CONTENT_TYPE_CHARS) {
      return { ok: false, error: `contentType 不能超过 ${MAX_S3_CONTENT_TYPE_CHARS} 个字符。` };
    }
    if (contentType) payload.contentType = contentType;
  }
  return { ok: true, payload };
}

function buildS3PresignPayload(data, key) {
  let method = "GET";
  if (data.method !== undefined && data.method !== null && data.method !== "") {
    if (typeof data.method !== "string") {
      return { ok: false, error: "method 仅支持 GET 或 HEAD。" };
    }
    method = data.method.trim().toUpperCase();
  }
  if (method !== "GET" && method !== "HEAD") {
    return { ok: false, error: "method 仅支持 GET 或 HEAD。" };
  }
  let expiresIn = 3600;
  if (data.expiresIn !== undefined && data.expiresIn !== null) {
    if (
      !Number.isInteger(data.expiresIn) ||
      data.expiresIn < 60 ||
      data.expiresIn > 604800
    ) {
      return { ok: false, error: "expiresIn 必须是 60..604800 的整数。" };
    }
    expiresIn = data.expiresIn;
  }
  return { ok: true, payload: { key, method, expiresIn } };
}

function safeProgress(progress, update) {
  if (typeof progress !== "function") return;
  try {
    const result = progress(update);
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch {
    // Progress is best-effort; never fail the tool call over it.
  }
}

function formatExecOutcome(outcome) {
  const o = outcome || {};
  if (o.error) return formatExecResult({ error: o.error }).text;
  if (o.cancelled) return formatExecResult({ cancelled: true }).text;
  if (o.timedOut) return formatExecResult({ timedOut: true }).text;
  if (!o.result || typeof o.result !== "object") {
    return formatExecResult({ error: "GUI 返回了无效结果" }).text;
  }
  return formatExecResult(o.result, { maxChars: MAX_OUTPUT_CHARS }).text;
}

function formatSshTransferOutcome(outcome, { action, localPath, remotePath }) {
  const o = outcome || {};
  if (o.error) return `error: ${o.error}`;
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  if (!o.result || typeof o.result !== "object") {
    return "error: GUI 返回了无效结果";
  }
  return formatSshTransferResult({
    action,
    localPath,
    remotePath,
    result: o.result,
    maxChars: MAX_OUTPUT_CHARS,
  }).text;
}

function validateTransferPath(field, value) {
  const text = String(value ?? "");
  if (!text.trim()) return `error: ${field} 不能为空。`;
  if (/[\x00-\x1f\x7f]/.test(text)) {
    return `error: ${field} 不能包含控制字符。`;
  }
  if (text.length > MAX_TRANSFER_PATH_CHARS) {
    return `error: ${field} 不能超过 ${MAX_TRANSFER_PATH_CHARS} 个字符。`;
  }
  return "";
}

function validateTransferTimeout(value, fallback) {
  if (value === undefined) return { ok: true, value: fallback };
  if (!Number.isInteger(value) || value < 1 || value > MAX_SSH_TIMEOUT_SEC) {
    return {
      ok: false,
      error: `error: timeoutSec 必须是 1..${MAX_SSH_TIMEOUT_SEC} 的整数。`,
    };
  }
  return { ok: true, value };
}

function validateSshHostValue(value, field) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || text.length > 255) return `${field} 不能为空且不能超过 255 个字符`;
  if (/[\s\x00-\x1f\x7f]/.test(text) || text.startsWith("-")) {
    return `${field} 不能包含空白、控制字符或以 - 开头`;
  }
  return "";
}

function validateSshSessionInput(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
  if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) {
    return { ok: false, error: "requestId 不能为空且不能超过 128 个字符" };
  }
  const hostError = validateSshHostValue(data.host, "host");
  if (hostError) return { ok: false, error: hostError };
  if (!Number.isInteger(data.port) || data.port < 1 || data.port > 65535) {
    return { ok: false, error: "port 必须是 1..65535 的整数" };
  }
  const username = typeof data.username === "string" ? data.username.trim() : "";
  if (!username || username.length > MAX_DB_IDENT_CHARS) {
    return { ok: false, error: "username 不能为空且不能超过 128 个字符" };
  }
  if (/[\s\x00-\x1f\x7f]/.test(username) || username.startsWith("-")) {
    return { ok: false, error: "username 不能包含空白、控制字符或以 - 开头" };
  }
  const password = typeof data.password === "string" ? data.password : "";
  const privateKey = typeof data.privateKey === "string" ? data.privateKey : "";
  const passphrase = typeof data.passphrase === "string" ? data.passphrase : "";
  const knownHosts = typeof data.knownHosts === "string" ? data.knownHosts : "";
  if (password.length > MAX_SSH_SECRET_CHARS || privateKey.length > MAX_SSH_SECRET_CHARS || passphrase.length > MAX_SSH_SECRET_CHARS) {
    return { ok: false, error: `SSH 凭据不能超过 ${MAX_SSH_SECRET_CHARS} 个字符` };
  }
  if (knownHosts.length > MAX_SSH_KNOWN_HOSTS_CHARS) {
    return { ok: false, error: `knownHosts 不能超过 ${MAX_SSH_KNOWN_HOSTS_CHARS} 个字符` };
  }
  if (!password && !privateKey) {
    return { ok: false, error: "password 或 privateKey 必须提供" };
  }
  if (!Number.isInteger(data.timeoutSec) || data.timeoutSec < 1 || data.timeoutSec > MAX_SSH_TIMEOUT_SEC) {
    return { ok: false, error: `timeoutSec 必须是 1..${MAX_SSH_TIMEOUT_SEC} 的整数` };
  }
  return {
    ok: true,
    value: {
      requestId,
      host: data.host.trim(),
      port: data.port,
      username,
      password,
      privateKey,
      passphrase,
      knownHosts,
      timeoutSec: data.timeoutSec,
    },
    secrets: { password, privateKey, passphrase },
  };
}

function validateSshCommandInput(data, session) {
  const command = typeof data.command === "string" ? data.command : "";
  if (!command.trim()) return { ok: false, error: "command 不能为空" };
  if (command.length > MAX_SSH_COMMAND_CHARS) {
    return { ok: false, error: `command 不能超过 ${MAX_SSH_COMMAND_CHARS} 个字符` };
  }
  if (command.includes("\x00")) return { ok: false, error: "command 不能包含 NUL 字符" };
  return { ok: true, value: { ...session.value, command } };
}

function validateSshTransferInput(data, session) {
  const direction = typeof data.direction === "string" ? data.direction : "";
  if (direction !== "upload" && direction !== "download") {
    return { ok: false, error: "direction 必须是 upload 或 download" };
  }
  for (const field of ["localPath", "remotePath"]) {
    const value = typeof data[field] === "string" ? data[field] : "";
    if (!value.trim()) return { ok: false, error: `${field} 不能为空` };
    if (value.length > MAX_SSH_PATH_CHARS) {
      return { ok: false, error: `${field} 不能超过 ${MAX_SSH_PATH_CHARS} 个字符` };
    }
    if (/[\x00-\x1f\x7f]/.test(value)) {
      return { ok: false, error: `${field} 不能包含控制字符` };
    }
  }
  return {
    ok: true,
    value: {
      ...session.value,
      direction,
      localPath: data.localPath,
      remotePath: data.remotePath,
    },
  };
}

function validateSshTunnelInput(data, session) {
  const targetHostError = validateSshHostValue(data.targetHost, "targetHost");
  if (targetHostError) return { ok: false, error: targetHostError };
  if (!Number.isInteger(data.targetPort) || data.targetPort < 1 || data.targetPort > 65535) {
    return { ok: false, error: "targetPort 必须是 1..65535 的整数" };
  }
  return {
    ok: true,
    value: {
      ...session.value,
      targetHost: data.targetHost.trim(),
      targetPort: data.targetPort,
    },
  };
}

function formatDbOutcome(outcome, { sql, maxRows }) {
  const o = outcome || {};
  if (o.error) return `error: ${o.error}`;
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  const r = o.result && typeof o.result === "object" ? o.result : {};
  if (r.error) {
    const parts = [`error: ${r.error}`];
    if (r.exitCode !== undefined && r.exitCode !== null) parts.push(`exitCode: ${r.exitCode}`);
    if (r.stderr) parts.push(`stderr:\n${String(r.stderr).replace(/\s+$/, "")}`);
    return parts.join("\n").slice(0, MAX_OUTPUT_CHARS);
  }
  if (r.cancelled) return "status: cancelled";
  if (r.timedOut) return "status: timed out";
  if (r.exitCode !== undefined && r.exitCode !== null && r.exitCode !== 0) {
    const detail = r.stderr ? String(r.stderr).replace(/\s+$/, "") : "数据库命令执行失败";
    return `error: ${detail}\nexitCode: ${r.exitCode}`.slice(0, MAX_OUTPUT_CHARS);
  }
  const effectiveSql = typeof r.sql === "string" && r.sql ? r.sql : sql;
  const formatted = formatDbResult({
    sql: effectiveSql,
    columns: r.columns,
    rows: r.rows,
    maxRows,
    maxChars: MAX_OUTPUT_CHARS,
    truncated: r.truncated === true,
  });
  return formatted.text;
}

function formatSqlFileOutcome(outcome, options = {}) {
  const o = outcome || {};
  const opts = options && typeof options === "object" ? options : {};
  const action = typeof opts.action === "string" ? opts.action : "";
  const optionPath = typeof opts.localPath === "string" ? opts.localPath : "";
  const result =
    o.result && typeof o.result === "object" && !Array.isArray(o.result) ? o.result : null;
  const resultPath =
    result && typeof result.localPath === "string" && result.localPath ? result.localPath : "";
  const path = resultPath || optionPath;
  if (o.error) {
    const parts = [`error: ${o.error}`];
    if (path) parts.push(`file: ${path}`);
    return parts.join("\n").slice(0, MAX_OUTPUT_CHARS);
  }
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  if (!result) return "error: GUI 返回了无效结果";
  if (result.cancelled) return "status: cancelled";
  if (result.timedOut) return "status: timed out";
  const file = path || (typeof result.localPath === "string" ? result.localPath : "");
  if (result.error) {
    if (action === "db_import") {
      return [
        `error: ${result.error}`,
        `file: ${file}`,
        `statement: ${toNonNegativeInt(result.failedStatement)}`,
        `line: ${toNonNegativeInt(result.failedLine)}`,
        `executed: ${toNonNegativeInt(result.executed)}`,
      ]
        .join("\n")
        .slice(0, MAX_OUTPUT_CHARS);
    }
    const parts = [`error: ${result.error}`];
    if (file) parts.push(`file: ${file}`);
    return parts.join("\n").slice(0, MAX_OUTPUT_CHARS);
  }
  if (action === "db_import") {
    return [
      "status: ok",
      `file: ${file}`,
      `bytes: ${toNonNegativeInt(result.bytes)}`,
      `statements: ${toNonNegativeInt(result.statements)}`,
      `executed: ${toNonNegativeInt(result.executed)}`,
      `affectedRows: ${toNonNegativeInt(result.affectedRows)}`,
    ]
      .join("\n")
      .slice(0, MAX_OUTPUT_CHARS);
  }
  return [
    "status: ok",
    `file: ${file}`,
    `bytes: ${toNonNegativeInt(result.bytes)}`,
    `tables: ${toNonNegativeInt(result.tables)}`,
    `rows: ${toNonNegativeInt(result.rows)}`,
    `statements: ${toNonNegativeInt(result.statements)}`,
  ]
    .join("\n")
    .slice(0, MAX_OUTPUT_CHARS);
}

function formatRedisOutcome(outcome, { args }) {
  const o = outcome || {};
  if (o.error) return `error: ${o.error}`;
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  const r = o.result && typeof o.result === "object" ? o.result : {};
  if (r.error) return `error: ${r.error}`;
  if (r.cancelled) return "status: cancelled";
  if (r.timedOut) return "status: timed out";
  const command = Array.isArray(r.command) ? r.command : args;
  const formatted = formatRedisResult({
    args: command,
    resultText: r.resultText,
    truncated: r.truncated === true,
    maxChars: MAX_OUTPUT_CHARS,
  });
  return formatted.text;
}

function formatS3Outcome(outcome) {
  const o = outcome || {};
  if (o.error) return `error: ${o.error}`;
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  const r = o.result && typeof o.result === "object" ? o.result : {};
  if (r.error) return `error: ${r.error}`;
  if (r.cancelled) return "status: cancelled";
  if (r.timedOut) return "status: timed out";
  if (typeof r.resultText !== "string") return "error: GUI 返回了无效结果";
  return truncateText(r.resultText, MAX_OUTPUT_CHARS).text;
}

function formatConnectionList(result) {
  const list = Array.isArray(result.connections) ? result.connections : [];
  if (!list.length) {
    return "没有已保存的连接。请让用户在右侧面板「远程操作」中新建连接（AI 调用工具时会自动连接）。";
  }
  const lines = [
    `已保存连接（共 ${list.length} 个）。直接用 connectionId 操作即可：未连接时插件会自动连接；只读连接会拒绝写操作，写操作会请求用户确认。`,
  ];
  for (const raw of list) {
    const c = raw || {};
    const id = String(c.id ?? "");
    const name = String(c.name ?? "");
    const kind = String(c.kind ?? "");
    const connected = c.connected === true;
    const errorNote = !connected && c.error ? `（${String(c.error)}）` : "";
    const status = connected ? "已连接" : `未连接${errorNote}`;
    const access = c.readOnly === true ? "只读" : "可写";
    let target = String(c.target ?? "");
    if (!target) {
      if (kind === "ssh") {
        const port = Number(c.port) > 0 ? Number(c.port) : 22;
        target = `${String(c.username ?? "")}@${String(c.host ?? "")}:${port}`;
      } else {
        const defaultPort = kind === "postgres" ? 5432 : kind === "redis" ? 6379 : 3306;
        const port = Number(c.dbPort) > 0 ? Number(c.dbPort) : defaultPort;
        const user = String(c.dbUser ?? "");
        const host = String(c.dbHost ?? "");
        const dbName = String(c.dbName ?? "") || (kind === "redis" ? "0" : "");
        const prefix = kind === "redis" && !user ? host : `${user}@${host}`;
        target = `${prefix}:${port}/${dbName}`;
      }
    }
    const tags = Array.isArray(c.tags) ? c.tags.map((t) => String(t)).filter(Boolean) : [];
    const tagNote = tags.length ? ` | tags=${tags.join(",")}` : "";
    lines.push(`- ${name || "(未命名)"} | id=${id} | ${kind} | ${status} | ${access} | ${target}${tagNote}`);
  }
  return lines.join("\n");
}

function formatListOutcome(outcome) {
  const o = outcome || {};
  if (o.error) return `error: ${o.error}`;
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  const r = o.result && typeof o.result === "object" ? o.result : {};
  if (r.error) return `error: ${r.error}`;
  return formatConnectionList(r);
}

function validateAddConnectionString(value, field, maxLen) {
  if (typeof value !== "string") return { ok: false, error: `${field} 必须是字符串` };
  if (/[\x00-\x1f\x7f]/.test(value)) return { ok: false, error: `${field} 不能包含控制字符` };
  const text = value.trim();
  if (!text) return { ok: false, error: `${field} 必填` };
  if (text.length > maxLen) return { ok: false, error: `${field} 不能超过 ${maxLen} 个字符` };
  if (/\s/.test(text)) return { ok: false, error: `${field} 不能包含空白` };
  if (text.startsWith("-")) return { ok: false, error: `${field} 不能以 - 开头` };
  return { ok: true, value: text };
}

function validateAddConnectionPort(value, fallback, field) {
  if (value === undefined || value === null) return { ok: true, value: fallback };
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    return { ok: false, error: `${field} 必须是 1..65535 的整数` };
  }
  return { ok: true, value };
}

function readAddConnectionSecret(data, field) {
  if (!Object.prototype.hasOwnProperty.call(data, field)) {
    return { ok: true, present: false, value: "" };
  }
  const value = data[field];
  if (typeof value !== "string") return { ok: false, error: `${field} 必须是字符串` };
  if (value.length > MAX_ADD_CONNECTION_SECRET_CHARS) {
    return { ok: false, error: `${field} 不能超过 64K 字符` };
  }
  return { ok: true, present: true, value };
}

function buildAddConnectionPayload(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const kind = typeof data.kind === "string" ? data.kind.trim() : "";
  if (!ADD_CONNECTION_KINDS.has(kind)) {
    return { ok: false, error: "kind 必须是 ssh、mysql、postgres、redis 或 s3" };
  }
  if (typeof data.name !== "string") return { ok: false, error: "name 必须是字符串" };
  if (/[\x00-\x1f\x7f]/.test(data.name)) return { ok: false, error: "name 不能包含控制字符" };
  const name = data.name.trim();
  if (!name) return { ok: false, error: "name 必填" };
  if (name.length > 100) return { ok: false, error: "name 不能超过 100 个字符" };

  let readOnly = false;
  if (data.readOnly !== undefined && data.readOnly !== null) {
    if (typeof data.readOnly !== "boolean") return { ok: false, error: "readOnly 必须是布尔值" };
    readOnly = data.readOnly;
  }
  let approvalScope = "inherit";
  if (data.approvalScope !== undefined && data.approvalScope !== null) {
    if (
      typeof data.approvalScope !== "string" ||
      !ADD_CONNECTION_APPROVAL_SCOPES.has(data.approvalScope)
    ) {
      return { ok: false, error: "approvalScope 必须是 inherit、writes 或 all" };
    }
    approvalScope = data.approvalScope;
  }

  let tags;
  if (data.tags !== undefined && data.tags !== null) {
    if (!Array.isArray(data.tags)) return { ok: false, error: "tags 必须是字符串数组" };
    if (data.tags.length > 12) return { ok: false, error: "tags 不能超过 12 个" };
    const seen = new Set();
    tags = [];
    for (const raw of data.tags) {
      if (typeof raw !== "string") return { ok: false, error: "tags 每一项都必须是字符串" };
      const tag = raw.trim();
      if (!tag) return { ok: false, error: "tags 不能包含空标签" };
      if (tag.length > 32) return { ok: false, error: "单个标签不能超过 32 个字符" };
      if (/[\x00-\x1f\x7f]/.test(tag)) return { ok: false, error: "标签不能包含控制字符" };
      const key = tag.toLowerCase();
      if (seen.has(key)) return { ok: false, error: "标签不能重复" };
      seen.add(key);
      tags.push(tag);
    }
  }

  const secrets = {};
  for (const field of ["password", "privateKey", "passphrase", "secretAccessKey", "sessionToken"]) {
    const parsed = readAddConnectionSecret(data, field);
    if (!parsed.ok) return parsed;
    secrets[field] = parsed;
  }

  let sshTunnel = "";
  if (data.sshTunnel !== undefined && data.sshTunnel !== null) {
    if (typeof data.sshTunnel !== "string") return { ok: false, error: "sshTunnel 必须是字符串" };
    sshTunnel = data.sshTunnel.trim();
    if (sshTunnel.length > 128) return { ok: false, error: "sshTunnel 不能超过 128 个字符" };
    if (/[\x00-\x1f\x7f]/.test(sshTunnel)) return { ok: false, error: "sshTunnel 不能包含控制字符" };
  }

  const base = { name, kind, readOnly, approvalScope };
  if (tags !== undefined) base.tags = tags;

  if (kind === "ssh") {
    const auth = data.auth === undefined || data.auth === null ? "key" : data.auth;
    if (auth !== "key" && auth !== "password") return { ok: false, error: "auth 必须是 key 或 password" };
    const host = validateAddConnectionString(data.host, "host", 255);
    if (!host.ok) return host;
    const port = validateAddConnectionPort(data.port, 22, "port");
    if (!port.ok) return port;
    const username = validateAddConnectionString(data.username, "username", 128);
    if (!username.ok) return username;
    const payload = { ...base, host: host.value, port: port.value, username: username.value, auth };
    if (auth === "password") {
      if (secrets.password.present) payload.sshPassword = secrets.password.value;
    } else {
      if (secrets.privateKey.present) payload.sshKey = secrets.privateKey.value;
      if (secrets.passphrase.present) payload.sshPassphrase = secrets.passphrase.value;
    }
    return { ok: true, payload };
  }

  if (kind === "mysql" || kind === "postgres") {
    const defaultPort = kind === "postgres" ? 5432 : 3306;
    const dbHost = validateAddConnectionString(data.dbHost, "dbHost", 255);
    if (!dbHost.ok) return dbHost;
    const dbPort = validateAddConnectionPort(data.dbPort, defaultPort, "dbPort");
    if (!dbPort.ok) return dbPort;
    const dbName = validateAddConnectionString(data.dbName, "dbName", 128);
    if (!dbName.ok) return dbName;
    const dbUser = validateAddConnectionString(data.dbUser, "dbUser", 128);
    if (!dbUser.ok) return dbUser;
    const payload = {
      ...base,
      dbHost: dbHost.value,
      dbPort: dbPort.value,
      dbName: dbName.value,
      dbUser: dbUser.value,
      sshTunnel,
    };
    if (secrets.password.present) payload.dbPassword = secrets.password.value;
    return { ok: true, payload };
  }

  if (kind === "redis") {
    const dbHost = validateAddConnectionString(data.dbHost, "dbHost", 255);
    if (!dbHost.ok) return dbHost;
    const dbPort = validateAddConnectionPort(data.dbPort, 6379, "dbPort");
    if (!dbPort.ok) return dbPort;
    let dbName = "0";
    if (data.dbName !== undefined && data.dbName !== null) {
      if (typeof data.dbName !== "string") return { ok: false, error: "dbName 必须是字符串" };
      const raw = data.dbName.trim();
      if (raw) {
        if (!/^\d+$/.test(raw) || Number(raw) > 65535) {
          return { ok: false, error: "dbName 必须是 0..65535 的十进制整数字符串" };
        }
        dbName = raw;
      }
    }
    let dbUser = "";
    if (data.dbUser !== undefined && data.dbUser !== null) {
      if (typeof data.dbUser !== "string") return { ok: false, error: "dbUser 必须是字符串" };
      if (/[\x00-\x1f\x7f]/.test(data.dbUser)) return { ok: false, error: "dbUser 不能包含控制字符" };
      if (data.dbUser.trim()) {
        const checked = validateAddConnectionString(data.dbUser, "dbUser", 128);
        if (!checked.ok) return checked;
        dbUser = checked.value;
      }
    }
    const payload = {
      ...base,
      dbHost: dbHost.value,
      dbPort: dbPort.value,
      dbName,
      dbUser,
      sshTunnel,
    };
    if (secrets.password.present) payload.dbPassword = secrets.password.value;
    return { ok: true, payload };
  }

  const s3Endpoint = validateS3Endpoint(data.s3Endpoint);
  if (!s3Endpoint.ok) return s3Endpoint;
  let s3Region = DEFAULT_S3_REGION;
  if (data.s3Region !== undefined && data.s3Region !== null) {
    if (typeof data.s3Region !== "string") return { ok: false, error: "s3Region 必须是字符串" };
    const region = data.s3Region.trim();
    if (region) {
      if (region.length > MAX_S3_REGION_CHARS) return { ok: false, error: "s3Region 不能超过 64 个字符" };
      if (/[\s\x00-\x1f\x7f]/.test(region)) {
        return { ok: false, error: "s3Region 不能包含空白或控制字符" };
      }
      s3Region = region;
    }
  }
  const s3Bucket = validateAddConnectionString(data.s3Bucket, "s3Bucket", 255);
  if (!s3Bucket.ok) return s3Bucket;
  const s3AccessKeyId = validateAddConnectionString(data.s3AccessKeyId, "s3AccessKeyId", 256);
  if (!s3AccessKeyId.ok) return s3AccessKeyId;
  let s3VirtualHostedStyle = false;
  if (data.s3VirtualHostedStyle !== undefined && data.s3VirtualHostedStyle !== null) {
    if (typeof data.s3VirtualHostedStyle !== "boolean") {
      return { ok: false, error: "s3VirtualHostedStyle 必须是布尔值" };
    }
    s3VirtualHostedStyle = data.s3VirtualHostedStyle;
  }
  const payload = {
    ...base,
    s3Endpoint: s3Endpoint.value,
    s3Region,
    s3Bucket: s3Bucket.value,
    s3AccessKeyId: s3AccessKeyId.value,
    s3VirtualHostedStyle,
  };
  if (secrets.secretAccessKey.present) payload.s3SecretAccessKey = secrets.secretAccessKey.value;
  if (secrets.sessionToken.present) payload.s3SessionToken = secrets.sessionToken.value;
  return { ok: true, payload };
}

function validateAddConnectionName(value) {
  if (typeof value !== "string") return { ok: false, error: "name 必须是字符串" };
  if (/[\x00-\x1f\x7f]/.test(value)) return { ok: false, error: "name 不能包含控制字符" };
  const name = value.trim();
  if (!name) return { ok: false, error: "name 必填" };
  if (name.length > 100) return { ok: false, error: "name 不能超过 100 个字符" };
  return { ok: true, value: name };
}

function validateAddConnectionTags(value) {
  if (!Array.isArray(value)) return { ok: false, error: "tags 必须是字符串数组" };
  if (value.length > 12) return { ok: false, error: "tags 不能超过 12 个" };
  const seen = new Set();
  const tags = [];
  for (const raw of value) {
    if (typeof raw !== "string") return { ok: false, error: "tags 每一项都必须是字符串" };
    const tag = raw.trim();
    if (!tag) return { ok: false, error: "tags 不能包含空标签" };
    if (tag.length > 32) return { ok: false, error: "单个标签不能超过 32 个字符" };
    if (/[\x00-\x1f\x7f]/.test(tag)) return { ok: false, error: "标签不能包含控制字符" };
    const key = tag.toLowerCase();
    if (seen.has(key)) return { ok: false, error: "标签不能重复" };
    seen.add(key);
    tags.push(tag);
  }
  return { ok: true, value: tags };
}

function validateOptionalConnectionToken(value, field, maxLen, allowEmpty) {
  if (typeof value !== "string") return { ok: false, error: `${field} 必须是字符串` };
  if (/[\x00-\x1f\x7f]/.test(value)) return { ok: false, error: `${field} 不能包含控制字符` };
  const text = value.trim();
  if (!text) {
    if (allowEmpty) return { ok: true, value: "" };
    return { ok: false, error: `${field} 必填` };
  }
  if (text.length > maxLen) return { ok: false, error: `${field} 不能超过 ${maxLen} 个字符` };
  if (/\s/.test(text)) return { ok: false, error: `${field} 不能包含空白` };
  if (text.startsWith("-")) return { ok: false, error: `${field} 不能以 - 开头` };
  return { ok: true, value: text };
}

function buildUpdateConnectionPayload(input) {
  const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const has = (field) => Object.prototype.hasOwnProperty.call(data, field);
  if (typeof data.connectionId !== "string") return { ok: false, error: "connectionId 必须是字符串" };
  const connectionId = data.connectionId.trim();
  if (!connectionId) return { ok: false, error: "connectionId 不能为空" };
  if (connectionId.length > 128) return { ok: false, error: "connectionId 不能超过 128 个字符" };
  if (/[\s\x00-\x1f\x7f]/.test(connectionId)) {
    return { ok: false, error: "connectionId 不能包含空白或控制字符" };
  }
  const kind = typeof data.kind === "string" ? data.kind.trim() : "";
  if (!ADD_CONNECTION_KINDS.has(kind)) {
    return { ok: false, error: "kind 必须是 ssh、mysql、postgres、redis 或 s3" };
  }
  const payload = { connectionId, kind };
  if (has("name")) {
    const name = validateAddConnectionName(data.name);
    if (!name.ok) return name;
    payload.name = name.value;
  }
  if (has("readOnly") && data.readOnly !== undefined && data.readOnly !== null) {
    if (typeof data.readOnly !== "boolean") return { ok: false, error: "readOnly 必须是布尔值" };
    payload.readOnly = data.readOnly;
  }
  if (has("approvalScope") && data.approvalScope !== undefined && data.approvalScope !== null) {
    if (
      typeof data.approvalScope !== "string" ||
      !ADD_CONNECTION_APPROVAL_SCOPES.has(data.approvalScope)
    ) {
      return { ok: false, error: "approvalScope 必须是 inherit、writes 或 all" };
    }
    payload.approvalScope = data.approvalScope;
  }
  if (has("tags") && data.tags !== undefined && data.tags !== null) {
    const tags = validateAddConnectionTags(data.tags);
    if (!tags.ok) return tags;
    payload.tags = tags.value;
  }

  const secretFields = ["password", "privateKey", "passphrase", "secretAccessKey", "sessionToken"];
  const secrets = {};
  for (const field of secretFields) {
    const parsed = readAddConnectionSecret(data, field);
    if (!parsed.ok) return parsed;
    secrets[field] = parsed;
    if (!parsed.present) continue;
    if (field === "privateKey" || field === "passphrase") {
      if (kind !== "ssh") return { ok: false, error: `${field} 仅适用于 SSH 连接` };
    } else if (field === "secretAccessKey" || field === "sessionToken") {
      if (kind !== "s3") return { ok: false, error: `${field} 仅适用于 S3 连接` };
    } else if (field === "password" && kind === "s3") {
      return { ok: false, error: "password 不适用于 S3 连接" };
    }
    payload[field] = parsed.value;
  }

  if (kind === "ssh") {
    if (has("host")) {
      const checked = validateAddConnectionString(data.host, "host", 255);
      if (!checked.ok) return checked;
      payload.host = checked.value;
    }
    if (has("port") && data.port !== undefined && data.port !== null) {
      const checked = validateAddConnectionPort(data.port, undefined, "port");
      if (!checked.ok) return checked;
      payload.port = checked.value;
    }
    if (has("username")) {
      const checked = validateAddConnectionString(data.username, "username", 128);
      if (!checked.ok) return checked;
      payload.username = checked.value;
    }
    if (has("auth") && data.auth !== undefined && data.auth !== null) {
      if (data.auth !== "key" && data.auth !== "password") {
        return { ok: false, error: "auth 必须是 key 或 password" };
      }
      payload.auth = data.auth;
    }
  } else if (kind === "mysql" || kind === "postgres" || kind === "redis") {
    if (has("dbHost")) {
      const checked = validateAddConnectionString(data.dbHost, "dbHost", 255);
      if (!checked.ok) return checked;
      payload.dbHost = checked.value;
    }
    if (has("dbPort") && data.dbPort !== undefined && data.dbPort !== null) {
      const checked = validateAddConnectionPort(data.dbPort, undefined, "dbPort");
      if (!checked.ok) return checked;
      payload.dbPort = checked.value;
    }
    if (has("sshTunnel") && data.sshTunnel !== undefined && data.sshTunnel !== null) {
      const checked = validateOptionalConnectionToken(data.sshTunnel, "sshTunnel", 128, true);
      if (!checked.ok) return checked;
      payload.sshTunnel = checked.value;
    }
    if (kind === "redis") {
      if (has("dbName") && data.dbName !== undefined && data.dbName !== null) {
        if (typeof data.dbName !== "string") return { ok: false, error: "dbName 必须是字符串" };
        const raw = data.dbName.trim();
        if (raw && (!/^\d+$/.test(raw) || Number(raw) > 65535)) {
          return { ok: false, error: "dbName 必须是 0..65535 的十进制整数字符串" };
        }
        payload.dbName = raw;
      }
      if (has("dbUser") && data.dbUser !== undefined && data.dbUser !== null) {
        const checked = validateOptionalConnectionToken(data.dbUser, "dbUser", 128, true);
        if (!checked.ok) return checked;
        payload.dbUser = checked.value;
      }
    } else {
      if (has("dbName")) {
        const checked = validateAddConnectionString(data.dbName, "dbName", 128);
        if (!checked.ok) return checked;
        payload.dbName = checked.value;
      }
      if (has("dbUser")) {
        const checked = validateAddConnectionString(data.dbUser, "dbUser", 128);
        if (!checked.ok) return checked;
        payload.dbUser = checked.value;
      }
    }
  } else {
    if (has("s3Endpoint") && data.s3Endpoint !== undefined && data.s3Endpoint !== null) {
      const checked = validateS3Endpoint(data.s3Endpoint);
      if (!checked.ok) return checked;
      payload.s3Endpoint = checked.value;
    }
    if (has("s3Region") && data.s3Region !== undefined && data.s3Region !== null) {
      if (typeof data.s3Region !== "string") return { ok: false, error: "s3Region 必须是字符串" };
      const region = data.s3Region.trim();
      if (region) {
        if (region.length > MAX_S3_REGION_CHARS) {
          return { ok: false, error: "s3Region 不能超过 64 个字符" };
        }
        if (/[\s\x00-\x1f\x7f]/.test(region)) {
          return { ok: false, error: "s3Region 不能包含空白或控制字符" };
        }
      }
      payload.s3Region = region;
    }
    if (has("s3Bucket")) {
      const checked = validateAddConnectionString(data.s3Bucket, "s3Bucket", 255);
      if (!checked.ok) return checked;
      payload.s3Bucket = checked.value;
    }
    if (has("s3AccessKeyId")) {
      const checked = validateAddConnectionString(data.s3AccessKeyId, "s3AccessKeyId", 256);
      if (!checked.ok) return checked;
      payload.s3AccessKeyId = checked.value;
    }
    if (
      has("s3VirtualHostedStyle") &&
      data.s3VirtualHostedStyle !== undefined &&
      data.s3VirtualHostedStyle !== null
    ) {
      if (typeof data.s3VirtualHostedStyle !== "boolean") {
        return { ok: false, error: "s3VirtualHostedStyle 必须是布尔值" };
      }
      payload.s3VirtualHostedStyle = data.s3VirtualHostedStyle;
    }
  }
  return { ok: true, payload };
}

function formatSaveConnectionOutcome(outcome, options = {}) {
  const o = outcome || {};
  if (o.error) return `error: ${String(o.error).slice(0, MAX_OUTPUT_CHARS)}`;
  if (o.cancelled) return "status: cancelled";
  if (o.timedOut) return "status: timed out";
  const r = o.result && typeof o.result === "object" && !Array.isArray(o.result) ? o.result : {};
  if (r.error) return `error: ${String(r.error).slice(0, MAX_OUTPUT_CHARS)}`;
  if (r.cancelled) return "status: cancelled";
  if (r.timedOut) return "status: timed out";
  if (
    r.ok !== true ||
    !r.connection ||
    typeof r.connection !== "object" ||
    Array.isArray(r.connection)
  ) {
    return "error: GUI 返回了无效结果";
  }
  const c = r.connection;
  const name = String(c.name ?? "");
  const kind = String(c.kind ?? "");
  const id = String(c.id ?? "");
  const target = String(r.target ?? "");
  const tags = Array.isArray(c.tags) ? c.tags.map((t) => String(t)).filter(Boolean) : [];
  const tagNote = tags.length ? ` | tags=${tags.join(",")}` : "";
  const prefix = options && options.update ? "已更新连接" : "已添加连接";
  return (
    `${prefix}「${name}」（${kind}）：id=${id}${target ? ` | target=${target}` : ""}${tagNote}` +
    "；连接测试已通过，凭据已保存到系统钥匙串，可继续用该 connectionId 操作。"
  );
}

function normalizeSessionRules(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const action = typeof raw.action === "string" ? raw.action : "";
    const resource = typeof raw.resource === "string" ? raw.resource : "";
    const effect =
      raw.effect === "allow" || raw.effect === "ask" || raw.effect === "deny" ? raw.effect : "";
    if (!action.trim() || !resource.trim() || !effect) continue;
    out.push({ action, resource, effect });
  }
  return out;
}

function buildPermissionContext(context) {
  const source = context && typeof context === "object" ? context : {};
  const sessionID = typeof source.sessionID === "string" ? source.sessionID.trim() : "";
  if (!sessionID) return null;
  const out = { sessionID };
  const agent = typeof source.agent === "string" ? source.agent.trim() : "";
  if (agent) out.agent = agent;
  const messageID = typeof source.messageID === "string" ? source.messageID : "";
  const toolCallId = typeof source.id === "string" ? source.id : "";
  if (messageID && toolCallId) {
    out.source = { type: "tool", messageID, id: toolCallId };
  }
  return out;
}

function waitForJob(store, job, { signal, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    function finish(outcome) {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve(outcome);
    }
    function onAbort() {
      store.cancel(job.id, "已取消");
      finish({ cancelled: true });
    }
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    timer = setTimeout(() => {
      store.cancel(job.id, "操作超时");
      finish({ timedOut: true });
    }, Math.max(0, Number(timeoutMs) || 0));
    job.promise.then(
      (result) => finish({ result }),
      (error) => finish({ error: error && error.message ? error.message : String(error) })
    );
  });
}

export async function createRemoteOps(ctx, options = {}) {
  const defineRpc = typeof options.defineRpc === "function" ? options.defineRpc : (definition) => definition;
  const defaultSshTimeoutSec =
    options.defaultSshTimeoutSec !== undefined ? options.defaultSshTimeoutSec : DEFAULT_SSH_TIMEOUT_SEC;
  const defaultDbTimeoutSec =
    options.defaultDbTimeoutSec !== undefined ? options.defaultDbTimeoutSec : DEFAULT_DB_TIMEOUT_SEC;
  const addConnectionTimeoutMs =
    options.addConnectionTimeoutMs !== undefined
      ? options.addConnectionTimeoutMs
      : ADD_CONNECTION_TIMEOUT_MS;
  const toolTimeoutMarginMs =
    options.toolTimeoutMarginMs !== undefined ? options.toolTimeoutMarginMs : TOOL_TIMEOUT_MARGIN_MS;
  const unclaimedTimeoutMs =
    options.unclaimedTimeoutMs !== undefined ? options.unclaimedTimeoutMs : UNCONNECTED_GRACE_MS + 100;
  const rawPermissionReplyWaitMs = options.permissionReplyWaitMs;
  const permissionReplyWaitMs =
    typeof rawPermissionReplyWaitMs === "number" &&
    Number.isFinite(rawPermissionReplyWaitMs) &&
    rawPermissionReplyWaitMs >= 0
      ? rawPermissionReplyWaitMs
      : DEFAULT_PERMISSION_REPLY_WAIT_MS;

  const store = createJobStore();
  const dbDriver = options.dbDriver || createDbDriver();
  const redisDriver = options.redisDriver || createRedisDriver();
  const s3Driver = options.s3Driver || createS3Driver();
  const sshDriver = options.sshDriver || createSshDriver();
  const jobProgress = new Map();
  const operationRegistry = new Map();
  const OPERATION_RESULT_TTL_MS = 60 * 1000;
  let rpcRegistration = null;
  let toolRegistration = null;
  let skillRegistration = null;
  let permissionHookRegistration = null;
  let permissionHookReady = false;
  let permissionEventAbort = null;
  let permissionEventReady = false;
  const pendingHostPermissions = new Map();
  let cleanedUp = false;

  async function readSessionRules(sessionID) {
    const sessionApi = ctx && ctx.session;
    if (!sessionApi || typeof sessionApi.get !== "function") return null;
    try {
      const session = await sessionApi.get({ sessionID });
      return normalizeSessionRules(session && session.permissions);
    } catch {
      return null;
    }
  }

  function sessionRulesAllow(rules, resources) {
    if (!Array.isArray(rules) || !Array.isArray(resources) || !resources.length) return false;
    let allowed = false;
    for (const rule of rules) {
      if (!rule || rule.action !== SESSION_PERMISSION_ACTION) continue;
      if (!resources.includes(rule.resource)) continue;
      allowed = rule.effect === "allow";
    }
    return allowed;
  }

  async function sessionRuleAllows(sessionID, resources) {
    const sid = typeof sessionID === "string" ? sessionID.trim() : "";
    const list = Array.isArray(resources)
      ? resources
          .filter((item) => typeof item === "string" && item.trim())
          .map((item) => item.trim())
      : [];
    if (!sid || !list.length) return false;
    const rules = await readSessionRules(sid);
    if (!rules) return false;
    return sessionRulesAllow(rules, list);
  }

  async function rememberSessionRule(sessionID, resource) {
    const sid = typeof sessionID === "string" ? sessionID.trim() : "";
    const res = typeof resource === "string" ? resource.trim() : "";
    if (
      !sid ||
      !res ||
      res.length > MAX_SESSION_PERMISSION_RESOURCE_CHARS ||
      /[\x00-\x1f\x7f]/.test(res)
    ) {
      return false;
    }
    const sessionApi = ctx && ctx.session;
    if (!sessionApi || typeof sessionApi.update !== "function") return false;
    const rules = await readSessionRules(sid);
    if (!rules) return false;
    const next = rules.filter(
      (rule) => !(rule.action === SESSION_PERMISSION_ACTION && rule.resource === res)
    );
    next.push({ action: SESSION_PERMISSION_ACTION, resource: res, effect: "allow" });
    try {
      await sessionApi.update({ sessionID: sid, permissions: next });
      return true;
    } catch {
      return false;
    }
  }

  function wakePendingHostPermissions() {
    for (const entry of pendingHostPermissions.values()) {
      if (entry && typeof entry.wake === "function") {
        try {
          entry.wake();
        } catch {
          // Waiter wake-ups are best-effort.
        }
      }
    }
  }

  function waitForPermissionReply(entry, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (entry.wake === done) entry.wake = null;
        resolve();
      };
      entry.wake = done;
      const delay = Math.max(0, Number(timeoutMs) || 0);
      timer = setTimeout(done, delay);
    });
  }

  function startPermissionEvents() {
    if (!ctx || !ctx.event || typeof ctx.event.subscribe !== "function") {
      permissionEventReady = false;
      return;
    }
    const controller = new AbortController();
    permissionEventAbort = controller;
    permissionEventReady = true;
    let stream;
    try {
      stream = ctx.event.subscribe({
        types: ["permission.asked", "permission.replied"],
        signal: controller.signal,
      });
    } catch {
      permissionEventAbort = null;
      permissionEventReady = false;
      wakePendingHostPermissions();
      return;
    }
    const consume = async () => {
      try {
        if (!stream || typeof stream[Symbol.asyncIterator] !== "function") {
          throw new Error("permission event stream unavailable");
        }
        for await (const event of stream) {
          if (controller.signal.aborted) break;
          if (!event || typeof event !== "object") continue;
          const data = event.data && typeof event.data === "object" ? event.data : null;
          if (!data) continue;
          if (event.type === "permission.asked") {
            if (data.action !== "remote_ops") continue;
            const metadata =
              data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
                ? data.metadata
                : null;
            const token =
              metadata && typeof metadata.remoteOpsRequestId === "string"
                ? metadata.remoteOpsRequestId
                : "";
            if (!token) continue;
            const entry = pendingHostPermissions.get(token);
            if (!entry) continue;
            if (typeof data.id === "string" && data.id.trim()) {
              entry.hostRequestID = data.id;
            }
          } else if (event.type === "permission.replied") {
            if (typeof data.requestID !== "string" || !data.requestID) continue;
            for (const entry of pendingHostPermissions.values()) {
              if (entry.hostRequestID && entry.hostRequestID === data.requestID) {
                entry.reply = typeof data.reply === "string" ? data.reply : "";
                if (typeof entry.wake === "function") {
                  try {
                    entry.wake();
                  } catch {
                    // Waiter wake-ups are best-effort.
                  }
                }
                break;
              }
            }
          }
        }
      } catch {
        // Event correlation is best-effort; degrade to "once".
      } finally {
        if (permissionEventAbort === controller) {
          permissionEventAbort = null;
          permissionEventReady = false;
        }
        wakePendingHostPermissions();
      }
    };
    consume().catch(() => {});
  }

  function emitChanged(reason) {
    try {
      if (!rpcRegistration || !rpcRegistration.events) return;
      const result = rpcRegistration.events.emit("changed", { reason });
      if (result && typeof result.catch === "function") result.catch(() => {});
    } catch {
      // Wake-ups are best-effort; polling still picks jobs up.
    }
  }

  async function executeJob(spec) {
    const signal = spec.context && spec.context.signal;
    const progress = spec.context && spec.context.progress;
    if (signal && signal.aborted) {
      return { content: spec.format({ cancelled: true }) };
    }
    const meta = { ...(spec.meta && typeof spec.meta === "object" ? spec.meta : {}) };
    const permission = buildPermissionContext(spec.context);
    if (permission) meta.permission = permission;
    let job;
    try {
      job = store.add({
        action: spec.action,
        connectionId: spec.connectionId,
        payload: spec.payload,
        needsConfirm: spec.needsConfirm,
        meta,
      });
    } catch (error) {
      return { content: `error: ${error && error.message ? error.message : String(error)}` };
    }
    jobProgress.set(job.id, progress);
    emitChanged("queued");
    safeProgress(progress, { status: "queued", action: spec.action });
    // Even without a window polling, an unclaimed job must fail fast instead of
    // hanging until the tool timeout (useful when the GUI half is not running).
    const unclaimedTimer = setTimeout(() => {
      if (store.has(job.id) && job.claimedBy === null) {
        store.cancel(job.id, "面板未响应：请在右侧面板中确认插件已加载且连接已保存（AI 操作会自动连接）。");
      }
    }, Math.max(0, Number(unclaimedTimeoutMs) || 0));
    let outcome;
    try {
      outcome = await waitForJob(store, job, { signal, timeoutMs: spec.timeoutMs });
    } finally {
      clearTimeout(unclaimedTimer);
      jobProgress.delete(job.id);
    }
    return { content: spec.format(outcome) };
  }

  function executeS3Job(action, common, payload, meta, context) {
    return executeJob({
      action,
      connectionId: common.connectionId,
      payload: { ...payload, timeoutSec: common.timeoutSec },
      needsConfirm: meta.readOnly !== true,
      meta,
      context,
      timeoutMs: common.timeoutSec * 1000 + toolTimeoutMarginMs,
      format: (outcome) => formatS3Outcome(outcome),
    });
  }

  function dropTrackedOperation(id) {
    const record = operationRegistry.get(id);
    if (!record) return;
    if (record.timer) clearTimeout(record.timer);
    operationRegistry.delete(id);
  }

  function finishTrackedOperation(record, result) {
    if (operationRegistry.get(record.id) !== record || record.done) return;
    record.done = true;
    try {
      record.result = JSON.stringify(
        result && typeof result === "object" && !Array.isArray(result)
          ? result
          : { error: "操作返回结果无效" }
      );
    } catch {
      record.result = JSON.stringify({ error: "操作结果无法序列化" });
    }
    record.resolveDone();
    record.timer = setTimeout(() => {
      if (operationRegistry.get(record.id) === record) operationRegistry.delete(record.id);
    }, OPERATION_RESULT_TTL_MS);
    if (record.timer && typeof record.timer.unref === "function") record.timer.unref();
  }

  function startTrackedOperation(requestId, run) {
    const id = String(requestId || "");
    if (!id || id.length > MAX_DB_REQUEST_ID_CHARS) {
      return { ok: false, error: "requestId 无效" };
    }
    if (operationRegistry.has(id)) {
      return { ok: false, error: "requestId 重复" };
    }
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    const record = {
      id,
      done: false,
      result: JSON.stringify({ error: "操作未完成" }),
      donePromise,
      resolveDone,
      timer: null,
    };
    operationRegistry.set(id, record);
    if (operationRegistry.size > 256) {
      for (const [key, entry] of operationRegistry) {
        if (operationRegistry.size <= 256) break;
        if (entry.done) dropTrackedOperation(key);
      }
    }
    Promise.resolve()
      .then(run)
      .then(
        (result) => finishTrackedOperation(record, result),
        () => finishTrackedOperation(record, { error: "操作执行失败" })
      );
    return { ok: true, error: "" };
  }

  async function waitTrackedOperation(record, waitMs) {
    if (record.done) return;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, waitMs);
      record.donePromise.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  const rpcHandlers = {
    async operationStart(input) {
      const data = input && typeof input === "object" ? input : {};
      const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
      const method = typeof data.method === "string" ? data.method : "";
      const payload =
        data.payload && typeof data.payload === "object" && !Array.isArray(data.payload)
          ? data.payload
          : {};
      const allowed =
        method === "sshExec" ||
        method === "sshTransfer" ||
        method === "dbRun" ||
        method === "dbExportRun" ||
        method === "dbImportRun" ||
        method === "dbImportScan" ||
        method === "redisRun" ||
        method === "s3Run" ||
        method === "permissionAssert";
      if (!allowed) return { ok: false, error: "不支持的异步操作" };
      return startTrackedOperation(requestId, () => rpcHandlers[method]({ ...payload, requestId }));
    },
    async operationPoll(input) {
      const data = input && typeof input === "object" ? input : {};
      const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
      if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) {
        return { done: true, result: JSON.stringify({ error: "requestId 无效" }) };
      }
      const record = operationRegistry.get(requestId);
      if (!record) {
        return { done: true, result: JSON.stringify({ error: "操作不存在或已过期" }) };
      }
      const waitSec = Number.isInteger(data.waitSec)
        ? Math.min(15, Math.max(1, data.waitSec))
        : 10;
      await waitTrackedOperation(record, waitSec * 1000);
      if (!record.done) return { done: false, result: "" };
      return { done: true, result: record.result };
    },
    async poll(input) {
      const data = input || {};
      const result = store.poll(data.clientId, data.running, data.connected);
      for (const request of result.requests) {
        const progress = jobProgress.get(request.id);
        if (progress) {
          safeProgress(progress, {
            status: request.needsConfirm ? "waiting_confirmation" : "running",
            action: request.action,
          });
        }
      }
      return result;
    },
    async finish(input) {
      const data = input || {};
      const id = String(data.id ?? "");
      const result =
        data.result && typeof data.result === "object" && !Array.isArray(data.result) ? data.result : {};
      const ok = store.complete(id, result);
      if (ok) jobProgress.delete(id);
      return { ok };
    },
    async approveOperation(input) {
      const validation = validateApprovalInput(input);
      if (!validation.ok) return { ok: false, error: validation.error };
      const generate = ctx && ctx.experimental && ctx.experimental.generate;
      if (!generate || typeof generate.text !== "function") {
        return { ok: false, error: "审批模型调用不可用" };
      }
      try {
        const value = validation.value;
        const prompt = buildApprovalPrompt(value);
        const result = await generate.text({
          model: { providerID: value.model.providerId, id: value.model.modelId },
          prompt,
        });
        const text =
          result && typeof result.text === "string"
            ? result.text
            : result && result.data && typeof result.data.text === "string"
              ? result.data.text
              : "";
        const parsed = parseApprovalDecision(text);
        if (!parsed) return { ok: false, error: "审批模型返回结果无效" };
        return { ok: true, decision: parsed.decision, reason: parsed.reason };
      } catch (error) {
        const message = String(error && error.message ? error.message : error).slice(0, 300);
        return { ok: false, error: `审批模型调用失败：${message}` };
      }
    },
    async permissionAssert(input) {
      const data = input && typeof input === "object" ? input : {};
      const permission = ctx && ctx.permission;
      if (!permission || typeof permission.assert !== "function" || !permissionHookReady) {
        return { ok: false, denied: false, error: "宿主权限弹窗不可用" };
      }
      const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
      const sessionID = typeof data.sessionID === "string" ? data.sessionID.trim() : "";
      const action = typeof data.action === "string" ? data.action.trim() : "";
      const resources = Array.isArray(data.resources)
        ? data.resources
            .filter((item) => typeof item === "string" && item.trim())
            .map((item) => item.trim())
        : [];
      if (!sessionID || !action || !resources.length) {
        return { ok: false, denied: false, error: "权限请求参数无效" };
      }
      const assertInput = { sessionID, action, resources };
      const agent = typeof data.agent === "string" ? data.agent.trim() : "";
      if (agent) assertInput.agent = agent;
      if (Array.isArray(data.save)) {
        const save = data.save
          .filter((item) => typeof item === "string" && item.trim())
          .map((item) => item.trim());
        if (save.length) assertInput.save = save;
      }
      const rawMetadata =
        data.metadata && typeof data.metadata === "object" && !Array.isArray(data.metadata)
          ? data.metadata
          : {};
      const memoryMode = rawMetadata.approvalMemoryMode === "session" ? "session" : "host";
      const forceManual = rawMetadata.forceManual === true;
      const metadata = { ...rawMetadata };
      if (requestId) metadata.remoteOpsRequestId = requestId;
      assertInput.metadata = metadata;
      const source = data.source;
      if (
        source &&
        typeof source === "object" &&
        source.type === "tool" &&
        typeof source.messageID === "string" &&
        source.messageID &&
        typeof source.id === "string" &&
        source.id
      ) {
        assertInput.source = { type: "tool", messageID: source.messageID, id: source.id };
      }
      let entry = null;
      if (requestId && permissionEventReady) {
        entry = { hostRequestID: "", reply: "", wake: null };
        pendingHostPermissions.set(requestId, entry);
      }
      try {
        await permission.assert(assertInput);
        let decision = "once";
        if (entry) {
          if (entry.reply === "always") {
            decision = "always";
          } else if (!entry.reply && permissionEventReady) {
            await waitForPermissionReply(entry, permissionReplyWaitMs);
            if (entry.reply === "always") decision = "always";
          }
        }
        if (forceManual) {
          decision = "once";
        } else if (memoryMode === "session" && decision === "always") {
          const remembered =
            resources.length === 1
              ? await rememberSessionRule(sessionID, resources[0])
              : false;
          if (!remembered) decision = "once";
        }
        return { ok: true, denied: false, error: "", decision };
      } catch (error) {
        const message =
          error && typeof error.message === "string" && error.message
            ? error.message
            : String(error ?? "");
        return { ok: false, denied: true, error: message || "用户拒绝执行" };
      } finally {
        if (entry && pendingHostPermissions.get(requestId) === entry) {
          pendingHostPermissions.delete(requestId);
        }
      }
    },
    async permissionSessionCheck(input) {
      const data = input && typeof input === "object" ? input : {};
      const sessionID = typeof data.sessionID === "string" ? data.sessionID.trim() : "";
      const resources = Array.isArray(data.resources)
        ? data.resources
            .filter((item) => typeof item === "string" && item.trim())
            .map((item) => item.trim())
        : [];
      if (!sessionID || !resources.length) {
        return { ok: false, allowed: false, error: "参数无效" };
      }
      const rules = await readSessionRules(sessionID);
      if (!rules) {
        return { ok: false, allowed: false, error: "会话权限不可用" };
      }
      return { ok: true, allowed: sessionRulesAllow(rules, resources), error: "" };
    },
    async permissionSessionRemember(input) {
      const data = input && typeof input === "object" ? input : {};
      const sessionID = typeof data.sessionID === "string" ? data.sessionID.trim() : "";
      const resource = typeof data.resource === "string" ? data.resource.trim() : "";
      if (
        !sessionID ||
        !resource ||
        resource.length > MAX_SESSION_PERMISSION_RESOURCE_CHARS ||
        /[\x00-\x1f\x7f]/.test(resource)
      ) {
        return { ok: false, error: "参数无效" };
      }
      const remembered = await rememberSessionRule(sessionID, resource);
      if (!remembered) return { ok: false, error: "会话权限不可用" };
      return { ok: true, error: "" };
    },
    async driverStatus() {
      return { ...dbDriver.status(), ssh: true };
    },
    async dbRun(input) {
      const validation = validateDbRunInput(input);
      if (!validation.ok) return invalidDbResult(validation.error);
      try {
        const result = await dbDriver.runQuery(validation.value);
        const r = result && typeof result === "object" && !Array.isArray(result) ? result : {};
        const output = {
          columns: Array.isArray(r.columns) ? r.columns.map(String) : [],
          rows: Array.isArray(r.rows) ? r.rows : [],
          affectedRows: Number.isInteger(r.affectedRows) && r.affectedRows > 0 ? r.affectedRows : 0,
          error: typeof r.error === "string" ? r.error : "",
          cancelled: r.cancelled === true,
          timedOut: r.timedOut === true,
        };
        if (r.truncated === true) output.truncated = true;
        return output;
      } catch (e) {
        const message = "数据库查询失败：" + (e && e.message ? e.message : String(e));
        return {
          columns: [],
          rows: [],
          affectedRows: 0,
          error: redactError(message, validation.value.password),
          cancelled: false,
          timedOut: false,
        };
      }
    },
    async dbCancel(input) {
      const data = input && typeof input === "object" ? input : {};
      const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
      if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) return { ok: false };
      try {
        return { ok: dbDriver.cancelQuery(requestId) === true };
      } catch {
        return { ok: false };
      }
    },
    async dbImportScan(input) {
      const validation = validateSqlImportScanInput(input);
      if (!validation.ok) {
        return emptySqlScanResult({ code: "BAD_INPUT", error: "参数无效：" + validation.error });
      }
      try {
        const result = await scanSqlFile(validation.value.path, validation.value.kind);
        const r = result && typeof result === "object" && !Array.isArray(result) ? result : {};
        if (r.ok === true) {
          return {
            ok: true,
            bytes: toNonNegativeInt(r.bytes),
            statements: toNonNegativeInt(r.statements),
            counts:
              r.counts && typeof r.counts === "object" && !Array.isArray(r.counts)
                ? { ...r.counts }
                : {},
            destructive: r.destructive === true,
            code: "",
            error: "",
          };
        }
        return emptySqlScanResult({
          code: typeof r.code === "string" && r.code ? r.code : "INTERNAL",
          error: typeof r.error === "string" && r.error ? r.error : "扫描 SQL 文件失败",
        });
      } catch {
        return emptySqlScanResult({ code: "INTERNAL", error: "扫描 SQL 文件失败" });
      }
    },
    async dbExportRun(input) {
      const validation = validateSqlExportRunInput(input);
      if (!validation.ok) return emptySqlExportResult({ error: "参数无效：" + validation.error });
      try {
        const result = await dbDriver.runExport(validation.value);
        const r = result && typeof result === "object" && !Array.isArray(result) ? result : {};
        const rawError = typeof r.error === "string" ? r.error : "";
        return {
          ok: r.ok === true,
          localPath: typeof r.localPath === "string" ? r.localPath : "",
          bytes: toNonNegativeInt(r.bytes),
          tables: toNonNegativeInt(r.tables),
          rows: toNonNegativeInt(r.rows),
          statements: toNonNegativeInt(r.statements),
          error: rawError ? redactError(rawError, validation.value.password) : "",
          cancelled: r.cancelled === true,
          timedOut: r.timedOut === true,
        };
      } catch (e) {
        const message = "SQL 导出失败：" + (e && e.message ? e.message : String(e));
        return emptySqlExportResult({
          error: redactError(message, validation.value.password).slice(0, 1000),
        });
      }
    },
    async dbImportRun(input) {
      const validation = validateSqlImportRunInput(input);
      if (!validation.ok) return emptySqlImportResult({ error: "参数无效：" + validation.error });
      try {
        const result = await dbDriver.runImport(validation.value);
        const r = result && typeof result === "object" && !Array.isArray(result) ? result : {};
        const rawError = typeof r.error === "string" ? r.error : "";
        return {
          ok: r.ok === true,
          localPath: typeof r.localPath === "string" ? r.localPath : "",
          bytes: toNonNegativeInt(r.bytes),
          statements: toNonNegativeInt(r.statements),
          executed: toNonNegativeInt(r.executed),
          failedStatement: toNonNegativeInt(r.failedStatement),
          failedLine: toNonNegativeInt(r.failedLine),
          affectedRows: toNonNegativeInt(r.affectedRows),
          error: rawError ? redactError(rawError, validation.value.password) : "",
          cancelled: r.cancelled === true,
          timedOut: r.timedOut === true,
        };
      } catch (e) {
        const message = "SQL 导入失败：" + (e && e.message ? e.message : String(e));
        return emptySqlImportResult({
          error: redactError(message, validation.value.password).slice(0, 1000),
        });
      }
    },
    async redisRun(input) {
      const validation = validateRedisRunInput(input);
      if (!validation.ok) return invalidRedisResult(validation.error);
      try {
        const result = await redisDriver.runCommand(validation.value);
        const r = result && typeof result === "object" && !Array.isArray(result) ? result : {};
        const rawError = typeof r.error === "string" ? r.error : "";
        const output = {
          resultText: typeof r.resultText === "string" ? r.resultText : "",
          error: rawError ? redactRedisError(rawError, validation.value.password) : "",
          cancelled: r.cancelled === true,
          timedOut: r.timedOut === true,
        };
        if (r.truncated === true) output.truncated = true;
        return output;
      } catch (e) {
        const message = "Redis 命令执行失败：" + (e && e.message ? e.message : String(e));
        return {
          resultText: "",
          error: redactRedisError(message, validation.value.password),
          cancelled: false,
          timedOut: false,
        };
      }
    },
    async redisCancel(input) {
      const data = input && typeof input === "object" ? input : {};
      const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
      if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) return { ok: false };
      try {
        return { ok: redisDriver.cancelCommand(requestId) === true };
      } catch {
        return { ok: false };
      }
    },
    async s3Run(input) {
      const validation = validateS3RunInput(input);
      if (!validation.ok) return invalidS3Result(validation.error);
      const value = validation.value;
      const secrets = {
        secretAccessKey: value.secretAccessKey,
        sessionToken: value.sessionToken,
      };
      try {
        const result = await s3Driver.runAction(value);
        const r = result && typeof result === "object" && !Array.isArray(result) ? result : {};
        const rawError = typeof r.error === "string" ? r.error : "";
        if (rawError) {
          return {
            resultText: "",
            error: redactS3Error(rawError, secrets),
            cancelled: r.cancelled === true,
            timedOut: r.timedOut === true,
          };
        }
        const cancelled = r.cancelled === true;
        const timedOut = r.timedOut === true;
        if (cancelled || timedOut) {
          return { resultText: "", error: "", cancelled, timedOut };
        }
        const formatted = formatS3Result({
          action: value.action,
          result: r.result,
          truncated: r.truncated === true,
          maxChars: MAX_OUTPUT_CHARS,
        });
        const output = {
          resultText: formatted.text,
          error: "",
          cancelled: false,
          timedOut: false,
        };
        if (r.truncated === true || formatted.truncated) output.truncated = true;
        return output;
      } catch (e) {
        const message = "S3 操作失败：" + (e && e.message ? e.message : String(e));
        return {
          resultText: "",
          error: redactS3Error(message, secrets),
          cancelled: false,
          timedOut: false,
        };
      }
    },
    async s3Cancel(input) {
      const data = input && typeof input === "object" ? input : {};
      const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
      if (!requestId || requestId.length > MAX_S3_REQUEST_ID_CHARS) return { ok: false };
      try {
        return { ok: s3Driver.cancelAction(requestId) === true };
      } catch {
        return { ok: false };
      }
    },
    async sshProbe(input) {
      const session = validateSshSessionInput(input);
      if (!session.ok) {
        return {
          ok: false,
          error: "参数无效：" + session.error,
          cancelled: false,
          timedOut: false,
          hostKeyLine: "",
        };
      }
      try {
        const r = await sshDriver.probe(session.value);
        const rawError = r && typeof r.error === "string" ? r.error : "";
        return {
          ok: r && r.ok === true,
          error: rawError ? redactSshError(rawError, session.secrets) : "",
          cancelled: r && r.cancelled === true,
          timedOut: r && r.timedOut === true,
          hostKeyLine: r && typeof r.hostKeyLine === "string" ? r.hostKeyLine : "",
        };
      } catch (e) {
        return {
          ok: false,
          error: redactSshError(
            "SSH 连接探测失败：" + (e && e.message ? e.message : String(e)),
            session.secrets
          ),
          cancelled: false,
          timedOut: false,
          hostKeyLine: "",
        };
      }
    },
    async sshExec(input) {
      const session = validateSshSessionInput(input);
      if (!session.ok) {
        return {
          stdout: "",
          stderr: "",
          error: "参数无效：" + session.error,
          cancelled: false,
          timedOut: false,
          hostKeyLine: "",
        };
      }
      const command = validateSshCommandInput(
        input && typeof input === "object" ? input : {},
        session
      );
      if (!command.ok) {
        return {
          stdout: "",
          stderr: "",
          error: "参数无效：" + command.error,
          cancelled: false,
          timedOut: false,
          hostKeyLine: "",
        };
      }
      try {
        const r = await sshDriver.exec(command.value);
        const output = {
          stdout: r && typeof r.stdout === "string" ? r.stdout : "",
          stderr: r && typeof r.stderr === "string" ? r.stderr : "",
          error: redactSshError(r && r.error ? r.error : "", session.secrets),
          cancelled: r && r.cancelled === true,
          timedOut: r && r.timedOut === true,
          hostKeyLine: r && typeof r.hostKeyLine === "string" ? r.hostKeyLine : "",
        };
        if (Number.isInteger(r && r.exitCode)) output.exitCode = r.exitCode;
        return output;
      } catch (e) {
        return {
          stdout: "",
          stderr: "",
          error: redactSshError(
            "SSH 命令执行失败：" + (e && e.message ? e.message : String(e)),
            session.secrets
          ),
          cancelled: false,
          timedOut: false,
          hostKeyLine: "",
        };
      }
    },
    async sshTransfer(input) {
      const session = validateSshSessionInput(input);
      if (!session.ok) {
        return {
          error: "参数无效：" + session.error,
          cancelled: false,
          timedOut: false,
          hostKeyLine: "",
        };
      }
      const transfer = validateSshTransferInput(
        input && typeof input === "object" ? input : {},
        session
      );
      if (!transfer.ok) {
        return {
          error: "参数无效：" + transfer.error,
          cancelled: false,
          timedOut: false,
          hostKeyLine: "",
        };
      }
      try {
        const r = await sshDriver.transfer(transfer.value);
        return {
          error: redactSshError(r && r.error ? r.error : "", session.secrets),
          cancelled: r && r.cancelled === true,
          timedOut: r && r.timedOut === true,
          hostKeyLine: r && typeof r.hostKeyLine === "string" ? r.hostKeyLine : "",
        };
      } catch (e) {
        return {
          error: redactSshError(
            "SSH 文件传输失败：" + (e && e.message ? e.message : String(e)),
            session.secrets
          ),
          cancelled: false,
          timedOut: false,
          hostKeyLine: "",
        };
      }
    },
    async sshCancel(input) {
      const data = input && typeof input === "object" ? input : {};
      const requestId = typeof data.requestId === "string" ? data.requestId.trim() : "";
      if (!requestId || requestId.length > MAX_DB_REQUEST_ID_CHARS) return { ok: false };
      try {
        return { ok: sshDriver.cancelAction(requestId) === true };
      } catch {
        return { ok: false };
      }
    },
    async sshTunnelStart(input) {
      const session = validateSshSessionInput(input);
      if (!session.ok) {
        return {
          ok: false,
          tunnelId: "",
          port: 0,
          error: "参数无效：" + session.error,
          hostKeyLine: "",
        };
      }
      const tunnel = validateSshTunnelInput(
        input && typeof input === "object" ? input : {},
        session
      );
      if (!tunnel.ok) {
        return {
          ok: false,
          tunnelId: "",
          port: 0,
          error: "参数无效：" + tunnel.error,
          hostKeyLine: "",
        };
      }
      try {
        const r = await sshDriver.tunnelStart(tunnel.value);
        return {
          ok: r && r.ok === true,
          tunnelId: r && typeof r.tunnelId === "string" ? r.tunnelId : "",
          port: r && Number.isInteger(r.port) ? r.port : 0,
          error: redactSshError(r && r.error ? r.error : "", session.secrets),
          hostKeyLine: r && typeof r.hostKeyLine === "string" ? r.hostKeyLine : "",
        };
      } catch (e) {
        return {
          ok: false,
          tunnelId: "",
          port: 0,
          error: redactSshError(
            "SSH 隧道启动失败：" + (e && e.message ? e.message : String(e)),
            session.secrets
          ),
          hostKeyLine: "",
        };
      }
    },
    async sshTunnelStop(input) {
      const data = input && typeof input === "object" ? input : {};
      const tunnelId = typeof data.tunnelId === "string" ? data.tunnelId.trim() : "";
      if (!tunnelId) return { ok: false };
      try {
        return { ok: sshDriver.tunnelStop(tunnelId) === true };
      } catch {
        return { ok: false };
      }
    },
    async sshTunnelStatus(input) {
      const data = input && typeof input === "object" ? input : {};
      const tunnelId = typeof data.tunnelId === "string" ? data.tunnelId.trim() : "";
      if (!tunnelId) return { status: "closed", error: "" };
      try {
        const r = sshDriver.tunnelStatus(tunnelId);
        return {
          status: r && typeof r.status === "string" ? r.status : "closed",
          error: r && typeof r.error === "string" ? r.error : "",
        };
      } catch {
        return { status: "closed", error: "" };
      }
    },
    async vaultSeal(input) {
      const data =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};
      if (
        typeof data.payload !== "string" ||
        typeof data.passphrase !== "string" ||
        !isValidVaultPassphrase(data.passphrase)
      ) {
        return vaultErrorResult("BAD_INPUT");
      }
      try {
        const envelope = await sealVaultPayload(data.payload, data.passphrase);
        return { ok: true, envelope };
      } catch (error) {
        return vaultErrorResult(error instanceof VaultError ? error.code : "INTERNAL");
      }
    },
    async vaultOpen(input) {
      const data =
        input && typeof input === "object" && !Array.isArray(input) ? input : {};
      const path = data.path;
      const passphrase = data.passphrase;
      if (
        typeof path !== "string" ||
        !path ||
        path.length > MAX_VAULT_PATH_CHARS ||
        /[\x00-\x1f\x7f]/.test(path) ||
        typeof passphrase !== "string" ||
        !isValidVaultPassphrase(passphrase)
      ) {
        return vaultErrorResult("BAD_INPUT");
      }
      let info;
      try {
        info = await stat(path);
      } catch {
        return vaultErrorResult("READ_FAILED");
      }
      if (!info.isFile()) return vaultErrorResult("READ_FAILED");
      if (info.size > MAX_VAULT_FILE_BYTES) return vaultErrorResult("FILE_TOO_LARGE");
      let buffer;
      try {
        buffer = await readFile(path);
      } catch {
        return vaultErrorResult("READ_FAILED");
      }
      if (buffer.length > MAX_VAULT_FILE_BYTES) return vaultErrorResult("FILE_TOO_LARGE");
      try {
        const payload = await openVaultText(buffer.toString("utf8"), passphrase);
        return { ok: true, payload };
      } catch (error) {
        return vaultErrorResult(error instanceof VaultError ? error.code : "INTERNAL");
      }
    },
  };

  rpcRegistration = await ctx.rpc.register(defineRpc(rpcDefinition), rpcHandlers);

  if (ctx.permission && typeof ctx.permission.hook === "function") {
    try {
      permissionHookRegistration = await ctx.permission.hook("evaluate", async (event) => {
        if (!event || event.action !== "remote_ops") return;
        if (event.effect === "deny") return;
        const metadata = event.metadata && typeof event.metadata === "object" ? event.metadata : {};
        const reason = typeof metadata.reason === "string" ? metadata.reason.trim() : "";
        const command =
          typeof metadata.command === "string"
            ? metadata.command.trim()
            : typeof metadata.summary === "string"
              ? metadata.summary.trim()
              : "";
        const connectionName =
          typeof metadata.connectionName === "string" ? metadata.connectionName.trim() : "";
        const tool = typeof metadata.tool === "string" ? metadata.tool.trim() : "";
        if (!event.message) {
          const parts = [];
          const target = [connectionName, tool].filter(Boolean).join(" · ");
          if (target) parts.push(target);
          if (reason) parts.push(reason.slice(0, 500));
          if (command) parts.push(command.slice(0, 4000));
          if (parts.length) event.message = parts.join("\n");
        }
        const forceManual = metadata.forceManual === true;
        const mode = metadata.approvalMemoryMode === "session" ? "session" : "host";
        if (forceManual) {
          event.effect = "ask";
          return;
        }
        if (mode === "session") {
          const resources = Array.isArray(event.resources)
            ? event.resources
                .filter((item) => typeof item === "string" && item.trim())
                .map((item) => item.trim())
            : [];
          let allowed = false;
          try {
            allowed = await sessionRuleAllows(event.sessionID, resources);
          } catch {
            allowed = false;
          }
          event.effect = allowed ? "allow" : "ask";
        }
      });
      permissionHookReady = true;
    } catch {
      permissionHookRegistration = null;
      permissionHookReady = false;
    }
  }

  startPermissionEvents();

  if (ctx.skill && typeof ctx.skill.transform === "function") {
    try {
      skillRegistration = await ctx.skill.transform((editor) => {
        editor.add({
          id: REMOTE_OPS_SKILL_ID,
          name: REMOTE_OPS_SKILL_NAME,
          description: REMOTE_OPS_SKILL_DESCRIPTION,
          path: "skill://remote-ops/SKILL.md",
          content: REMOTE_OPS_SKILL_CONTENT,
        });
      });
    } catch {
      skillRegistration = null;
    }
  }

  toolRegistration = await ctx.tool.transform((editor) => {
    editor.add({
      name: "remote_list_connections",
      description:
        "列出远程操作插件中已保存的 SSH / MySQL / PostgreSQL / Redis / S3 连接（仅安全元数据，不含密码、私钥或 S3 密钥，包含连接标签）。" +
        "当用户提到局域网/远程服务器、数据库、Redis、S3、连接名称，或要求启动/重启/排查远程服务但未给出地址时，先调用本工具按名称/标签/目标匹配已保存连接并获取 connectionId，不要先用本机 ssh、历史记录或配置文件猜测。" +
        "调用后续操作工具时连接未连接会自动连接，无需用户手动点连接。",
      input: {
        type: "object",
        properties: {},
        required: [],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        return executeJob({
          action: "list_connections",
          connectionId: "",
          payload: {},
          needsConfirm: false,
          meta: { readOnly: true },
          context,
          timeoutMs: Number(defaultDbTimeoutSec) * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatListOutcome(outcome),
        });
      },
    });

    editor.add({
      name: "remote_save_connection",
      description:
        "添加或修改一个已保存的 SSH / MySQL / PostgreSQL / Redis / S3 连接（不提供 connectionId 为新增；提供 connectionId 为修改；不提供删除连接工具；保存前会先测试连接，测试通过才会保存）。" +
        "新增前或修改前先调用 remote_list_connections 获取 connectionId 与 kind，并检查是否已有同名或可复用的连接。" +
        "修改时只传要改的字段，未传字段保持原值；kind 必填且必须与已保存连接一致（类型不可更改）。" +
        "密码、私钥、口令或 S3 密钥等敏感字段只有在用户已在本对话中直接给出时才填写（password、privateKey、passphrase、secretAccessKey、sessionToken）；" +
        "如果用户没有直接给出，请省略这些字段，不要用 question 在聊天里向用户索要密码——新增时插件会弹出安全输入框（SSH 私钥会打开预填连接表单）；修改时省略或留空的敏感字段沿用钥匙串已存凭据，只有需要新凭据时插件才弹窗/打开预填编辑表单。" +
        "连接测试失败时不会保存连接，并返回脱敏错误；成功后返回 connectionId，可直接用于后续工具。",
      input: {
        type: "object",
        properties: {
          connectionId: {
            type: "string",
            description: "可选：来自 remote_list_connections 的连接 ID；省略或留空为新增，传入为修改",
          },
          kind: {
            type: "string",
            enum: ["ssh", "mysql", "postgres", "redis", "s3"],
            description: "连接类型；修改时必须与已保存连接一致（不可更改）",
          },
          name: {
            type: "string",
            description: "连接名称（新增必填；同类型下不能重名；修改时可选）",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "可选：标签列表（最多 12 个，每个不超过 32 字符）",
          },
          readOnly: { type: "boolean", description: "可选：是否只读连接（默认 false）" },
          approvalScope: {
            type: "string",
            enum: ["inherit", "writes", "all"],
            description: "可选：审批范围（默认 inherit）",
          },
          host: { type: "string", description: "SSH 主机" },
          port: { type: "integer", minimum: 1, maximum: 65535, description: "SSH 端口（默认 22）" },
          username: { type: "string", description: "SSH 用户名" },
          auth: {
            type: "string",
            enum: ["key", "password"],
            description: "SSH 认证方式（默认 key）",
          },
          password: {
            type: "string",
            description:
              "可选：仅在用户已直接给出时填写 SSH / 数据库 / Redis 密码；否则省略，由插件弹窗让用户输入",
          },
          privateKey: {
            type: "string",
            description:
              "可选：仅在用户已直接给出时填写 SSH 私钥 PEM；否则省略，插件会打开预填的连接表单让用户粘贴",
          },
          passphrase: {
            type: "string",
            description: "可选：仅在用户已直接给出时填写私钥口令",
          },
          dbHost: { type: "string", description: "MySQL / PostgreSQL / Redis 主机" },
          dbPort: {
            type: "integer",
            minimum: 1,
            maximum: 65535,
            description: "数据库 / Redis 端口（默认 3306 / 5432 / 6379）",
          },
          dbName: {
            type: "string",
            description: "数据库名（MySQL / PostgreSQL 必填）；Redis 为数据库编号（默认 0）",
          },
          dbUser: {
            type: "string",
            description: "数据库用户名（MySQL / PostgreSQL 必填；Redis 可选）",
          },
          sshTunnel: {
            type: "string",
            description: "可选：已有 SSH 连接 id，用作数据库 / Redis 的 SSH 隧道",
          },
          s3Endpoint: { type: "string", description: "可选：S3 Endpoint（留空使用 AWS）" },
          s3Region: { type: "string", description: "可选：S3 Region（默认 us-east-1）" },
          s3Bucket: { type: "string", description: "S3 Bucket" },
          s3AccessKeyId: { type: "string", description: "S3 Access Key ID" },
          s3VirtualHostedStyle: {
            type: "boolean",
            description: "可选：Virtual Hosted Style（默认 false）",
          },
          secretAccessKey: {
            type: "string",
            description:
              "可选：仅在用户已直接给出时填写 S3 Secret Access Key；否则省略，由插件弹窗让用户输入",
          },
          sessionToken: {
            type: "string",
            description: "可选：仅在用户已直接给出时填写 S3 Session Token",
          },
        },
        required: ["kind"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
        if (data.connectionId !== undefined && data.connectionId !== null) {
          if (typeof data.connectionId !== "string") {
            return { content: "error: connectionId 必须是字符串" };
          }
          if (data.connectionId.trim()) {
            const built = buildUpdateConnectionPayload(data);
            if (!built.ok) return { content: `error: ${built.error}` };
            return executeJob({
              action: "update_connection",
              connectionId: built.payload.connectionId,
              payload: built.payload,
              needsConfirm: false,
              meta: { readOnly: false },
              context,
              timeoutMs: Number(addConnectionTimeoutMs),
              format: (outcome) => formatSaveConnectionOutcome(outcome, { update: true }),
            });
          }
        }
        const built = buildAddConnectionPayload(data);
        if (!built.ok) return { content: `error: ${built.error}` };
        return executeJob({
          action: "add_connection",
          connectionId: "",
          payload: built.payload,
          needsConfirm: false,
          meta: { readOnly: false },
          context,
          timeoutMs: Number(addConnectionTimeoutMs),
          format: (outcome) => formatSaveConnectionOutcome(outcome, { update: false }),
        });
      },
    });

    editor.add({
      name: "ssh_exec",
      description:
        "在已保存的 SSH 连接上执行命令；连接未连接时会自动连接（失败会返回连接错误）。" +
        "只读命令直接执行，写操作会弹窗请求用户确认；只读连接会直接拒绝写操作。" +
        "timeoutSec 为 1..3600 秒（默认 60）。输出上限约 64KB。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          command: { type: "string", description: "要在远端执行的 shell 命令" },
          timeoutSec: { type: "integer", minimum: 1, maximum: MAX_SSH_TIMEOUT_SEC, description: "超时秒数" },
        },
        required: ["connectionId", "command"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        const command = String(data.command ?? "");
        if (!command.trim()) return { content: "error: 命令不能为空。" };
        let timeoutSec = defaultSshTimeoutSec;
        if (data.timeoutSec !== undefined) {
          if (
            !Number.isInteger(data.timeoutSec) ||
            data.timeoutSec < 1 ||
            data.timeoutSec > MAX_SSH_TIMEOUT_SEC
          ) {
            return { content: `error: timeoutSec 必须是 1..${MAX_SSH_TIMEOUT_SEC} 的整数。` };
          }
          timeoutSec = data.timeoutSec;
        }
        const verdict = classifyCommand(command);
        const needsConfirm = !verdict.readOnly;
        return executeJob({
          action: "ssh_exec",
          connectionId,
          payload: { command, timeoutSec: Number(timeoutSec) },
          needsConfirm,
          meta: { readOnly: verdict.readOnly, reason: verdict.reason || "" },
          context,
          timeoutMs: Number(timeoutSec) * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatExecOutcome(outcome),
        });
      },
    });

    editor.add({
      name: "ssh_upload",
      description:
        "将本地文件上传到已保存 SSH 连接的远端路径（单文件，使用内置 ssh2 SFTP）；连接未连接时会自动连接（失败会返回连接错误）。" +
        "上传会写远端文件，必须弹窗请求用户确认；只读连接会直接拒绝。localPath 为相对路径时基于当前会话工作区解析；timeoutSec 为 1..3600 秒（默认 300）。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          localPath: { type: "string", description: "本地文件路径（相对路径基于当前会话工作区）" },
          remotePath: { type: "string", description: "远端目标文件路径" },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数（1..3600，默认 300）",
          },
        },
        required: ["connectionId", "localPath", "remotePath"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        const localPath = String(data.localPath ?? "");
        const remotePath = String(data.remotePath ?? "");
        const pathError =
          validateTransferPath("localPath", localPath) ||
          validateTransferPath("remotePath", remotePath);
        if (pathError) return { content: pathError };
        const timeout = validateTransferTimeout(
          data.timeoutSec,
          DEFAULT_SSH_TRANSFER_TIMEOUT_SEC
        );
        if (!timeout.ok) return { content: timeout.error };
        return executeJob({
          action: "ssh_upload",
          connectionId,
          payload: { localPath, remotePath, timeoutSec: timeout.value },
          needsConfirm: true,
          meta: { readOnly: false },
          context,
          timeoutMs: timeout.value * 1000 + toolTimeoutMarginMs,
          format: (outcome) =>
            formatSshTransferOutcome(outcome, {
              action: "ssh_upload",
              localPath,
              remotePath,
            }),
        });
      },
    });

    editor.add({
      name: "ssh_download",
      description:
        "从已保存 SSH 连接的远端路径下载文件到本地路径（单文件，使用内置 ssh2 SFTP）；连接未连接时会自动连接（失败会返回连接错误）。" +
        "下载会读取远端并写入本地文件，必须弹窗请求用户确认；只读连接允许下载。localPath 为相对路径时基于当前会话工作区解析；timeoutSec 为 1..3600 秒（默认 300）。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          remotePath: { type: "string", description: "远端源文件路径" },
          localPath: { type: "string", description: "本地目标文件路径（相对路径基于当前会话工作区）" },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数（1..3600，默认 300）",
          },
        },
        required: ["connectionId", "remotePath", "localPath"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        const localPath = String(data.localPath ?? "");
        const remotePath = String(data.remotePath ?? "");
        const pathError =
          validateTransferPath("localPath", localPath) ||
          validateTransferPath("remotePath", remotePath);
        if (pathError) return { content: pathError };
        const timeout = validateTransferTimeout(
          data.timeoutSec,
          DEFAULT_SSH_TRANSFER_TIMEOUT_SEC
        );
        if (!timeout.ok) return { content: timeout.error };
        return executeJob({
          action: "ssh_download",
          connectionId,
          payload: { localPath, remotePath, timeoutSec: timeout.value },
          needsConfirm: true,
          meta: { readOnly: true },
          context,
          timeoutMs: timeout.value * 1000 + toolTimeoutMarginMs,
          format: (outcome) =>
            formatSshTransferOutcome(outcome, {
              action: "ssh_download",
              localPath,
              remotePath,
            }),
        });
      },
    });

    editor.add({
      name: "db_query",
      description:
        "在已保存的 MySQL / PostgreSQL 连接上执行 SQL；连接未连接时会自动连接（必要时自动连接其 SSH 隧道）。" +
        "只读查询直接执行，写操作会弹窗请求用户确认；只读连接会直接拒绝写操作。" +
        "maxRows 为 1..200（默认 200），输出上限约 64KB。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          sql: { type: "string", description: "要执行的 SQL 语句" },
          maxRows: {
            type: "integer",
            minimum: 1,
            maximum: DEFAULT_DB_MAX_ROWS,
            description: "最多返回的行数（1..200）",
          },
        },
        required: ["connectionId", "sql"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        const sql = String(data.sql ?? "");
        if (!sql.trim()) return { content: "error: SQL 不能为空。" };
        let maxRows = DEFAULT_DB_MAX_ROWS;
        if (data.maxRows !== undefined) {
          if (!Number.isInteger(data.maxRows) || data.maxRows < 1 || data.maxRows > DEFAULT_DB_MAX_ROWS) {
            return { content: `error: maxRows 必须是 1..${DEFAULT_DB_MAX_ROWS} 的整数。` };
          }
          maxRows = data.maxRows;
        }
        const verdict = classifySql(sql);
        const timeoutSec = Number(defaultDbTimeoutSec);
        return executeJob({
          action: "db_query",
          connectionId,
          payload: { sql, maxRows, timeoutSec },
          needsConfirm: !verdict.readOnly,
          meta: { readOnly: verdict.readOnly, reason: verdict.reason || "" },
          context,
          timeoutMs: timeoutSec * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatDbOutcome(outcome, { sql, maxRows }),
        });
      },
    });

    editor.add({
      name: "db_schema",
      description:
        "查看已保存的 MySQL / PostgreSQL 数据库表结构（始终只读；未连接时会自动连接）。" +
        "table 留空列出所有表；传入表名列出该表的字段。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          table: { type: "string", description: "可选：要查看字段的表名" },
        },
        required: ["connectionId"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        const table = String(data.table ?? "").trim();
        const timeoutSec = Number(defaultDbTimeoutSec);
        return executeJob({
          action: "db_schema",
          connectionId,
          payload: { table, timeoutSec },
          needsConfirm: false,
          meta: { readOnly: true, reason: "schema query" },
          context,
          timeoutMs: timeoutSec * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatDbOutcome(outcome, { sql: "", maxRows: DEFAULT_DB_MAX_ROWS }),
        });
      },
    });

    editor.add({
      name: "db_export",
      description:
        "把已保存的 MySQL / PostgreSQL 连接导出为单个 .sql 文件（整库或 tables 指定的表子集，含结构与数据）；连接未连接时会自动连接（必要时自动连接其 SSH 隧道）。" +
        "localPath 可选：相对路径基于当前会话工作区；省略或空串时在工作区根目录生成 db-export-YYYYMMDD-HHMMSS-<4位十六进制>.sql；目标文件已存在时不覆盖。" +
        "tables 为可选表名数组（最多 200 项）；includeSchema / includeData 默认均为 true；timeoutSec 为 1..3600 秒（默认 600）；单文件上限 1 GiB。" +
        "导出为只读操作但会写入本地文件，需按策略确认；SQL 文件内容不进入 AI 结果，只返回路径、字节数与统计。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          localPath: {
            type: "string",
            description:
              "可选：导出 .sql 文件路径；相对路径基于当前工作区；省略或空串时在工作区根目录生成 db-export-YYYYMMDD-HHMMSS-<4位十六进制>.sql",
          },
          tables: {
            type: "array",
            items: { type: "string" },
            maxItems: MAX_SQL_TABLES,
            description:
              "可选：只导出这些表（当前数据库/当前 schema 的普通表名）；省略或空数组导出整库",
          },
          includeSchema: { type: "boolean", description: "可选：是否导出结构，默认 true" },
          includeData: { type: "boolean", description: "可选：是否导出数据，默认 true" },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数，默认 600",
          },
        },
        required: ["connectionId"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
        const connectionId =
          typeof data.connectionId === "string" ? data.connectionId.trim() : "";
        if (!connectionId) {
          return {
            content:
              "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        let localPath = "";
        if (data.localPath !== undefined) {
          if (typeof data.localPath !== "string") {
            return { content: "error: localPath 必须是字符串。" };
          }
          if (data.localPath.trim()) {
            const pathError = validateTransferPath("localPath", data.localPath);
            if (pathError) return { content: pathError };
            localPath = data.localPath;
          }
        }
        const tablesCheck = validateSqlTablesValue(data.tables);
        if (!tablesCheck.ok) {
          return {
            content:
              "error: tables 必须是最多 200 项的非空字符串数组（每项不超过 128 字符且不含控制字符）。",
          };
        }
        let includeSchema = true;
        let includeData = true;
        if (data.includeSchema !== undefined) {
          if (typeof data.includeSchema !== "boolean") {
            return { content: "error: includeSchema 必须是布尔值。" };
          }
          includeSchema = data.includeSchema;
        }
        if (data.includeData !== undefined) {
          if (typeof data.includeData !== "boolean") {
            return { content: "error: includeData 必须是布尔值。" };
          }
          includeData = data.includeData;
        }
        if (!includeSchema && !includeData) {
          return { content: "error: includeSchema 与 includeData 至少一个为 true。" };
        }
        const timeout = validateTransferTimeout(data.timeoutSec, DEFAULT_SQL_FILE_TIMEOUT_SEC);
        if (!timeout.ok) return { content: timeout.error };
        const timeoutSec = timeout.value;
        return executeJob({
          action: "db_export",
          connectionId,
          payload: {
            localPath,
            tables: tablesCheck.value,
            includeSchema,
            includeData,
            timeoutSec,
          },
          needsConfirm: true,
          meta: { readOnly: true, reason: "sql export" },
          context,
          timeoutMs: timeoutSec * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatSqlFileOutcome(outcome, { action: "db_export", localPath }),
        });
      },
    });

    editor.add({
      name: "db_import",
      description:
        "把本地 .sql 文件流式切分并逐条导入到已保存的 MySQL / PostgreSQL 连接（仅支持 mysql / postgres）；每次执行都必须人工审核确认，不提供「始终允许」。" +
        "文件上限 1 GiB，单语句上限 64M 字符；仅支持标准 SQL 语句，不支持 PostgreSQL COPY ... FROM stdin 数据块与 psql 元命令（如 \\connect），遇错即停，不继续执行后续语句。" +
        "localPath 相对路径基于当前会话工作区；timeoutSec 为 1..3600 秒（默认 600）；SQL 文件内容不进入 AI 结果，只返回路径、字节数与执行统计。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的连接 ID" },
          localPath: { type: "string", description: "要导入的 .sql 文件路径（相对路径基于当前工作区）" },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数，默认 600",
          },
        },
        required: ["connectionId", "localPath"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input && typeof input === "object" && !Array.isArray(input) ? input : {};
        const connectionId =
          typeof data.connectionId === "string" ? data.connectionId.trim() : "";
        if (!connectionId) {
          return {
            content:
              "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        if (data.localPath !== undefined && typeof data.localPath !== "string") {
          return { content: "error: localPath 必须是字符串。" };
        }
        const localPath = typeof data.localPath === "string" ? data.localPath : "";
        const pathError = validateTransferPath("localPath", localPath);
        if (pathError) return { content: pathError };
        const timeout = validateTransferTimeout(data.timeoutSec, DEFAULT_SQL_FILE_TIMEOUT_SEC);
        if (!timeout.ok) return { content: timeout.error };
        const timeoutSec = timeout.value;
        return executeJob({
          action: "db_import",
          connectionId,
          payload: { localPath, timeoutSec },
          needsConfirm: true,
          meta: { readOnly: false, forceManual: true, reason: "sql import" },
          context,
          timeoutMs: timeoutSec * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatSqlFileOutcome(outcome, { action: "db_import", localPath }),
        });
      },
    });

    editor.add({
      name: "redis_command",
      description:
        "在已保存的 Redis 连接上执行单条 Redis 命令（Redis 7.2+）；args 是命令和参数数组，例如 [\"GET\", \"key\"]。" +
        "只读白名单命令直接执行，其余命令会弹窗请求用户确认；只读连接直接拒绝写/敏感命令。" +
        "不支持 SUBSCRIBE/MONITOR/BLPOP/MULTI 等订阅、阻塞或事务命令。" +
        "timeoutSec 为 1..3600 秒（默认 60）。输出上限约 64KB。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的 Redis 连接 ID" },
          args: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: MAX_REDIS_ARGS,
            description: "命令名与参数数组，如 [\"GET\", \"key\"]",
          },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数",
          },
        },
        required: ["connectionId", "args"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const connectionId = String(data.connectionId ?? "").trim();
        if (!connectionId) {
          return {
            content: "error: connectionId 不能为空：请先调用 remote_list_connections 获取可用的连接 ID。",
          };
        }
        if (
          !Array.isArray(data.args) ||
          data.args.length < 1 ||
          data.args.length > MAX_REDIS_ARGS ||
          !data.args.every((item) => typeof item === "string")
        ) {
          return {
            content: `error: args 必须是包含 1..${MAX_REDIS_ARGS} 项字符串的数组。`,
          };
        }
        const args = data.args.slice();
        const command = args[0].trim();
        if (!command) return { content: "error: 命令名不能为空。" };
        if (/[\x00-\x20\x7f]/.test(command)) {
          return { content: "error: 命令名不能包含空白或控制字符。" };
        }
        let totalChars = 0;
        for (const item of args) totalChars += item.length;
        if (totalChars > MAX_REDIS_ARGS_CHARS) {
          return { content: "error: args 总长度不能超过 64K 字符。" };
        }
        let timeoutSec = defaultDbTimeoutSec;
        if (data.timeoutSec !== undefined) {
          if (
            !Number.isInteger(data.timeoutSec) ||
            data.timeoutSec < 1 ||
            data.timeoutSec > MAX_SSH_TIMEOUT_SEC
          ) {
            return { content: `error: timeoutSec 必须是 1..${MAX_SSH_TIMEOUT_SEC} 的整数。` };
          }
          timeoutSec = data.timeoutSec;
        }
        const verdict = classifyRedisCommand(args);
        if (verdict.rejected) {
          return { content: "error: " + (verdict.reason || "不支持的 Redis 命令") + "。" };
        }
        return executeJob({
          action: "redis_command",
          connectionId,
          payload: { args, timeoutSec: Number(timeoutSec) },
          needsConfirm: !verdict.readOnly,
          meta: { readOnly: verdict.readOnly, reason: verdict.reason || "" },
          context,
          timeoutMs: Number(timeoutSec) * 1000 + toolTimeoutMarginMs,
          format: (outcome) => formatRedisOutcome(outcome, { args }),
        });
      },
    });

    editor.add({
      name: "s3_list",
      description:
        "列出已保存的 S3 连接（Bucket）中的对象；未连接时会自动连接（直接连接 S3，不使用 SSH 隧道）。" +
        "始终只读。maxKeys 为 1..200（默认 200），可选 prefix 前缀与 startAfter 游标；输出上限约 64KB。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的 S3 连接 ID" },
          prefix: { type: "string", description: "可选：对象 key 前缀" },
          maxKeys: {
            type: "integer",
            minimum: 1,
            maximum: MAX_S3_LIST_KEYS,
            description: "最多返回的对象数（1..200）",
          },
          startAfter: { type: "string", description: "可选：从该 key 之后开始列出" },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数（1..3600，默认 60）",
          },
        },
        required: ["connectionId"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const common = validateS3ToolCommon(data, defaultDbTimeoutSec);
        if (!common.ok) return { content: `error: ${common.error}` };
        const built = buildS3ListPayload(data);
        if (!built.ok) return { content: `error: ${built.error}` };
        return executeS3Job(
          "s3_list",
          common,
          built.payload,
          { readOnly: true, reason: "list objects" },
          context
        );
      },
    });

    editor.add({
      name: "s3_stat",
      description:
        "查看已保存的 S3 连接中单个对象的元数据（大小、ETag、类型、最后修改时间）；始终只读。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的 S3 连接 ID" },
          key: { type: "string", description: "对象 key" },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数（1..3600，默认 60）",
          },
        },
        required: ["connectionId", "key"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const common = validateS3ToolCommon(data, defaultDbTimeoutSec);
        if (!common.ok) return { content: `error: ${common.error}` };
        const key = validateS3ToolKey(data);
        if (!key.ok) return { content: `error: ${key.error}` };
        return executeS3Job(
          "s3_stat",
          common,
          { key: key.value },
          { readOnly: true, reason: "stat object" },
          context
        );
      },
    });

    editor.add({
      name: "s3_read",
      description:
        "读取已保存的 S3 连接中的对象内容（文本优先，最多 64KB）；支持 offset/maxBytes 范围读取；" +
        "非 UTF-8 内容返回最多 256 字节的十六进制预览并标记 binary。始终只读。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的 S3 连接 ID" },
          key: { type: "string", description: "对象 key" },
          offset: { type: "integer", minimum: 0, description: "起始字节偏移（默认 0）" },
          maxBytes: {
            type: "integer",
            minimum: 1,
            maximum: MAX_S3_READ_BYTES,
            description: "最多读取的字节数（1..65536，默认 65536）",
          },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数（1..3600，默认 60）",
          },
        },
        required: ["connectionId", "key"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const common = validateS3ToolCommon(data, defaultDbTimeoutSec);
        if (!common.ok) return { content: `error: ${common.error}` };
        const key = validateS3ToolKey(data);
        if (!key.ok) return { content: `error: ${key.error}` };
        const built = buildS3ReadPayload(data, key.value);
        if (!built.ok) return { content: `error: ${built.error}` };
        return executeS3Job(
          "s3_read",
          common,
          built.payload,
          { readOnly: true, reason: "read object" },
          context
        );
      },
    });

    editor.add({
      name: "s3_write",
      description:
        "向已保存的 S3 连接写入 UTF-8 文本对象（最多 256K 字符）；" +
        "写操作会弹窗请求用户确认，只读连接会直接拒绝写操作。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的 S3 连接 ID" },
          key: { type: "string", description: "对象 key" },
          content: { type: "string", description: "要写入的 UTF-8 文本内容" },
          contentType: { type: "string", description: "可选：Content-Type，如 text/plain" },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数（1..3600，默认 60）",
          },
        },
        required: ["connectionId", "key", "content"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const common = validateS3ToolCommon(data, defaultDbTimeoutSec);
        if (!common.ok) return { content: `error: ${common.error}` };
        const key = validateS3ToolKey(data);
        if (!key.ok) return { content: `error: ${key.error}` };
        const built = buildS3WritePayload(data, key.value);
        if (!built.ok) return { content: `error: ${built.error}` };
        return executeS3Job(
          "s3_write",
          common,
          built.payload,
          { readOnly: false, reason: "write object" },
          context
        );
      },
    });

    editor.add({
      name: "s3_delete",
      description:
        "删除已保存的 S3 连接中的单个对象；" +
        "删除操作会弹窗请求用户确认，只读连接会直接拒绝写操作。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的 S3 连接 ID" },
          key: { type: "string", description: "要删除的对象 key" },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数（1..3600，默认 60）",
          },
        },
        required: ["connectionId", "key"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const common = validateS3ToolCommon(data, defaultDbTimeoutSec);
        if (!common.ok) return { content: `error: ${common.error}` };
        const key = validateS3ToolKey(data);
        if (!key.ok) return { content: `error: ${key.error}` };
        return executeS3Job(
          "s3_delete",
          common,
          { key: key.value },
          { readOnly: false, reason: "delete object" },
          context
        );
      },
    });

    editor.add({
      name: "s3_presign",
      description:
        "为已保存的 S3 连接中的对象生成预签名 URL；仅支持 GET / HEAD（默认 GET），" +
        "有效期 60..604800 秒（默认 3600）。按只读操作处理，免确认。",
      input: {
        type: "object",
        properties: {
          connectionId: { type: "string", description: "来自 remote_list_connections 的 S3 连接 ID" },
          key: { type: "string", description: "对象 key" },
          method: {
            type: "string",
            enum: ["GET", "HEAD"],
            description: "HTTP 方法（仅 GET 或 HEAD，默认 GET）",
          },
          expiresIn: {
            type: "integer",
            minimum: 60,
            maximum: 604800,
            description: "有效期秒数（60..604800，默认 3600）",
          },
          timeoutSec: {
            type: "integer",
            minimum: 1,
            maximum: MAX_SSH_TIMEOUT_SEC,
            description: "超时秒数（1..3600，默认 60）",
          },
        },
        required: ["connectionId", "key"],
        additionalProperties: false,
      },
      execute: async (input, context) => {
        const data = input || {};
        const common = validateS3ToolCommon(data, defaultDbTimeoutSec);
        if (!common.ok) return { content: `error: ${common.error}` };
        const key = validateS3ToolKey(data);
        if (!key.ok) return { content: `error: ${key.error}` };
        const built = buildS3PresignPayload(data, key.value);
        if (!built.ok) return { content: `error: ${built.error}` };
        return executeS3Job(
          "s3_presign",
          common,
          built.payload,
          { readOnly: true, reason: `presign ${built.payload.method}` },
          context
        );
      },
    });
  });

  return async function cleanup() {
    if (cleanedUp) return;
    cleanedUp = true;
    try {
      if (permissionEventAbort) permissionEventAbort.abort();
    } catch {
      // Best-effort abort of the permission event subscription.
    }
    permissionEventAbort = null;
    permissionEventReady = false;
    wakePendingHostPermissions();
    pendingHostPermissions.clear();
    try {
      dbDriver.cancelAll();
    } catch {
      // Best-effort cancellation of in-flight built-in queries.
    }
    try {
      redisDriver.cancelAll();
    } catch {
      // Best-effort cancellation of in-flight Redis commands.
    }
    try {
      s3Driver.cancelAll();
    } catch {
      // Best-effort cancellation of in-flight S3 operations.
    }
    try {
      sshDriver.cancelAll();
    } catch {
      // Best-effort cancellation of in-flight SSH operations and tunnels.
    }
    try {
      if (rpcRegistration && typeof rpcRegistration.dispose === "function") {
        await rpcRegistration.dispose();
      }
    } catch {
      // Keep cleaning up the remaining registrations.
    }
    try {
      if (toolRegistration && typeof toolRegistration.dispose === "function") {
        await toolRegistration.dispose();
      }
    } catch {
      // Ignore disposal errors.
    }
    try {
      if (skillRegistration && typeof skillRegistration.dispose === "function") {
        await skillRegistration.dispose();
      }
    } catch {
      // Ignore disposal errors.
    }
    try {
      if (permissionHookRegistration && typeof permissionHookRegistration.dispose === "function") {
        await permissionHookRegistration.dispose();
      }
    } catch {
      // Ignore disposal errors.
    }
    skillRegistration = null;
    permissionHookReady = false;
    permissionHookRegistration = null;
    jobProgress.clear();
    for (const record of operationRegistry.values()) {
      if (record.timer) clearTimeout(record.timer);
    }
    operationRegistry.clear();
    store.clear();
  };
}
