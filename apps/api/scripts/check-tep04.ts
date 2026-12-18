/**
 * Check whether stand TE-P04 still exists or was deleted/archived.
 *
 *   npx tsx --env-file=.env scripts/check-tep04.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey, compactStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const TARGET = "TE-P04";

function matchesStand(value: string | null | undefined) {
  if (!value) return false;
  const key = normalizeStandKey(TARGET);
  const compact = compactStandKey(TARGET);
  const n = normalizeStandKey(value);
  const c = compactStandKey(value);
  return n === key || c === compact || n.includes(key) || c.includes(compact);
}

async function main() {
  const result = await prisma.$transaction(async (tx) => {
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
            standNumber: true,
            sponsorCompanyName: true,
            status: true,
            hidden: true,
            archivedAt: true,
            createdAt: true,
            updatedAt: true,
          },
        },
      },
    });
    const matchingStands = stands.filter((s) => matchesStand(s.standNumber));

    const vendors = await tx.vendor.findMany({
      where: {
        OR: [
          { standNumber: { contains: "TE-P04", mode: "insensitive" } },
          { standNumber: { contains: "TEP04", mode: "insensitive" } },
          { standNumber: { contains: "P04", mode: "insensitive" } },
        ],
      },
      select: {
        id: true,
        reference: true,
        companyName: true,
        contactName: true,
        email: true,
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
    });
    const matchingVendors = vendors.filter(
      (v) =>
        matchesStand(v.standNumber) ||
        v.stands.some((s) => matchesStand(s.standNumber)),
    );

    const assignments = await tx.formAssignment.findMany({
      where: {
        OR: [
          { vendorStand: { standNumber: { contains: "TE-P04", mode: "insensitive" } } },
          { vendorStand: { standNumber: { contains: "TEP04", mode: "insensitive" } } },
          { vendor: { standNumber: { contains: "TE-P04", mode: "insensitive" } } },
        ],
      },
      select: {
        id: true,
        status: true,
        createdAt: true,
        updatedAt: true,
        vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        vendor: {
          select: {
            companyName: true,
            contactName: true,
            email: true,
            standNumber: true,
            archivedAt: true,
            hidden: true,
          },
        },
        formVersion: { select: { template: { select: { name: true } } } },
      },
      take: 50,
    });

    const returns = await tx.exhibitionFormReturn.findMany({
      where: {
        OR: [
          { filename: { contains: "TE-P04", mode: "insensitive" } },
          { filename: { contains: "TEP04", mode: "insensitive" } },
          { vendor: { standNumber: { contains: "TE-P04", mode: "insensitive" } } },
          { files: { some: { OR: [
            { filename: { contains: "TE-P04", mode: "insensitive" } },
            { filename: { contains: "TEP04", mode: "insensitive" } },
            { name: { contains: "TE-P04", mode: "insensitive" } },
          ] } } },
        ],
      },
      select: {
        id: true,
        filename: true,
        uploadedAt: true,
        createdAt: true,
        vendor: {
          select: {
            companyName: true,
            contactName: true,
            email: true,
            standNumber: true,
            archivedAt: true,
            hidden: true,
          },
        },
        form: { select: { name: true } },
        files: {
          select: { filename: true, name: true, uploadedAt: true },
          take: 10,
        },
      },
      take: 50,
    });

    const auditRaw = await tx.$queryRaw<
      Array<{
        action: string;
        resource_type: string;
        resource_id: string | null;
        created_at: Date;
        previous_value: unknown;
        new_value: unknown;
      }>
    >`
      SELECT action, resource_type, resource_id, created_at, previous_value, new_value
      FROM audit_logs
      WHERE
        COALESCE(previous_value::text, '') ILIKE '%TE-P04%'
        OR COALESCE(new_value::text, '') ILIKE '%TE-P04%'
        OR COALESCE(previous_value::text, '') ILIKE '%TEP04%'
        OR COALESCE(new_value::text, '') ILIKE '%TEP04%'
      ORDER BY created_at DESC
      LIMIT 40
    `;

    const nearbyP = stands.filter((s) => {
      const key = normalizeStandKey(s.standNumber);
      return key.includes("TE-P0") || key.includes("TEP0") || key.endsWith("P04");
    });

    return {
      matchingStands,
      matchingVendors,
      assignments: assignments.filter(
        (a) =>
          matchesStand(a.vendorStand?.standNumber) ||
          matchesStand(a.vendor.standNumber),
      ),
      returns: returns.filter(
        (r) =>
          matchesStand(r.filename) ||
          matchesStand(r.vendor.standNumber) ||
          r.files.some((f) => matchesStand(f.filename) || matchesStand(f.name)),
      ),
      auditRaw,
      nearbyP: nearbyP.map((s) => ({
        standNumber: s.standNumber,
        sponsor: s.sponsorCompanyName,
        vendor: s.vendor.companyName,
        contact: s.vendor.contactName,
        email: s.vendor.email,
        archived: s.vendor.archivedAt,
        hidden: s.vendor.hidden,
      })),
    };
  });

  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
