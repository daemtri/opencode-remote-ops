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

export function formatSshTransferResult({
  action,
  localPath,
  remotePath,
  result,
  maxChars = 65536,
} = {}) {
  const r = result && typeof result === "object" ? result : {};
  const upload = action === "ssh_upload";
  const lp = String(r.localPath || localPath || "");
  const rp = String(r.remotePath || remotePath || "");
  const lines = [];
  if (r.error) lines.push(`error: ${r.error}`);
  if (r.cancelled) lines.push("status: cancelled");
  if (r.timedOut) lines.push("status: timed out");
  if (r.exitCode !== undefined && r.exitCode !== null) lines.push(`exitCode: ${r.exitCode}`);
  if (r.durationMs !== undefined && r.durationMs !== null) {
    lines.push(`durationMs: ${r.durationMs}`);
  }
  const succeeded =
    !r.error &&
    !r.cancelled &&
    !r.timedOut &&
    (r.exitCode === 0 || r.exitCode === undefined || r.exitCode === null);
  if (!r.error && !r.cancelled && !r.timedOut) {
    if (upload) {
      lines.push(`${succeeded ? "uploaded" : "upload"}: ${lp} -> ${rp}`);
    } else {
      lines.push(`${succeeded ? "downloaded" : "download"}: ${rp} -> ${lp}`);
    }
  }
  if (r.stdout) {
    lines.push("stdout:");
    lines.push(String(r.stdout).replace(/\s+$/, ""));
  }
  if (r.stderr) {
    lines.push("stderr:");
    lines.push(String(r.stderr).replace(/\s+$/, ""));
  }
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

function s3Field(value, fallback = "") {
  if (value === undefined || value === null) return fallback;
  return String(value);
}

function s3Number(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function formatS3Result({
  action,
  result,
  truncated: inputTruncated = false,
  maxChars = 65536,
} = {}) {
  const r = result && typeof result === "object" && !Array.isArray(result) ? result : {};
  const act = String(action ?? "");
  let truncated = inputTruncated === true;
  const lines = [];
  if (act === "list") {
    const objects = Array.isArray(r.objects) ? r.objects : [];
    lines.push(`objects: ${objects.length}`);
    for (const raw of objects) {
      const o = raw && typeof raw === "object" ? raw : {};
      lines.push(
        `${s3Field(o.key)} | ${s3Number(o.size)} | ${s3Field(o.lastModified)} | ${s3Field(o.etag)}`
      );
    }
    const listTruncated = r.isTruncated === true;
    if (listTruncated || inputTruncated) {
      truncated = true;
      lines.push("truncated: true");
      const next = s3Field(r.nextStartAfter);
      if (listTruncated && next) lines.push(`nextStartAfter: ${next}`);
    }
  } else if (act === "stat") {
    lines.push(`key: ${s3Field(r.key)}`);
    lines.push(`size: ${s3Number(r.size)}`);
    lines.push(`type: ${s3Field(r.type)}`);
    lines.push(`etag: ${s3Field(r.etag)}`);
    lines.push(`lastModified: ${s3Field(r.lastModified)}`);
    if (inputTruncated) lines.push("truncated: true");
  } else if (act === "read") {
    const binary = r.binary === true;
    const readTruncated = r.truncated === true || inputTruncated === true;
    if (readTruncated) truncated = true;
    lines.push(`key: ${s3Field(r.key)}`);
    lines.push(`offset: ${s3Number(r.offset)}`);
    lines.push(`bytes: ${s3Number(r.bytesRead)}`);
    lines.push(`binary: ${binary}`);
    lines.push(`truncated: ${readTruncated}`);
    if (binary) {
      lines.push(`hex: ${s3Field(r.hex, "0x") || "0x"}`);
    } else {
      lines.push("text:");
      lines.push(s3Field(r.text));
    }
  } else if (act === "write") {
    lines.push(`key: ${s3Field(r.key)}`);
    lines.push(`bytesWritten: ${s3Number(r.bytesWritten)}`);
    const contentType = s3Field(r.contentType);
    if (contentType) lines.push(`contentType: ${contentType}`);
    if (inputTruncated) lines.push("truncated: true");
  } else if (act === "delete") {
    lines.push(`deleted: ${s3Field(r.key)}`);
    if (inputTruncated) lines.push("truncated: true");
  } else if (act === "presign") {
    lines.push(`key: ${s3Field(r.key)}`);
    lines.push(`method: ${s3Field(r.method)}`);
    lines.push(`expiresIn: ${s3Number(r.expiresIn)}`);
    lines.push(`url: ${s3Field(r.url)}`);
    if (inputTruncated) lines.push("truncated: true");
  } else {
    try {
      lines.push(JSON.stringify(r));
    } catch {
      lines.push(String(r));
    }
  }
  const capped = capText(lines.join("\n"), maxChars);
  if (capped.truncated) truncated = true;
  return { text: capped.text, truncated };
}
