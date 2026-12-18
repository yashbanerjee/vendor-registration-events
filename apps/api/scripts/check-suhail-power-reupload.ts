/**
 * Check whether Suhail re-uploaded Electrical Power Order for TE-S01 / TE-D05.
 *
 *   npx tsx --env-file=.env scripts/check-suhail-power-reupload.ts
 */
import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const TARGET_EMAIL = "suhail@saudistand.com";
const TARGET_STANDS = ["TE-S01", "TE-D05", "TE-G03"] as const;

function fmt(value: Date | null | undefined) {
  if (!value) return null;
  return value.toISOString();
}

function mentionsStand(text: string, stand: string) {
  const upper = text.toUpperCase();
  const compact = stand.replace("-", "").toUpperCase();
  return upper.includes(stand.toUpperCase()) || upper.includes(compact);
}

async function main() {
  const result = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

      const vendor = await tx.vendor.findFirst({
        where: {
          email: { equals: TARGET_EMAIL, mode: "insensitive" },
          archivedAt: null,
          hidden: false,
        },
        select: {
          id: true,
          organizationId: true,
          companyName: true,
          contactName: true,
          email: true,
          reference: true,
          stands: {
            select: { id: true, standNumber: true, sponsorCompanyName: true },
            orderBy: { standNumber: "asc" },
          },
        },
      });
      if (!vendor) throw new Error(`Vendor not found: ${TARGET_EMAIL}`);

      const returns = await tx.exhibitionFormReturn.findMany({
        where: { vendorId: vendor.id },
        orderBy: { updatedAt: "desc" },
        select: {
          id: true,
          status: true,
          filename: true,
          sizeBytes: true,
          adminNote: true,
          requestedAt: true,
          uploadedAt: true,
          submittedAt: true,
          createdAt: true,
          updatedAt: true,
          form: { select: { id: true, name: true, filename: true } },
          files: {
            orderBy: { updatedAt: "desc" },
            select: {
              id: true,
              name: true,
              filename: true,
              status: true,
              sizeBytes: true,
              adminNote: true,
              requestedAt: true,
              uploadedAt: true,
              createdAt: true,
              updatedAt: true,
            },
          },
        },
      });

      const documents = await tx.document.findMany({
        where: {
          vendorId: vendor.id,
          deletedAt: null,
          OR: [{ category: "power-order-packet" }, { fieldId: { not: null } }],
        },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          category: true,
          status: true,
          fieldId: true,
          assignmentId: true,
          createdAt: true,
          updatedAt: true,
          archivedAt: true,
          versions: {
            orderBy: { versionNumber: "desc" },
            take: 3,
            select: {
              versionNumber: true,
              filename: true,
              sizeBytes: true,
              createdAt: true,
              scanDetails: true,
            },
          },
          assignment: {
            select: {
              id: true,
              status: true,
              submittedAt: true,
              updatedAt: true,
              vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            },
          },
        },
      });

      const emails = await tx.emailMessage.findMany({
        where: {
          OR: [
            { toAddress: { contains: "suhail", mode: "insensitive" } },
            { idempotencyKey: { contains: "suhail-power", mode: "insensitive" } },
            { subject: { contains: "Electrical Power", mode: "insensitive" } },
            { subject: { contains: "Power Supply", mode: "insensitive" } },
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 40,
        select: {
          id: true,
          toAddress: true,
          subject: true,
          status: true,
          template: true,
          createdAt: true,
          updatedAt: true,
          idempotencyKey: true,
          lastError: true,
        },
      });

      const audits = await tx.auditLog.findMany({
        where: {
          organizationId: vendor.organizationId,
          OR: [
            { vendorId: vendor.id },
            { action: { contains: "packet", mode: "insensitive" } },
            { action: { contains: "document", mode: "insensitive" } },
          ],
        },
        orderBy: { createdAt: "desc" },
        take: 80,
        select: {
          id: true,
          action: true,
          resourceType: true,
          resourceId: true,
          vendorId: true,
          fieldId: true,
          createdAt: true,
          newValue: true,
          previousValue: true,
        },
      });

      return { vendor, returns, documents, emails, audits };
    },
    { maxWait: 20000, timeout: 120000 },
  );

  const { vendor, returns, documents, emails, audits } = result;

  const reuploadEmails = emails.filter(
    (m) =>
      m.toAddress.toLowerCase().includes("suhail") &&
      (/suhail-power/i.test(m.idempotencyKey) ||
        /power|TE-S01|TE-D05|re-?upload|electrical/i.test(`${m.subject} ${m.template}`)),
  );

  const latestReuploadRequestAt = reuploadEmails
    .map((m) => m.createdAt.getTime())
    .sort((a, b) => b - a)[0];

  const standReports = TARGET_STANDS.map((stand) => {
    const packetFiles = returns.flatMap((ret) =>
      ret.files
        .filter((f) => mentionsStand(`${f.name} ${f.filename} ${f.adminNote} ${ret.adminNote} ${ret.filename}`, stand))
        .map((f) => ({
          form: ret.form.name,
          returnStatus: ret.status,
          returnUploadedAt: fmt(ret.uploadedAt),
          returnRequestedAt: fmt(ret.requestedAt),
          returnUpdatedAt: fmt(ret.updatedAt),
          fileName: f.name,
          filename: f.filename,
          status: f.status,
          sizeBytes: f.sizeBytes,
          adminNote: f.adminNote,
          requestedAt: fmt(f.requestedAt),
          uploadedAt: fmt(f.uploadedAt),
          createdAt: fmt(f.createdAt),
          updatedAt: fmt(f.updatedAt),
          uploadedAfterRequest:
            latestReuploadRequestAt && f.uploadedAt
              ? f.uploadedAt.getTime() > latestReuploadRequestAt
              : null,
        })),
    );

    const powerDocs = documents
      .filter((d) => {
        const standNo = d.assignment?.vendorStand?.standNumber || "";
        const names = d.versions.map((v) => v.filename).join(" ");
        return (
          standNo.toUpperCase() === stand.toUpperCase() ||
          mentionsStand(names, stand) ||
          d.category === "power-order-packet"
        );
      })
      .filter((d) => {
        const standNo = d.assignment?.vendorStand?.standNumber || "";
        const names = d.versions.map((v) => v.filename).join(" ");
        return standNo.toUpperCase() === stand.toUpperCase() || mentionsStand(names, stand);
      })
      .map((d) => ({
        documentId: d.id,
        category: d.category,
        status: d.status,
        assignmentStand: d.assignment?.vendorStand?.standNumber || null,
        assignmentStatus: d.assignment?.status || null,
        createdAt: fmt(d.createdAt),
        updatedAt: fmt(d.updatedAt),
        archivedAt: fmt(d.archivedAt),
        versions: d.versions.map((v) => ({
          versionNumber: v.versionNumber,
          filename: v.filename,
          sizeBytes: v.sizeBytes,
          createdAt: fmt(v.createdAt),
          scanDetails: v.scanDetails,
          uploadedAfterRequest:
            latestReuploadRequestAt ? v.createdAt.getTime() > latestReuploadRequestAt : null,
        })),
      }));

    const hasSubmittedFile = packetFiles.some((f) => f.status === "SUBMITTED" || Boolean(f.uploadedAt));
    const needsReupload = packetFiles.some((f) => f.status === "REUPLOAD" || /verific/i.test(f.adminNote || ""));
    const uploadedAfterRequest = packetFiles.some((f) => f.uploadedAfterRequest === true) ||
      powerDocs.some((d) => d.versions.some((v) => v.uploadedAfterRequest === true));

    return {
      stand,
      verdict: needsReupload && !uploadedAfterRequest
        ? "NOT_RESUBMITTED_AFTER_REQUEST"
        : uploadedAfterRequest
          ? "RESUBMITTED_AFTER_REQUEST"
          : hasSubmittedFile
            ? "HAS_UPLOAD_BUT_CHECK_IF_AFTER_REQUEST"
            : "NO_POWER_FILE_FOUND",
      packetFiles,
      powerDocs,
    };
  });

  const relatedAudits = audits
    .filter((a) => {
      const blob = `${a.action} ${JSON.stringify(a.newValue || {})} ${JSON.stringify(a.previousValue || {})}`.toLowerCase();
      return (
        a.vendorId === vendor.id ||
        blob.includes("power") ||
        blob.includes("te-s01") ||
        blob.includes("te-d05") ||
        blob.includes("packet")
      );
    })
    .slice(0, 25)
    .map((a) => ({
      action: a.action,
      resourceType: a.resourceType,
      createdAt: fmt(a.createdAt),
      newValue: a.newValue,
    }));

  console.log(
    JSON.stringify(
      {
        vendor: {
          reference: vendor.reference,
          companyName: vendor.companyName,
          contactName: vendor.contactName,
          email: vendor.email,
          stands: vendor.stands,
        },
        latestReuploadRequestAt: latestReuploadRequestAt
          ? new Date(latestReuploadRequestAt).toISOString()
          : null,
        reuploadEmails: reuploadEmails.map((m) => ({
          subject: m.subject,
          to: m.toAddress,
          status: m.status,
          createdAt: fmt(m.createdAt),
          idempotencyKey: m.idempotencyKey,
          lastError: m.lastError,
        })),
        allReturns: returns.map((r) => ({
          form: r.form.name,
          status: r.status,
          filename: r.filename,
          adminNote: r.adminNote,
          requestedAt: fmt(r.requestedAt),
          uploadedAt: fmt(r.uploadedAt),
          updatedAt: fmt(r.updatedAt),
          files: r.files.map((f) => ({
            name: f.name,
            filename: f.filename,
            status: f.status,
            sizeBytes: f.sizeBytes,
            adminNote: f.adminNote,
            requestedAt: fmt(f.requestedAt),
            uploadedAt: fmt(f.uploadedAt),
            updatedAt: fmt(f.updatedAt),
          })),
        })),
        standReports,
        relatedAudits,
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
