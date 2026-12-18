/**
 * Sync stand numbers everywhere after contractor stand edits.
 * - Form assignment submission answers (stand / sponsor fields)
 * - Power-order file labels that still mention the old stand
 * - Vendor legacy standNumber already expected to match stands table
 *
 * Dry-run:
 *   npx tsx --env-file=.env scripts/sync-stand-numbers.ts
 *
 * Apply:
 *   npx tsx --env-file=.env scripts/sync-stand-numbers.ts --apply
 */
import { PrismaClient, type Prisma } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const APPLY = process.argv.includes("--apply");

/** Known renames from yesterday's ops (audit + confirmed). */
const KNOWN_RENAMES: Array<{ from: string; to: string; emailHint?: string; sponsorHint?: RegExp }> = [
  {
    from: "H3-D01",
    to: "H3-D02",
    emailHint: "habi",
    sponsorHint: /jana\s+marine/i,
  },
];

type SchemaField = { id: string; key: string; label?: string };

function isStandField(field: SchemaField) {
  const blob = `${field.key} ${field.label || ""}`.toLowerCase();
  return /stand/.test(blob) && !/sponsor|exhibitor|company/.test(blob);
}

function isSponsorField(field: SchemaField) {
  const blob = `${field.key} ${field.label || ""}`.toLowerCase();
  return /sponsor|exhibitor/.test(blob);
}

function replaceStandInText(text: string, from: string, to: string) {
  if (!text) return text;
  const fromKey = normalizeStandKey(from);
  const toKey = normalizeStandKey(to);
  if (!fromKey || fromKey === toKey) return text;

  // Replace common variants: H3-D01, H3 D01, H3- D01, H3D01
  const patterns = [
    from,
    from.replace("-", " "),
    from.replace("-", "- "),
    from.replace(/-/g, ""),
    normalizeStandKey(from),
  ];
  let next = text;
  for (const pattern of [...new Set(patterns)]) {
    if (!pattern) continue;
    next = next.replace(new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), to);
  }
  return next;
}

