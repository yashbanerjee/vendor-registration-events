/**
 * Client contractor report. Same workbook the admin panel Export downloads.
 *
 *   npx tsx --env-file=.env scripts/export-contractor-report.ts
 *
 * Use this script for every contractor-report export.
 */
import os from "node:os";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { approvedDesignStandKeys, buildContractorReport, render3dFieldIds } from "../src/platform/contractor-report";
import { verifiedDesignDocuments } from "../src/documents/verified-designs";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

async function main() {
  const generatedAt = new Date();
  const data = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const org = await tx.organization.findFirst({
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true },
      });
      if (!org) throw new Error("No organization found.");

      const vendors = await tx.vendor.findMany({
        where: { organizationId: org.id, archivedAt: null, hidden: false, status: { not: "ARCHIVED" } },
        orderBy: [{ companyName: "asc" }, { contactName: "asc" }],
        select: {
          companyName: true,
          contactName: true,
          email: true,
          phone: true,
          standNumber: true,
          sponsorCompanyName: true,
          createdAt: true,
          stands: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { standNumber: true, sponsorCompanyName: true },
          },
          materialSpecification: {
            select: { id: true, status: true, filename: true, uploadedAt: true, storageKey: true },
          },
        },
      });

      const formVersions = await tx.formVersion.findMany({
        where: { organizationId: org.id },
        select: { schema: true },
      });
      const renderFieldIds = render3dFieldIds(formVersions.map((row) => row.schema));
      const submittedDesigns = renderFieldIds.length
        ? await tx.document.findMany({
            where: {
              organizationId: org.id,
              deletedAt: null,
              status: "AVAILABLE",
              fieldId: { in: renderFieldIds },
              vendor: { archivedAt: null, hidden: false, status: { not: "ARCHIVED" } },
            },
            select: {
              vendor: {
                select: {
                  standNumber: true,
                  stands: { select: { standNumber: true } },
                },
              },
              assignment: { select: { vendorStand: { select: { standNumber: true } } } },
            },
          })
        : [];

      const approvedDesigns = await verifiedDesignDocuments(tx, org.id, renderFieldIds);
      const currentDesignAssignments = new Set(
        (
          await tx.document.findMany({
            where: {
              organizationId: org.id,
              deletedAt: null,
              status: "AVAILABLE",
              fieldId: { in: renderFieldIds },
              vendor: { archivedAt: null, hidden: false, status: { not: "ARCHIVED" } },
            },
            select: { assignmentId: true },
          })
        )
          .map((row) => row.assignmentId)
          .filter((id): id is string => Boolean(id)),
      );
      const approvedDesignCount = approvedDesigns.filter(
        (row) => row.status === "AVAILABLE" || !row.assignmentId || !currentDesignAssignments.has(row.assignmentId),
      ).length;

      return { org, vendors, submittedDesigns, approvedDesigns, approvedDesignCount };
    },
    { timeout: 120_000 },
  );

  const report = await buildContractorReport({
    orgName: data.org.name,
    vendors: data.vendors,
    submittedStandKeys: approvedDesignStandKeys(data.submittedDesigns),
    approvedStandKeys: approvedDesignStandKeys(data.approvedDesigns),
    approvedDesignCount: data.approvedDesignCount,
    generatedAt,
    downloadOrigin: "https://iktva.raa-controldeck.com",
  });

  const stamp = generatedAt.toISOString().slice(0, 19).replace(/[:T]/g, "-");
  const outPath = path.join(os.homedir(), "Downloads", `IKTVA27-Contractor-Report-${stamp}.xlsx`);
  const { writeFile } = await import("node:fs/promises");
  await writeFile(outPath, report.buffer);

  console.log(
    JSON.stringify(
      {
        ok: true,
        path: outPath,
        registeredContractors: report.registeredContractors,
        designSubmitted: report.designSubmitted,
        approved: report.approved,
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
