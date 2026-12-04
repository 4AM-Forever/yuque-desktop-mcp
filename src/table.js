export function parseTableDoc(body) {
  const outer = typeof body === "string" ? JSON.parse(body) : body;
  if (!outer || outer.format !== "laketable" || !Array.isArray(outer.sheet) || !outer.sheet.length) {
    throw new Error("不是可识别的 laketable 文档结构");
  }
  const sheet = outer.sheet[0];
  const viewId = sheet.activeView || sheet.defaultView;
  const view = sheet.views?.[viewId];
  if (!view) throw new Error("laketable 缺少视图数据");
  return {
    outer,
    sheet,
    view,
    sheetId: outer.sheetId || sheet.id,
    viewId,
    columns: sheet.columns || [],
  };
}

export function resolveColumn(columns, key) {
  const column = columns.find((item) => item.id === key || item.name === key);
  if (!column) {
    throw new Error(`未知字段：${key}；可用字段：${columns.map((item) => item.name).join("、")}`);
  }
  return column;
}

export function mapRows(rows, columns) {
  return rows.map((row) => {
    const data = {};
    for (const [key, value] of Object.entries(row)) {
      const column = resolveColumn(columns, key);
      data[column.id] = value;
    }
    return { data };
  });
}

export function parseRecord(record) {
  let data = record?.data;
  if (typeof data === "string") {
    try {
      data = JSON.parse(data);
    } catch {
      data = {};
    }
  }
  return { ...record, data: data && typeof data === "object" ? data : {} };
}

export function recordToObject(record, columns) {
  const names = new Map(columns.map((column) => [column.id, column.name]));
  const output = {};
  for (const [id, value] of Object.entries(record?.data || {})) {
    output[names.get(id) || id] = value;
  }
  return output;
}

export function summarizeColumns(columns) {
  return columns.map((column) => `${column.name}（${column.type || "text"}）`);
}
