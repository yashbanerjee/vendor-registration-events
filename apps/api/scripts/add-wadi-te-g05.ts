/**
 * Adds stand TE-G05 (NOV Saudi Arabia) to WADI AL-AJYAL and syncs a form assignment for it.
 *
 *   npx tsx --env-file=.env scripts/add-wadi-te-g05.ts
 */
import { PrismaClient } from "@prisma/client";
import { replaceVendorStands, syncStandAssignments } from "../src/common/vendor-details";

const prisma = new PrismaClient();
const VENDOR_ID = "9c8aa3ae-a0cf-4f7a-a351-3163a935a089";
const STAND = "TE-G05";
const SPONSOR = "NOV Saudi Arabia";

async function main() {
  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const vendor = await tx.vendor.findUnique({
        where: { id: VENDOR_ID },
        select: {
          id: true,
          organizationId: true,
          reference: true,
          companyName: true,
          email: true,
          stands: { orderBy: { sortOrder: "asc" }, select: { standNumber: true, sponsorCompanyName: true } },
        },
      });
      if (!vendor) throw new Error("Vendor not found.");

      const already = vendor.stands.some((row) => row.standNumber.trim().toUpperCase() === STAND);
      const stands = already
        ? vendor.stands.map((row) =>
            row.standNumber.trim().toUpperCase() === STAND
              ? { standNumber: STAND, sponsorCompanyName: SPONSOR }
              : { standNumber: row.standNumber, sponsorCompanyName: row.sponsorCompanyName },
          )
        : [
            ...vendor.stands.map((row) => ({ standNumber: row.standNumber, sponsorCompanyName: row.sponsorCompanyName })),
            { standNumber: STAND, sponsorCompanyName: SPONSOR },
          ];

      const saved = await replaceVendorStands(tx, vendor.organizationId, vendor.id, stands);
      const admin = await tx.user.findFirst({
        where: { organizationId: vendor.organizationId, vendorId: null, status: "ACTIVE" },
        select: { id: true },
      });
      await syncStandAssignments(tx, {
        organizationId: vendor.organizationId,
        vendorId: vendor.id,
        createdById: admin?.id ?? vendor.id,
      });

      const assignments = await tx.formAssignment.findMany({
        where: { vendorId: vendor.id, status: { not: "REVOKED" } },
        select: {
          id: true,
          status: true,
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        },
        orderBy: { createdAt: "asc" },
      });

      return {
        vendor: { reference: vendor.reference, companyName: vendor.companyName, email: vendor.email },
        alreadyHadStand: already,
        stands: saved.map((row) => ({ standNumber: row.standNumber, sponsor: row.sponsorCompanyName })),
        assignments: assignments.map((row) => ({
          id: row.id,
          status: row.status,
          stand: row.vendorStand?.standNumber ?? null,
          sponsor: row.vendorStand?.sponsorCompanyName ?? null,
        })),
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
  .finally(() => prisma.$disconnect());
