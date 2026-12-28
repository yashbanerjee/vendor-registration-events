/** ExcelJS returns plain text for ordinary cells and objects for rich text, links, and formulas. */
export function sheetCellText(value: unknown): string {
  if (value == null || value === "") return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString().slice(0, 10);
  if (Array.isArray(value)) return value.map((item) => sheetCellText(item)).join("");
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.richText)) {
      return record.richText.map((part) => {
        if (part && typeof part === "object" && "text" in part) return sheetCellText((part as { text?: unknown }).text);
        return sheetCellText(part);
      }).join("");
    }
    if (record.result != null && record.result !== "") return sheetCellText(record.result);
    if ("text" in record) return sheetCellText(record.text);
    if (typeof record.hyperlink === "string") return record.hyperlink;
    if (typeof record.error === "string") return record.error;
  }
  return "";
}
