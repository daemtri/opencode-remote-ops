// Streaming SQL statement splitter and statement classifier for `.sql` files.
// Pure logic shared by the import scanner, executor and GUI preflight.

export const MAX_SQL_FILE_BYTES = 1024 * 1024 * 1024;
export const MAX_SQL_STATEMENT_CHARS = 64 * 1024 * 1024;

const STATEMENT_TOO_LARGE_MESSAGE = "SQL 语句超过单条大小上限（64M 字符）";
const UNSUPPORTED_META_MESSAGE = "不支持 psql 元命令";
const UNSUPPORTED_COPY_MESSAGE =
  "不支持 PostgreSQL COPY ... FROM stdin 数据块，请使用 INSERT 格式导出（如 pg_dump --inserts）";

export class SqlFileError extends Error {
  constructor(code, message, line = 0) {
    super(message);
    this.name = "SqlFileError";
    this.code = code;
    this.line = line;
  }
}

function isWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v";
}

function isHorizontalWhitespace(ch) {
  return ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v";
}

function isAsciiLetter(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return code >= 0x30 && code <= 0x39;
}

function isPgIdentChar(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (code >= 0x80) return true;
  return isAsciiLetter(ch) || isAsciiDigit(ch) || ch === "_" || ch === "$";
}

function isPgDollarTagStart(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (code >= 0x80) return true;
  return isAsciiLetter(ch) || ch === "_";
}

function isPgDollarTagContinue(ch) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (code >= 0x80) return true;
  return isAsciiLetter(ch) || isAsciiDigit(ch) || ch === "_";
}

