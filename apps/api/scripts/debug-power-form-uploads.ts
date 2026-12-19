import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const POWER_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);
const EMAILS = [
  "masood.tp@flashd-sa.com",
  "maria@mirajmedia.com",
  "suhail@saudistand.com",
];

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

async function main() {
  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const assignments = await tx.formAssignment.findMany({
      where: { vendor: { email: { in: EMAILS }, archivedAt: null }, status: { not: "REVOKED" } },
      select: {
        status: true,
        vendor: { select: { email: true, companyName: true } },
        vendorStand: { select: { standNumber: true } },
        formVersion: { select: { schema: true } },
        submission: {
          select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } },
        },
        documents: {
          where: { deletedAt: null, status: "AVAILABLE" },
          select: {
            fieldId: true,
            versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true } },
          },
        },
      },
    });

    return assignments.map((assignment) => {
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const powerField = parsed.success
        ? parsed.data.fields.find((field) => POWER_KEYS.has(field.key))
        : undefined;
      const data = assignment.submission?.revisions[0]?.data;
      const values =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      const powerValue = powerField ? values[powerField.id] : null;
      const powerDocs = assignment.documents.filter((doc) => doc.fieldId === powerField?.id);
      return {
        email: assignment.vendor.email,
        stand: assignment.vendorStand?.standNumber,
        status: assignment.status,
        powerAnswer: hasUpload(powerValue),
        powerValue,
        powerDocs: powerDocs.map((doc) => doc.versions[0]?.filename),
      };
    });
  });
  console.log(JSON.stringify(out, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
