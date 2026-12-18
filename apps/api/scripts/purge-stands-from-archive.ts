/**
 * Fully purge TE-P06, TE-P04, H3-D02 from archived contractors across all sections.
 * Does not touch live (non-archived) contractors.
 *
 * Dry-run:
 *   npx tsx --env-file=.env scripts/purge-stands-from-archive.ts
 * Apply:
 *   npx tsx --env-file=.env scripts/purge-stands-from-archive.ts --apply
 */
import { PrismaClient, type Prisma } from "@prisma/client";
import { normalizeStandKey, compactStandKey } from "@vmp/shared";
import { flattenedDetails } from "../src/common/vendor-details";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const APPLY = process.argv.includes("--apply");

const TARGETS = ["TE-P06", "TE-P04", "H3-D02"] as const;
const TARGET_KEYS = new Set(TARGETS.map((s) => normalizeStandKey(s)));

function mentionsTarget(value: string | null | undefined) {
  if (!value) return false;
  const n = normalizeStandKey(value);
  const c = compactStandKey(value);
  for (const stand of TARGETS) {
    const key = normalizeStandKey(stand);
    const compact = compactStandKey(stand);
    if (n === key || c === compact || n.includes(key) || c.includes(compact)) return true;
  }
  return false;
}

function scrubText(value: string) {
  let next = value;
  for (const stand of TARGETS) {
    const variants = [
      stand,
      stand.replace("-", " "),
      stand.replace(/-/g, ""),
      stand.replace("-", "- "),
    ];
    for (const pattern of [...new Set(variants)]) {
      next = next.replace(new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "").trim();
    }
  }
  return next.replace(/\s{2,}/g, " ").replace(/^[,;\s]+|[,;\s]+$/g, "").trim();
}

function isTargetStand(value: string | null | undefined) {
  if (!value) return false;
  return TARGET_KEYS.has(normalizeStandKey(value));
}

