/**
 * Styled Excel: contractors who uploaded / submitted 3D render designs.
 *
 *   npx tsx --env-file=.env scripts/export-3d-render-submitters.ts
 */
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const COLORS = {
  navy: "0F2C59",
  teal: "0D7377",
  accent: "14919B",
  white: "FFFFFF",
  ink: "1A2332",
  muted: "5B6B7C",
  border: "D7DEE8",
  zebra: "EEF3F8",
  green: "166534",
  greenBg: "DCFCE7",
  amber: "92400E",
  amberBg: "FEF3C7",
  blue: "1E40AF",
  blueBg: "DBEAFE",
  slate: "334155",
  slateBg: "F1F5F9",
  purple: "6B21A8",
  purpleBg: "F3E8FF",
};

const STATUS_LABEL: Record<string, string> = {
  INVITED: "Invited",
  IN_PROGRESS: "In progress",
  SUBMITTED_PENDING_REVIEW: "Waiting for review",
  RESUBMITTED_PENDING_REVIEW: "Resubmitted — waiting for review",
  CORRECTION_REQUESTED: "Re-request (needs changes)",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  EXPIRED: "Expired",
};

const STATUS_FILL: Record<string, { fg: string; bg: string }> = {
  CORRECTION_REQUESTED: { fg: COLORS.amber, bg: COLORS.amberBg },
  SUBMITTED_PENDING_REVIEW: { fg: COLORS.blue, bg: COLORS.blueBg },
  RESUBMITTED_PENDING_REVIEW: { fg: COLORS.purple, bg: COLORS.purpleBg },
  APPROVED: { fg: COLORS.green, bg: COLORS.greenBg },
  IN_PROGRESS: { fg: COLORS.teal, bg: "CCFBF1" },
};

const SUBMITTED = new Set([
  "SUBMITTED_PENDING_REVIEW",
  "RESUBMITTED_PENDING_REVIEW",
  "APPROVED",
  "REJECTED",
  "CORRECTION_REQUESTED",
]);

const rawOrigin = (process.env.SAMPLE_MAIL_ORIGIN || process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(
  /\/$/,
  "",
);
const PUBLIC_ORIGIN = /localhost|127\.0\.0\.1/i.test(rawOrigin) ? "https://iktva.raa-controldeck.com" : rawOrigin;

type Drawing = {
  documentId: string;
  filename: string;
  downloadUrl: string;
  previewUrl: string;
};

type Row = {
  assignmentId: string;
  companyName: string;
  contactName: string;
  email: string;
  phone: string;
  standNumber: string;
  sponsor: string;
  status: string;
  submittedAt: Date | null;
  drawings: Drawing[];
};

function drawingUrl(documentId: string, disposition: "inline" | "attachment") {
  return `${PUBLIC_ORIGIN}/api/v1/documents/${documentId}/content?disposition=${disposition}`;
}

function label(code: string) {
  return STATUS_LABEL[code] ?? code.replaceAll("_", " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
}

function fmtDate(value: Date | null) {
  if (!value) return "";
  return value.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function hasUpload(value: unknown): boolean {
  if (!value) return false;
  if (Array.isArray(value)) return value.some(hasUpload);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.documentId === "string" && record.documentId) return true;
    return Object.values(record).some(hasUpload);
  }
  return false;
}

function collectDrawingsFromAnswer(value: unknown, out: Drawing[]) {
  if (!value) return;
  if (Array.isArray(value)) {
    for (const item of value) collectDrawingsFromAnswer(item, out);
    return;
  }
  if (typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  const documentId = typeof record.documentId === "string" ? record.documentId : "";
  if (documentId) {
    if (!out.some((item) => item.documentId === documentId)) {
      out.push({
        documentId,
        filename: typeof record.filename === "string" && record.filename.trim() ? record.filename : "3D render",
        downloadUrl: drawingUrl(documentId, "attachment"),
        previewUrl: drawingUrl(documentId, "inline"),
      });
    }
    return;
  }
  Object.values(record).forEach((item) => collectDrawingsFromAnswer(item, out));
}

function applyHeaderRow(sheet: ExcelJS.Worksheet, rowNumber: number, columns: number) {
  const row = sheet.getRow(rowNumber);
  row.height = 28;
  for (let col = 1; col <= columns; col += 1) {
    const cell = row.getCell(col);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.navy } };
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: COLORS.white } };
    cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    cell.border = { bottom: { style: "thin", color: { argb: COLORS.accent } } };
  }
}

function styleDataRow(row: ExcelJS.Row, columns: number, zebra: boolean) {
  row.height = 22;
  for (let col = 1; col <= columns; col += 1) {
    const cell = row.getCell(col);
    cell.font = { name: "Calibri", size: 10, color: { argb: COLORS.ink } };
    cell.alignment = { vertical: "middle", wrapText: true };
    if (zebra) {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.zebra } };
    }
    cell.border = { bottom: { style: "hair", color: { argb: COLORS.border } } };
  }
}

function paintStatus(cell: ExcelJS.Cell, status: string) {
  const paint = STATUS_FILL[status];
  if (!paint) return;
  cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: paint.bg } };
  cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: paint.fg } };
  cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
}

