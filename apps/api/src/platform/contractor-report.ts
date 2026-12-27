import ExcelJS from "exceljs";
import { formSchemaDefinition, normalizeStandKey } from "@vmp/shared";

const COLORS = {
  navy: "0F2C59",
  teal: "14919B",
  white: "FFFFFF",
  ink: "1A2332",
  muted: "5B6B7C",
  line: "D7DEE8",
  zebra: "F4F7FB",
  registeredBg: "F3F4F6",
  submittedBg: "E8F1FB",
  submitted: "1D4E89",
  approvedBg: "E5F6EC",
  approved: "166534",
  blue: "1E40AF",
  blueBg: "DBEAFE",
};

export const CONTRACTOR_STATUS_LABEL: Record<string, string> = {
  INVITED: "Not started",
  IN_PROGRESS: "Started — incomplete",
  SUBMITTED_PENDING_REVIEW: "Waiting for review",
  RESUBMITTED_PENDING_REVIEW: "Resubmitted — waiting for review",
  CORRECTION_REQUESTED: "Re-request (needs changes)",
  APPROVED: "Approved",
  REJECTED: "Rejected",
};

export const DESIGN_RECEIVED = new Set([
  "SUBMITTED_PENDING_REVIEW",
  "RESUBMITTED_PENDING_REVIEW",
  "CORRECTION_REQUESTED",
  "APPROVED",
  "REJECTED",
]);

const CONTRACTOR_HEADERS = ["Contractor company name", "Contractor name", "Email", "Mobile number"] as const;

export type ContractorReportVendor = {
  id?: string;
  companyName: string;
  contactName: string;
  email: string;
  phone: string;
  standNumber: string;
  sponsorCompanyName: string;
  createdAt: Date;
  stands: { standNumber: string; sponsorCompanyName: string }[];
  materialSpecification?: {
    id: string;
    status: string;
    filename: string;
    uploadedAt: Date | null;
    storageKey: string;
  } | null;
};

export type ApprovedDesignDocument = {
  vendor: {
    standNumber: string;
    stands: { standNumber: string }[];
  };
  assignment: { vendorStand: { standNumber: string } | null } | null;
};

/** Field ids for the 3D render upload on every saved form version. */
export function render3dFieldIds(schemas: unknown[]) {
  const ids = new Set<string>();
  for (const schema of schemas) {
    const parsed = formSchemaDefinition.safeParse(schema);
    if (!parsed.success) continue;
    for (const field of parsed.data.fields) {
      if (field.key === "renders_3d") ids.add(field.id);
    }
  }
  return [...ids];
}

/** Stands whose 3D / design file an admin has approved. */
export function approvedDesignStandKeys(documents: ApprovedDesignDocument[]) {
  const keys = new Set<string>();
  for (const row of documents) {
    const stands = row.assignment?.vendorStand
      ? [row.assignment.vendorStand.standNumber]
      : row.vendor.stands.length
        ? row.vendor.stands.map((stand) => stand.standNumber)
        : [row.vendor.standNumber];
    for (const stand of stands) {
      const key = normalizeStandKey(stand || "");
      if (key) keys.add(key);
    }
  }
  return [...keys];
}

export function contractorStatusLabel(code: string) {
  if (!code) return "";
  return CONTRACTOR_STATUS_LABEL[code] ?? code.replaceAll("_", " ").toLowerCase().replace(/^\w/, (letter) => letter.toUpperCase());
}

function paintYes(cell: ExcelJS.Cell, yes: boolean) {
  cell.alignment = { vertical: "middle", horizontal: "center" };
  if (!yes) {
    cell.value = "";
    return;
  }
  cell.value = "YES";
  cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.blueBg } };
  cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: COLORS.blue } };
}

function fmtDate(value: Date | null | undefined) {
  if (!value) return "";
  return value.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function paintHeader(sheet: ExcelJS.Worksheet, rowNumber: number, columns: number) {
  const row = sheet.getRow(rowNumber);
  row.height = 24;
  for (let col = 1; col <= columns; col += 1) {
    const cell = row.getCell(col);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.navy } };
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: COLORS.white } };
    cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
  }
}

