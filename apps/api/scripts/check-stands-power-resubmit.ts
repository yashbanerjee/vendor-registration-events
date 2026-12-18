/**
 * Deeper check: TE-G02 / TE-G04 power order (packet + main form docs + emails).
 *
 *   npx tsx --env-file=.env scripts/check-stands-power-resubmit.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey, compactStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const TARGETS = ["TE-G02", "TE-G04"] as const;
const POWER_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);

function fmt(value: Date | null | undefined) {
  if (!value) return null;
  return value.toISOString();
}

function mentionsStand(text: string, stand: string) {
  const hay = `${text || ""}`;
  const key = normalizeStandKey(stand);
  const compact = compactStandKey(stand);
  const nHay = normalizeStandKey(hay);
  const cHay = compactStandKey(hay);
  return nHay.includes(key) || cHay.includes(compact);
}

async function main() {
  const out = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

      const allStands = await tx.vendorStand.findMany({
        where: { vendor: { archivedAt: null, hidden: false } },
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
              standNumber: true,
            },
          },
        },
      });

      const nearby = allStands.filter((s) => {
        const key = normalizeStandKey(s.standNumber);
        return (
          key.includes("TE-G02") ||
          key.includes("TE-G04") ||
          key === "H1-G02" ||
          key.includes("G02") ||
          key.includes("G04")
        );
      });

      const vendorsByLegacy = await tx.vendor.findMany({
        where: {
          archivedAt: null,
          hidden: false,
          OR: [
            { standNumber: { contains: "TE-G02", mode: "insensitive" } },
            { standNumber: { contains: "TE-G04", mode: "insensitive" } },
            { standNumber: { contains: "G02", mode: "insensitive" } },
            { standNumber: { contains: "G04", mode: "insensitive" } },
          ],
        },
        select: {
          id: true,
          companyName: true,
          contactName: true,
          email: true,
          standNumber: true,
          sponsorCompanyName: true,
          stands: { select: { standNumber: true, sponsorCompanyName: true } },
        },
      });

      // Any power return/file whose filename mentions these stands (any contractor)
      const powerReturns = await tx.exhibitionFormReturn.findMany({
        where: { form: { name: { contains: "Power", mode: "insensitive" } } },
        select: {
          id: true,
          status: true,
          filename: true,
          storageKey: true,
          uploadedAt: true,
          requestedAt: true,
          adminNote: true,
          updatedAt: true,
          vendor: {
            select: { companyName: true, contactName: true, email: true, reference: true },
          },
          files: {
            select: {
              id: true,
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

      const filenameHits = TARGETS.map((stand) => {
        const hits: Array<Record<string, unknown>> = [];
        for (const ret of powerReturns) {
          if (mentionsStand(ret.filename || "", stand) && ret.filename && ret.storageKey) {
            hits.push({
              type: "return",
              stand,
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
            if (mentionsStand(`${file.name} ${file.filename}`, stand)) {
              hits.push({
                type: "file",
                stand,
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
        return { stand, hits };
      });

      // La Gloire (TE-G04) main-form power documents
      const laGloire = await tx.vendor.findFirst({
        where: { email: { equals: "m.shaeth@lagloire.sa", mode: "insensitive" } },
        select: { id: true, companyName: true, email: true },
      });

      let laGloirePowerDocs: unknown[] = [];
      let laGloireAssignments: unknown[] = [];
      if (laGloire) {
        const docs = await tx.document.findMany({
          where: {
            vendorId: laGloire.id,
            deletedAt: null,
            OR: [{ category: "power-order-packet" }, { category: "form-upload" }],
          },
          orderBy: { createdAt: "desc" },
          take: 40,
          select: {
            id: true,
            category: true,
            status: true,
            fieldId: true,
            createdAt: true,
            updatedAt: true,
            archivedAt: true,
            versions: {
              orderBy: { versionNumber: "desc" },
              take: 1,
              select: { filename: true, sizeBytes: true, createdAt: true, scanDetails: true },
            },
            assignment: {
              select: {
                status: true,
                submittedAt: true,
                updatedAt: true,
                vendorStand: { select: { standNumber: true } },
                formVersion: { select: { schema: true } },
              },
            },
          },
        });

        laGloirePowerDocs = docs
          .map((d) => {
            const schema = d.assignment?.formVersion?.schema as
              | { fields?: Array<{ id: string; key: string; label?: string }> }
              | null
              | undefined;
            const field = schema?.fields?.find((f) => f.id === d.fieldId);
            const isPower =
              d.category === "power-order-packet" ||
              (field && POWER_KEYS.has(field.key)) ||
              /power|electric/i.test(field?.label || "") ||
              /power|electric/i.test(d.versions[0]?.filename || "");
            if (!isPower) return null;
            return {
              documentId: d.id,
              category: d.category,
              status: d.status,
              fieldKey: field?.key || null,
              fieldLabel: field?.label || null,
              stand: d.assignment?.vendorStand?.standNumber || null,
              assignmentStatus: d.assignment?.status || null,
              submittedAt: fmt(d.assignment?.submittedAt),
              filename: d.versions[0]?.filename || null,
              sizeBytes: d.versions[0]?.sizeBytes || null,
              uploadedAt: fmt(d.versions[0]?.createdAt),
              archivedAt: fmt(d.archivedAt),
              scanDetails: d.versions[0]?.scanDetails || null,
            };
          })
          .filter(Boolean);

        const assignments = await tx.formAssignment.findMany({
          where: { vendorId: laGloire.id },
          select: {
            id: true,
            status: true,
            submittedAt: true,
            updatedAt: true,
            vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            submission: {
              select: {
                updatedAt: true,
                revisions: {
                  orderBy: { revisionNumber: "desc" },
                  take: 3,
                  select: { revisionNumber: true, createdAt: true },
                },
              },
            },
          },
        });
        laGloireAssignments = assignments.map((a) => ({
          stand: a.vendorStand?.standNumber,
          sponsor: a.vendorStand?.sponsorCompanyName,
          status: a.status,
          submittedAt: fmt(a.submittedAt),
          updatedAt: fmt(a.updatedAt),
          revisions: a.submission?.revisions.map((r) => ({
            revisionNumber: r.revisionNumber,
            createdAt: fmt(r.createdAt),
          })),
        }));
      }

      // Flash Diamond (screenshot contractor) — check their stands/power
      const flash = await tx.vendor.findFirst({
        where: { email: { equals: "masood.tp@flashd-sa.com", mode: "insensitive" } },
        select: {
          id: true,
          companyName: true,
          contactName: true,
          email: true,
          stands: { select: { standNumber: true, sponsorCompanyName: true } },
        },
      });

      let flashPower: unknown = null;
      if (flash) {
        const returns = await tx.exhibitionFormReturn.findMany({
          where: {
            vendorId: flash.id,
            form: { name: { contains: "Power", mode: "insensitive" } },
          },
          select: {
            status: true,
            filename: true,
            uploadedAt: true,
            files: {
              select: { name: true, filename: true, status: true, uploadedAt: true },
            },
          },
        });
        flashPower = { vendor: flash, returns };
      }

      // Live reupload request emails for TE-G04 (not test)
      const teG04LiveMails = await tx.emailMessage.findMany({
        where: {
          OR: [
            { idempotencyKey: { contains: "te-g04", mode: "insensitive" } },
            { subject: { contains: "TE-G04", mode: "insensitive" } },
          ],
          toAddress: { contains: "lagloire", mode: "insensitive" },
        },
        orderBy: { createdAt: "desc" },
        select: {
          toAddress: true,
          subject: true,
          status: true,
          createdAt: true,
          idempotencyKey: true,
        },
      });

      return {
        nearby,
        vendorsByLegacy,
        filenameHits,
        laGloire,
        laGloirePowerDocs,
        laGloireAssignments,
        flashPower,
        teG04LiveMails,
        powerReturnCount: powerReturns.length,
      };
    },
    { maxWait: 20000, timeout: 120000 },
  );

  console.log(JSON.stringify(out, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