async function main() {
  const result = await prisma.$transaction(
    async (tx) => {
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

      // Discover renames from audit + known list
      const audits = await tx.auditLog.findMany({
        where: {
          action: "vendor.stand_updated",
          createdAt: { gte: new Date("2026-12-16T00:00:00.000Z") },
        },
        orderBy: { createdAt: "desc" },
        select: {
          vendorId: true,
          resourceId: true,
          previousValue: true,
          newValue: true,
          createdAt: true,
        },
      });

      type RenameJob = {
        vendorId: string;
        standId: string;
        from: string;
        to: string;
        sponsor: string;
        source: string;
      };

      const jobs: RenameJob[] = [];

      for (const audit of audits) {
        const prev = (audit.previousValue || {}) as { standNumber?: string; sponsorCompanyName?: string };
        const next = (audit.newValue || {}) as { standNumber?: string; sponsorCompanyName?: string; source?: string };
        if (!audit.vendorId || !prev.standNumber || !next.standNumber) continue;
        if (normalizeStandKey(prev.standNumber) === normalizeStandKey(next.standNumber)) continue;
        jobs.push({
          vendorId: audit.vendorId,
          standId: audit.resourceId,
          from: prev.standNumber,
          to: next.standNumber,
          sponsor: next.sponsorCompanyName || prev.sponsorCompanyName || "",
          source: next.source || "audit",
        });
      }

      // Also ensure known renames are covered even if audit stand id drifted
      for (const known of KNOWN_RENAMES) {
        const stands = await tx.vendorStand.findMany({
          where: {
            organizationId: org.id,
            standNumber: { equals: known.to, mode: "insensitive" },
            ...(known.emailHint
              ? { vendor: { email: { contains: known.emailHint, mode: "insensitive" } } }
              : {}),
          },
          select: {
            id: true,
            standNumber: true,
            sponsorCompanyName: true,
            vendorId: true,
            vendor: { select: { email: true, companyName: true } },
          },
        });
        for (const stand of stands) {
          if (known.sponsorHint && !known.sponsorHint.test(stand.sponsorCompanyName || "")) continue;
          if (jobs.some((j) => j.standId === stand.id && normalizeStandKey(j.to) === normalizeStandKey(known.to))) {
            continue;
          }
          jobs.push({
            vendorId: stand.vendorId,
            standId: stand.id,
            from: known.from,
            to: stand.standNumber || known.to,
            sponsor: stand.sponsorCompanyName || "",
            source: "known-rename",
          });
        }
      }

      const changes: Array<Record<string, unknown>> = [];

      for (const job of jobs) {
        const vendor = await tx.vendor.findFirst({
          where: { id: job.vendorId },
          select: {
            id: true,
            companyName: true,
            contactName: true,
            email: true,
            standNumber: true,
            sponsorCompanyName: true,
            archivedAt: true,
            stands: {
              select: { id: true, standNumber: true, sponsorCompanyName: true },
            },
          },
        });
        if (!vendor) continue;

        // 1) Keep legacy vendor.standNumber in sync with stands table
        const legacyDesired = vendor.stands.map((s) => s.standNumber).filter(Boolean).join("; ");
        const sponsorDesired = vendor.stands.map((s) => s.sponsorCompanyName).filter(Boolean).join("; ");
        if (vendor.standNumber !== legacyDesired || vendor.sponsorCompanyName !== sponsorDesired) {
          changes.push({
            type: "vendor.legacy_stand_sync",
            vendor: vendor.companyName,
            email: vendor.email,
            before: { standNumber: vendor.standNumber, sponsor: vendor.sponsorCompanyName },
            after: { standNumber: legacyDesired, sponsor: sponsorDesired },
          });
          if (APPLY) {
            await tx.vendor.update({
              where: { id: vendor.id },
              data: { standNumber: legacyDesired, sponsorCompanyName: sponsorDesired },
            });
          }
        }

        // 2) Update form assignment answers that still store the old stand number
        const assignments = await tx.formAssignment.findMany({
          where: {
            vendorId: vendor.id,
            OR: [{ vendorStandId: job.standId }, { vendorStandId: null }],
          },
          select: {
            id: true,
            vendorStandId: true,
            vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            formVersion: { select: { schema: true } },
            submission: {
              select: {
                id: true,
                currentRevisionId: true,
                revisions: {
                  orderBy: { revisionNumber: "desc" },
                  take: 1,
                  select: { id: true, revisionNumber: true, data: true, formVersionId: true },
                },
              },
            },
          },
        });

        for (const assignment of assignments) {
          // Prefer assignments linked to this stand; also update null-stand ones if data mentions old stand
          const schema = assignment.formVersion.schema as { fields?: SchemaField[] } | null;
          const fields = schema?.fields || [];
          const standFields = fields.filter(isStandField);
          const sponsorFields = fields.filter(isSponsorField);
          const latest = assignment.submission?.revisions[0];
          if (!latest?.data || typeof latest.data !== "object" || Array.isArray(latest.data)) continue;

          const data = { ...(latest.data as Record<string, unknown>) };
          let touched = false;
          const fieldChanges: Array<Record<string, unknown>> = [];

          for (const field of standFields) {
            const current = data[field.id];
            if (typeof current !== "string") continue;
            if (normalizeStandKey(current) !== normalizeStandKey(job.from)) continue;
            // Only rewrite when this assignment belongs to the renamed stand (or data clearly matches)
            if (assignment.vendorStandId && assignment.vendorStandId !== job.standId) continue;
            data[field.id] = job.to;
            touched = true;
            fieldChanges.push({ field: field.key || field.id, from: current, to: job.to });
          }

          for (const field of sponsorFields) {
            const current = data[field.id];
            if (typeof current !== "string" || !job.sponsor) continue;
            if (assignment.vendorStandId && assignment.vendorStandId !== job.standId) continue;
            if (current.trim() === job.sponsor.trim()) continue;
            // Do not overwrite unrelated sponsor answers
            if (/jana/i.test(job.sponsor) && /jana/i.test(current)) {
              data[field.id] = job.sponsor;
              touched = true;
              fieldChanges.push({ field: field.key || field.id, from: current, to: job.sponsor });
            }
          }

          if (touched) {
            changes.push({
              type: "submission.stand_answer",
              vendor: vendor.companyName,
              assignmentId: assignment.id,
              revision: latest.revisionNumber,
              fieldChanges,
            });
            if (APPLY && assignment.submission) {
              const revision = await tx.submissionRevision.create({
                data: {
                  organizationId: org.id,
                  submissionId: assignment.submission.id,
                  formVersionId: latest.formVersionId,
                  revisionNumber: latest.revisionNumber + 1,
                  data: data as Prisma.InputJsonValue,
                  createdById: admin?.id || vendor.id,
                },
              });
              await tx.submission.update({
                where: { id: assignment.submission.id },
                data: { currentRevisionId: revision.id },
              });
            }
          }
        }

        // 3) Power-order packet file names/labels still mentioning old stand for this vendor
        const returns = await tx.exhibitionFormReturn.findMany({
          where: { vendorId: vendor.id },
          select: {
            id: true,
            filename: true,
            adminNote: true,
            files: { select: { id: true, name: true, filename: true, adminNote: true } },
          },
        });

        for (const ret of returns) {
          const nextFilename = replaceStandInText(ret.filename || "", job.from, job.to);
          const nextAdmin = replaceStandInText(ret.adminNote || "", job.from, job.to);
          if (nextFilename !== (ret.filename || "") || nextAdmin !== (ret.adminNote || "")) {
            changes.push({
              type: "power_return.filename",
              vendor: vendor.companyName,
              returnId: ret.id,
              before: { filename: ret.filename, adminNote: ret.adminNote },
              after: { filename: nextFilename, adminNote: nextAdmin },
            });
            if (APPLY) {
              await tx.exhibitionFormReturn.update({
                where: { id: ret.id },
                data: { filename: nextFilename, adminNote: nextAdmin },
              });
            }
          }

          for (const file of ret.files) {
            const name = replaceStandInText(file.name || "", job.from, job.to);
            const filename = replaceStandInText(file.filename || "", job.from, job.to);
            const adminNote = replaceStandInText(file.adminNote || "", job.from, job.to);
            if (name !== file.name || filename !== file.filename || adminNote !== (file.adminNote || "")) {
              changes.push({
                type: "power_file.label",
                vendor: vendor.companyName,
                fileId: file.id,
                before: { name: file.name, filename: file.filename, adminNote: file.adminNote },
                after: { name, filename, adminNote },
              });
              if (APPLY) {
                await tx.exhibitionFormFile.update({
                  where: { id: file.id },
                  data: { name, filename, adminNote },
                });
              }
            }
          }
        }

        // 4) Document version filenames mentioning old stand (display only)
        const docs = await tx.document.findMany({
          where: { vendorId: vendor.id, deletedAt: null },
          select: {
            id: true,
            versions: {
              orderBy: { versionNumber: "desc" },
              take: 1,
              select: { id: true, filename: true },
            },
          },
        });
        for (const doc of docs) {
          const version = doc.versions[0];
          if (!version) continue;
          const filename = replaceStandInText(version.filename || "", job.from, job.to);
          if (filename !== version.filename) {
            changes.push({
              type: "document.filename",
              vendor: vendor.companyName,
              documentId: doc.id,
              before: version.filename,
              after: filename,
            });
            if (APPLY) {
              await tx.documentVersion.update({
                where: { id: version.id },
                data: { filename },
              });
            }
          }
        }

        // 5) Email log subjects for this vendor that still mention the old stand
        //    (do not touch other contractors who still legitimately use the old stand code).
        const vendorEmails = [vendor.email, ...(vendor.email.includes("@") ? [] : [])].filter(Boolean);
        const mailRows = await tx.emailMessage.findMany({
          where: {
            organizationId: org.id,
            subject: { contains: job.from, mode: "insensitive" },
            OR: [
              { toAddress: { equals: vendor.email, mode: "insensitive" } },
              { toAddress: { contains: vendor.email.split("@")[0] || vendor.email, mode: "insensitive" } },
              { idempotencyKey: { contains: vendor.id, mode: "insensitive" } },
            ],
          },
          select: { id: true, subject: true, toAddress: true },
          take: 100,
        });
        for (const mail of mailRows) {
          const subject = replaceStandInText(mail.subject || "", job.from, job.to);
          if (subject === mail.subject) continue;
          changes.push({
            type: "email.subject",
            vendor: vendor.companyName,
            emailId: mail.id,
            to: mail.toAddress,
            before: mail.subject,
            after: subject,
          });
          if (APPLY) {
            await tx.emailMessage.update({
              where: { id: mail.id },
              data: { subject },
            });
          }
        }
        void vendorEmails;
      }

      // Also rewrite archived duplicate HABI Projects Establishment JANA stand H3-D01 → H3-D02
      // so leftover records match the contractor stand rename.
      const archivedDup = await tx.vendor.findFirst({
        where: {
          organizationId: org.id,
          archivedAt: { not: null },
          companyName: { contains: "HABI Projects", mode: "insensitive" },
          stands: {
            some: {
              standNumber: { equals: "H3-D01", mode: "insensitive" },
              sponsorCompanyName: { contains: "JANA", mode: "insensitive" },
            },
          },
        },
        select: {
          id: true,
          companyName: true,
          email: true,
          standNumber: true,
          stands: { select: { id: true, standNumber: true, sponsorCompanyName: true } },
        },
      });
      if (archivedDup) {
        const oldStand = archivedDup.stands.find(
          (s) => normalizeStandKey(s.standNumber) === normalizeStandKey("H3-D01"),
        );
        if (oldStand) {
          changes.push({
            type: "archived_duplicate.stand_rename",
            vendor: archivedDup.companyName,
            email: archivedDup.email,
            before: oldStand.standNumber,
            after: "H3-D02",
          });
          if (APPLY) {
            await tx.vendorStand.update({
              where: { id: oldStand.id },
              data: { standNumber: "H3-D02" },
            });
            await tx.vendor.update({
              where: { id: archivedDup.id },
              data: {
                standNumber: replaceStandInText(archivedDup.standNumber || "", "H3-D01", "H3-D02"),
              },
            });
          }
        }
      }

      // 5) Hide archived vendors' power returns from confusing the portal when an active contractor owns the new stand
      // (Do not delete — just note; filtering archived in list API is the durable fix.)
      const archivedWithOldStand = await tx.vendor.findMany({
        where: {
          organizationId: org.id,
          archivedAt: { not: null },
          OR: [
            { standNumber: { contains: "H3-D01", mode: "insensitive" } },
            { stands: { some: { standNumber: { equals: "H3-D01", mode: "insensitive" } } } },
          ],
        },
        select: {
          id: true,
          companyName: true,
          email: true,
          standNumber: true,
          stands: { select: { standNumber: true, sponsorCompanyName: true } },
        },
      });

      if (APPLY && admin) {
        await tx.auditLog.create({
          data: {
            organizationId: org.id,
            actorId: admin.id,
            actorRole: "admin",
            action: "vendor.stand_sync_everywhere",
            resourceType: "organization",
            resourceId: org.id,
            newValue: {
              source: "sync-stand-numbers",
              jobs,
              changeCount: changes.length,
            },
          },
        });
      }

      return {
        mode: APPLY ? "APPLY" : "DRY_RUN",
        organization: org.name,
        jobs,
        changeCount: changes.length,
        changes,
        archivedVendorsStillShowingOldStand: archivedWithOldStand,
      };
    },
    { maxWait: 20000, timeout: 180000 },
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
