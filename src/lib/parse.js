// Formatting helpers shared by the server plugin's tools.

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

function redisArgText(arg) {
  const text = String(arg ?? "");
  if (text && !/[\s"\\\x00-\x1f\x7f]/.test(text)) return text;
  return JSON.stringify(text);
}

export function formatRedisResult({
  args,
  resultText,
  truncated: inputTruncated = false,
  maxChars = 65536,
}) {
  const list = Array.isArray(args) ? args : [];
  let truncated = inputTruncated === true;
  const lines = [`command: ${list.map(redisArgText).join(" ")}`];
  const value =
    resultText === undefined || resultText === null || resultText === ""
      ? "(nil)"
      : String(resultText);
  lines.push(`result: ${value}`);
  if (truncated) lines.push("… (output truncated)");
  const capped = capText(lines.join("\n"), maxChars);
  if (capped.truncated) truncated = true;
  return { text: capped.text, truncated };
}
