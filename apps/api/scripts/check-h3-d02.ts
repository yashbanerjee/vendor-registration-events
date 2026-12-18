/**
 * Look up stand H3-D02 and sponsor details.
 *   npx tsx --env-file=.env scripts/check-h3-d02.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey, compactStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const TARGET = "H3-D02";

function matchesStand(value: string | null | undefined) {
  if (!value) return false;
  const key = normalizeStandKey(TARGET);
  const compact = compactStandKey(TARGET);
  const n = normalizeStandKey(value);
  const c = compactStandKey(value);
  return n === key || c === compact || n.includes(key) || c.includes(compact);
}

async function main() {
  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const stands = await tx.vendorStand.findMany({
      select: {
        id: true,
        standNumber: true,
        sponsorCompanyName: true,
        createdAt: true,
        updatedAt: true,
        vendor: {
          select: {
            id: true,
            reference: true,
            companyName: true,
            contactName: true,
            email: true,
            phone: true,
            standNumber: true,
            sponsorCompanyName: true,
            status: true,
            hidden: true,
            archivedAt: true,
            createdAt: true,
            updatedAt: true,
            stands: {
              orderBy: { sortOrder: "asc" },
              select: { standNumber: true, sponsorCompanyName: true },
            },
          },
        },
      },
    });

    const matching = stands.filter((s) => matchesStand(s.standNumber));

    const assignments = await tx.formAssignment.findMany({
      where: {
        OR: [
          { vendorStand: { standNumber: { contains: "H3-D02", mode: "insensitive" } } },
          { vendorStand: { standNumber: { contains: "H3D02", mode: "insensitive" } } },
          { vendor: { standNumber: { contains: "H3-D02", mode: "insensitive" } } },
        ],
      },
      select: {
        id: true,
        status: true,
        updatedAt: true,
        vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        vendor: {
          select: {
            companyName: true,
            contactName: true,
            email: true,
            archivedAt: true,
            status: true,
          },
        },
        formVersion: { select: { template: { select: { name: true } } } },
      },
      take: 20,
    });

    return {
      matching: matching.map((s) => ({
        standNumber: s.standNumber,
        sponsor: s.sponsorCompanyName,
        standId: s.id,
        standCreatedAt: s.createdAt,
        standUpdatedAt: s.updatedAt,
        vendor: {
          id: s.vendor.id,
          reference: s.vendor.reference,
          companyName: s.vendor.companyName,
          contactName: s.vendor.contactName,
          email: s.vendor.email,
          phone: s.vendor.phone,
          status: s.vendor.status,
          hidden: s.vendor.hidden,
          archivedAt: s.vendor.archivedAt,
          allStands: s.vendor.stands,
          displayStandNumber: s.vendor.standNumber,
          displaySponsor: s.vendor.sponsorCompanyName,
        },
      })),
      assignments: assignments.filter(
        (a) =>
          matchesStand(a.vendorStand?.standNumber) ||
          matchesStand(a.vendor.companyName) ||
          true,
      ).map((a) => ({
        status: a.status,
        form: a.formVersion.template.name,
        stand: a.vendorStand?.standNumber,
        sponsor: a.vendorStand?.sponsorCompanyName,
        vendor: a.vendor.companyName,
        contact: a.vendor.contactName,
        email: a.vendor.email,
        archived: a.vendor.archivedAt,
        updatedAt: a.updatedAt,
      })),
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
