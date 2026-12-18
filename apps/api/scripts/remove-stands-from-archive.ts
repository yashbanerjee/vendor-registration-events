/**
 * Remove TE-P06, TE-P04, H3-D02 from archived contractors only.
 * Live contractors keep these stands.
 *
 * Dry-run:
 *   npx tsx --env-file=.env scripts/remove-stands-from-archive.ts
 * Apply:
 *   npx tsx --env-file=.env scripts/remove-stands-from-archive.ts --apply
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";
import { flattenedDetails } from "../src/common/vendor-details";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const APPLY = process.argv.includes("--apply");

const REMOVE = new Set(["TE-P06", "TE-P04", "H3-D02"].map((s) => normalizeStandKey(s)));

async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const org = await tx.organization.findFirst({
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!org) throw new Error("No organization found.");

    const admin = await tx.user.findFirst({
      where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });

    const archivedVendors = await tx.vendor.findMany({
      where: { organizationId: org.id, archivedAt: { not: null } },
      select: {
        id: true,
        companyName: true,
        contactName: true,
        email: true,
        archivedAt: true,
        stands: {
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
          select: { id: true, standNumber: true, sponsorCompanyName: true },
        },
      },
    });

    const planned: Array<{
      vendorId: string;
      companyName: string;
      contactName: string;
      email: string;
      remove: Array<{ id: string; standNumber: string; sponsorCompanyName: string }>;
      keep: Array<{ standNumber: string; sponsorCompanyName: string }>;
    }> = [];

    for (const vendor of archivedVendors) {
      const remove = vendor.stands.filter((s) => REMOVE.has(normalizeStandKey(s.standNumber)));
      if (!remove.length) continue;
      const keep = vendor.stands
        .filter((s) => !REMOVE.has(normalizeStandKey(s.standNumber)))
        .map((s) => ({ standNumber: s.standNumber, sponsorCompanyName: s.sponsorCompanyName }));
      planned.push({
        vendorId: vendor.id,
        companyName: vendor.companyName,
        contactName: vendor.contactName,
        email: vendor.email,
        remove,
        keep,
      });
    }

    const applied: typeof planned = [];

    if (APPLY) {
      for (const item of planned) {
        const removeIds = item.remove.map((s) => s.id);
        await tx.formAssignment.updateMany({
          where: {
            organizationId: org.id,
            vendorId: item.vendorId,
            vendorStandId: { in: removeIds },
            status: { not: "REVOKED" },
          },
          data: { status: "REVOKED", lockVersion: { increment: 1 } },
        });
        // Detach then delete so SetNull / FK stays clean
        await tx.formAssignment.updateMany({
          where: { organizationId: org.id, vendorId: item.vendorId, vendorStandId: { in: removeIds } },
          data: { vendorStandId: null },
        });
        await tx.vendorStand.deleteMany({ where: { id: { in: removeIds } } });

        const flat = flattenedDetails({ stands: item.keep });
        await tx.vendor.update({
          where: { id: item.vendorId },
          data: {
            standNumber: flat.standNumber,
            sponsorCompanyName: flat.sponsorCompanyName,
          },
        });

        await tx.auditLog.create({
          data: {
            organizationId: org.id,
            actorId: admin?.id ?? null,
            actorRole: "admin",
            action: "vendor.archived_stands_removed",
            resourceType: "vendor",
            resourceId: item.vendorId,
            vendorId: item.vendorId,
            previousValue: {
              removed: item.remove.map((s) => ({
                standNumber: s.standNumber,
                sponsorCompanyName: s.sponsorCompanyName,
              })),
            },
            newValue: { kept: item.keep },
          },
        });

        applied.push(item);
      }
    }

    // Verify live still has them
    const liveStill = await tx.vendorStand.findMany({
      where: {
        organizationId: org.id,
        vendor: { archivedAt: null, hidden: false },
      },
      select: {
        standNumber: true,
        sponsorCompanyName: true,
        vendor: { select: { companyName: true, contactName: true, email: true } },
      },
    });
    const liveTargets = liveStill.filter((s) => REMOVE.has(normalizeStandKey(s.standNumber)));

    return {
      apply: APPLY,
      planned,
      appliedCount: applied.length,
      liveStillHas: liveTargets.map((s) => ({
        standNumber: s.standNumber,
        sponsor: s.sponsorCompanyName,
        contractor: s.vendor.companyName,
        contact: s.vendor.contactName,
        email: s.vendor.email,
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
