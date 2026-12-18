/**
 * Verify TE-P06 / TE-P04 / H3-D02 are gone from archived vendors across sections.
 *   npx tsx --env-file=.env scripts/verify-stands-gone-from-archive.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey, compactStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const TARGETS = ["TE-P06", "TE-P04", "H3-D02"] as const;

function mentions(value: string | null | undefined) {
  if (!value) return false;
  const n = normalizeStandKey(value);
  const c = compactStandKey(value);
  return TARGETS.some((stand) => {
    const key = normalizeStandKey(stand);
    const compact = compactStandKey(stand);
    return n === key || c === compact || n.includes(key) || c.includes(compact);
  });
}

async function main() {
  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const stands = await tx.vendorStand.findMany({
      where: { vendor: { archivedAt: { not: null } } },
      select: {
        standNumber: true,
        vendor: { select: { companyName: true, email: true, archivedAt: true } },
      },
    });

    const vendors = await tx.vendor.findMany({
      where: { archivedAt: { not: null } },
      select: { id: true, companyName: true, standNumber: true, sponsorCompanyName: true, email: true },
    });

    const returns = await tx.exhibitionFormReturn.findMany({
      where: { vendor: { archivedAt: { not: null } } },
      select: {
        id: true,
        filename: true,
        storageKey: true,
        vendor: { select: { companyName: true, email: true } },
        files: { select: { filename: true, name: true } },
      },
    });

    const docs = await tx.document.findMany({
      where: {
        vendor: { archivedAt: { not: null } },
        deletedAt: null,
        status: { in: ["AVAILABLE", "REPLACED"] },
      },
      select: {
        id: true,
        status: true,
        versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true } },
        vendor: { select: { companyName: true } },
      },
    });

    const assignments = await tx.formAssignment.findMany({
      where: {
        vendor: { archivedAt: { not: null } },
        status: { not: "REVOKED" },
      },
      select: {
        id: true,
        status: true,
        vendorStand: { select: { standNumber: true } },
        vendor: { select: { companyName: true } },
      },
    });

    return {
      archivedStandsMatching: stands.filter((s) => mentions(s.standNumber)),
      archivedVendorDisplayMatching: vendors.filter(
        (v) => mentions(v.standNumber) || mentions(v.sponsorCompanyName),
      ),
      archivedReturnsMatching: returns.filter(
        (r) =>
          mentions(r.filename) ||
          r.files.some((f) => mentions(f.filename) || mentions(f.name)),
      ),
      archivedDocsMatching: docs.filter((d) => mentions(d.versions[0]?.filename)),
      openArchivedAssignmentsMatching: assignments.filter((a) => mentions(a.vendorStand?.standNumber)),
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
