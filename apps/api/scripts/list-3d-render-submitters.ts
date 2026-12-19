/**
 * List contractors who submitted a 3D render design on the form.
 *   npx tsx --env-file=.env scripts/list-3d-render-submitters.ts
 */
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SUBMITTED = new Set([
  "SUBMITTED_PENDING_REVIEW",
  "RESUBMITTED_PENDING_REVIEW",
  "APPROVED",
  "REJECTED",
  "CORRECTION_REQUESTED",
]);

function hasUpload(value: unknown): boolean {
  if (!value) return false;
  if (Array.isArray(value)) return value.some(hasUpload);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.documentId === "string" && record.documentId) return true;
    return Object.values(record).some(hasUpload);
  }
  return false;
}

function collectFilenames(value: unknown, out: string[]) {
  if (!value) return;
  if (Array.isArray(value)) {
    for (const item of value) collectFilenames(item, out);
    return;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.filename === "string" && record.filename) out.push(record.filename);
    else Object.values(record).forEach((item) => collectFilenames(item, out));
  }
}

async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const versions = await tx.formVersion.findMany({
      select: { id: true, schema: true },
    });
    const renderFieldIds = new Set<string>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        if (field.key === "renders_3d") renderFieldIds.add(field.id);
      }
    }

    const assignments = await tx.formAssignment.findMany({
      where: {
        vendor: { archivedAt: null, hidden: false },
        status: { not: "REVOKED" },
      },
      select: {
        id: true,
        status: true,
        submittedAt: true,
        vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        vendor: {
          select: {
            companyName: true,
            contactName: true,
            email: true,
            phone: true,
            standNumber: true,
            sponsorCompanyName: true,
          },
        },
        formVersion: {
          select: {
            schema: true,
            template: { select: { name: true } },
          },
        },
        submission: {
          select: {
            revisions: {
              orderBy: { revisionNumber: "desc" },
              take: 1,
              select: { data: true, createdAt: true },
            },
          },
        },
      },
    });

    const docs = renderFieldIds.size
      ? await tx.document.findMany({
          where: {
            deletedAt: null,
            status: "AVAILABLE",
            fieldId: { in: [...renderFieldIds] },
            vendor: { archivedAt: null, hidden: false },
          },
          select: {
            id: true,
            assignmentId: true,
            vendorId: true,
            updatedAt: true,
            versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true } },
          },
        })
      : [];
    const docsByAssignment = new Map<string, typeof docs>();
    for (const doc of docs) {
      if (!doc.assignmentId) continue;
      const list = docsByAssignment.get(doc.assignmentId) ?? [];
      list.push(doc);
      docsByAssignment.set(doc.assignmentId, list);
    }

    const rows: Array<{
      companyName: string;
      contactName: string;
      email: string;
      phone: string;
      standNumber: string;
      sponsor: string;
      status: string;
      submittedAt: string | null;
      filenames: string[];
    }> = [];

    for (const assignment of assignments) {
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const renderField = parsed.success
        ? parsed.data.fields.find((field) => field.key === "renders_3d")
        : undefined;
      const data = assignment.submission?.revisions[0]?.data;
      const values =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      const answer = renderField ? values[renderField.id] : undefined;
      const assignmentDocs = docsByAssignment.get(assignment.id) ?? [];
      const uploaded = hasUpload(answer) || assignmentDocs.length > 0;
      if (!uploaded) continue;

      const filenames: string[] = [];
      collectFilenames(answer, filenames);
      for (const doc of assignmentDocs) {
        const name = doc.versions[0]?.filename;
        if (name && !filenames.includes(name)) filenames.push(name);
      }

      rows.push({
        companyName: assignment.vendor.companyName,
        contactName: assignment.vendor.contactName,
        email: assignment.vendor.email,
        phone: assignment.vendor.phone,
        standNumber:
          assignment.vendorStand?.standNumber || assignment.vendor.standNumber || "",
        sponsor:
          assignment.vendorStand?.sponsorCompanyName ||
          assignment.vendor.sponsorCompanyName ||
          "",
        status: assignment.status,
        submittedAt: assignment.submittedAt?.toISOString() ?? null,
        filenames,
      });
    }

    const submitted = rows.filter((row) => SUBMITTED.has(row.status));
    const uploadedNotSubmitted = rows.filter((row) => !SUBMITTED.has(row.status));

    // Unique contractors (email) who submitted with 3D
    const unique = [...new Map(submitted.map((row) => [row.email.toLowerCase(), row])).values()];

    return {
      submittedWith3dCount: submitted.length,
      uniqueContractorsSubmitted: unique.length,
      submitted: submitted.sort((a, b) => a.companyName.localeCompare(b.companyName)),
      uploadedButNotSubmitted: uploadedNotSubmitted,
    };
  });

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