function paintRow(row: ExcelJS.Row, columns: number, zebra: boolean) {
  for (let col = 1; col <= columns; col += 1) {
    const cell = row.getCell(col);
    cell.font = { name: "Calibri", size: 10, color: { argb: COLORS.ink } };
    cell.alignment = { vertical: "middle", wrapText: true };
    cell.border = { bottom: { style: "hair", color: { argb: COLORS.line } } };
    if (zebra) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.zebra } };
  }
}

function addTitle(sheet: ExcelJS.Worksheet, title: string, subtitle: string, columns: number) {
  sheet.mergeCells(1, 1, 1, columns);
  sheet.getCell(1, 1).value = title;
  sheet.getCell(1, 1).font = { name: "Calibri", size: 18, bold: true, color: { argb: COLORS.navy } };
  sheet.getRow(1).height = 28;
  sheet.mergeCells(2, 1, 2, columns);
  sheet.getCell(2, 1).value = subtitle;
  sheet.getCell(2, 1).font = { name: "Calibri", size: 10, color: { argb: COLORS.muted } };
  for (let col = 1; col <= columns; col += 1) {
    sheet.getCell(3, col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.teal } };
  }
  sheet.getRow(3).height = 4;
}

/** Same workbook the client contractor report uses: overview and contractors. */
export async function buildContractorReport(input: {
  orgName: string;
  vendors: ContractorReportVendor[];
  submittedStandKeys?: string[];
  approvedStandKeys?: string[];
  generatedAt?: Date;
  downloadOrigin?: string;
}) {
  const generatedAt = input.generatedAt ?? new Date();
  const { vendors } = input;
  const submittedStands = new Set((input.submittedStandKeys ?? []).map((stand) => normalizeStandKey(stand)).filter(Boolean));
  const approvedStands = new Set((input.approvedStandKeys ?? []).map((stand) => normalizeStandKey(stand)).filter(Boolean));

  type RegisteredRow = {
    vendor: ContractorReportVendor;
    stand: { standNumber: string; sponsorCompanyName: string };
  };
  const expanded: RegisteredRow[] = vendors
    .slice()
    .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime())
    .flatMap((vendor) => {
      const stands =
        vendor.stands.length > 0
          ? vendor.stands.map((stand) => ({
              standNumber: stand.standNumber,
              sponsorCompanyName: stand.sponsorCompanyName,
            }))
          : (() => {
              const standParts = (vendor.standNumber || "").split(/[;,]/).map((part) => part.trim()).filter(Boolean);
              const sponsorParts = (vendor.sponsorCompanyName || "").split(/[;,]/).map((part) => part.trim()).filter(Boolean);
              if (!standParts.length) return [{ standNumber: "", sponsorCompanyName: sponsorParts[0] || "" }];
              return standParts.map((standNumber, index) => ({
                standNumber,
                sponsorCompanyName: sponsorParts[index] ?? sponsorParts[0] ?? "",
              }));
            })();
      return stands.map((stand) => ({ vendor, stand }));
    });

  const seen = new Set<string>();
  const registeredRows: RegisteredRow[] = [];
  for (const row of expanded) {
    const key = normalizeStandKey(row.stand.standNumber || "");
    if (!key) {
      registeredRows.push(row);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    registeredRows.push(row);
  }
  registeredRows.sort((left, right) => {
    const company = left.vendor.companyName.localeCompare(right.vendor.companyName, undefined, { sensitivity: "base" });
    if (company) return company;
    return (left.stand.standNumber || "").localeCompare(right.stand.standNumber || "", undefined, { sensitivity: "base" });
  });

  const designReceived = (standNumber: string) => {
    const standKey = normalizeStandKey(standNumber || "");
    return submittedStands.has(standKey) || approvedStands.has(standKey);
  };
  const designSubmitted = registeredRows.filter((row) => designReceived(row.stand.standNumber || "")).length;
  const approvedStandCount = registeredRows.filter((row) => approvedStands.has(normalizeStandKey(row.stand.standNumber || ""))).length;
  const approvedCount = approvedStandCount;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "iktva Contractor Portal";
  workbook.created = generatedAt;
  workbook.modified = generatedAt;

  const overview = workbook.addWorksheet("Overview", {
    views: [{ showGridLines: true }],
    properties: { tabColor: { argb: COLORS.navy } },
  });
  overview.columns = [{ width: 3 }, { width: 42 }, { width: 16 }, { width: 28 }];
  overview.mergeCells("B2:D2");
  overview.getCell("B2").value = "iktva 2027 — Contractor Report";
  overview.getCell("B2").font = { name: "Calibri", size: 22, bold: true, color: { argb: COLORS.navy } };
  overview.getRow(2).height = 34;
  overview.mergeCells("B3:D3");
  overview.getCell("B3").value = `${input.orgName}  ·  Generated ${fmtDate(generatedAt)}`;
  overview.getCell("B3").font = { name: "Calibri", size: 11, color: { argb: COLORS.muted } };
  for (let col = 2; col <= 4; col += 1) {
    overview.getCell(4, col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.teal } };
  }
  overview.getRow(4).height = 5;

  const metrics = [
    { label: "Registered contractors", value: registeredRows.length, bg: COLORS.registeredBg, fg: COLORS.navy },
    { label: "Design submitted", value: designSubmitted, bg: COLORS.submittedBg, fg: COLORS.submitted },
    { label: "Approved", value: approvedCount, bg: COLORS.approvedBg, fg: COLORS.approved },
  ];
  metrics.forEach((metric, index) => {
    const rowNumber = 6 + index;
    overview.getRow(rowNumber).height = 26;
    const label = overview.getCell(rowNumber, 2);
    label.value = metric.label;
    label.font = { name: "Calibri", size: 12, color: { argb: COLORS.ink } };
    label.fill = { type: "pattern", pattern: "solid", fgColor: { argb: metric.bg } };
    label.alignment = { vertical: "middle" };
    const value = overview.getCell(rowNumber, 3);
    value.value = metric.value;
    value.font = { name: "Calibri", size: 16, bold: true, color: { argb: metric.fg } };
    value.fill = { type: "pattern", pattern: "solid", fgColor: { argb: metric.bg } };
    value.alignment = { vertical: "middle", horizontal: "center" };
  });

  overview.getCell("B11").value = "Sheets in this workbook";
  overview.getCell("B11").font = { name: "Calibri", size: 12, bold: true, color: { argb: COLORS.navy } };
  const notes = [
    "1. Contractors — one row per unique stand",
    "Design received YES = 3D render design submitted, or the stand has an approved design · Verified YES = stand has an approved design · Approved counts each stand once",
  ];
  notes.forEach((note, index) => {
    overview.getCell(12 + index, 2).value = note;
    overview.getCell(12 + index, 2).font = { name: "Calibri", size: 10, color: { argb: COLORS.muted } };
  });

  const registeredHeaders = [...CONTRACTOR_HEADERS, "Stand number", "Sponsor name", "Design received", "Registered on", "Verified"];
  const registered = workbook.addWorksheet("Contractors", {
    views: [{ state: "frozen", ySplit: 4, showGridLines: false }],
    properties: { tabColor: { argb: COLORS.teal } },
  });
  registered.columns = [
    { width: 42 },
    { width: 24 },
    { width: 34 },
    { width: 20 },
    { width: 16 },
    { width: 36 },
    { width: 16 },
    { width: 22 },
    { width: 14 },
  ];
  addTitle(registered, "Contractors", `${registeredRows.length} contractors  ·  ${fmtDate(generatedAt)}`, registeredHeaders.length);
  registered.getRow(4).values = registeredHeaders;
  paintHeader(registered, 4, registeredHeaders.length);
  registered.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: registeredHeaders.length } };
  registeredRows.forEach(({ vendor, stand }, index) => {
    const standKey = normalizeStandKey(stand.standNumber || "");
    const verified = approvedStands.has(standKey);
    const received = submittedStands.has(standKey) || verified;
    const row = registered.getRow(5 + index);
    row.values = [
      vendor.companyName,
      vendor.contactName || "",
      vendor.email || "",
      vendor.phone || "",
      stand.standNumber || "",
      stand.sponsorCompanyName || "",
      received ? "YES" : "",
      fmtDate(vendor.createdAt),
      verified ? "YES" : "",
    ];
    row.height = 22;
    paintRow(row, registeredHeaders.length, index % 2 === 1);
    paintYes(row.getCell(7), received);
    paintYes(row.getCell(9), verified);
  });

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return {
    buffer,
    registeredContractors: registeredRows.length,
    designSubmitted,
    approved: approvedCount,
  };
}
