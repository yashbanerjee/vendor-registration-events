/**
 * Find recent stand-number changes and compare contractor stands vs form/power data.
 *
 *   npx tsx --env-file=.env scripts/find-stand-updates.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

function fmt(value: Date | null | undefined) {
  if (!value) return null;
  return value.toISOString();
}

async function main() {
  const since = new Date("2026-12-16T00:00:00.000Z");

  const out = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

      const audits = await tx.auditLog.findMany({
        where: {
          createdAt: { gte: since },
          OR: [
            { action: { contains: "stand", mode: "insensitive" } },
            { resourceType: { contains: "stand", mode: "insensitive" } },
            { action: { contains: "vendor", mode: "insensitive" } },
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 200,
        select: {
          action: true,
          resourceType: true,
          resourceId: true,
          vendorId: true,
          createdAt: true,
          previousValue: true,
          newValue: true,
        },
      });

      const standAudits = audits.filter((a) => {
        const blob = `${a.action} ${a.resourceType} ${JSON.stringify(a.previousValue)} ${JSON.stringify(a.newValue)}`.toLowerCase();
        return /stand|h3-d0|te-g|sponsor/.test(blob);
      });

      // HABI / H3-D01 / H3-D02 focus from screenshot
      const habiVendors = await tx.vendor.findMany({
        where: {
          OR: [
            { companyName: { contains: "HABI", mode: "insensitive" } },
            { email: { contains: "habi", mode: "insensitive" } },
            { contactName: { contains: "Rhey", mode: "insensitive" } },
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
          archivedAt: true,
          hidden: true,
          stands: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: {
              id: true,
              standNumber: true,
              sponsorCompanyName: true,
              sortOrder: true,
              updatedAt: true,
              createdAt: true,
            },
          },
        },
      });

      const spiro = await tx.vendor.findMany({
        where: {
          OR: [
            { companyName: { contains: "Spiro", mode: "insensitive" } },
            { email: { contains: "spiro", mode: "insensitive" } },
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
          archivedAt: true,
          hidden: true,
          stands: {
            select: { id: true, standNumber: true, sponsorCompanyName: true, updatedAt: true },
          },
        },
      });

      const vendorIds = [...habiVendors, ...spiro].map((v) => v.id);

      const assignments = vendorIds.length
        ? await tx.formAssignment.findMany({
            where: { vendorId: { in: vendorIds } },
            select: {
              id: true,
              status: true,
              vendorId: true,
              vendorStandId: true,
              submittedAt: true,
              updatedAt: true,
              vendorStand: {
                select: { id: true, standNumber: true, sponsorCompanyName: true },
              },
              vendor: { select: { companyName: true, email: true } },
            },
          })
        : [];

      const returns = vendorIds.length
        ? await tx.exhibitionFormReturn.findMany({
            where: { vendorId: { in: vendorIds } },
            select: {
              id: true,
              vendorId: true,
              status: true,
              filename: true,
              adminNote: true,
              uploadedAt: true,
              updatedAt: true,
              vendor: { select: { companyName: true, email: true } },
              files: {
                select: { id: true, name: true, filename: true, status: true, adminNote: true },
              },
            },
          })
        : [];

      // Stands updated recently
      const recentlyUpdatedStands = await tx.vendorStand.findMany({
        where: { updatedAt: { gte: since } },
        orderBy: { updatedAt: "desc" },
        take: 100,
        select: {
          id: true,
          standNumber: true,
          sponsorCompanyName: true,
          updatedAt: true,
          createdAt: true,
          vendor: {
            select: {
              id: true,
              companyName: true,
              contactName: true,
              email: true,
              standNumber: true,
              sponsorCompanyName: true,
              archivedAt: true,
              hidden: true,
            },
          },
        },
      });

      // Any assignment still pointing at H3-D01 for JANA / HABI
      const h3d01Assignments = await tx.formAssignment.findMany({
        where: {
          vendorStand: {
            OR: [
              { standNumber: { equals: "H3-D01", mode: "insensitive" } },
              { standNumber: { equals: "H3-D02", mode: "insensitive" } },
            ],
          },
        },
        select: {
          id: true,
          status: true,
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          vendor: {
            select: {
              id: true,
              companyName: true,
              email: true,
              standNumber: true,
              stands: { select: { standNumber: true, sponsorCompanyName: true } },
            },
          },
        },
      });

      return {
        standAudits: standAudits.slice(0, 50).map((a) => ({
          action: a.action,
          resourceType: a.resourceType,
          vendorId: a.vendorId,
          createdAt: fmt(a.createdAt),
          previousValue: a.previousValue,
          newValue: a.newValue,
        })),
        recentlyUpdatedStands: recentlyUpdatedStands.map((s) => ({
          standNumber: s.standNumber,
          sponsor: s.sponsorCompanyName,
          updatedAt: fmt(s.updatedAt),
          createdAt: fmt(s.createdAt),
          vendor: s.vendor,
          vendorLegacyStand: s.vendor.standNumber,
        })),
        habiVendors,
        spiro,
        assignments: assignments.map((a) => ({
          id: a.id,
          vendor: a.vendor.companyName,
          email: a.vendor.email,
          status: a.status,
          assignmentStand: a.vendorStand?.standNumber || null,
          assignmentSponsor: a.vendorStand?.sponsorCompanyName || null,
          vendorStandId: a.vendorStandId,
        })),
        returns: returns.map((r) => ({
          vendor: r.vendor.companyName,
          email: r.vendor.email,
          status: r.status,
          filename: r.filename,
          adminNote: r.adminNote,
          uploadedAt: fmt(r.uploadedAt),
          files: r.files,
        })),
        h3d01Assignments,
      };
    },
    { maxWait: 20000, timeout: 120000 },
  );

  // Mismatch report: vendor.stands vs vendor.standNumber legacy vs assignment stands
  const mismatches: Array<Record<string, unknown>> = [];
  for (const v of [...out.habiVendors, ...out.spiro]) {
    const standList = v.stands.map((s) => normalizeStandKey(s.standNumber)).filter(Boolean);
    const legacy = (v.standNumber || "")
      .split(/[;,]/)
      .map((p) => normalizeStandKey(p))
      .filter(Boolean);
    const legacyExtra = legacy.filter((s) => !standList.includes(s));
    const missingLegacy = standList.filter((s) => legacy.length && !legacy.includes(s));
    if (legacyExtra.length || missingLegacy.length || (legacy.length && standList.join("|") !== legacy.join("|"))) {
      mismatches.push({
        company: v.companyName,
        email: v.email,
        standsTable: v.stands,
        legacyStandNumber: v.standNumber,
        legacySponsor: v.sponsorCompanyName,
        legacyExtra,
        missingLegacy,
      });
    }
  }

  console.log(JSON.stringify({ ...out, mismatches }, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
