/**
 * Update HABI (rhey@habiarabia.com) stand H3-D01 → H3-D02 (JANA Marine Services).
 *
 *   npx tsx --env-file=.env scripts/update-habi-stand-h3-d02.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const TARGET_EMAIL = "rhey@habiarabia.com";
const FROM_STAND = "H3-D01";
const TO_STAND = "H3-D02";
const SPONSOR_HINT = /jana\s+marine/i;

async function main() {
  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

      const org = await tx.organization.findFirst({
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true },
      });
      if (!org) throw new Error("No organization found.");

      const vendor = await tx.vendor.findFirst({
        where: {
          organizationId: org.id,
          archivedAt: null,
          email: { equals: TARGET_EMAIL, mode: "insensitive" },
        },
        select: {
          id: true,
          reference: true,
          companyName: true,
          contactName: true,
          email: true,
          standNumber: true,
          sponsorCompanyName: true,
          stands: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: {
              id: true,
              standNumber: true,
              sponsorCompanyName: true,
              sortOrder: true,
            },
          },
        },
      });
      if (!vendor) throw new Error(`Vendor not found: ${TARGET_EMAIL}`);

      const fromKey = normalizeStandKey(FROM_STAND);
      const toKey = normalizeStandKey(TO_STAND);

      const targetStand =
        vendor.stands.find(
          (stand) =>
            normalizeStandKey(stand.standNumber) === fromKey && SPONSOR_HINT.test(stand.sponsorCompanyName || ""),
        ) ||
        vendor.stands.find((stand) => normalizeStandKey(stand.standNumber) === fromKey);

      if (!targetStand) {
        throw new Error(
          `Stand ${FROM_STAND} not found on ${vendor.companyName}. Current stands: ${vendor.stands
            .map((stand) => `${stand.standNumber} (${stand.sponsorCompanyName})`)
            .join("; ")}`,
        );
      }

      // Block if another contractor (or another of this vendor's stands) already has TO_STAND.
      const clash = await tx.vendorStand.findFirst({
        where: {
          organizationId: org.id,
          id: { not: targetStand.id },
          vendor: { archivedAt: null, hidden: false },
        },
        select: {
          id: true,
          standNumber: true,
          sponsorCompanyName: true,
          vendor: { select: { companyName: true, email: true, reference: true } },
        },
      });
      // Find by normalized key among all active stands.
      const allStands = await tx.vendorStand.findMany({
        where: {
          organizationId: org.id,
          id: { not: targetStand.id },
          vendor: { archivedAt: null, hidden: false },
        },
        select: {
          id: true,
          standNumber: true,
          sponsorCompanyName: true,
          vendor: { select: { companyName: true, email: true, reference: true } },
        },
      });
      const taken = allStands.find((stand) => normalizeStandKey(stand.standNumber) === toKey);
      if (taken) {
        throw new Error(
          `Stand ${TO_STAND} is already used by ${taken.vendor.companyName} <${taken.vendor.email}> (${taken.vendor.reference}).`,
        );
      }
      void clash;

      const updated = await tx.vendorStand.update({
        where: { id: targetStand.id },
        data: { standNumber: TO_STAND },
        select: {
          id: true,
          standNumber: true,
          sponsorCompanyName: true,
          sortOrder: true,
        },
      });

      // Keep legacy vendor.standNumber in sync when it still lists the old stand.
      const legacyParts = (vendor.standNumber || "")
        .split(/[;,]/)
        .map((part) => part.trim())
        .filter(Boolean);
      const nextLegacy = legacyParts.map((part) =>
        normalizeStandKey(part) === fromKey ? TO_STAND : part,
      );
      const legacyChanged = nextLegacy.join("; ") !== legacyParts.join("; ");
      if (legacyChanged) {
        await tx.vendor.update({
          where: { id: vendor.id },
          data: { standNumber: nextLegacy.join("; ") },
        });
      }

      // Refresh joined stand label from current stands list.
      const refreshed = await tx.vendorStand.findMany({
        where: { vendorId: vendor.id },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        select: { standNumber: true, sponsorCompanyName: true },
      });
      await tx.vendor.update({
        where: { id: vendor.id },
        data: {
          standNumber: refreshed.map((stand) => stand.standNumber).filter(Boolean).join("; "),
          sponsorCompanyName: refreshed.map((stand) => stand.sponsorCompanyName).filter(Boolean).join("; "),
        },
      });

      const admin = await tx.user.findFirst({
        where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
        select: { id: true },
        orderBy: { createdAt: "asc" },
      });
      if (admin) {
        await tx.auditLog.create({
          data: {
            organizationId: org.id,
            actorId: admin.id,
            actorRole: "admin",
            action: "vendor.stand_updated",
            resourceType: "vendor_stand",
            resourceId: updated.id,
            vendorId: vendor.id,
            previousValue: {
              standNumber: targetStand.standNumber,
              sponsorCompanyName: targetStand.sponsorCompanyName,
            },
            newValue: {
              standNumber: updated.standNumber,
              sponsorCompanyName: updated.sponsorCompanyName,
              source: "update-habi-stand-h3-d02",
            },
          },
        });
      }

      return {
        organization: org.name,
        vendor: {
          reference: vendor.reference,
          company: vendor.companyName,
          contact: vendor.contactName,
          email: vendor.email,
        },
        before: {
          standNumber: targetStand.standNumber,
          sponsor: targetStand.sponsorCompanyName,
        },
        after: {
          standNumber: updated.standNumber,
          sponsor: updated.sponsorCompanyName,
        },
        allStands: refreshed,
      };
    },
    { timeout: 60_000 },
  );

  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
