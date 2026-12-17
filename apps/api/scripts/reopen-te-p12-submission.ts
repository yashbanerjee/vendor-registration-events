/**
 * Reopen Vega Events / TE-P12 so the contractor can upload documents again.
 *
 *   npx tsx --env-file=.env scripts/reopen-te-p12-submission.ts
 */
import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const TARGET_EMAIL = "hossam@vega-events.com";
const TARGET_STAND = "TE-P12";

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
          companyName: true,
          contactName: true,
          email: true,
          stands: { select: { id: true, standNumber: true, sponsorCompanyName: true } },
        },
      });
      if (!vendor) throw new Error(`Vendor not found: ${TARGET_EMAIL}`);

      const stand = vendor.stands.find(
        (row) => row.standNumber.trim().toUpperCase() === TARGET_STAND.toUpperCase(),
      );

      const assignments = await tx.formAssignment.findMany({
        where: {
          organizationId: org.id,
          vendorId: vendor.id,
          status: { not: "REVOKED" },
          ...(stand ? { vendorStandId: stand.id } : {}),
        },
        select: {
          id: true,
          status: true,
          submittedAt: true,
          lockVersion: true,
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          formVersion: { select: { template: { select: { name: true } } } },
          exhibition: { select: { name: true } },
          submission: { select: { id: true } },
        },
        orderBy: { updatedAt: "desc" },
      });

      // Prefer the TE-P12-linked assignment; otherwise the latest submitted one for this vendor.
      const assignment =
        assignments.find((row) => row.vendorStand?.standNumber?.toUpperCase() === TARGET_STAND.toUpperCase()) ||
        assignments.find((row) =>
          ["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "CORRECTION_REQUESTED"].includes(row.status),
        ) ||
        assignments[0];
      if (!assignment) throw new Error("No form assignment found for this contractor.");

      if (assignment.submission) {
        await tx.correctionRequest.updateMany({
          where: { submissionId: assignment.submission.id, status: "OPEN" },
          data: { status: "SUPERSEDED", resolvedAt: new Date() },
        });
      }

      const updated = await tx.formAssignment.update({
        where: { id: assignment.id },
        data: {
          status: "IN_PROGRESS",
          submittedAt: null,
          approvedAt: null,
          approvedRevisionId: null,
          lockVersion: { increment: 1 },
        },
        select: {
          id: true,
          status: true,
          submittedAt: true,
          lockVersion: true,
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        },
      });

      const admin = await tx.user.findFirst({
        where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
        select: { id: true },
        orderBy: { createdAt: "asc" },
      });
      await tx.auditLog.create({
        data: {
          organizationId: org.id,
          actorId: admin?.id,
          actorRole: "admin",
          action: "assignment.reopened_for_upload",
          resourceType: "assignment",
          resourceId: assignment.id,
          vendorId: vendor.id,
          newValue: {
            from: assignment.status,
            to: "IN_PROGRESS",
            stand: TARGET_STAND,
            reason: "Admin reopened so contractor can upload documents again",
          },
        },
      });

      return {
        organization: org.name,
        vendor: {
          company: vendor.companyName,
          contact: vendor.contactName,
          email: vendor.email,
        },
        before: {
          id: assignment.id,
          status: assignment.status,
          submittedAt: assignment.submittedAt,
          stand: assignment.vendorStand?.standNumber,
          sponsor: assignment.vendorStand?.sponsorCompanyName,
          form: assignment.formVersion.template.name,
          exhibition: assignment.exhibition.name,
        },
        after: updated,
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
