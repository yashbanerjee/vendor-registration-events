/**
 * Check Electrical Power Order for TE-G08.
 *
 *   npx tsx --env-file=.env scripts/check-teg08-power.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey, compactStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const STAND = "TE-G08";
const POWER_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);

function fmt(value: Date | null | undefined) {
  if (!value) return null;
  return value.toISOString();
}

function mentionsStand(text: string) {
  const hay = text || "";
  const key = normalizeStandKey(STAND);
  const compact = compactStandKey(STAND);
  return normalizeStandKey(hay).includes(key) || compactStandKey(hay).includes(compact);
}

async function main() {
  const out = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

      const standRows = await tx.vendorStand.findMany({
        where: { standNumber: { equals: STAND, mode: "insensitive" } },
        select: {
          standNumber: true,
          sponsorCompanyName: true,
          vendor: {
            select: {
              id: true,
              reference: true,
              companyName: true,
              contactName: true,
              email: true,
              archivedAt: true,
              hidden: true,
              stands: { select: { standNumber: true, sponsorCompanyName: true } },
            },
          },
        },
      });

      const vendorIds = standRows.map((s) => s.vendor.id);

      const returns = vendorIds.length
        ? await tx.exhibitionFormReturn.findMany({
            where: {
              vendorId: { in: vendorIds },
              form: { name: { contains: "Power", mode: "insensitive" } },
            },
            select: {
              id: true,
              status: true,
              filename: true,
              storageKey: true,
              adminNote: true,
              requestedAt: true,
              uploadedAt: true,
              submittedAt: true,
              updatedAt: true,
              form: { select: { name: true } },
              vendor: {
                select: { companyName: true, contactName: true, email: true },
              },
              files: {
                select: {
                  id: true,
                  name: true,
                  filename: true,
                  status: true,
                  adminNote: true,
                  requestedAt: true,
                  uploadedAt: true,
                  updatedAt: true,
                  sizeBytes: true,
                },
              },
            },
          })
        : [];

      // Any filename hit across all power returns
      const allPower = await tx.exhibitionFormReturn.findMany({
        where: { form: { name: { contains: "Power", mode: "insensitive" } } },
        select: {
          status: true,
          filename: true,
          storageKey: true,
          uploadedAt: true,
          requestedAt: true,
          adminNote: true,
          vendor: { select: { companyName: true, contactName: true, email: true } },
          files: {
            select: {
              name: true,
              filename: true,
              status: true,
              uploadedAt: true,
              requestedAt: true,
              adminNote: true,
            },
          },
        },
      });

      const filenameHits: Array<Record<string, unknown>> = [];
      for (const ret of allPower) {
        if (mentionsStand(ret.filename || "") && ret.filename && ret.storageKey) {
          filenameHits.push({
            type: "return",
            vendor: ret.vendor.companyName,
            contact: ret.vendor.contactName,
            email: ret.vendor.email,
            filename: ret.filename,
            status: ret.status,
            uploadedAt: fmt(ret.uploadedAt),
            requestedAt: fmt(ret.requestedAt),
            adminNote: ret.adminNote,
          });
        }
        for (const file of ret.files) {
          if (mentionsStand(`${file.name} ${file.filename}`)) {
            filenameHits.push({
              type: "file",
              vendor: ret.vendor.companyName,
              contact: ret.vendor.contactName,
              email: ret.vendor.email,
              name: file.name,
              filename: file.filename,
              status: file.status,
              uploadedAt: fmt(file.uploadedAt),
              requestedAt: fmt(file.requestedAt),
              adminNote: file.adminNote,
            });
          }
        }
      }

      const docs =
        vendorIds.length > 0
          ? await tx.document.findMany({
              where: {
                vendorId: { in: vendorIds },
                deletedAt: null,
                OR: [{ category: "power-order-packet" }, { category: "form-upload" }],
              },
              orderBy: { createdAt: "desc" },
              take: 50,
              select: {
                id: true,
                category: true,
                status: true,
                fieldId: true,
                createdAt: true,
                archivedAt: true,
                versions: {
                  orderBy: { versionNumber: "desc" },
                  take: 1,
                  select: { filename: true, sizeBytes: true, createdAt: true },
                },
                assignment: {
                  select: {
                    status: true,
                    submittedAt: true,
                    vendorStand: { select: { standNumber: true } },
                    formVersion: { select: { schema: true } },
                  },
                },
              },
            })
          : [];

      const powerDocs = docs
        .map((d) => {
          const schema = d.assignment?.formVersion?.schema as
            | { fields?: Array<{ id: string; key: string; label?: string }> }
            | null
            | undefined;
          const field = schema?.fields?.find((f) => f.id === d.fieldId);
          const standNo = d.assignment?.vendorStand?.standNumber || "";
          const isThisStand = normalizeStandKey(standNo) === normalizeStandKey(STAND) || mentionsStand(d.versions[0]?.filename || "");
          const isPower =
            d.category === "power-order-packet" ||
            (field && POWER_KEYS.has(field.key)) ||
            /power|electric/i.test(field?.label || "") ||
            /power|electric/i.test(d.versions[0]?.filename || "");
          if (!isPower || !isThisStand) return null;
          return {
            documentId: d.id,
            category: d.category,
            status: d.status,
            fieldKey: field?.key || null,
            stand: standNo || null,
            assignmentStatus: d.assignment?.status || null,
            submittedAt: fmt(d.assignment?.submittedAt),
            filename: d.versions[0]?.filename || null,
            sizeBytes: d.versions[0]?.sizeBytes || null,
            uploadedAt: fmt(d.versions[0]?.createdAt),
            archivedAt: fmt(d.archivedAt),
          };
        })
        .filter(Boolean);

      const emails = await tx.emailMessage.findMany({
        where: {
          OR: [
            { subject: { contains: "TE-G08", mode: "insensitive" } },
            { idempotencyKey: { contains: "te-g08", mode: "insensitive" } },
            ...(standRows[0]
              ? [{ toAddress: { contains: standRows[0].vendor.email.split("@")[0], mode: "insensitive" as const } }]
              : []),
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 25,
        select: {
          toAddress: true,
          subject: true,
          status: true,
          createdAt: true,
          idempotencyKey: true,
        },
      });

      const assignments = vendorIds.length
        ? await tx.formAssignment.findMany({
            where: {
              vendorId: { in: vendorIds },
              vendorStand: { standNumber: { equals: STAND, mode: "insensitive" } },
            },
            select: {
              status: true,
              submittedAt: true,
              updatedAt: true,
              vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
              submission: {
                select: {
                  revisions: {
                    orderBy: { revisionNumber: "desc" },
                    take: 3,
                    select: { revisionNumber: true, createdAt: true },
                  },
                },
              },
            },
          })
        : [];

      return { standRows, returns, filenameHits, powerDocs, emails, assignments };
    },
    { maxWait: 20000, timeout: 120000 },
  );

  const hasPacket =
    out.filenameHits.some((h) => h.status === "SUBMITTED" || Boolean(h.uploadedAt)) ||
    out.returns.some((r) => r.filename && r.storageKey);
  const latestPowerUpload = [
    ...out.filenameHits.map((h) => h.uploadedAt as string | null),
    ...out.powerDocs.map((d) => (d as { uploadedAt: string | null }).uploadedAt),
  ]
    .filter(Boolean)
    .sort()
    .reverse()[0];

  console.log(
    JSON.stringify(
      {
        stand: STAND,
        contractors: out.standRows.map((s) => ({
          company: s.vendor.companyName,
          contact: s.vendor.contactName,
          email: s.vendor.email,
          reference: s.vendor.reference,
          sponsor: s.sponsorCompanyName,
          allStands: s.vendor.stands,
          archived: Boolean(s.vendor.archivedAt),
          hidden: s.vendor.hidden,
        })),
        verdict: !out.standRows.length
          ? "NO_CONTRACTOR"
          : hasPacket || out.powerDocs.some((d) => (d as { status: string }).status === "AVAILABLE")
            ? "SUBMITTED"
            : "NOT_SUBMITTED",
        latestPowerUpload,
        powerFilenameHits: out.filenameHits,
        packetReturns: out.returns.map((r) => ({
          vendor: r.vendor.companyName,
          status: r.status,
          filename: r.filename,
          uploadedAt: fmt(r.uploadedAt),
          requestedAt: fmt(r.requestedAt),
          adminNote: r.adminNote,
          files: r.files,
        })),
        powerDocuments: out.powerDocs,
        formAssignments: out.assignments.map((a) => ({
          stand: a.vendorStand?.standNumber,
          sponsor: a.vendorStand?.sponsorCompanyName,
          status: a.status,
          submittedAt: fmt(a.submittedAt),
          updatedAt: fmt(a.updatedAt),
          revisions: a.submission?.revisions.map((r) => ({
            n: r.revisionNumber,
            at: fmt(r.createdAt),
          })),
        })),
        emails: out.emails
          .filter(
            (m) =>
              /TE-G08|power|electrical|resubmit|correction/i.test(m.subject) ||
              /te-g08|power/i.test(m.idempotencyKey || ""),
          )
          .slice(0, 15)
          .map((m) => ({
            to: m.toAddress,
            subject: m.subject,
            status: m.status,
            createdAt: fmt(m.createdAt),
          })),
      },
      null,
      2,
    ),
  );
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
