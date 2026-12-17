/**
 * Modern Excel report: registered contractors + form submissions (incl. re-request).
 *
 *   npx tsx --env-file=.env scripts/export-contractor-report.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const COLORS = {
  navy: "0F2C59",
  teal: "0D7377",
  accent: "14919B",
  softBg: "F4F7FB",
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
  red: "991B1B",
  redBg: "FEE2E2",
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
  WITHDRAWN: "Withdrawn",
  EXPIRED: "Expired",
  REVOKED: "Revoked",
  ACTIVE: "Active",
  SUSPENDED: "Suspended",
  ARCHIVED: "Archived",
  SELF_REGISTERED: "Self-registered",
  MANUAL: "Added by admin",
};

const STATUS_FILL: Record<string, { fg: string; bg: string }> = {
  CORRECTION_REQUESTED: { fg: COLORS.amber, bg: COLORS.amberBg },
  SUBMITTED_PENDING_REVIEW: { fg: COLORS.blue, bg: COLORS.blueBg },
  RESUBMITTED_PENDING_REVIEW: { fg: COLORS.purple, bg: COLORS.purpleBg },
  APPROVED: { fg: COLORS.green, bg: COLORS.greenBg },
  REJECTED: { fg: COLORS.red, bg: COLORS.redBg },
  INVITED: { fg: COLORS.slate, bg: COLORS.slateBg },
  IN_PROGRESS: { fg: COLORS.teal, bg: "CCFBF1" },
};

function label(code: string | null | undefined) {
  if (!code) return "";
  return STATUS_LABEL[code] ?? code.replaceAll("_", " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase());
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

function applyHeaderRow(sheet: ExcelJS.Worksheet, rowNumber: number, columns: number) {
  const row = sheet.getRow(rowNumber);
  row.height = 28;
  for (let col = 1; col <= columns; col += 1) {
    const cell = row.getCell(col);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.navy } };
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: COLORS.white } };
    cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    cell.border = {
      bottom: { style: "thin", color: { argb: COLORS.accent } },
    };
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
    cell.border = {
      bottom: { style: "hair", color: { argb: COLORS.border } },
    };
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

async function main() {
  const generatedAt = new Date();

  const data = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

      const org = await tx.organization.findFirst({
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true },
      });
      if (!org) throw new Error("No organization found.");

      const vendors = await tx.vendor.findMany({
        where: { organizationId: org.id, archivedAt: null, hidden: false },
        orderBy: [{ companyName: "asc" }, { contactName: "asc" }],
        select: {
          id: true,
          reference: true,
          companyName: true,
          contactName: true,
          email: true,
          additionalEmails: true,
          phone: true,
          standNumber: true,
          sponsorCompanyName: true,
          country: true,
          city: true,
          status: true,
          source: true,
          createdAt: true,
          stands: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { standNumber: true, sponsorCompanyName: true },
          },
        },
      });

      const assignments = await tx.formAssignment.findMany({
        where: {
          organizationId: org.id,
          vendor: { archivedAt: null, hidden: false },
          status: {
            in: [
              "SUBMITTED_PENDING_REVIEW",
              "RESUBMITTED_PENDING_REVIEW",
              "CORRECTION_REQUESTED",
              "APPROVED",
              "REJECTED",
            ],
          },
        },
        orderBy: [{ submittedAt: "desc" }, { updatedAt: "desc" }],
        select: {
          id: true,
          status: true,
          submittedAt: true,
          approvedAt: true,
          updatedAt: true,
          deadline: true,
          vendor: {
            select: {
              reference: true,
              companyName: true,
              contactName: true,
              email: true,
              phone: true,
              standNumber: true,
              sponsorCompanyName: true,
              createdAt: true,
            },
          },
          vendorStand: {
            select: { standNumber: true, sponsorCompanyName: true },
          },
          submission: {
            select: {
              corrections: {
                where: { status: "OPEN" },
                orderBy: { createdAt: "desc" },
                take: 1,
                select: {
                  createdAt: true,
                  fields: { select: { note: true, fieldId: true } },
                },
              },
              revisions: {
                orderBy: { revisionNumber: "desc" },
                take: 1,
                select: { revisionNumber: true, createdAt: true },
              },
            },
          },
        },
      });

      return { org, vendors, assignments };
    },
    { timeout: 120_000 },
  );

  const { org, vendors, assignments } = data;

  // One row per unique stand; duplicate stand numbers keep the first-registered contractor.
  type RegisteredRow = {
    vendor: (typeof vendors)[number];
    stand: { standNumber: string; sponsorCompanyName: string };
  };
  const expandedRegistered: RegisteredRow[] = vendors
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
              const standParts = (vendor.standNumber || "")
                .split(/[;,]/)
                .map((part) => part.trim())
                .filter(Boolean);
              const sponsorParts = (vendor.sponsorCompanyName || "")
                .split(/[;,]/)
                .map((part) => part.trim())
                .filter(Boolean);
              if (!standParts.length) {
                return [{ standNumber: "", sponsorCompanyName: sponsorParts[0] || "" }];
              }
              return standParts.map((standNumber, index) => ({
                standNumber,
                sponsorCompanyName: sponsorParts[index] ?? sponsorParts[0] ?? "",
              }));
            })();
      return stands.map((stand) => ({ vendor, stand }));
    });
  const seenStands = new Set<string>();
  const registeredRows: RegisteredRow[] = [];
  for (const row of expandedRegistered) {
    const key = normalizeStandKey(row.stand.standNumber || "");
    if (!key) {
      registeredRows.push(row);
      continue;
    }
    if (seenStands.has(key)) continue;
    seenStands.add(key);
    registeredRows.push(row);
  }
  registeredRows.sort((left, right) => {
    const company = left.vendor.companyName.localeCompare(right.vendor.companyName, undefined, { sensitivity: "base" });
    if (company) return company;
    return (left.stand.standNumber || "").localeCompare(right.stand.standNumber || "", undefined, { sensitivity: "base" });
  });

  const reRequestCount = assignments.filter((a) => a.status === "CORRECTION_REQUESTED").length;
  const submittedCount = assignments.length;
  const approvedCount = assignments.filter((a) => a.status === "APPROVED").length;
  const waitingCount = assignments.filter((a) =>
    a.status === "SUBMITTED_PENDING_REVIEW" || a.status === "RESUBMITTED_PENDING_REVIEW",
  ).length;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "iktva Contractor Portal";
  workbook.created = generatedAt;
  workbook.modified = generatedAt;

  // ── Sheet 1: Overview ──────────────────────────────────────────────
  const overview = workbook.addWorksheet("Overview", {
    views: [{ showGridLines: false }],
    properties: { tabColor: { argb: COLORS.navy } },
  });
  overview.columns = [{ width: 3 }, { width: 36 }, { width: 22 }, { width: 22 }, { width: 22 }, { width: 22 }];

  overview.mergeCells("B2:F2");
  overview.getCell("B2").value = "iktva 2027 — Contractor Report";
  overview.getCell("B2").font = { name: "Calibri", size: 22, bold: true, color: { argb: COLORS.navy } };
  overview.getRow(2).height = 36;

  overview.mergeCells("B3:F3");
  overview.getCell("B3").value = `${org.name}  ·  Generated ${fmtDate(generatedAt)}`;
  overview.getCell("B3").font = { name: "Calibri", size: 11, color: { argb: COLORS.muted } };

  for (let col = 2; col <= 6; col += 1) {
    overview.getCell(4, col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.accent } };
  }
  overview.getRow(4).height = 5;

  const cards: Array<{ title: string; value: number; color: string; bg: string }> = [
    { title: "Registered contractors (unique stands)", value: registeredRows.length, color: COLORS.navy, bg: "E8EEF7" },
    { title: "Contractor accounts", value: vendors.length, color: COLORS.slate, bg: COLORS.slateBg },
    { title: "Forms submitted", value: submittedCount, color: COLORS.blue, bg: COLORS.blueBg },
    { title: "Waiting for review", value: waitingCount, color: COLORS.purple, bg: COLORS.purpleBg },
    { title: "Re-request (needs changes)", value: reRequestCount, color: COLORS.amber, bg: COLORS.amberBg },
    { title: "Approved", value: approvedCount, color: COLORS.green, bg: COLORS.greenBg },
  ];

  cards.forEach((card, index) => {
    const row = 6 + index * 2;
    overview.mergeCells(row, 2, row, 3);
    const titleCell = overview.getCell(row, 2);
    titleCell.value = card.title;
    titleCell.font = { name: "Calibri", size: 12, color: { argb: COLORS.muted } };
    titleCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: card.bg } };
    titleCell.alignment = { vertical: "middle", horizontal: "left" };
    overview.getRow(row).height = 28;

    const valueCell = overview.getCell(row, 4);
    valueCell.value = card.value;
    valueCell.font = { name: "Calibri", size: 18, bold: true, color: { argb: card.color } };
    valueCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: card.bg } };
    valueCell.alignment = { vertical: "middle", horizontal: "center" };
  });

  overview.getCell("B20").value = "Sheets in this workbook";
  overview.getCell("B20").font = { name: "Calibri", size: 12, bold: true, color: { argb: COLORS.navy } };
  overview.getCell("B21").value =
    "1. Registered Contractors — one row per unique stand (duplicate stands keep the first-registered contractor)";
  overview.getCell("B22").value = "2. Form Submissions — contractors who submitted a form, including re-request status";
  overview.getCell("B23").value =
    "Status colours: amber = re-request · blue = waiting · purple = resubmitted · green = approved · red = rejected";
  for (const r of [21, 22, 23]) {
    overview.getCell(`B${r}`).font = { name: "Calibri", size: 10, color: { argb: COLORS.muted } };
  }

  // ── Sheet 2: Registered Contractors ────────────────────────────────
  const regHeaders = [
    "#",
    "Reference",
    "Company name",
    "Contact name",
    "Email",
    "Additional emails",
    "Mobile",
    "Stand number",
    "Sponsor / Exhibitor",
    "City",
    "Country",
    "Account status",
    "Registration source",
    "Registered on",
  ];

  const registered = workbook.addWorksheet("Registered Contractors", {
    views: [{ state: "frozen", ySplit: 5, showGridLines: false }],
    properties: { tabColor: { argb: COLORS.teal } },
  });
  registered.columns = [
    { width: 5 },
    { width: 14 },
    { width: 28 },
    { width: 22 },
    { width: 30 },
    { width: 28 },
    { width: 16 },
    { width: 16 },
    { width: 26 },
    { width: 14 },
    { width: 14 },
    { width: 14 },
    { width: 16 },
    { width: 18 },
  ];

  addTitleBlock(
    registered,
    "Registered Contractors",
    `${registeredRows.length} unique stand rows  ·  ${vendors.length} contractor accounts  ·  ${fmtDate(generatedAt)}`,
    regHeaders.length,
  );

  registered.getRow(4).values = regHeaders;
  applyHeaderRow(registered, 4, regHeaders.length);
  registered.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: regHeaders.length } };

  registeredRows.forEach(({ vendor, stand }, index) => {
    const rowNumber = 5 + index;
    const row = registered.getRow(rowNumber);
    row.values = [
      index + 1,
      vendor.reference,
      vendor.companyName,
      vendor.contactName,
      vendor.email,
      vendor.additionalEmails.join("; "),
      vendor.phone,
      stand.standNumber,
      stand.sponsorCompanyName,
      vendor.city,
      vendor.country,
      label(vendor.status),
      label(vendor.source),
      fmtDate(vendor.createdAt),
    ];
    styleDataRow(row, regHeaders.length, index % 2 === 1);
  });

  // ── Sheet 3: Form Submissions ──────────────────────────────────────
  const subHeaders = [
    "#",
    "Reference",
    "Company name",
    "Contact name",
    "Email",
    "Mobile",
    "Stand number",
    "Sponsor / Exhibitor",
    "Submission status",
    "Re-request?",
    "Open correction notes",
    "Submitted on",
    "Last updated",
    "Approved on",
    "Revision #",
  ];

  const submissions = workbook.addWorksheet("Form Submissions", {
    views: [{ state: "frozen", ySplit: 5, showGridLines: false }],
    properties: { tabColor: { argb: COLORS.amber } },
  });
  submissions.columns = [
    { width: 5 },
    { width: 14 },
    { width: 26 },
    { width: 20 },
    { width: 28 },
    { width: 14 },
    { width: 14 },
    { width: 24 },
    { width: 28 },
    { width: 12 },
    { width: 40 },
    { width: 18 },
    { width: 18 },
    { width: 18 },
    { width: 10 },
  ];

  addTitleBlock(
    submissions,
    "Form Submissions",
    `${submittedCount} submissions  ·  ${reRequestCount} currently in re-request  ·  ${fmtDate(generatedAt)}`,
    subHeaders.length,
  );

  submissions.getRow(4).values = subHeaders;
  applyHeaderRow(submissions, 4, subHeaders.length);
  submissions.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: subHeaders.length } };

  // Put re-request rows first so they stand out
  const ordered = [...assignments].sort((a, b) => {
    const rank = (s: string) => (s === "CORRECTION_REQUESTED" ? 0 : s.includes("PENDING") ? 1 : 2);
    const diff = rank(a.status) - rank(b.status);
    if (diff !== 0) return diff;
    return (b.submittedAt?.getTime() ?? 0) - (a.submittedAt?.getTime() ?? 0);
  });

  ordered.forEach((item, index) => {
    const open = item.submission?.corrections[0];
    const isReRequest = item.status === "CORRECTION_REQUESTED";
    const notes = open?.fields.map((f) => f.note).filter(Boolean).join(" · ") ?? "";
    const stand = item.vendorStand?.standNumber || item.vendor.standNumber;
    const sponsor = item.vendorStand?.sponsorCompanyName || item.vendor.sponsorCompanyName;
    const revision = item.submission?.revisions[0];

    const rowNumber = 5 + index;
    const row = submissions.getRow(rowNumber);
    row.values = [
      index + 1,
      item.vendor.reference,
      item.vendor.companyName,
      item.vendor.contactName,
      item.vendor.email,
      item.vendor.phone,
      stand,
      sponsor,
      label(item.status),
      isReRequest ? "Yes" : "No",
      notes,
      fmtDate(item.submittedAt),
      fmtDate(item.updatedAt),
      fmtDate(item.approvedAt),
      revision?.revisionNumber ?? "",
    ];
    styleDataRow(row, subHeaders.length, index % 2 === 1);
    paintStatus(row.getCell(9), item.status);
    if (isReRequest) {
      const yes = row.getCell(10);
      yes.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.amberBg } };
      yes.font = { name: "Calibri", size: 10, bold: true, color: { argb: COLORS.amber } };
      yes.alignment = { vertical: "middle", horizontal: "center" };
    }
  });

  const stamp = generatedAt.toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const outPath = path.join(os.homedir(), "Downloads", `IKTVA27-Contractor-Report-${stamp}.xlsx`);
  await workbook.xlsx.writeFile(outPath);

  console.log(
    JSON.stringify(
      {
        ok: true,
        path: outPath,
        organization: org.name,
        registeredContractors: vendors.length,
        formSubmissions: submittedCount,
        reRequest: reRequestCount,
        waitingForReview: waitingCount,
        approved: approvedCount,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
