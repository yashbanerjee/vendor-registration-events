import { uniqueStandSponsorTitleRows } from "@vmp/shared";
import ExcelJS from "exceljs";
import { contractorStatusLabel } from "./contractor-report";

const NAVY = "0F2C59";
const WHITE = "FFFFFF";
const INK = "1A2332";
const ZEBRA = "F4F7FB";
const LINE = "D7DEE8";
const BLUE = "1E40AF";
const BLUE_BG = "DBEAFE";
const STATUS_FILL: Record<string, { fg: string; bg: string }> = {
  CORRECTION_REQUESTED: { fg: "92400E", bg: "FEF3C7" },
  SUBMITTED_PENDING_REVIEW: { fg: "1E40AF", bg: "DBEAFE" },
  RESUBMITTED_PENDING_REVIEW: { fg: "6B21A8", bg: "F3E8FF" },
  APPROVED: { fg: "166534", bg: "DCFCE7" },
  REJECTED: { fg: "991B1B", bg: "FEE2E2" },
};

/** One sheet of rows as an .xlsx file. Empty cells stay empty. */
export async function rowsToXlsx(
  rows: Record<string, unknown>[],
  columns: string[],
  sheetName = "Export",
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "iktva Contractor Portal";
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31) || "Export", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  sheet.addRow(columns);
  const header = sheet.getRow(1);
  header.height = 24;
  header.eachCell((cell) => {
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: WHITE } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: NAVY } };
    cell.alignment = { vertical: "middle", wrapText: true };
  });
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: Math.max(columns.length, 1) } };

  const exportRows = uniqueStandSponsorTitleRows(rows, columns);
  exportRows.forEach((row, index) => {
    const excelRow = sheet.addRow(columns.map((column) => displayValue(column, row[column])));
    excelRow.height = 22;
    excelRow.eachCell((cell, colNumber) => {
      const title = columns[colNumber - 1] ?? "";
      const raw = row[title];
      cell.font = { name: "Calibri", size: 10, color: { argb: INK } };
      cell.alignment = { vertical: "middle", wrapText: true };
      cell.border = { bottom: { style: "hair", color: { argb: LINE } } };
      if (index % 2 === 1) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ZEBRA } };
      if (title === "Design received" && String(raw ?? "").toUpperCase() === "YES") {
        cell.value = "YES";
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BLUE_BG } };
        cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: BLUE } };
        cell.alignment = { vertical: "middle", horizontal: "center" };
      }
      if (title === "Status" && typeof raw === "string" && STATUS_FILL[raw]) {
        const paint = STATUS_FILL[raw]!;
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: paint.bg } };
        cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: paint.fg } };
        cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      }
    });
  });

  columns.forEach((column, index) => {
    let longest = column.length;
    for (const row of exportRows) longest = Math.max(longest, String(displayValue(column, row[column]) ?? "").length);
    sheet.getColumn(index + 1).width = Math.min(48, Math.max(14, longest + 2));
  });

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

function displayValue(column: string, value: unknown): string | number | boolean {
  if (value == null) return "";
  if (column === "Status" && typeof value === "string") return contractorStatusLabel(value);
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}
