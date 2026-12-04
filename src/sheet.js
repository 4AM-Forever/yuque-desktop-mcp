import zlib from "node:zlib";

export function decodeSheetBody(body) {
  const outer = typeof body === "string" ? JSON.parse(body) : body;
  if (!outer || outer.format !== "lakesheet" || typeof outer.sheet !== "string") {
    throw new Error("不是可识别的 lakesheet 文档结构");
  }
  const json = zlib.inflateSync(Buffer.from(outer.sheet, "latin1")).toString("utf8");
  const sheets = JSON.parse(json);
  if (!Array.isArray(sheets)) throw new Error("lakesheet 的 sheet 数组无效");
  return { outer, sheets };
}

export function encodeSheetBody(outer, sheets) {
  const compressed = zlib.deflateSync(Buffer.from(JSON.stringify(sheets), "utf8")).toString("latin1");
  return JSON.stringify({ ...outer, sheet: compressed });
}

export function columnToIndex(letters) {
  const value = String(letters || "").toUpperCase();
  if (!/^[A-Z]+$/.test(value)) throw new Error(`无效列名：${letters}`);
  let index = 0;
  for (const ch of value) index = index * 26 + (ch.charCodeAt(0) - 64);
  return index - 1;
}

export function indexToColumn(index) {
  let value = Number(index) + 1;
  let out = "";
  while (value > 0) {
    const rem = (value - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    value = Math.floor((value - 1) / 26);
  }
  return out;
}

export function parseRange(range) {
  const match = /^\s*([A-Za-z]+)(\d+)(?:\s*:\s*([A-Za-z]+)(\d+))?\s*$/.exec(String(range || ""));
  if (!match) throw new Error(`无效区域：${range}，示例：A1 或 A1:C3`);
  const c1 = columnToIndex(match[1]);
  const r1 = Number(match[2]) - 1;
  const c2 = match[3] ? columnToIndex(match[3]) : c1;
  const r2 = match[4] ? Number(match[4]) - 1 : r1;
  return { r1, c1, r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
}

export function resolveSheet(sheets, ref) {
  if (ref === undefined || ref === null || ref === "") return sheets[0];
  if (typeof ref === "number") return sheets[ref];
  const byName = sheets.find((sheet) => sheet.name === ref);
  if (byName) return byName;
  const index = Number(ref);
  if (Number.isInteger(index) && sheets[index]) return sheets[index];
  throw new Error(`找不到工作表：${ref}`);
}

export function setCells(sheets, sheetRef, range, values) {
  const sheet = resolveSheet(sheets, sheetRef);
  const { r1, c1, r2, c2 } = parseRange(range);
  const rows = Array.isArray(values) ? values : [[values]];
  if (!rows.length || !rows.some((row) => Array.isArray(row))) {
    throw new Error("values 必须是二维数组，例如 [[\"A1\",\"B1\"],[\"A2\",\"B2\"]]");
  }
  const height = r2 - r1 + 1;
  const width = c2 - c1 + 1;
  if (rows.length > height || rows.some((row) => row.length > width)) {
    throw new Error(`values 超出区域 ${range} 的范围（${height} 行 x ${width} 列）`);
  }

  sheet.data = sheet.data || {};
  const changes = [];
  for (let rowOffset = 0; rowOffset < rows.length; rowOffset++) {
    for (let colOffset = 0; colOffset < rows[rowOffset].length; colOffset++) {
      const row = r1 + rowOffset;
      const col = c1 + colOffset;
      const keyRow = String(row);
      const keyCol = String(col);
      sheet.data[keyRow] = sheet.data[keyRow] || {};
      const previous = sheet.data[keyRow][keyCol];
      const value = rows[rowOffset][colOffset];
      sheet.data[keyRow][keyCol] = { ...(previous || {}), v: value, value };
      changes.push({
        cell: `${indexToColumn(col)}${row + 1}`,
        before: previous?.v ?? null,
        after: value,
      });
    }
  }
  return { sheet: sheet.name, range, changes };
}

export function replaceSheetData(sheets, sheetRef, values) {
  const sheet = resolveSheet(sheets, sheetRef);
  sheet.data = {};
  const rows = Array.isArray(values) ? values : [[values]];
  const height = Math.max(1, rows.length);
  const width = Math.max(1, ...rows.map((row) => (Array.isArray(row) ? row.length : 1)));
  const end = `${indexToColumn(width - 1)}${height}`;
  return setCells(sheets, sheet.name, `A1:${end}`, rows);
}

export function getCellValue(sheet, address) {
  const match = /^([A-Za-z]+)(\d+)$/.exec(String(address || ""));
  if (!match) return null;
  const col = columnToIndex(match[1]);
  const row = Number(match[2]) - 1;
  const cell = sheet?.data?.[String(row)]?.[String(col)];
  return cell?.v ?? cell?.value ?? null;
}

export function summarizeSheet(sheets) {
  return sheets.map((sheet) => ({
    name: sheet.name,
    rows: sheet.rowCount ?? null,
    cols: sheet.colCount ?? null,
    cells: Object.values(sheet.data || {}).reduce((sum, row) => sum + Object.keys(row || {}).length, 0),
  }));
}
