/**
 * Excel: contractor list with unique stand numbers only.
 * If the same stand is claimed by more than one contractor, keep the
 * first-registered contractor (earliest vendor.createdAt) and their details.
 *
 *   npx tsx --env-file=.env scripts/export-contractors-unique-stands.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

type StandRow = {
  standKey: string;
  standNumber: string;
  sponsor: string;
  companyName: string;
  contactName: string;
  email: string;
  additionalEmails: string;
  phone: string;
  reference: string;
  country: string;
  city: string;
  status: string;
  source: string;
  registeredAt: Date;
  standCreatedAt: Date;
  vendorId: string;
};

function statusLabel(code: string) {
  const map: Record<string, string> = {
    ACTIVE: "Active",
    INVITED: "Invited",
    SUSPENDED: "Suspended",
    ARCHIVED: "Archived",
  };
  return map[code] ?? code;
}

function sourceLabel(code: string) {
  const map: Record<string, string> = {
    SELF_REGISTERED: "Self-registered",
    MANUAL: "Added by admin",
    IMPORT: "Imported",
  };
  return map[code] ?? code;
}

function fmtDate(value: Date) {
  return value.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

async function main() {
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
        orderBy: [{ createdAt: "asc" }, { companyName: "asc" }],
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
            select: {
              standNumber: true,
              sponsorCompanyName: true,
              createdAt: true,
            },
          },
        },
      });

      return { org, vendors };
    },
    { timeout: 120_000 },
  );

  const candidates: StandRow[] = [];
  for (const vendor of data.vendors) {
    const standPairs =
      vendor.stands.length > 0
        ? vendor.stands.map((stand) => ({
            standNumber: stand.standNumber || "",
            sponsor: stand.sponsorCompanyName || "",
            standCreatedAt: stand.createdAt,
          }))
        : (() => {
            const stands = (vendor.standNumber || "")
              .split(/[;,]/)
              .map((part) => part.trim())
              .filter(Boolean);
            const sponsors = (vendor.sponsorCompanyName || "")
              .split(/[;,]/)
              .map((part) => part.trim())
              .filter(Boolean);
            if (!stands.length) {
              return [
                {
                  standNumber: "",
                  sponsor: sponsors[0] || "",
                  standCreatedAt: vendor.createdAt,
                },
              ];
            }
            return stands.map((standNumber, index) => ({
              standNumber,
              sponsor: sponsors[index] ?? sponsors[0] ?? "",
              standCreatedAt: vendor.createdAt,
            }));
          })();

    for (const stand of standPairs) {
      const standKey = normalizeStandKey(stand.standNumber);
      candidates.push({
        standKey: standKey || `no-stand:${vendor.id}:${stand.sponsor || vendor.email}`,
        standNumber: stand.standNumber,
        sponsor: stand.sponsor,
        companyName: vendor.companyName,
        contactName: vendor.contactName,
        email: vendor.email,
        additionalEmails: vendor.additionalEmails.join("; "),
        phone: vendor.phone,
        reference: vendor.reference,
        country: vendor.country || "",
        city: vendor.city || "",
        status: statusLabel(vendor.status),
        source: sourceLabel(vendor.source),
        registeredAt: vendor.createdAt,
        standCreatedAt: stand.standCreatedAt,
        vendorId: vendor.id,
      });
    }
  }

  // Unique by stand key: keep first-registered contractor (earliest vendor registration).
  const byStand = new Map<string, StandRow>();
  const skippedDuplicates: { standNumber: string; kept: string; skipped: string }[] = [];

  for (const row of candidates) {
    const existing = byStand.get(row.standKey);
    if (!existing) {
      byStand.set(row.standKey, row);
      continue;
    }

    const keepNew =
      row.registeredAt.getTime() < existing.registeredAt.getTime() ||
      (row.registeredAt.getTime() === existing.registeredAt.getTime() &&
        row.standCreatedAt.getTime() < existing.standCreatedAt.getTime());

    if (keepNew) {
      skippedDuplicates.push({
        standNumber: existing.standNumber || row.standNumber,
        kept: `${row.companyName} <${row.email}>`,
        skipped: `${existing.companyName} <${existing.email}>`,
      });
      byStand.set(row.standKey, row);
    } else {
      skippedDuplicates.push({
        standNumber: row.standNumber || existing.standNumber,
        kept: `${existing.companyName} <${existing.email}>`,
        skipped: `${row.companyName} <${row.email}>`,
      });
    }
  }

  const rows = [...byStand.values()].sort((a, b) => {
    const standCmp = (a.standNumber || "").localeCompare(b.standNumber || "", undefined, { sensitivity: "base" });
    if (standCmp) return standCmp;
    return a.companyName.localeCompare(b.companyName, undefined, { sensitivity: "base" });
  });

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Contractor portal";
  workbook.created = new Date();
  const sheet = workbook.addWorksheet("Contractors");
  const headers = [
    "Contractor company name",
    "Contractor name",
    "Email",
    "Mobile number",
    "Stand number",
    "Sponsor name",
    "Status",
    "Additional emails",
    "Reference",
    "Country",
    "City",
    "Source",
    "Registered at",
  ];
  sheet.addRow(headers);
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F2C59" } };
  header.height = 24;

  for (const row of rows) {
    sheet.addRow([
      row.companyName,
      row.contactName,
      row.email,
      row.phone,
      row.standNumber,
      row.sponsor,
      row.status,
      row.additionalEmails,
      row.reference,
      row.country,
      row.city,
      row.source,
      fmtDate(row.registeredAt),
    ]);
  }

  sheet.columns.forEach((column, index) => {
    let longest = headers[index]!.length;
    for (const row of rows) {
      const values = [
        row.companyName,
        row.contactName,
        row.email,
        row.phone,
        row.standNumber,
        row.sponsor,
        row.status,
        row.additionalEmails,
        row.reference,
        row.country,
        row.city,
        row.source,
        fmtDate(row.registeredAt),
      ];
      longest = Math.max(longest, String(values[index] ?? "").length);
    }
    column.width = Math.min(42, Math.max(12, longest + 2));
  });
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: headers.length },
  };

  const stamp = new Date().toISOString().slice(0, 10);
  const outPath = path.join(os.homedir(), "Downloads", `contractors-unique-stands-${stamp}.xlsx`);
  await workbook.xlsx.writeFile(outPath);

  console.log(
    JSON.stringify(
      {
        organization: data.org.name,
        output: outPath,
        contractors: data.vendors.length,
        standRowsBeforeDedupe: candidates.length,
        uniqueStandRows: rows.length,
        duplicateStandConflictsResolved: skippedDuplicates.length,
        skippedDuplicates: skippedDuplicates.slice(0, 20),
      },
      null,
      2,
    ),
  );

  if (!fs.existsSync(outPath)) throw new Error(`Failed to write ${outPath}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
