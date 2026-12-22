// Database operation output formatting for the GUI runtime.

function formatDbRows(columns, rows) {
  const cols = Array.isArray(columns) ? columns.map((c) => String(c)) : [];
  const list = Array.isArray(rows) ? rows : [];
  if (!cols.length && !list.length) return "";
  const lines = [];
  if (cols.length) lines.push(cols.join("\t"));
  for (const row of list) {
    const cells = Array.isArray(row) ? row : [];
    lines.push(cells.map((cell) => (cell === null || cell === undefined ? "NULL" : String(cell))).join("\t"));
  }
  return lines.join("\n") + "\n";
}

module.exports = { formatDbRows };
