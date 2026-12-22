import ExcelJS from "exceljs";
import { normalizeStandKey } from "@vmp/shared";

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
  amber: "92400E",
  amberBg: "FEF3C7",
  blue: "1E40AF",
  blueBg: "DBEAFE",
  purple: "6B21A8",
  purpleBg: "F3E8FF",
  green: "166534",
  greenBg: "DCFCE7",
  red: "991B1B",
  redBg: "FEE2E2",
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

const STATUS_FILL: Record<string, { fg: string; bg: string }> = {
  CORRECTION_REQUESTED: { fg: COLORS.amber, bg: COLORS.amberBg },
  SUBMITTED_PENDING_REVIEW: { fg: COLORS.blue, bg: COLORS.blueBg },
  RESUBMITTED_PENDING_REVIEW: { fg: COLORS.purple, bg: COLORS.purpleBg },
  APPROVED: { fg: COLORS.green, bg: COLORS.greenBg },
  REJECTED: { fg: COLORS.red, bg: COLORS.redBg },
};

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

function materialSubmitted(vendor: ContractorReportVendor) {
  const spec = vendor.materialSpecification;
  return Boolean(spec?.storageKey && (spec.status === "SUBMITTED" || spec.status === "REUPLOAD"));
}

function materialStatusLabel(status: string) {
  if (status === "REUPLOAD") return "Please upload again";
  if (status === "SUBMITTED") return "Submitted";
  return "";
}

function standSummary(vendor: ContractorReportVendor) {
  const stands = vendor.stands.length
    ? vendor.stands
    : [{ standNumber: vendor.standNumber, sponsorCompanyName: vendor.sponsorCompanyName }];
  return {
    standNumber: stands.map((stand) => stand.standNumber).filter(Boolean).join(", "),
    sponsorCompanyName: stands.map((stand) => stand.sponsorCompanyName).filter(Boolean).join(", "),
  };
}

export type ContractorReportAssignment = {
  status: string;
  vendor: {
    companyName: string;
    contactName: string;
    email: string;
    phone: string;
    standNumber: string;
    sponsorCompanyName: string;
  };
  vendorStand: { standNumber: string; sponsorCompanyName: string } | null;
};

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

function paintStatus(cell: ExcelJS.Cell, status: string) {
  const paint = STATUS_FILL[status];
  if (!paint) return;
  cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: paint.bg } };
  cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: paint.fg } };
  cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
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

