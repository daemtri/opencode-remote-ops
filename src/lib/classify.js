// Read/write classification for remote shell commands and SQL statements.
// Conservative by design: only confidently read-only operations skip the
// confirmation dialog; everything else is treated as a write.

// ------------------------------------------------------------------ shell

// Splits a shell command into pipelines at unquoted | and each pipeline into
// segments at unquoted ; / &&. Safe output redirections (2>&1, 1>&2,
// >/dev/null, 1>/dev/null, 2>/dev/null) are stripped; other shell operators,
// ||, background &, input redirection and arbitrary file redirection are
// rejected. Quote-aware so literals such as grep -E 'a|b' stay in one segment.
function splitShellPipelines(text) {
  const pipelines = [];
  let pipeline = [];
  let cur = "";
  let quote = null;

  function pushSegment() {
    pipeline.push(cur);
    cur = "";
  }

  function pushPipeline() {
    pushSegment();
    if (pipeline.some((segment) => segment.trim())) pipelines.push(pipeline);
    pipeline = [];
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (quote === '"') {
        if (ch === "`" || (ch === "$" && text[i + 1] === "(")) {
          return { ok: false, reason: "command uses shell operators or redirection" };
        }
      }
      cur += ch;
      if (quote === '"' && ch === "\\" && i + 1 < text.length) {
        cur += text[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length) {
      cur += ch + text[++i];
      continue;
    }
    if (ch === "|") {
      if (text[i + 1] === "|" || text[i + 1] === "&") {
        return { ok: false, reason: "command uses shell operators or redirection" };
      }
      pushSegment();
      continue;
    }
    if (ch === ";") {
      pushPipeline();
      continue;
    }
    if (ch === "&") {
      if (text[i + 1] === "&") {
        i++;
        pushPipeline();
        continue;
      }
      return { ok: false, reason: "command uses shell operators or redirection" };
    }
    if (ch === "\n" || ch === "\r" || ch === "`") {
      return { ok: false, reason: "command uses shell operators or redirection" };
    }
    if (ch === "$" && text[i + 1] === "(") {
      return { ok: false, reason: "command uses shell operators or redirection" };
    }
    if (ch === "<") {
      return { ok: false, reason: "command uses shell operators or redirection" };
    }
    if (ch === ">") {
      const rest = text.slice(i);
      const fdMatch = /(^|[ \t])([12])$/.exec(cur);
      const dup = /^>&([12])(?=$|[ \t|;&])/.exec(rest);
      if (fdMatch && dup) {
        cur = cur.slice(0, -1);
        i += dup[0].length - 1;
        continue;
      }
      const nullRedirect = /^>[ \t]*\/dev\/null(?=$|[ \t|;&])/.exec(rest);
      if (nullRedirect) {
        if (fdMatch) cur = cur.slice(0, -1);
        i += nullRedirect[0].length - 1;
        continue;
      }
      return { ok: false, reason: "command uses shell operators or redirection" };
    }
    cur += ch;
  }
  if (quote) {
    return { ok: false, reason: "command has an unterminated quote" };
  }
  pushPipeline();
  if (!pipelines.length) return { ok: false, reason: "empty command" };
  return { ok: true, pipelines };
}

const SIMPLE_READ_ONLY = new Set([
  "ls",
  "cat",
  "head",
  "grep",
  "egrep",
  "fgrep",
  "rg",
  "wc",
  "stat",
  "file",
  "du",
  "df",
  "pwd",
  "whoami",
  "id",
  "uname",
  "hostname",
  "uptime",
  "date",
  "free",
  "ps",
  "ss",
  "netstat",
  "ifconfig",
  "lsof",
  "lsblk",
  "env",
  "printenv",
  "echo",
  "which",
  "whereis",
  "sleep",
]);

const SYSTEMCTL_READ_ONLY = new Set([
  "status",
  "is-active",
  "is-enabled",
  "is-failed",
  "is-system-running",
  "list-units",
  "list-unit-files",
  "list-timers",
  "list-sockets",
  "list-dependencies",
  "show",
  "cat",
]);

const JOURNALCTL_WRITE_FLAGS = new Set([
  "--rotate",
  "--flush",
  "--sync",
  "--relinquish-var",
  "--smart-relinquish-var",
  "--setup-keys",
  "--update-catalog",
]);

const FIND_WRITE_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

const DOCKER_READ_SUBCOMMANDS = new Set(["ps", "images", "logs", "inspect", "version", "info"]);
const DOCKER_GROUPS = new Set(["image", "container", "network", "volume", "system"]);
const DOCKER_GROUP_READ = new Set(["ls", "list", "inspect", "df", "info"]);

const KUBECTL_READ_SUBCOMMANDS = new Set([
  "get",
  "describe",
  "logs",
  "top",
  "version",
  "cluster-info",
  "explain",
  "api-resources",
  "api-versions",
]);

const GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "log",
  "diff",
  "show",
  "rev-parse",
  "describe",
  "blame",
  "shortlog",
  "ls-files",
  "ls-tree",
  "cat-file",
  "grep",
]);

