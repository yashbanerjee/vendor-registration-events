/**
 * Excel: every registered contractor, one stand per row.
 *
 *   npx tsx --env-file=.env scripts/export-all-contractors-by-stand.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

type StandPair = { standNumber: string; sponsorCompanyName: string };

function standsFor(vendor: {
  standNumber: string;
  sponsorCompanyName: string;
  stands: StandPair[];
}): StandPair[] {
  if (vendor.stands.length) {
    return vendor.stands.map((stand) => ({
      standNumber: stand.standNumber || "",
      sponsorCompanyName: stand.sponsorCompanyName || "",
    }));
  }
  const stands = (vendor.standNumber || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const sponsors = (vendor.sponsorCompanyName || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!stands.length) {
    return [{ standNumber: "", sponsorCompanyName: sponsors[0] || "" }];
  }
  return stands.map((standNumber, index) => ({
    standNumber,
    sponsorCompanyName: sponsors[index] ?? sponsors[0] ?? "",
  }));
}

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
        orderBy: [{ companyName: "asc" }, { contactName: "asc" }],
        select: {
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

      return { org, vendors };
    },
    { timeout: 120_000 },
  );

  const rows = data.vendors.flatMap((vendor) =>
    standsFor(vendor).map((stand) => ({
      sponsor: stand.sponsorCompanyName,
      standNumber: stand.standNumber,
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
      registeredAt: vendor.createdAt.toLocaleString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      }),
    })),
  );

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Contractor portal";
  workbook.created = new Date();
  const sheet = workbook.addWorksheet("All contractors");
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
      row.registeredAt,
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
        row.registeredAt,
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
  const outPath = path.join(os.homedir(), "Downloads", `all-contractors-by-stand-${stamp}.xlsx`);
  await workbook.xlsx.writeFile(outPath);

  console.log(
    JSON.stringify(
      {
        organization: data.org.name,
        output: outPath,
        contractors: data.vendors.length,
        rows: rows.length,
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