async function main() {
  const result = await prisma.$transaction(
    async (tx) => {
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
          standNumber: true,
          sponsorCompanyName: true,
          stands: {
            select: { id: true, standNumber: true, sponsorCompanyName: true },
          },
        },
      });

      const touchedVendorIds = new Set<string>();
      const report: Record<string, unknown> = {
        apply: APPLY,
        vendors: [] as unknown[],
        standsDeleted: 0,
        assignmentsRevokedDetached: 0,
        returnsCleared: 0,
        returnFilesDeleted: 0,
        documentsArchived: 0,
        revisionsScrubbed: 0,
        vendorDisplayCleared: 0,
      };

      for (const vendor of archivedVendors) {
        const standHits = vendor.stands.filter((s) => isTargetStand(s.standNumber));
        const displayHit =
          mentionsTarget(vendor.standNumber) || mentionsTarget(vendor.sponsorCompanyName);

        // Assignments linked to these stands OR whose answers mention them
        const assignments = await tx.formAssignment.findMany({
          where: { organizationId: org.id, vendorId: vendor.id },
          select: {
            id: true,
            status: true,
            vendorStandId: true,
            vendorStand: { select: { standNumber: true } },
            submission: {
              select: {
                id: true,
                revisions: {
                  orderBy: { revisionNumber: "desc" },
                  take: 3,
                  select: { id: true, revisionNumber: true, data: true },
                },
              },
            },
          },
        });

        const assignmentHits = assignments.filter(
          (a) =>
            isTargetStand(a.vendorStand?.standNumber) ||
            (a.vendorStandId && standHits.some((s) => s.id === a.vendorStandId)) ||
            a.submission?.revisions.some((r) => mentionsTarget(JSON.stringify(r.data))),
        );

        const returns = await tx.exhibitionFormReturn.findMany({
          where: { organizationId: org.id, vendorId: vendor.id },
          select: {
            id: true,
            filename: true,
            storageKey: true,
            status: true,
            files: { select: { id: true, filename: true, name: true } },
          },
        });
        const returnHits = returns.filter(
          (r) =>
            mentionsTarget(r.filename) ||
            r.files.some((f) => mentionsTarget(f.filename) || mentionsTarget(f.name)),
        );

        const documents = await tx.document.findMany({
          where: {
            organizationId: org.id,
            vendorId: vendor.id,
            deletedAt: null,
          },
          select: {
            id: true,
            status: true,
            assignmentId: true,
            versions: {
              orderBy: { versionNumber: "desc" },
              take: 1,
              select: { filename: true },
            },
          },
        });
        const documentHits = documents.filter(
          (d) =>
            mentionsTarget(d.versions[0]?.filename) ||
            (d.assignmentId && assignmentHits.some((a) => a.id === d.assignmentId)),
        );

        if (!standHits.length && !displayHit && !assignmentHits.length && !returnHits.length && !documentHits.length) {
          continue;
        }

        touchedVendorIds.add(vendor.id);
        const vendorReport: Record<string, unknown> = {
          vendorId: vendor.id,
          companyName: vendor.companyName,
          contactName: vendor.contactName,
          email: vendor.email,
          standsToRemove: standHits,
          assignments: assignmentHits.map((a) => ({
            id: a.id,
            status: a.status,
            stand: a.vendorStand?.standNumber,
          })),
          returns: returnHits.map((r) => ({
            id: r.id,
            filename: r.filename,
            files: r.files.filter((f) => mentionsTarget(f.filename) || mentionsTarget(f.name)),
          })),
          documents: documentHits.map((d) => ({
            id: d.id,
            status: d.status,
            filename: d.versions[0]?.filename,
          })),
          displayBefore: {
            standNumber: vendor.standNumber,
            sponsorCompanyName: vendor.sponsorCompanyName,
          },
        };

        if (APPLY) {
          // 1) Stands
          if (standHits.length) {
            const removeIds = standHits.map((s) => s.id);
            await tx.formAssignment.updateMany({
              where: {
                organizationId: org.id,
                vendorId: vendor.id,
                vendorStandId: { in: removeIds },
              },
              data: { status: "REVOKED", vendorStandId: null, lockVersion: { increment: 1 } },
            });
            await tx.vendorStand.deleteMany({ where: { id: { in: removeIds } } });
            report.standsDeleted = Number(report.standsDeleted) + removeIds.length;
          }

          // 2) Remaining assignment hits (answer text / detached)
          for (const assignment of assignmentHits) {
            await tx.formAssignment.update({
              where: { id: assignment.id },
              data: {
                status: "REVOKED",
                vendorStandId: null,
                lockVersion: { increment: 1 },
              },
            });
            report.assignmentsRevokedDetached = Number(report.assignmentsRevokedDetached) + 1;

            // Scrub stand values from latest revision JSON if present
            const latest = assignment.submission?.revisions[0];
            if (latest?.data && typeof latest.data === "object" && !Array.isArray(latest.data)) {
              const data = { ...(latest.data as Record<string, unknown>) };
              let changed = false;
              for (const [key, value] of Object.entries(data)) {
                if (typeof value === "string" && mentionsTarget(value)) {
                  data[key] = scrubText(value);
                  changed = true;
                } else if (Array.isArray(value)) {
                  const next = value.map((item) => {
                    if (typeof item === "string" && mentionsTarget(item)) {
                      changed = true;
                      return scrubText(item);
                    }
                    if (item && typeof item === "object" && !Array.isArray(item)) {
                      const row = { ...(item as Record<string, unknown>) };
                      for (const [rk, rv] of Object.entries(row)) {
                        if (typeof rv === "string" && mentionsTarget(rv)) {
                          row[rk] = scrubText(rv);
                          changed = true;
                        }
                      }
                      return row;
                    }
                    return item;
                  });
                  data[key] = next;
                } else if (value && typeof value === "object") {
                  const row = { ...(value as Record<string, unknown>) };
                  for (const [rk, rv] of Object.entries(row)) {
                    if (typeof rv === "string" && mentionsTarget(rv)) {
                      row[rk] = scrubText(rv);
                      changed = true;
                    }
                  }
                  data[key] = row;
                }
              }
              // Clear exact stand/sponsor field matches
              for (const [key, value] of Object.entries(data)) {
                if (typeof value === "string" && isTargetStand(value)) {
                  data[key] = "";
                  changed = true;
                }
              }
              if (changed) {
                await tx.submissionRevision.update({
                  where: { id: latest.id },
                  data: { data: data as Prisma.InputJsonValue },
                });
                report.revisionsScrubbed = Number(report.revisionsScrubbed) + 1;
              }
            }
          }

          // 3) Power order / packet returns mentioning these stands
          for (const row of returnHits) {
            const fileHits = row.files.filter(
              (f) => mentionsTarget(f.filename) || mentionsTarget(f.name),
            );
            if (fileHits.length) {
              await tx.exhibitionFormFile.deleteMany({
                where: { id: { in: fileHits.map((f) => f.id) } },
              });
              report.returnFilesDeleted = Number(report.returnFilesDeleted) + fileHits.length;
            }
            if (mentionsTarget(row.filename) || fileHits.length === row.files.length) {
              // Clear return-level upload so Power Orders won't list archived stand PDF
              await tx.exhibitionFormReturn.update({
                where: { id: row.id },
                data: {
                  storageKey: "",
                  filename: "",
                  mimeType: "",
                  sizeBytes: 0,
                  checksum: "",
                  status: "AWAITING",
                  uploadedAt: null,
                  submittedAt: null,
                },
              });
              report.returnsCleared = Number(report.returnsCleared) + 1;
            } else if (mentionsTarget(row.filename)) {
              await tx.exhibitionFormReturn.update({
                where: { id: row.id },
                data: {
                  filename: scrubText(row.filename) || "cleared.pdf",
                },
              });
              report.returnsCleared = Number(report.returnsCleared) + 1;
            }
          }

          // 4) Documents linked to purged assignments / filenames
          for (const doc of documentHits) {
            await tx.document.update({
              where: { id: doc.id },
              data: {
                status: "ARCHIVED",
                archivedAt: new Date(),
                deletedAt: new Date(),
              },
            });
            report.documentsArchived = Number(report.documentsArchived) + 1;
          }

          // 5) Refresh vendor display from remaining stands
          const remaining = await tx.vendorStand.findMany({
            where: { organizationId: org.id, vendorId: vendor.id },
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { standNumber: true, sponsorCompanyName: true },
          });
          const flat = flattenedDetails({ stands: remaining });
          // Also scrub leftover display text if stands empty but fields still mention targets
          let standNumber = flat.standNumber;
          let sponsorCompanyName = flat.sponsorCompanyName;
          if (mentionsTarget(standNumber)) standNumber = scrubText(standNumber);
          if (mentionsTarget(sponsorCompanyName)) sponsorCompanyName = scrubText(sponsorCompanyName);
          await tx.vendor.update({
            where: { id: vendor.id },
            data: { standNumber, sponsorCompanyName },
          });
          report.vendorDisplayCleared = Number(report.vendorDisplayCleared) + 1;

          await tx.auditLog.create({
            data: {
              organizationId: org.id,
              actorId: admin?.id ?? null,
              actorRole: "admin",
              action: "vendor.archived_stands_purged",
              resourceType: "vendor",
              resourceId: vendor.id,
              vendorId: vendor.id,
              newValue: {
                stands: TARGETS,
                reason: "Remove TE-P06/TE-P04/H3-D02 from all archived sections",
                remainingStands: remaining,
              },
            },
          });
        }

        (report.vendors as unknown[]).push(vendorReport);
      }

      // Final scan: anything left on archived vendors?
      const leftoverStands = await tx.vendorStand.findMany({
        where: { organizationId: org.id, vendor: { archivedAt: { not: null } } },
        select: {
          standNumber: true,
          sponsorCompanyName: true,
          vendor: { select: { companyName: true, email: true, archivedAt: true } },
        },
      });
      const leftoverTargetStands = leftoverStands.filter((s) => isTargetStand(s.standNumber));

      const leftoverVendors = await tx.vendor.findMany({
        where: {
          organizationId: org.id,
          archivedAt: { not: null },
          OR: [
            { standNumber: { contains: "TE-P06", mode: "insensitive" } },
            { standNumber: { contains: "TE-P04", mode: "insensitive" } },
            { standNumber: { contains: "TE P04", mode: "insensitive" } },
            { standNumber: { contains: "H3-D02", mode: "insensitive" } },
            { standNumber: { contains: "H3 D02", mode: "insensitive" } },
          ],
        },
        select: { id: true, companyName: true, standNumber: true, email: true },
      });

      const liveStill = await tx.vendorStand.findMany({
        where: {
          organizationId: org.id,
          vendor: { archivedAt: null, hidden: false },
        },
        select: {
          standNumber: true,
          sponsorCompanyName: true,
          vendor: { select: { companyName: true, email: true, contactName: true } },
        },
      });

      report.leftoverTargetStandsOnArchived = leftoverTargetStands;
      report.leftoverVendorDisplayOnArchived = leftoverVendors;
      report.liveStillHas = liveStill
        .filter((s) => isTargetStand(s.standNumber))
        .map((s) => ({
          standNumber: s.standNumber,
          sponsor: s.sponsorCompanyName,
          contractor: s.vendor.companyName,
          contact: s.vendor.contactName,
          email: s.vendor.email,
        }));

      return report;
    },
    { timeout: 120_000 },
  );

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