function addTitleBlock(sheet: ExcelJS.Worksheet, title: string, subtitle: string, columns: number) {
  sheet.mergeCells(1, 1, 1, columns);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = title;
  titleCell.font = { name: "Calibri", size: 18, bold: true, color: { argb: COLORS.navy } };
  titleCell.alignment = { vertical: "middle", horizontal: "left" };
  sheet.getRow(1).height = 32;

  sheet.mergeCells(2, 1, 2, columns);
  const sub = sheet.getCell(2, 1);
  sub.value = subtitle;
  sub.font = { name: "Calibri", size: 10, color: { argb: COLORS.muted } };
  sub.alignment = { vertical: "middle" };
  sheet.getRow(2).height = 18;

  for (let col = 1; col <= columns; col += 1) {
    sheet.getCell(3, col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.accent } };
  }
  sheet.getRow(3).height = 4;
}

function excelQuote(value: string) {
  return value.replace(/"/g, '""');
}

function hyperlinkFormula(url: string, labelText: string) {
  return {
    formula: `HYPERLINK("${excelQuote(url)}","${excelQuote(labelText)}")`,
    result: labelText,
  };
}

function writeSheet(sheet: ExcelJS.Worksheet, title: string, subtitle: string, rows: Row[]) {
  const headers = [
    "#",
    "Contractor company",
    "Contact name",
    "Stand number",
    "Sponsor / exhibitor",
    "Form status",
    "3D render file",
    "Drawing link",
    "Download link",
    "Email",
    "Phone",
    "Submitted at",
  ];
  addTitleBlock(sheet, title, subtitle, headers.length);
  sheet.getRow(4).values = headers;
  applyHeaderRow(sheet, 4, headers.length);
  sheet.views = [{ state: "frozen", ySplit: 4, xSplit: 2 }];

  // One Excel row per drawing so every link is clickable.
  const excelRows: Array<{ item: Row; drawing: Drawing | null }> = [];
  for (const item of rows) {
    if (!item.drawings.length) {
      excelRows.push({ item, drawing: null });
      continue;
    }
    for (const drawing of item.drawings) excelRows.push({ item, drawing });
  }

  excelRows.forEach(({ item, drawing }, index) => {
    const row = sheet.getRow(5 + index);
    row.values = [
      index + 1,
      item.companyName,
      item.contactName,
      item.standNumber,
      item.sponsor,
      label(item.status),
      drawing?.filename || "",
      drawing ? drawing.previewUrl : "",
      drawing ? drawing.downloadUrl : "",
      item.email,
      item.phone,
      fmtDate(item.submittedAt),
    ];
    styleDataRow(row, headers.length, index % 2 === 1);
    paintStatus(row.getCell(6), item.status);

    if (drawing) {
      const fileCell = row.getCell(7);
      fileCell.value = hyperlinkFormula(drawing.previewUrl, drawing.filename);
      fileCell.font = { name: "Calibri", size: 10, color: { argb: COLORS.blue }, underline: true };

      const openCell = row.getCell(8);
      openCell.value = hyperlinkFormula(drawing.previewUrl, drawing.previewUrl);
      openCell.font = { name: "Calibri", size: 9, color: { argb: COLORS.blue }, underline: true };

      const downloadCell = row.getCell(9);
      downloadCell.value = hyperlinkFormula(drawing.downloadUrl, "Download drawing");
      downloadCell.font = { name: "Calibri", size: 10, bold: true, color: { argb: COLORS.teal }, underline: true };
      downloadCell.alignment = { vertical: "middle", horizontal: "center" };
    }
  });

  const widths = [6, 34, 20, 14, 32, 30, 40, 78, 18, 30, 18, 20];
  widths.forEach((width, index) => {
    sheet.getColumn(index + 1).width = width;
  });
}

async function main() {
  const generatedAt = new Date();
  const data = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const org = await tx.organization.findFirst({
      orderBy: { createdAt: "asc" },
      select: { name: true },
    });

    const versions = await tx.formVersion.findMany({ select: { schema: true } });
    const renderFieldIds = new Set<string>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        if (field.key === "renders_3d") renderFieldIds.add(field.id);
      }
    }

    const assignments = await tx.formAssignment.findMany({
      where: {
        vendor: { archivedAt: null, hidden: false },
        status: { not: "REVOKED" },
      },
      select: {
        id: true,
        status: true,
        submittedAt: true,
        vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        vendor: {
          select: {
            companyName: true,
            contactName: true,
            email: true,
            phone: true,
            standNumber: true,
            sponsorCompanyName: true,
          },
        },
        formVersion: { select: { schema: true } },
        submission: {
          select: {
            revisions: {
              orderBy: { revisionNumber: "desc" },
              take: 1,
              select: { data: true },
            },
          },
        },
      },
    });

    const docs = renderFieldIds.size
      ? await tx.document.findMany({
          where: {
            deletedAt: null,
            status: "AVAILABLE",
            fieldId: { in: [...renderFieldIds] },
            vendor: { archivedAt: null, hidden: false },
          },
          select: {
            id: true,
            assignmentId: true,
            versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true } },
          },
        })
      : [];
    const docsByAssignment = new Map<string, Drawing[]>();
    for (const doc of docs) {
      if (!doc.assignmentId) continue;
      const filename = doc.versions[0]?.filename || "3D render";
      const list = docsByAssignment.get(doc.assignmentId) ?? [];
      if (!list.some((item) => item.documentId === doc.id)) {
        list.push({
          documentId: doc.id,
          filename,
          downloadUrl: drawingUrl(doc.id, "attachment"),
          previewUrl: drawingUrl(doc.id, "inline"),
        });
      }
      docsByAssignment.set(doc.assignmentId, list);
    }

    const rows: Row[] = [];
    for (const assignment of assignments) {
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const renderField = parsed.success
        ? parsed.data.fields.find((field) => field.key === "renders_3d")
        : undefined;
      const revision = assignment.submission?.revisions[0]?.data;
      const values =
        revision && typeof revision === "object" && !Array.isArray(revision)
          ? (revision as Record<string, unknown>)
          : {};
      const answer = renderField ? values[renderField.id] : undefined;
      const assignmentDocs = docsByAssignment.get(assignment.id) ?? [];
      if (!hasUpload(answer) && !assignmentDocs.length) continue;

      const drawings: Drawing[] = [];
      collectDrawingsFromAnswer(answer, drawings);
      // Prefer current AVAILABLE uploads when they exist for this form copy.
      const drawingsFinal = assignmentDocs.length ? assignmentDocs : drawings;

      rows.push({
        assignmentId: assignment.id,
        companyName: assignment.vendor.companyName,
        contactName: assignment.vendor.contactName,
        email: assignment.vendor.email,
        phone: assignment.vendor.phone,
        standNumber: assignment.vendorStand?.standNumber || assignment.vendor.standNumber || "",
        sponsor:
          assignment.vendorStand?.sponsorCompanyName || assignment.vendor.sponsorCompanyName || "",
        status: assignment.status,
        submittedAt: assignment.submittedAt,
        drawings: drawingsFinal,
      });
    }

    rows.sort((a, b) => a.companyName.localeCompare(b.companyName) || a.standNumber.localeCompare(b.standNumber));
    const submitted = rows.filter((row) => SUBMITTED.has(row.status));
    const inProgress = rows.filter((row) => !SUBMITTED.has(row.status));
    return { orgName: org?.name || "iktva 2027", submitted, inProgress };
  });

  const uniqueSubmitted = new Set(data.submitted.map((row) => row.email.toLowerCase())).size;
  const uniqueInProgress = new Set(data.inProgress.map((row) => row.email.toLowerCase())).size;
  const uniqueAll = new Set(
    [...data.submitted, ...data.inProgress].map((row) => row.email.toLowerCase()),
  ).size;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Vendor Registration";
  workbook.created = generatedAt;

  const summary = workbook.addWorksheet("Summary");
  addTitleBlock(
    summary,
    `${data.orgName} — 3D render designs`,
    `Generated ${fmtDate(generatedAt)}`,
    2,
  );
  summary.getColumn(1).width = 52;
  summary.getColumn(2).width = 18;
  const summaryRows: Array<[string, number]> = [
    ["Contractors who submitted 3D render", uniqueSubmitted],
    ["Stand forms submitted with 3D render", data.submitted.length],
    ["Contractors uploaded 3D but form not submitted", uniqueInProgress],
    ["Stand forms uploaded 3D but not submitted", data.inProgress.length],
    ["Total contractors with a 3D render file", uniqueAll],
    ["Total stand forms with a 3D render file", data.submitted.length + data.inProgress.length],
  ];
  summary.getRow(4).values = ["Metric", "Count"];
  applyHeaderRow(summary, 4, 2);
  summaryRows.forEach(([metric, count], index) => {
    const row = summary.getRow(5 + index);
    row.values = [metric, count];
    styleDataRow(row, 2, index % 2 === 1);
    row.getCell(2).alignment = { vertical: "middle", horizontal: "center" };
    row.getCell(2).font = { name: "Calibri", size: 12, bold: true, color: { argb: COLORS.navy } };
  });

  writeSheet(
    workbook.addWorksheet("Submitted 3D render"),
    "Submitted 3D render designs",
    `${uniqueSubmitted} contractors · ${data.submitted.length} stand forms`,
    data.submitted,
  );
  writeSheet(
    workbook.addWorksheet("Uploaded not submitted"),
    "3D render uploaded — form not submitted",
    `${uniqueInProgress} contractors · ${data.inProgress.length} stand forms`,
    data.inProgress,
  );

  const outPath = path.join(os.homedir(), "Downloads", "IKTVA27-3D-Render-Report-with-links.xlsx");
  await workbook.xlsx.writeFile(outPath);

  console.log(
    JSON.stringify(
      {
        ok: true,
        path: outPath,
        submittedContractors: uniqueSubmitted,
        submittedForms: data.submitted.length,
        inProgressContractors: uniqueInProgress,
        inProgressForms: data.inProgress.length,
        totalContractors: uniqueAll,
        totalForms: data.submitted.length + data.inProgress.length,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
