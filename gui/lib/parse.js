// Database output parsers (CommonJS mirror of src/lib/parse.js for the GUI
// runtime).

function parseMysqlBatch(stdout) {
  const text = String(stdout ?? "").replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!text) return { columns: [], rows: [] };
  const lines = text.split("\n");
  const columns = lines[0].split("\t");
  const rows = lines.slice(1).map((line) => line.split("\t"));
  return { columns, rows };
}

function parsePsqlCsv(stdout) {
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

module.exports = { parseMysqlBatch, parsePsqlCsv, formatDbRows };
