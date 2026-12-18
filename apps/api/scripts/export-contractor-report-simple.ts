/**
 * Compatibility export: same contractor report, simpler Excel + CSV fallbacks.
 *
 *   npx tsx --env-file=.env scripts/export-contractor-report-simple.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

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

function csvEscape(value: unknown) {
  const text = value == null ? "" : String(value);
  if (/[",\r\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`;
  return text;
}

function writeCsv(filePath: string, headers: string[], rows: unknown[][]) {
  const lines = [headers.map(csvEscape).join(",")];
  for (const row of rows) lines.push(row.map(csvEscape).join(","));
  fs.writeFileSync(filePath, `\uFEFF${lines.join("\r\n")}`, "utf8");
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
        orderBy: [{ createdAt: "desc" }],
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
          updatedAt: true,
          approvedAt: true,
          vendor: {
            select: {
              reference: true,
              companyName: true,
              contactName: true,
              email: true,
              phone: true,
              standNumber: true,
              sponsorCompanyName: true,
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
                  fields: { select: { note: true } },
                },
              },
              revisions: {
                orderBy: { revisionNumber: "desc" },
                take: 1,
                select: { revisionNumber: true },
              },
            },
          },
        },
      });

      return { org, vendors, assignments };
    },
    { maxWait: 20000, timeout: 120000 },
  );

  const { org, vendors, assignments } = data;

  type StandRow = { standNumber: string; sponsorCompanyName: string | null };
  const claimed = new Map<string, { vendor: (typeof vendors)[number]; stand: StandRow; registeredAt: Date }>();

  for (const vendor of vendors) {
    const stands: StandRow[] =
      vendor.stands.length > 0
        ? vendor.stands
        : vendor.standNumber
          ? [{ standNumber: vendor.standNumber, sponsorCompanyName: vendor.sponsorCompanyName }]
          : [];

    for (const stand of stands) {
      const key = normalizeStandKey(stand.standNumber);
      if (!key) continue;
      const existing = claimed.get(key);
      if (!existing || vendor.createdAt < existing.registeredAt) {
        claimed.set(key, { vendor, stand, registeredAt: vendor.createdAt });
      }
    }
  }

  const registeredRows = [...claimed.values()].sort(
    (a, b) => b.registeredAt.getTime() - a.registeredAt.getTime(),
  );

  const submittedCount = assignments.length;
  const reRequestCount = assignments.filter((a) => a.status === "CORRECTION_REQUESTED").length;
  const approvedCount = assignments.filter((a) => a.status === "APPROVED").length;
  const waitingCount = assignments.filter(
    (a) => a.status === "SUBMITTED_PENDING_REVIEW" || a.status === "RESUBMITTED_PENDING_REVIEW",
  ).length;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "iktva Contractor Portal";
  workbook.created = generatedAt;

  const overview = workbook.addWorksheet("Overview");
  overview.getCell("A1").value = "iktva 2027 — Contractor Report";
  overview.getCell("A2").value = `${org.name} · Generated ${fmtDate(generatedAt)}`;
  overview.getCell("A4").value = "Metric";
  overview.getCell("B4").value = "Count";
  const cards = [
    ["Registered contractors (unique stands)", registeredRows.length],
    ["Contractor accounts", vendors.length],
    ["Forms submitted", submittedCount],
    ["Waiting for review", waitingCount],
    ["Re-request (needs changes)", reRequestCount],
    ["Approved", approvedCount],
  ] as const;
  cards.forEach(([title, value], i) => {
    overview.getCell(5 + i, 1).value = title;
    overview.getCell(5 + i, 2).value = value;
  });
  overview.getColumn(1).width = 42;
  overview.getColumn(2).width = 12;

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
  const registered = workbook.addWorksheet("Registered Contractors");
  registered.addRow(regHeaders);
  const regData = registeredRows.map(({ vendor, stand }, index) => [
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
  ]);
  regData.forEach((row) => registered.addRow(row));
  registered.columns.forEach((col) => {
    col.width = 18;
  });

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
  const submissions = workbook.addWorksheet("Form Submissions");
  submissions.addRow(subHeaders);

  const ordered = [...assignments].sort((a, b) => {
    const rank = (s: string) => (s === "CORRECTION_REQUESTED" ? 0 : s.includes("PENDING") ? 1 : 2);
    const diff = rank(a.status) - rank(b.status);
    if (diff !== 0) return diff;
    return (b.submittedAt?.getTime() ?? 0) - (a.submittedAt?.getTime() ?? 0);
  });

  const subData = ordered.map((item, index) => {
    const open = item.submission?.corrections[0];
    const isReRequest = item.status === "CORRECTION_REQUESTED";
    const notes = open?.fields.map((f) => f.note).filter(Boolean).join(" · ") ?? "";
    const stand = item.vendorStand?.standNumber || item.vendor.standNumber;
    const sponsor = item.vendorStand?.sponsorCompanyName || item.vendor.sponsorCompanyName;
    const revision = item.submission?.revisions[0];
    return [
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
  });
  subData.forEach((row) => submissions.addRow(row));
  submissions.columns.forEach((col) => {
    col.width = 18;
  });

  const desktop = path.join(os.homedir(), "Desktop");
  const downloads = path.join(os.homedir(), "Downloads");
  const baseName = "IKTVA27-Contractor-Report";
  const xlsxDesktop = path.join(desktop, `${baseName}.xlsx`);
  const xlsxDownloads = path.join(downloads, `${baseName}.xlsx`);
  const csvReg = path.join(desktop, `${baseName}-Registered.csv`);
  const csvSub = path.join(desktop, `${baseName}-Submissions.csv`);

  await workbook.xlsx.writeFile(xlsxDesktop);
  await workbook.xlsx.writeFile(xlsxDownloads);
  writeCsv(csvReg, regHeaders, regData);
  writeCsv(csvSub, subHeaders, subData);

  console.log(
    JSON.stringify(
      {
        ok: true,
        xlsxDesktop,
        xlsxDownloads,
        csvRegistered: csvReg,
        csvSubmissions: csvSub,
        registeredContractors: registeredRows.length,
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
