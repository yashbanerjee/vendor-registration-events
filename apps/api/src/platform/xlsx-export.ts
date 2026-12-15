import ExcelJS from "exceljs";

/** One sheet of rows as an .xlsx file. Empty cells stay empty. */
export async function rowsToXlsx(
  rows: Record<string, unknown>[],
  columns: string[],
  sheetName = "Export",
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31) || "Export");
  sheet.addRow(columns);
  const header = sheet.getRow(1);
  header.font = { bold: true };
  for (const row of rows) {
    sheet.addRow(columns.map((column) => cellValue(row[column])));
  }
  for (let index = 0; index < columns.length; index += 1) {
    const width = Math.min(48, Math.max(12, columns[index]!.length + 2));
    sheet.getColumn(index + 1).width = width;
  }
  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

function cellValue(value: unknown): string | number | boolean {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}