const GIT_BRANCH_WRITE_FLAGS = new Set([
  "-d",
  "-D",
  "--delete",
  "-m",
  "-M",
  "--move",
  "-c",
  "-C",
  "--copy",
  "-f",
  "--force",
  "-u",
  "--set-upstream-to",
  "--unset-upstream",
  "--edit-description",
]);

const GIT_TAG_WRITE_WORDS = new Set(["-d", "--delete", "-a", "-s", "-m", "-f", "--force", "-u"]);

const IP_WRITE_WORDS = new Set([
  "add",
  "del",
  "delete",
  "change",
  "replace",
  "flush",
  "set",
  "append",
  "prepend",
  "up",
  "down",
  "save",
  "restore",
  "exec",
]);

function tokenizeShell(segment) {
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "\\" && i + 1 < segment.length) cur += segment[++i];
      else cur += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function baseName(program) {
  const parts = String(program).replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || program;
}

function firstNonOption(args, optionsWithValue = new Set()) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") return { index: i + 1, value: args[i + 1] };
    if (arg.startsWith("-")) {
      if (optionsWithValue.has(arg)) i++;
      continue;
    }
    return { index: i, value: arg };
  }
  return { index: -1, value: undefined };
}

function classifySegment(segment) {
  const tokens = tokenizeShell(segment);
  if (!tokens.length) return { readOnly: false, reason: "empty command in pipeline" };
  const program = baseName(tokens[0]);
  const args = tokens.slice(1);

  if (SIMPLE_READ_ONLY.has(program)) return { readOnly: true, reason: "" };

  switch (program) {
    case "tail": {
      for (const arg of args) {
        if (arg === "-f" || arg === "-F" || arg === "--follow" || arg.startsWith("--follow=")) {
          return { readOnly: false, reason: "tail follow mode keeps running" };
        }
        if (/^-[A-Za-z]*[fF][A-Za-z]*$/.test(arg)) {
          return { readOnly: false, reason: "tail follow mode keeps running" };
        }
      }
      return { readOnly: true, reason: "" };
    }
    case "find": {
      for (const arg of args) {
        if (FIND_WRITE_FLAGS.has(arg)) {
          return { readOnly: false, reason: `find ${arg} modifies files` };
        }
      }
      return { readOnly: true, reason: "" };
    }
    case "systemctl": {
      const sub = firstNonOption(args, new Set(["-H", "-M", "--host", "--machine", "-t", "--type", "-p", "--property"])).value;
      if (!sub) return { readOnly: false, reason: "systemctl without a read-only subcommand" };
      if (!SYSTEMCTL_READ_ONLY.has(sub)) return { readOnly: false, reason: `systemctl ${sub} modifies state` };
      return { readOnly: true, reason: "" };
    }
    case "service": {
      if (args[1] === "status") return { readOnly: true, reason: "" };
      return { readOnly: false, reason: "service command other than status modifies state" };
    }
    case "journalctl": {
      for (const arg of args) {
        if (JOURNALCTL_WRITE_FLAGS.has(arg) || arg.startsWith("--vacuum")) {
          return { readOnly: false, reason: `journalctl ${arg} modifies the journal` };
        }
      }
      return { readOnly: true, reason: "" };
    }
    case "nginx": {
      if (!args.length) return { readOnly: false, reason: "nginx without a read-only option" };
      for (const arg of args) {
        if (!["-T", "-t", "-q", "-v", "-V"].includes(arg)) {
          return { readOnly: false, reason: `nginx ${arg} may modify state` };
        }
      }
      return { readOnly: true, reason: "" };
    }
    case "docker": {
      const sub = firstNonOption(
        args,
        new Set(["-H", "--host", "-c", "--context", "--config", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey"])
      );
      if (!sub.value) return { readOnly: false, reason: "docker without a subcommand" };
      if (DOCKER_READ_SUBCOMMANDS.has(sub.value)) {
        if (sub.value === "logs" || sub.value === "inspect" || sub.value === "ps" || sub.value === "images") {
          return { readOnly: true, reason: "" };
        }
        return { readOnly: true, reason: "" };
      }
      if (sub.value === "stats" && args.includes("--no-stream")) return { readOnly: true, reason: "" };
      if (DOCKER_GROUPS.has(sub.value)) {
        const rest = args.slice(sub.index + 1);
        const second = firstNonOption(rest).value;
        if (second && DOCKER_GROUP_READ.has(second)) return { readOnly: true, reason: "" };
      }
      return { readOnly: false, reason: `docker ${sub.value} modifies state` };
    }
    case "kubectl": {
      const sub = firstNonOption(
        args,
        new Set(["-n", "--namespace", "--context", "--kubeconfig", "-s", "--server", "--as", "--token", "-o", "--output", "-l", "--selector"])
      );
      if (sub.value && KUBECTL_READ_SUBCOMMANDS.has(sub.value)) return { readOnly: true, reason: "" };
      return { readOnly: false, reason: `kubectl ${sub.value || "command"} may modify state` };
    }
    case "git": {
      const sub = firstNonOption(args, new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"])).value;
      if (!sub) return { readOnly: false, reason: "git without a subcommand" };
      const rest = args.slice(args.indexOf(sub) + 1);
      if (GIT_READ_SUBCOMMANDS.has(sub)) return { readOnly: true, reason: "" };
      if (sub === "branch") {
        for (const arg of rest) {
          if (GIT_BRANCH_WRITE_FLAGS.has(arg)) return { readOnly: false, reason: `git branch ${arg} modifies branches` };
        }
        // Any positional argument creates a branch unless a list flag is present.
        const positional = rest.filter((a) => !a.startsWith("-"));
        const listing = rest.some((a) => ["-a", "-r", "-v", "-vv", "--list", "--show-current", "--contains", "--merged", "--no-merged", "--remotes", "--all"].includes(a));
        if (positional.length && !listing) return { readOnly: false, reason: "git branch with a name creates a branch" };
        return { readOnly: true, reason: "" };
      }
      if (sub === "remote") {
        const word = rest.find((a) => !a.startsWith("-"));
        if (!word || ["show", "get-url"].includes(word)) return { readOnly: true, reason: "" };
        return { readOnly: false, reason: `git remote ${word} modifies remotes` };
      }
      if (sub === "tag") {
        for (const arg of rest) {
          if (GIT_TAG_WRITE_WORDS.has(arg)) return { readOnly: false, reason: `git tag ${arg} modifies tags` };
        }
        const positional = rest.filter((a) => !a.startsWith("-"));
        if (positional.length) return { readOnly: false, reason: "git tag with a name creates a tag" };
        return { readOnly: true, reason: "" };
      }
      if (sub === "config") {
        if (rest.some((a) => ["--get", "--get-all", "--list", "-l", "--show-origin", "--show-scope"].includes(a))) {
          return { readOnly: true, reason: "" };
        }
        return { readOnly: false, reason: "git config may modify configuration" };
      }
      return { readOnly: false, reason: `git ${sub} is not in the read-only set` };
    }
    case "crontab": {
      if (args.includes("-l") && !args.some((a) => a === "-r" || a === "-e" || a === "-i")) {
        return { readOnly: true, reason: "" };
      }
      return { readOnly: false, reason: "crontab modifies scheduled jobs" };
    }
    case "ip": {
      const sub = args.find((a) => !a.startsWith("-"));
      if (!sub || !["addr", "address", "a", "route", "r", "link", "l", "neigh", "neighbor", "n", "rule", "ru"].includes(sub)) {
        return { readOnly: false, reason: "ip command may modify networking" };
      }
      if (args.some((a) => IP_WRITE_WORDS.has(a))) return { readOnly: false, reason: "ip command modifies networking" };
      return { readOnly: true, reason: "" };
    }
    default:
      return { readOnly: false, reason: `"${program}" is not in the read-only allowlist` };
  }
}

export function classifyCommand(command) {
  const text = String(command ?? "").trim();
  if (!text) return { readOnly: false, reason: "empty command" };
  const parsed = splitShellPipelines(text);
  if (!parsed.ok) return { readOnly: false, reason: parsed.reason };
  for (const pipeline of parsed.pipelines) {
    for (const segment of pipeline) {
      const verdict = classifySegment(segment);
      if (!verdict.readOnly) return verdict;
    }
  }
  return { readOnly: true, reason: "" };
}

// -------------------------------------------------------------------- SQL

const SQL_READ_FIRST_KEYWORDS = new Set(["select", "show", "describe", "desc", "explain", "with", "table", "values"]);

const SQL_WRITE_KEYWORDS =
  /\b(insert|update|delete|merge|replace|create|drop|alter|truncate|grant|revoke|call|do|copy|vacuum|reindex|cluster|refresh|lock|unlock|set|reset|begin|start|commit|rollback|savepoint|analyze|explain)\b/i;

function isIdentifierChar(ch) {
  return /[A-Za-z0-9_$]/.test(ch || "");
}

// Splits raw SQL at top-level semicolons, honoring quotes, comments and
// PostgreSQL dollar-quoted strings.
export function splitSqlStatements(sql) {
  const text = String(sql ?? "");
  const statements = [];
  let current = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      current += ch;
      i++;
      while (i < text.length) {
        const c = text[i];
        current += c;
        if (c === "\\" && quote !== "`" && i + 1 < text.length) {
          current += text[i + 1];
          i += 2;
          continue;
        }
        if (c === quote) {
          if (text[i + 1] === quote) {
            current += text[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    if (ch === "-" && next === "-") {
      while (i < text.length && text[i] !== "\n") {
        current += text[i];
        i++;
      }
      continue;
    }

    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") {
        current += text[i];
        i++;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      current += "/*";
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        current += text[i];
        i++;
      }
      if (i < text.length) {
        current += "*/";
        i += 2;
      }
      continue;
    }

    if (ch === "$" && !isIdentifierChar(text[i - 1])) {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
      if (match) {
        const tag = match[0];
        const end = text.indexOf(tag, i + tag.length);
        if (end !== -1) {
          current += text.slice(i, end + tag.length);
          i = end + tag.length;
          continue;
        }
      }
    }

    if (ch === ";") {
      statements.push(current);
      current = "";
      i++;
      continue;
    }

    current += ch;
    i++;
  }
  if (current.trim()) statements.push(current);
  return statements;
}

// Removes comments and blanks out string literals so keyword checks do not
// look inside data.
function stripSqlNoise(statement) {
  const text = String(statement ?? "");
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i++;
      while (i < text.length) {
        const c = text[i];
        if (c === "\\" && quote !== "`" && i + 1 < text.length) {
          i += 2;
          continue;
        }
        if (c === quote) {
          if (text[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out += " '' ";
      continue;
    }

    if (ch === "-" && next === "-") {
      while (i < text.length && text[i] !== "\n") i++;
      out += " ";
      continue;
    }

    if (ch === "#") {
      while (i < text.length && text[i] !== "\n") i++;
      out += " ";
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      if (i < text.length) i += 2;
      out += " ";
      continue;
    }

    if (ch === "$" && !isIdentifierChar(text[i - 1])) {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
      if (match) {
        const tag = match[0];
        const end = text.indexOf(tag, i + tag.length);
        if (end !== -1) {
          out += " '' ";
          i = end + tag.length;
          continue;
        }
      }
    }

    out += ch;
    i++;
  }
  return out;
}

function classifySingleSqlStatement(statement) {
  const clean = stripSqlNoise(statement).trim();
  const match = /^\(*\s*([A-Za-z_]+)/.exec(clean);
  if (!match) return { readOnly: false, reason: "empty SQL statement" };
  const keyword = match[1].toLowerCase();

  if (!SQL_READ_FIRST_KEYWORDS.has(keyword)) {
    return { readOnly: false, reason: `SQL statement "${keyword.toUpperCase()}" is not read-only` };
  }

  if (keyword === "show" || keyword === "describe" || keyword === "desc") {
    return { readOnly: true, reason: "" };
  }

  if (keyword === "explain") {
    if (/\banalyze\b/i.test(clean)) {
      return { readOnly: false, reason: "EXPLAIN ANALYZE executes the statement" };
    }
    return { readOnly: true, reason: "" };
  }

  if (keyword === "with" && SQL_WRITE_KEYWORDS.test(clean)) {
    return { readOnly: false, reason: "WITH statement contains a write keyword" };
  }

  if (/\binto\b/i.test(clean)) {
    return { readOnly: false, reason: "SELECT INTO writes data" };
  }
  if (/\bfor\s+(update|share|no\s+key\s+update|key\s+share)\b/i.test(clean) || /\block\s+in\s+share\s+mode\b/i.test(clean)) {
    return { readOnly: false, reason: "locking SELECT modifies locks" };
  }
  if (/\b(nextval|setval)\s*\(/i.test(clean)) {
    return { readOnly: false, reason: "SELECT calls a sequence-mutating function" };
  }

  // A plain SELECT/WITH/... that also embeds a write keyword outside a CTE is
  // suspicious (e.g. data-modifying CTE inside WITH ... SELECT).
  if (keyword === "with" && SQL_WRITE_KEYWORDS.test(clean)) {
    return { readOnly: false, reason: "WITH statement contains a write keyword" };
  }

  return { readOnly: true, reason: "" };
}

export function classifySql(sql) {
  const statements = splitSqlStatements(sql);
  if (!statements.length) return { readOnly: false, reason: "empty SQL" };
  for (const statement of statements) {
    const verdict = classifySingleSqlStatement(statement);
    if (!verdict.readOnly) return verdict;
  }
  return { readOnly: true, reason: "" };
}

// ------------------------------------------------------------------ redis

const REDIS_READ_ONLY_COMMANDS = new Set([
  // strings / keys / general
  "PING",
  "ECHO",
  "TIME",
  "INFO",
  "DBSIZE",
  "LASTSAVE",
  "GET",
  "MGET",
  "GETRANGE",
  "STRLEN",
  "GETBIT",
  "BITCOUNT",
  "BITPOS",
  "LCS",
  "EXISTS",
  "TYPE",
  "TTL",
  "PTTL",
  "EXPIRETIME",
  "PEXPIRETIME",
  "KEYS",
  "SCAN",
  "RANDOMKEY",
  "DUMP",
  // hash
  "HGET",
  "HGETALL",
  "HMGET",
  "HLEN",
  "HKEYS",
  "HVALS",
  "HEXISTS",
  "HSTRLEN",
  "HSCAN",
  "HTTL",
  "HPTTL",
  "HEXPIRETIME",
  "HPEXPIRETIME",
  "HRANDFIELD",
  // list
  "LLEN",
  "LRANGE",
  "LINDEX",
  "LPOS",
  // set
  "SMEMBERS",
  "SISMEMBER",
  "SMISMEMBER",
  "SCARD",
  "SSCAN",
  "SRANDMEMBER",
  "SINTER",
  "SINTERCARD",
  "SUNION",
  "SDIFF",
  // sorted set
  "ZRANGE",
  "ZREVRANGE",
  "ZRANGEBYSCORE",
  "ZREVRANGEBYSCORE",
  "ZRANGEBYLEX",
  "ZREVRANGEBYLEX",
  "ZSCORE",
  "ZMSCORE",
  "ZCARD",
  "ZCOUNT",
  "ZLEXCOUNT",
  "ZRANK",
  "ZREVRANK",
  "ZSCAN",
  "ZRANDMEMBER",
  // stream / geo / hll
  "XLEN",
  "XRANGE",
  "XREVRANGE",
  "XPENDING",
  "XINFO",
  "GEOHASH",
  "GEOPOS",
  "GEODIST",
  "GEOSEARCH",
  "PFCOUNT",
]);

const REDIS_COMMAND_READ_ONLY_SUBCOMMANDS = new Set(["", "COUNT", "LIST", "INFO", "DOCS", "GETKEYS"]);

const REDIS_REJECTED_COMMANDS = new Set([
  "SUBSCRIBE",
  "PSUBSCRIBE",
  "SSUBSCRIBE",
  "UNSUBSCRIBE",
  "PUNSUBSCRIBE",
  "SUNSUBSCRIBE",
  "MONITOR",
  "SYNC",
  "PSYNC",
  "BLPOP",
  "BRPOP",
  "BZPOPMIN",
  "BZPOPMAX",
  "BLMOVE",
  "BRPOPLPUSH",
  "BLMPOP",
  "BZMPOP",
  "MULTI",
  "EXEC",
  "DISCARD",
  "WATCH",
  "UNWATCH",
]);

export function classifyRedisCommand(args) {
  if (!Array.isArray(args) || !args.length) {
    return { readOnly: false, rejected: false, reason: "empty Redis command" };
  }
  const first = typeof args[0] === "string" ? args[0] : String(args[0] ?? "");
  const command = first.trim().toUpperCase();
  if (!command) {
    return { readOnly: false, rejected: false, reason: "empty Redis command" };
  }
  if (/[\x00-\x20\x7f]/.test(command)) {
    return { readOnly: false, rejected: false, reason: "invalid Redis command name" };
  }
  const upperArgs = args.map((item) => (typeof item === "string" ? item.trim().toUpperCase() : ""));
  if (REDIS_REJECTED_COMMANDS.has(command)) {
    return {
      readOnly: false,
      rejected: true,
      reason: `Redis command "${command}" is not supported in single-command mode`,
    };
  }
  if (command === "XREAD" && upperArgs.slice(1).includes("BLOCK")) {
    return {
      readOnly: false,
      rejected: true,
      reason: "Redis command XREAD BLOCK is not supported in single-command mode",
    };
  }
  if (command === "COMMAND") {
    const subcommand = upperArgs[1] || "";
    if (REDIS_COMMAND_READ_ONLY_SUBCOMMANDS.has(subcommand)) {
      return { readOnly: true, rejected: false, reason: "" };
    }
    return {
      readOnly: false,
      rejected: false,
      reason: `Redis COMMAND subcommand "${subcommand}" is not read-only`,
    };
  }
  if (REDIS_READ_ONLY_COMMANDS.has(command)) {
    return { readOnly: true, rejected: false, reason: "" };
  }
  return {
    readOnly: false,
    rejected: false,
    reason: `Redis command "${command}" is not in the read-only whitelist`,
  };
}
