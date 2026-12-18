/**
 * List stands that belong to archived contractors.
 *   npx tsx --env-file=.env scripts/list-archived-stands.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

async function main() {
  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const archivedStands = await tx.vendorStand.findMany({
      where: {
        vendor: { archivedAt: { not: null } },
      },
      orderBy: [{ standNumber: "asc" }, { createdAt: "asc" }],
      select: {
        standNumber: true,
        sponsorCompanyName: true,
        vendor: {
          select: {
            companyName: true,
            contactName: true,
            email: true,
            status: true,
            archivedAt: true,
            reference: true,
          },
        },
      },
    });

    const liveKeys = new Set(
      (
        await tx.vendorStand.findMany({
          where: { vendor: { archivedAt: null, hidden: false } },
          select: { standNumber: true },
        })
      ).map((s) => normalizeStandKey(s.standNumber)),
    );

    const rows = archivedStands.map((s) => {
      const key = normalizeStandKey(s.standNumber);
      return {
        standNumber: s.standNumber,
        sponsor: s.sponsorCompanyName,
        contractor: s.vendor.companyName,
        contact: s.vendor.contactName,
        email: s.vendor.email,
        archivedAt: s.vendor.archivedAt,
        alsoLiveElsewhere: liveKeys.has(key),
      };
    });

    // Unique stands that are archived-only (not on any live contractor)
    const archivedOnly = rows
      .filter((r) => !r.alsoLiveElsewhere)
      .filter((r, index, all) => all.findIndex((x) => normalizeStandKey(x.standNumber) === normalizeStandKey(r.standNumber)) === index)
      .map((r) => ({
        standNumber: r.standNumber,
        sponsor: r.sponsor,
        contractor: r.contractor,
        contact: r.contact,
        archivedAt: r.archivedAt,
      }));

    const archivedButAlsoLive = rows
      .filter((r) => r.alsoLiveElsewhere)
      .filter((r, index, all) => all.findIndex((x) => normalizeStandKey(x.standNumber) === normalizeStandKey(r.standNumber)) === index)
      .map((r) => ({
        standNumber: r.standNumber,
        sponsorOnArchived: r.sponsor,
        archivedContractor: r.contractor,
        note: "Also present on a live contractor",
      }));

    return {
      archivedStandRows: rows.length,
      archivedOnlyCount: archivedOnly.length,
      archivedOnly,
      archivedButAlsoLive,
      allArchivedRows: rows,
    };
  });

  console.log(JSON.stringify(out, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
