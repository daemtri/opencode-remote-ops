// Formatting helpers shared by the server plugin's tools.

export function parseMysqlBatch(stdout) {
  const text = String(stdout ?? "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!text) return { columns: [], rows: [] };
  const lines = text.split("\n");
  const columns = lines[0].split("\t");
  const rows = lines.slice(1).map((line) => line.split("\t"));
  return { columns, rows };
}

export function parsePsqlCsv(stdout) {
  const text = String(stdout ?? "");
  if (!text) return { columns: [], rows: [] };
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  let sawAny = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      sawAny = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
      sawAny = true;
    } else if (ch === "\n") {
      if (field.length > 0 || row.length > 0 || sawAny) {
        row.push(field);
        rows.push(row);
      }
      row = [];
      field = "";
      sawAny = false;
    } else if (ch === "\r") {
      if (text[i + 1] !== "\n") field += ch;
    } else {
      field += ch;
      sawAny = true;
    }
  }
  if (field.length > 0 || row.length > 0 || sawAny) {
    row.push(field);
    rows.push(row);
  }
  if (!rows.length) return { columns: [], rows: [] };
  const [columns, ...dataRows] = rows;
  return { columns, rows: dataRows };
}

const TRUNCATED_SUFFIX = "\n… (output truncated)";

export function truncateText(text, maxChars) {
  const value = String(text ?? "");
  const limit = Math.max(0, Number(maxChars) || 0);
  if (value.length <= limit) return { text: value, truncated: false };
  if (limit === 0) return { text: TRUNCATED_SUFFIX.trimStart(), truncated: true };
  return { text: value.slice(0, limit) + TRUNCATED_SUFFIX, truncated: true };
}

function capText(text, maxChars) {
  const value = String(text ?? "");
  const limit = Math.max(0, Number(maxChars) || 0);
  if (value.length <= limit) return { text: value, truncated: false };
  if (limit <= TRUNCATED_SUFFIX.length) return { text: value.slice(0, limit), truncated: true };
  return { text: value.slice(0, limit - TRUNCATED_SUFFIX.length) + TRUNCATED_SUFFIX, truncated: true };
}

function cellText(cell) {
  if (cell === null || cell === undefined) return "NULL";
  return String(cell).replace(/\r\n/g, "\\n").replace(/\n/g, "\\n").replace(/\r/g, "\\n");
}

export function formatDbResult({
  sql,
  columns,
  rows,
  maxRows = 200,
  maxChars = 65536,
  truncated: inputTruncated = false,
}) {
  const allRows = Array.isArray(rows) ? rows : [];
  const cols = Array.isArray(columns) ? columns : [];
  const rowLimit = Math.max(1, Number(maxRows) || 200);
  const shown = allRows.slice(0, rowLimit);
  let truncated = allRows.length > rowLimit || inputTruncated === true;

  const lines = [];
  lines.push(`SQL: ${String(sql ?? "").trim()}`);
  lines.push(`columns: ${cols.length ? cols.join(" | ") : "(none)"}`);
  if (!shown.length) {
    lines.push("rows: (no rows)");
  } else {
    for (const row of shown) {
      lines.push((Array.isArray(row) ? row : [row]).map(cellText).join(" | "));
    }
  }
  if (truncated) {
    lines.push(`… (${allRows.length - rowLimit} more rows truncated; maxRows=${rowLimit})`);
  }
  lines.push(`rowCount: ${shown.length}${truncated ? "+" : ""}`);

  const capped = capText(lines.join("\n"), maxChars);
  if (capped.truncated) truncated = true;
  return { text: capped.text, rowCount: shown.length, truncated };
}

export function formatExecResult(result, { maxChars = 65536 } = {}) {
  const r = result || {};
  const lines = [];
  if (r.error) lines.push(`error: ${r.error}`);
  if (r.cancelled) lines.push("status: cancelled");
  if (r.timedOut) lines.push("status: timed out");
  if (r.exitCode !== undefined && r.exitCode !== null) lines.push(`exitCode: ${r.exitCode}`);
  if (r.durationMs !== undefined && r.durationMs !== null) lines.push(`durationMs: ${r.durationMs}`);
  lines.push("stdout:");
  lines.push(r.stdout ? String(r.stdout).replace(/\s+$/, "") : "(empty)");
  lines.push("stderr:");
  lines.push(r.stderr ? String(r.stderr).replace(/\s+$/, "") : "(empty)");
  const capped = capText(lines.join("\n"), maxChars);
  return { text: capped.text, truncated: capped.truncated };
}
