import { uniqueStandSponsorRows } from "@vmp/shared";
import ExcelJS from "exceljs";

const NAVY = "0F2C59";
const WHITE = "FFFFFF";
const INK = "1A2332";
const ZEBRA = "F4F7FB";
const LINE = "D7DEE8";
const BLUE = "1E40AF";
const BLUE_BG = "DBEAFE";

const STATUS_LABEL: Record<string, string> = {
  INVITED: "Not started",
  IN_PROGRESS: "Started — incomplete",
  SUBMITTED_PENDING_REVIEW: "Waiting for review",
  RESUBMITTED_PENDING_REVIEW: "Resubmitted — waiting for review",
  CORRECTION_REQUESTED: "Re-request (needs changes)",
  APPROVED: "Approved",
  REJECTED: "Rejected",
};

const STATUS_FILL: Record<string, { fg: string; bg: string }> = {
  CORRECTION_REQUESTED: { fg: "92400E", bg: "FEF3C7" },
  SUBMITTED_PENDING_REVIEW: { fg: "1E40AF", bg: "DBEAFE" },
  RESUBMITTED_PENDING_REVIEW: { fg: "6B21A8", bg: "F3E8FF" },
  APPROVED: { fg: "166534", bg: "DCFCE7" },
  REJECTED: { fg: "991B1B", bg: "FEE2E2" },
};

function statusCode(value: unknown) {
  return typeof value === "string" ? value : "";
}

/** Builds a simple coloured .xlsx file in the browser and starts the download. */
export async function downloadXlsx(
  rows: Record<string, unknown>[],
  columns: { key: string; title: string }[],
  filename: string,
  sheetName = "Export",
) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "iktva Contractor Portal";
  const sheet = workbook.addWorksheet(sheetName.slice(0, 31) || "Export", {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  sheet.addRow(columns.map((column) => column.title));
  const header = sheet.getRow(1);
  header.height = 24;
  header.eachCell((cell) => {
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: WHITE } };
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: NAVY } };
    cell.alignment = { vertical: "middle", wrapText: true };
  });
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

  const exportRows = uniqueStandSponsorRows(rows, columns);
  for (const [index, row] of exportRows.entries()) {
    const excelRow = sheet.addRow(columns.map((column) => {
      const value = row[column.key];
      if (value == null) return "";
      if (column.title === "Status" && typeof value === "string") return STATUS_LABEL[value] ?? value;
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
      if (typeof value === "object" && "hyperlink" in value && "text" in value) {
        const link = value as { text: string; hyperlink: string };
        return { text: link.text, hyperlink: link.hyperlink };
      }
      return String(value);
    }));
    excelRow.height = 22;
    excelRow.eachCell((cell, colNumber) => {
      const column = columns[colNumber - 1];
      const raw = column ? row[column.key] : "";
      cell.font = { name: "Calibri", size: 10, color: { argb: INK } };
      cell.alignment = { vertical: "middle", wrapText: true };
      cell.border = { bottom: { style: "hair", color: { argb: LINE } } };
      if (index % 2 === 1) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: ZEBRA } };
      if (column?.title === "Design received" && String(raw ?? "").toUpperCase() === "YES") {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: BLUE_BG } };
        cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: BLUE } };
        cell.alignment = { vertical: "middle", horizontal: "center" };
      }
      const code = statusCode(raw);
      if (column?.title === "Status" && STATUS_FILL[code]) {
        const paint = STATUS_FILL[code]!;
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: paint.bg } };
        cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: paint.fg } };
        cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
      }
      if (typeof cell.value === "object" && cell.value && "hyperlink" in cell.value) {
        cell.font = { name: "Calibri", size: 10, color: { argb: "1D4E89" }, underline: true };
      }
    });
  }
  for (let index = 0; index < columns.length; index += 1) {
    sheet.getColumn(index + 1).width = Math.min(48, Math.max(14, columns[index]!.title.length + 4));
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
