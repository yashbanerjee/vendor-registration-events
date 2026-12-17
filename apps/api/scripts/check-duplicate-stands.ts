/**
 * Report contractors who share the same stand number.
 *
 *   npx tsx --env-file=.env scripts/check-duplicate-stands.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

type Entry = {
  key: string;
  standNumber: string;
  sponsor: string;
  vendorId: string;
  reference: string;
  company: string;
  contact: string;
  email: string;
  phone: string;
  source: string;
};

async function main() {
  const data = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const org = await tx.organization.findFirst({
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true },
      });
      if (!org) throw new Error("No organization found.");

      const stands = await tx.vendorStand.findMany({
        where: { organizationId: org.id, vendor: { archivedAt: null, hidden: false } },
        select: {
          standNumber: true,
          sponsorCompanyName: true,
          vendor: {
            select: {
              id: true,
              reference: true,
              companyName: true,
              contactName: true,
              email: true,
              phone: true,
            },
          },
        },
        orderBy: [{ standNumber: "asc" }, { vendor: { companyName: "asc" } }],
      });

      const legacy = await tx.vendor.findMany({
        where: {
          organizationId: org.id,
          archivedAt: null,
          hidden: false,
          stands: { none: {} },
          standNumber: { not: "" },
        },
        select: {
          id: true,
          reference: true,
          companyName: true,
          contactName: true,
          email: true,
          phone: true,
          standNumber: true,
          sponsorCompanyName: true,
        },
      });

      return { org, stands, legacy };
    },
    { timeout: 120_000 },
  );

  const entries: Entry[] = [];
  for (const row of data.stands) {
    const key = normalizeStandKey(row.standNumber);
    if (!key) continue;
    entries.push({
      key,
      standNumber: row.standNumber,
      sponsor: row.sponsorCompanyName,
      vendorId: row.vendor.id,
      reference: row.vendor.reference,
      company: row.vendor.companyName,
      contact: row.vendor.contactName,
      email: row.vendor.email,
      phone: row.vendor.phone,
      source: "stands",
    });
  }
  for (const vendor of data.legacy) {
    for (const part of vendor.standNumber
      .split(/[;,]/)
      .map((value) => value.trim())
      .filter(Boolean)) {
      const key = normalizeStandKey(part);
      if (!key) continue;
      entries.push({
        key,
        standNumber: part,
        sponsor: vendor.sponsorCompanyName,
        vendorId: vendor.id,
        reference: vendor.reference,
        company: vendor.companyName,
        contact: vendor.contactName,
        email: vendor.email,
        phone: vendor.phone,
        source: "legacy",
      });
    }
  }

  const byKey = new Map<string, Entry[]>();
  for (const entry of entries) {
    const list = byKey.get(entry.key) ?? [];
    list.push(entry);
    byKey.set(entry.key, list);
  }

  const duplicates = [...byKey.entries()]
    .map(([key, list]) => {
      const vendors = new Map<string, Entry>();
      for (const item of list) {
        if (!vendors.has(item.vendorId)) vendors.set(item.vendorId, item);
      }
      return { key, vendors: [...vendors.values()] };
    })
    .filter((group) => group.vendors.length > 1)
    .sort((a, b) => a.key.localeCompare(b.key));

  console.log(
    JSON.stringify(
      {
        organization: data.org.name,
        totalStandRows: entries.length,
        uniqueStandKeys: byKey.size,
        duplicateStandCount: duplicates.length,
        duplicates: duplicates.map((group) => ({
          standKey: group.key,
          contractors: group.vendors.map((vendor) => ({
            standNumber: vendor.standNumber,
            sponsor: vendor.sponsor,
            company: vendor.company,
            contact: vendor.contact,
            email: vendor.email,
            phone: vendor.phone,
            reference: vendor.reference,
            source: vendor.source,
          })),
        })),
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
