/**
 * Put TE-P04 (C.A.T. International) on the live HABI contractor so it appears
 * on admin Contractors search.
 *
 * Dry-run:
 *   npx tsx --env-file=.env scripts/restore-tep04-live.ts
 * Apply:
 *   npx tsx --env-file=.env scripts/restore-tep04-live.ts --apply
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";
import { replaceVendorStands, syncStandAssignments } from "../src/common/vendor-details";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const APPLY = process.argv.includes("--apply");

const STAND = "TE-P04";
const SPONSOR = "C.A.T. International";
const LIVE_EMAIL = "paulo@habiarabia.com";

async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const org = await tx.organization.findFirst({
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true },
    });
    if (!org) throw new Error("No organization found.");

    const admin = await tx.user.findFirst({
      where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    if (!admin) throw new Error("No admin user found.");

    const target = await tx.vendor.findFirst({
      where: {
        organizationId: org.id,
        archivedAt: null,
        email: { equals: LIVE_EMAIL, mode: "insensitive" },
      },
      select: {
        id: true,
        companyName: true,
        contactName: true,
        email: true,
        stands: {
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
          select: { id: true, standNumber: true, sponsorCompanyName: true },
        },
      },
    });
    if (!target) throw new Error(`Live contractor not found: ${LIVE_EMAIL}`);

    const allLive = await tx.vendorStand.findMany({
      where: { organizationId: org.id, vendor: { archivedAt: null, hidden: false } },
      select: {
        standNumber: true,
        sponsorCompanyName: true,
        vendor: { select: { id: true, companyName: true, email: true } },
      },
    });
    const clash = allLive.find((s) => normalizeStandKey(s.standNumber) === normalizeStandKey(STAND));
    if (clash && clash.vendor.id !== target.id) {
      throw new Error(`TE-P04 already live on ${clash.vendor.companyName} <${clash.vendor.email}>`);
    }

    const nextStands = [
      ...target.stands
        .filter((s) => normalizeStandKey(s.standNumber) !== normalizeStandKey(STAND))
        .map((s) => ({
          standNumber: s.standNumber,
          sponsorCompanyName: s.sponsorCompanyName,
        })),
      { standNumber: STAND, sponsorCompanyName: SPONSOR },
    ];

    let saved = target.stands.map((s) => ({
      id: s.id,
      standNumber: s.standNumber,
      sponsorCompanyName: s.sponsorCompanyName,
    }));
    let vendorAfter: { standNumber: string; sponsorCompanyName: string } | null = null;

    if (APPLY) {
      saved = await replaceVendorStands(tx, org.id, target.id, nextStands, { actorId: admin.id });
      await syncStandAssignments(tx, {
        organizationId: org.id,
        vendorId: target.id,
        createdById: admin.id,
      });
      vendorAfter = await tx.vendor.findUniqueOrThrow({
        where: { id: target.id },
        select: { standNumber: true, sponsorCompanyName: true },
      });
      await tx.auditLog.create({
        data: {
          organizationId: org.id,
          actorId: admin.id,
          actorRole: "admin",
          action: "vendor.stand_restored_for_admin",
          resourceType: "vendor",
          resourceId: target.id,
          vendorId: target.id,
          newValue: {
            standNumber: STAND,
            sponsorCompanyName: SPONSOR,
            stands: nextStands,
            reason: "Restore TE-P04 on live HABI so Contractors admin search shows it",
          },
        },
      });
    }

    return {
      apply: APPLY,
      target: {
        id: target.id,
        companyName: target.companyName,
        contactName: target.contactName,
        email: target.email,
        beforeStands: target.stands,
      },
      nextStands,
      afterStands: APPLY ? saved : null,
      vendorDisplay: vendorAfter,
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