/** Same workbook the client contractor report uses: overview, registered stands, and form submissions. */
export async function buildContractorReport(input: {
  orgName: string;
  vendors: ContractorReportVendor[];
  assignments: ContractorReportAssignment[];
  generatedAt?: Date;
  downloadOrigin?: string;
}) {
  const generatedAt = input.generatedAt ?? new Date();
  const { vendors, assignments } = input;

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

  const submittedAssignments = assignments.filter((row) => DESIGN_RECEIVED.has(row.status));
  const designSubmitted = submittedAssignments.length;
  const approvedCount = submittedAssignments.filter((row) => row.status === "APPROVED").length;
  const statusByStand = new Map<string, string>();
  for (const item of assignments) {
    const stand = item.vendorStand?.standNumber || item.vendor.standNumber || "";
    const key = normalizeStandKey(stand);
    if (!key) continue;
    const current = statusByStand.get(key);
    if (!current || DESIGN_RECEIVED.has(item.status)) statusByStand.set(key, item.status);
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "iktva Contractor Portal";
  workbook.created = generatedAt;
  workbook.modified = generatedAt;

  const overview = workbook.addWorksheet("Overview", {
    views: [{ showGridLines: false }],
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

  const materialRows = vendors
    .filter((vendor) => materialSubmitted(vendor))
    .slice()
    .sort((left, right) => left.companyName.localeCompare(right.companyName, undefined, { sensitivity: "base" }));
  const metrics = [
    { label: "Registered contractors", value: registeredRows.length, bg: COLORS.registeredBg, fg: COLORS.navy },
    { label: "Design submitted", value: designSubmitted, bg: COLORS.submittedBg, fg: COLORS.submitted },
    { label: "Approved", value: approvedCount, bg: COLORS.approvedBg, fg: COLORS.approved },
    { label: "Material specification submitted", value: materialRows.length, bg: COLORS.submittedBg, fg: COLORS.submitted },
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

  overview.getCell("B12").value = "Sheets in this workbook";
  overview.getCell("B12").font = { name: "Calibri", size: 12, bold: true, color: { argb: COLORS.navy } };
  const notes = [
    "1. Registered Contractors — one row per unique stand",
    "2. Form Submissions — contractor details, design received, and status",
    "3. Material Specifications — contractors who uploaded a material specification sheet",
    "Design received YES = design submitted · Material specification YES = sheet uploaded · Status colours: amber = needs changes · blue = waiting · purple = resubmitted · green = approved",
  ];
  notes.forEach((note, index) => {
    overview.getCell(13 + index, 2).value = note;
    overview.getCell(13 + index, 2).font = { name: "Calibri", size: 10, color: { argb: COLORS.muted } };
  });

  const registeredHeaders = [...CONTRACTOR_HEADERS, "Stand number", "Sponsor name", "Design received", "Material specification", "Registered on"];
  const registered = workbook.addWorksheet("Registered Contractors", {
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
    { width: 22 },
  ];
  addTitle(registered, "Registered Contractors", `${registeredRows.length} contractors  ·  ${fmtDate(generatedAt)}`, registeredHeaders.length);
  registered.getRow(4).values = registeredHeaders;
  paintHeader(registered, 4, registeredHeaders.length);
  registered.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: registeredHeaders.length } };
  registeredRows.forEach(({ vendor, stand }, index) => {
    const status = statusByStand.get(normalizeStandKey(stand.standNumber || "")) || "INVITED";
    const received = DESIGN_RECEIVED.has(status);
    const materialYes = materialSubmitted(vendor);
    const row = registered.getRow(5 + index);
    row.values = [
      vendor.companyName,
      vendor.contactName || "",
      vendor.email || "",
      vendor.phone || "",
      stand.standNumber || "",
      stand.sponsorCompanyName || "",
      received ? "YES" : "",
      materialYes ? "YES" : "",
      fmtDate(vendor.createdAt),
    ];
    row.height = 22;
    paintRow(row, registeredHeaders.length, index % 2 === 1);
    paintYes(row.getCell(7), received);
    paintYes(row.getCell(8), materialYes);
  });

  const submissionHeaders = [...CONTRACTOR_HEADERS, "Stand number", "Sponsor name", "Design received", "Status"];
  const submissions = workbook.addWorksheet("Form Submissions", {
    views: [{ state: "frozen", ySplit: 4, showGridLines: false }],
    properties: { tabColor: { argb: "2F75B5" } },
  });
  submissions.columns = [
    { width: 42 },
    { width: 24 },
    { width: 34 },
    { width: 20 },
    { width: 16 },
    { width: 38 },
    { width: 16 },
    { width: 32 },
  ];
  addTitle(
    submissions,
    "Form Submissions",
    `${designSubmitted} designs received  ·  ${approvedCount} approved  ·  ${fmtDate(generatedAt)}`,
    submissionHeaders.length,
  );
  submissions.getRow(4).values = submissionHeaders;
  paintHeader(submissions, 4, submissionHeaders.length);
  submissions.getRow(4).eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "2F75B5" } };
    cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  });
  submissions.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: submissionHeaders.length } };

  const ordered = [...submittedAssignments].sort((left, right) => {
    const leftApproved = left.status === "APPROVED" ? 0 : 1;
    const rightApproved = right.status === "APPROVED" ? 0 : 1;
    if (leftApproved !== rightApproved) return leftApproved - rightApproved;
    const leftStand = left.vendorStand?.standNumber || left.vendor.standNumber || "";
    const rightStand = right.vendorStand?.standNumber || right.vendor.standNumber || "";
    return leftStand.localeCompare(rightStand, undefined, { numeric: true, sensitivity: "base" });
  });

  ordered.forEach((item, index) => {
    const stand = item.vendorStand?.standNumber || item.vendor.standNumber || "";
    const sponsor = item.vendorStand?.sponsorCompanyName || item.vendor.sponsorCompanyName || "";
    const row = submissions.getRow(5 + index);
    row.values = [
      item.vendor.companyName,
      item.vendor.contactName || "",
      item.vendor.email || "",
      item.vendor.phone || "",
      stand,
      sponsor,
      "YES",
      contractorStatusLabel(item.status),
    ];
    row.height = 22;
    paintRow(row, submissionHeaders.length, index % 2 === 1);
    paintYes(row.getCell(7), true);
    paintStatus(row.getCell(8), item.status);
  });

  const materialHeaders = [...CONTRACTOR_HEADERS, "Stand number", "Sponsor name", "Status", "File", "Uploaded", "Download"];
  const materials = workbook.addWorksheet("Material Specifications", {
    views: [{ state: "frozen", ySplit: 4, showGridLines: false }],
    properties: { tabColor: { argb: COLORS.teal } },
  });
  materials.columns = [
    { width: 42 },
    { width: 24 },
    { width: 34 },
    { width: 20 },
    { width: 22 },
    { width: 36 },
    { width: 22 },
    { width: 42 },
    { width: 22 },
    { width: 16 },
  ];
  addTitle(materials, "Material Specifications", `${materialRows.length} submitted  ·  ${fmtDate(generatedAt)}`, materialHeaders.length);
  materials.getRow(4).values = materialHeaders;
  paintHeader(materials, 4, materialHeaders.length);
  materials.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: materialHeaders.length } };
  const downloadOrigin = (input.downloadOrigin || "").replace(/\/$/, "");
  materialRows.forEach((vendor, index) => {
    const spec = vendor.materialSpecification!;
    const stands = standSummary(vendor);
    const row = materials.getRow(5 + index);
    const downloadUrl = downloadOrigin && spec.id
      ? `${downloadOrigin}/api/v1/material-specifications/${spec.id}/file?disposition=attachment`
      : "";
    row.values = [
      vendor.companyName,
      vendor.contactName || "",
      vendor.email || "",
      vendor.phone || "",
      stands.standNumber,
      stands.sponsorCompanyName,
      materialStatusLabel(spec.status),
      spec.filename || "",
      fmtDate(spec.uploadedAt),
      downloadUrl ? { text: "Download", hyperlink: downloadUrl } : "",
    ];
    row.height = 22;
    paintRow(row, materialHeaders.length, index % 2 === 1);
    if (downloadUrl) {
      row.getCell(10).font = { name: "Calibri", size: 10, color: { argb: "1D4E89" }, underline: true };
    }
  });

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return {
    buffer,
    registeredContractors: registeredRows.length,
    designSubmitted,
    approved: approvedCount,
  };
}
