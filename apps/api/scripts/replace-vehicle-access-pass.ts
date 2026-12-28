/**
 * Replace the Vehicle Access Pass Form template and start every contractor on the new form.
 * Earlier uploads stay in storage as archived files that admins can open from Render design.
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/replace-vehicle-access-pass.ts --pdf=path/to/new.pdf
 * Apply:
 *   npx tsx --env-file=.env scripts/replace-vehicle-access-pass.ts --pdf=path/to/new.pdf --apply
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition, type FormSchemaDefinition } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { onlyCurrentUploads, retiredFileCategory } from "../src/common/latest-files";
import { sniffAllowed } from "../src/documents/scan";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const APPLY = process.argv.includes("--apply");
const PDF_PATH = process.argv.find((arg) => arg.startsWith("--pdf="))?.slice("--pdf=".length) || "";
const FORM_NAME = "Mandatory design documents";
const FIELD_KEY = "vehicle_access_pass_form";
const FILENAME = "Vehicle Access Pass Form (New).pdf";
const DESCRIPTION = "Download the new PDF template, fill in the date, delivery date and your vehicle details, then upload your filled PDF.";

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

async function storeAsset(key: string, body: Buffer, settings: ReturnType<typeof effectiveSettings>) {
  if (!settings.storageEndpoint || !settings.storageBucket || !settings.storageAccessKey || !settings.storageSecret) {
    throw new Error("File storage is not configured.");
  }
  const endpoint = settings.storageEndpoint.replace(/\/$/, "");
  const client = new S3Client({
    region: settings.storageRegion || "auto",
    endpoint,
    forcePathStyle: settings.storagePathStyle || /storageapi\.dev|localhost|127\.0\.0\.1/i.test(endpoint),
    credentials: { accessKeyId: settings.storageAccessKey, secretAccessKey: settings.storageSecret },
  });
  await client.send(new PutObjectCommand({ Bucket: settings.storageBucket, Key: key, Body: body, ContentType: "application/pdf" }));
  const stored = await client.send(new GetObjectCommand({ Bucket: settings.storageBucket, Key: key }));
  const bytes = await stored.Body?.transformToByteArray();
  if (!bytes || sha256(Buffer.from(bytes)) !== sha256(body)) throw new Error("The stored template does not match the PDF.");
}

async function main() {
  if (!PDF_PATH) throw new Error("Pass --pdf=path/to/new.pdf.");
  const pdf = await readFile(PDF_PATH);
  const scan = sniffAllowed(pdf, FILENAME, "application/pdf");
  if (!scan.clean) throw new Error(scan.details || "The PDF was rejected.");
  const checksum = sha256(pdf);

  const form = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    return tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: { organization: { select: { settings: true } } },
    });
  }, { timeout: 60_000, maxWait: 30_000 });
  if (!form) throw new Error(`${FORM_NAME} was not found.`);

  const assetId = randomUUID();
  const storageKey = `org/${form.organizationId}/forms/${form.id}/${assetId}`;
  if (APPLY) await storeAsset(storageKey, pdf, effectiveSettings(parseStored(form.organization.settings)));

  const summary = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const version = await tx.formVersion.findFirstOrThrow({ where: { templateId: form.id }, orderBy: { versionNumber: "desc" } });
    const schema = formSchemaDefinition.parse(version.schema);
    const field = schema.fields.find((item) => item.key === FIELD_KEY);
    if (!field) throw new Error("Vehicle Access Pass Form field was not found.");
    const current = field.template?.assetId ? await tx.formAsset.findFirst({ where: { id: field.template.assetId } }) : null;
    if (current?.checksum === checksum) throw new Error("This PDF is already the Vehicle Access Pass Form template.");

    const admin = await tx.user.findFirstOrThrow({
      where: { organizationId: form.organizationId, vendorId: null, status: "ACTIVE" },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });

    const documents = await tx.document.findMany({
      where: {
        organizationId: form.organizationId,
        fieldId: field.id,
        deletedAt: null,
        status: "AVAILABLE",
        vendor: ACTIVE_CONTRACTOR,
        assignment: { status: { not: "REVOKED" } },
      },
      include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    const kept = onlyCurrentUploads(documents);
    const keptIds = kept.map((doc) => doc.id);
    const corrections = await tx.correctionRequestField.findMany({
      where: { organizationId: form.organizationId, fieldId: field.id, correctionRequest: { status: "OPEN" } },
      select: { id: true },
    });

    const newFieldId = randomUUID();
    if (APPLY) {
      await tx.formAsset.create({
        data: {
          id: assetId,
          organizationId: form.organizationId,
          templateId: form.id,
          storageKey,
          filename: FILENAME,
          mimeType: "application/pdf",
          sizeBytes: pdf.length,
          checksum,
          uploadedById: admin.id,
        },
      });
      // A new field id leaves the upload empty and open on every contractor form.
      const replace = (target: FormSchemaDefinition) => {
        const item = target.fields.find((candidate) => candidate.key === FIELD_KEY);
        if (!item) return target;
        const previousId = item.id;
        item.id = newFieldId;
        for (const other of target.fields) {
          if (other.conditional?.fieldId === previousId) other.conditional.fieldId = newFieldId;
        }
        item.type = "reupload";
        item.required = true;
        item.description = DESCRIPTION;
        item.template = { assetId, filename: FILENAME };
        return formSchemaDefinition.parse(target);
      };
      const next = replace(structuredClone(schema));
      await tx.formVersion.update({ where: { id: version.id }, data: { schema: next as object, checksum: sha256(JSON.stringify(next)) } });
      const draft = formSchemaDefinition.safeParse(form.draftSchema);
      await tx.formTemplate.update({ where: { id: form.id }, data: { draftSchema: (draft.success ? replace(draft.data) : next) as object } });

      const now = new Date();
      await tx.document.updateMany({
        where: { id: { in: keptIds } },
        data: { status: "ARCHIVED", archivedAt: now, category: retiredFileCategory(FIELD_KEY) },
      });
      await tx.document.updateMany({
        where: { id: { in: documents.map((doc) => doc.id).filter((id) => !keptIds.includes(id)) } },
        data: { status: "REPLACED", archivedAt: now },
      });
      await tx.correctionRequestField.updateMany({ where: { id: { in: corrections.map((row) => row.id) } }, data: { fieldId: newFieldId } });
      await tx.auditLog.create({
        data: {
          organizationId: form.organizationId,
          actorId: admin.id,
          actorRole: "admin",
          action: "form.template_replaced",
          resourceType: "form_version",
          resourceId: version.id,
          fieldId: newFieldId,
          previousValue: { fieldId: field.id, assetId: current?.id ?? null },
          newValue: { fieldId: newFieldId, assetId, retiredDocuments: keptIds },
        },
      });
    }
    return { applied: APPLY, template: FILENAME, assetId: APPLY ? assetId : null, retired: keptIds.length, correctionsMoved: corrections.length };
  }, { timeout: 120_000, maxWait: 30_000 });
  console.log(JSON.stringify(summary, null, 2));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
