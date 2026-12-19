import ExcelJS from "exceljs";

/** Builds an .xlsx file in the browser and starts the download. */
export async function downloadXlsx(
  rows: Record<string, unknown>[],
  columns: { key: string; title: string }[],
  filename: string,
  sheetName = "Export",
) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31) || "Export");
  sheet.addRow(columns.map((column) => column.title));
  sheet.getRow(1).font = { bold: true };
  for (const row of rows) {
    sheet.addRow(columns.map((column) => {
      const value = row[column.key];
      if (value == null) return "";
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
      if (typeof value === "object" && "hyperlink" in value && "text" in value) {
        const link = value as { text: string; hyperlink: string };
        return { text: link.text, hyperlink: link.hyperlink };
      }
      return String(value);
    }));
  }
  for (let index = 0; index < columns.length; index += 1) {
    sheet.getColumn(index + 1).width = Math.min(48, Math.max(12, columns[index]!.title.length + 2));
  }
  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer as ArrayBuffer], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename.endsWith(".xlsx") ? filename : `${filename}.xlsx`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