// Masks comments and string/identifier literals with spaces for COPY ... FROM
// stdin detection so matches inside literals or comments do not false-positive.
function maskSqlForCopyCheck(sql) {
  const n = sql.length;
  let out = "";
  let i = 0;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];

    if (ch === "-" && next === "-") {
      out += " ";
      i += 2;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      out += " ";
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    if ((ch === "E" || ch === "e") && next === "'") {
      out += " ";
      i += 2;
      while (i < n) {
        if (sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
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

    if (ch === "'") {
      out += " ";
      i++;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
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

    if (ch === '"') {
      out += " ";
      i++;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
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

    if (ch === "$" && !isPgIdentChar(sql[i - 1])) {
      let j = i + 1;
      if (j < n && sql[j] === "$") {
        j++;
      } else if (j < n && isPgDollarTagStart(sql[j])) {
        j++;
        while (j < n && isPgDollarTagContinue(sql[j])) j++;
        if (j < n && sql[j] === "$") j++;
        else j = -1;
      } else {
        j = -1;
      }
      if (j > 0 && sql[j - 1] === "$") {
        const closer = sql.slice(i, j);
        const end = sql.indexOf(closer, j);
        if (end !== -1) {
          out += " ";
          i = end + closer.length;
          continue;
        }
      }
    }

    out += ch;
    i++;
  }
  return out;
}

function isCopyFromStdinStatement(text) {
  if (!/^COPY\b/i.test(text)) return false;
  const masked = maskSqlForCopyCheck(text);
  return /\bFROM\s+stdin\b/i.test(masked);
}

const CLASSIFY_KEYWORDS = new Map([
  ["CREATE", "create"],
  ["ALTER", "alter"],
  ["DROP", "drop"],
  ["TRUNCATE", "truncate"],
  ["DELETE", "delete"],
  ["UPDATE", "update"],
  ["INSERT", "insert"],
  ["REPLACE", "insert"],
  ["SELECT", "select"],
  ["SHOW", "select"],
  ["DESCRIBE", "select"],
  ["DESC", "select"],
  ["EXPLAIN", "select"],
  ["WITH", "select"],
  ["TABLE", "select"],
  ["VALUES", "select"],
]);

export function classifySqlStatement(text) {
  const sql = String(text ?? "");
  const n = sql.length;
  let i = 0;

  while (i < n) {
    const ch = sql[i];

    if (isWhitespace(ch)) {
      i++;
      continue;
    }

    if (ch === "-" && sql[i + 1] === "-") {
      const after = sql[i + 2];
      if (after === undefined || isWhitespace(after)) {
        i += 2;
        while (i < n && sql[i] !== "\n") i++;
        continue;
      }
    }

    if (ch === "#") {
      i++;
      while (i < n && sql[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && sql[i + 1] === "*") {
      if (sql[i + 2] === "!") {
        // MySQL executable comment wrapper: look inside for the keyword.
        i += 3;
        while (i < n && isAsciiDigit(sql[i])) i++;
        continue;
      }
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    if (ch === "*" && sql[i + 1] === "/") {
      i += 2;
      continue;
    }

    if (isAsciiLetter(ch)) {
      let j = i + 1;
      while (j < n && isAsciiLetter(sql[j])) j++;
      const keyword = sql.slice(i, j).toUpperCase();
      return CLASSIFY_KEYWORDS.get(keyword) || "other";
    }

    return "other";
  }

  return "other";
}

export function createStatementSplitter(kind, options = {}) {
  if (kind !== "mysql" && kind !== "postgres") {
    throw new TypeError(`unsupported SQL dialect: ${String(kind)}`);
  }

  const maxStatementChars =
    options && options.maxStatementChars !== undefined ? options.maxStatementChars : MAX_SQL_STATEMENT_CHARS;

  let state = "normal";

  let buffer = "";
  let stmtStarted = false;
  let startLine = 0;

  let line = 1;
  let delimiter = ";";
  let linePrefixOnlyWs = true;
  let prevChar = "";
  let atStreamStart = true;
  let ended = false;

  let pendingLine = 0;

  let delimCandidate = "";
  let delimStartLine = 0;

  const DELIMITER_WORD = "DELIMITER";
  let delimWordCandidate = "";
  let delimWordLine = 0;

  let delimToken = "";
  let delimTokenDone = false;

  let commentAppend = false;
  let blockDepth = 0;
  let blockPrev = "";

  let execPrevStar = false;

  let closePending = false;
  let escapePending = false;

  let dollarTagText = "";
  let dollarCloser = "";
  let dollarMatchPos = 0;

  let currentOutput = [];

  function appendContent(text) {
    if (buffer.length + text.length > maxStatementChars) {
      throw new SqlFileError("STATEMENT_TOO_LARGE", STATEMENT_TOO_LARGE_MESSAGE, startLine);
    }
    buffer += text;
  }

  function appendSql(text, textLine) {
    if (!stmtStarted) {
      stmtStarted = true;
      startLine = textLine;
    }
    appendContent(text);
  }

  function finishStatement() {
    if (!stmtStarted) return;
    const stmtLine = startLine;
    const text = buffer.trimEnd();
    buffer = "";
    stmtStarted = false;
    startLine = 0;
    if (!text) return;
    if (kind === "postgres" && isCopyFromStdinStatement(text)) {
      throw new SqlFileError("UNSUPPORTED_COPY", UNSUPPORTED_COPY_MESSAGE, stmtLine);
    }
    currentOutput.push({ text, line: stmtLine });
  }

  function finalizeDelimiterDirective() {
    const token = delimToken.trim();
    if (token) delimiter = token;
    delimToken = "";
    delimTokenDone = false;
  }

  function processChar(ch) {
    let consumed = false;
    while (!consumed) {
      switch (state) {
        case "normal": {
          if (!stmtStarted && isWhitespace(ch)) {
            consumed = true;
            break;
          }

          if (kind === "mysql" && !stmtStarted && linePrefixOnlyWs && (ch === "D" || ch === "d")) {
            state = "delim_word";
            delimWordCandidate = ch;
            delimWordLine = line;
            consumed = true;
            break;
          }

          if (kind === "postgres" && linePrefixOnlyWs && ch === "\\") {
            throw new SqlFileError("UNSUPPORTED_META", UNSUPPORTED_META_MESSAGE, line);
          }

          if (ch === "'") {
            appendSql(ch, line);
            state = kind === "mysql" ? "mysql_single" : "pg_single";
            closePending = false;
            escapePending = false;
            consumed = true;
            break;
          }

          if (ch === '"') {
            appendSql(ch, line);
            state = kind === "mysql" ? "mysql_double" : "pg_double";
            closePending = false;
            escapePending = false;
            consumed = true;
            break;
          }

          if (kind === "mysql" && ch === "`") {
            appendSql(ch, line);
            state = "backtick";
            closePending = false;
            consumed = true;
            break;
          }

          if (kind === "mysql" && ch === "#") {
            commentAppend = stmtStarted;
            if (commentAppend) appendContent("#");
            state = "line_comment";
            consumed = true;
            break;
          }

          if (ch === "-") {
            state = "dash";
            pendingLine = line;
            consumed = true;
            break;
          }

          if (ch === "/") {
            if (delimiter === "/") {
              finishStatement();
              consumed = true;
              break;
            }
            state = "slash";
            pendingLine = line;
            consumed = true;
            break;
          }

          if (kind === "postgres" && ch === "$" && !isPgIdentChar(prevChar)) {
            appendSql(ch, line);
            state = "dollar_tag";
            dollarTagText = "$";
            consumed = true;
            break;
          }

          if (kind === "postgres" && (ch === "E" || ch === "e") && !isPgIdentChar(prevChar)) {
            appendSql(ch, line);
            state = "e_pending";
            consumed = true;
            break;
          }

          if (delimiter.length === 1) {
            if (ch === delimiter) {
              finishStatement();
              consumed = true;
              break;
            }
            appendSql(ch, line);
            consumed = true;
            break;
          }

          if (ch === delimiter[0]) {
            state = "delim_pending";
            delimCandidate = ch;
            delimStartLine = line;
            consumed = true;
            break;
          }

          appendSql(ch, line);
          consumed = true;
          break;
        }

        case "delim_word": {
          if (delimWordCandidate.length < DELIMITER_WORD.length) {
            if (ch.length === 1 && ch.toUpperCase() === DELIMITER_WORD[delimWordCandidate.length]) {
              delimWordCandidate += ch;
              consumed = true;
              break;
            }
            appendSql(delimWordCandidate, delimWordLine);
            delimWordCandidate = "";
            state = "normal";
            break;
          }
          if (isWhitespace(ch)) {
            state = "delim_token";
            delimToken = "";
            delimTokenDone = false;
            break;
          }
          appendSql(delimWordCandidate, delimWordLine);
          delimWordCandidate = "";
          state = "normal";
          break;
        }

        case "delim_token": {
          if (ch === "\n") {
            finalizeDelimiterDirective();
            state = "normal";
            consumed = true;
            break;
          }
          if (ch === "\r") {
            if (delimToken.length > 0) delimTokenDone = true;
            consumed = true;
            break;
          }
          if (!delimTokenDone) {
            if (isWhitespace(ch)) {
              if (delimToken.length > 0) delimTokenDone = true;
            } else {
              delimToken += ch;
            }
          }
          consumed = true;
          break;
        }

        case "delim_pending": {
          if (ch === delimiter[delimCandidate.length]) {
            delimCandidate += ch;
            if (delimCandidate.length === delimiter.length) {
              delimCandidate = "";
              state = "normal";
              finishStatement();
            }
            consumed = true;
            break;
          }
          appendSql(delimCandidate, delimStartLine);
          delimCandidate = "";
          state = "normal";
          break;
        }

        case "dash": {
          if (ch === "-") {
            if (kind === "postgres") {
              commentAppend = stmtStarted;
              if (commentAppend) appendContent("--");
              state = "line_comment";
              consumed = true;
              break;
            }
            state = "dash_dash";
            consumed = true;
            break;
          }
          appendSql("-", pendingLine);
          state = "normal";
          break;
        }

        case "dash_dash": {
          if (isWhitespace(ch)) {
            commentAppend = stmtStarted;
            if (commentAppend) appendContent("--");
            state = "line_comment";
            break;
          }
          appendSql("--", pendingLine);
          state = "normal";
          break;
        }

        case "slash": {
          if (ch === "*") {
            state = "slash_star";
            consumed = true;
            break;
          }
          if (delimiter.length > 1 && delimiter[0] === "/") {
            if (ch === delimiter[1]) {
              const candidate = "/" + ch;
              if (candidate.length === delimiter.length) {
                delimCandidate = "";
                state = "normal";
                finishStatement();
                consumed = true;
                break;
              }
              state = "delim_pending";
              delimCandidate = candidate;
              delimStartLine = pendingLine;
              consumed = true;
              break;
            }
          }
          appendSql("/", pendingLine);
          state = "normal";
          break;
        }

        case "slash_star": {
          if (kind === "mysql" && ch === "!") {
            appendSql("/*!", pendingLine);
            state = "exec_comment";
            execPrevStar = false;
            consumed = true;
            break;
          }
          commentAppend = stmtStarted;
          if (commentAppend) appendContent("/*");
          state = "block_comment";
          blockDepth = 1;
          blockPrev = "";
          break;
        }

        case "block_comment": {
          if (commentAppend) appendContent(ch);
          if (kind === "postgres" && blockPrev === "/" && ch === "*") {
            blockDepth++;
            blockPrev = "";
            consumed = true;
            break;
          }
          if (blockPrev === "*" && ch === "/") {
            blockDepth--;
            blockPrev = "";
            if (blockDepth <= 0) {
              state = "normal";
              commentAppend = false;
            }
            consumed = true;
            break;
          }
          blockPrev = ch === "/" || ch === "*" ? ch : "";
          consumed = true;
          break;
        }

        case "line_comment": {
          if (commentAppend) appendContent(ch);
          if (ch === "\n") {
            state = "normal";
            commentAppend = false;
          }
          consumed = true;
          break;
        }

        case "exec_comment": {
          appendContent(ch);
          if (execPrevStar && ch === "/") {
            state = "normal";
            execPrevStar = false;
            consumed = true;
            break;
          }
          execPrevStar = ch === "*";
          consumed = true;
          break;
        }

        case "mysql_single":
        case "mysql_double": {
          const quote = state === "mysql_single" ? "'" : '"';
          if (closePending) {
            if (ch === quote) {
              appendContent(ch);
              closePending = false;
              consumed = true;
              break;
            }
            closePending = false;
            state = "normal";
            break;
          }
          if (escapePending) {
            appendContent(ch);
            escapePending = false;
            consumed = true;
            break;
          }
          if (ch === "\\") {
            appendContent(ch);
            escapePending = true;
            consumed = true;
            break;
          }
          appendContent(ch);
          if (ch === quote) closePending = true;
          consumed = true;
          break;
        }

        case "pg_single": {
          if (closePending) {
            if (ch === "'") {
              appendContent(ch);
              closePending = false;
              consumed = true;
              break;
            }
            closePending = false;
            state = "normal";
            break;
          }
          appendContent(ch);
          if (ch === "'") closePending = true;
          consumed = true;
          break;
        }

        case "pg_double": {
          if (closePending) {
            if (ch === '"') {
              appendContent(ch);
              closePending = false;
              consumed = true;
              break;
            }
            closePending = false;
            state = "normal";
            break;
          }
          appendContent(ch);
          if (ch === '"') closePending = true;
          consumed = true;
          break;
        }

        case "backtick": {
          if (closePending) {
            if (ch === "`") {
              appendContent(ch);
              closePending = false;
              consumed = true;
              break;
            }
            closePending = false;
            state = "normal";
            break;
          }
          appendContent(ch);
          if (ch === "`") closePending = true;
          consumed = true;
          break;
        }

        case "escape_single": {
          if (closePending) {
            if (ch === "'") {
              appendContent(ch);
              closePending = false;
              consumed = true;
              break;
            }
            closePending = false;
            state = "normal";
            break;
          }
          if (escapePending) {
            appendContent(ch);
            escapePending = false;
            consumed = true;
            break;
          }
          if (ch === "\\") {
            appendContent(ch);
            escapePending = true;
            consumed = true;
            break;
          }
          appendContent(ch);
          if (ch === "'") closePending = true;
          consumed = true;
          break;
        }

        case "e_pending": {
          if (ch === "'") {
            appendContent("'");
            state = "escape_single";
            closePending = false;
            escapePending = false;
            consumed = true;
            break;
          }
          state = "normal";
          break;
        }

        case "dollar_tag": {
          if (dollarTagText === "$") {
            if (ch === "$") {
              appendContent(ch);
              dollarCloser = "$$";
              dollarMatchPos = 0;
              state = "dollar_string";
              consumed = true;
              break;
            }
            if (isPgDollarTagStart(ch)) {
              appendContent(ch);
              dollarTagText += ch;
              consumed = true;
              break;
            }
            state = "normal";
            break;
          }
          if (ch === "$") {
            appendContent(ch);
            dollarCloser = dollarTagText + "$";
            dollarMatchPos = 0;
            state = "dollar_string";
            consumed = true;
            break;
          }
          if (isPgDollarTagContinue(ch)) {
            appendContent(ch);
            dollarTagText += ch;
            consumed = true;
            break;
          }
          state = "normal";
          break;
        }

        case "dollar_string": {
          appendContent(ch);
          if (dollarMatchPos === 0) {
            if (ch === "$") dollarMatchPos = 1;
          } else if (ch === dollarCloser[dollarMatchPos]) {
            dollarMatchPos++;
            if (dollarMatchPos >= dollarCloser.length) {
              state = "normal";
              dollarMatchPos = 0;
              dollarCloser = "";
            }
          } else if (ch === "$") {
            dollarMatchPos = 1;
          } else {
            dollarMatchPos = 0;
          }
          consumed = true;
          break;
        }

        default: {
          consumed = true;
          break;
        }
      }
    }

    if (ch === "\n") {
      line++;
      linePrefixOnlyWs = true;
    } else if (!isHorizontalWhitespace(ch)) {
      linePrefixOnlyWs = false;
    }
    prevChar = ch;
  }

  function push(chunk) {
    const out = [];
    const text = typeof chunk === "string" ? chunk : String(chunk ?? "");
    if (!text.length) return out;

    let start = 0;
    if (atStreamStart) {
      atStreamStart = false;
      if (text.charCodeAt(0) === 0xfeff) start = 1;
    }

    currentOutput = out;
    try {
      for (let i = start; i < text.length; i++) {
        processChar(text[i]);
      }
    } finally {
      currentOutput = [];
    }
    return out;
  }

  function end() {
    if (ended) return [];
    ended = true;

    const out = [];
    currentOutput = out;
    try {
      switch (state) {
        case "slash":
          appendSql("/", pendingLine);
          state = "normal";
          break;
        case "slash_star":
          if (stmtStarted) appendContent("/*");
          state = "normal";
          break;
        case "dash":
          appendSql("-", pendingLine);
          state = "normal";
          break;
        case "dash_dash":
          if (stmtStarted) appendContent("--");
          state = "normal";
          break;
        case "delim_pending":
          appendSql(delimCandidate, delimStartLine);
          delimCandidate = "";
          state = "normal";
          break;
        case "delim_word":
          appendSql(delimWordCandidate, delimWordLine);
          delimWordCandidate = "";
          state = "normal";
          break;
        case "delim_token":
          finalizeDelimiterDirective();
          state = "normal";
          break;
        default:
          break;
      }
      finishStatement();
    } finally {
      currentOutput = [];
    }
    return out;
  }

  return { push, end };
}
