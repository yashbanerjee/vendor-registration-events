/**
 * Attach Contractor Access Form 2.xlsx as the mandatory Contractor Access Form template.
 *
 *   npx tsx --env-file=.env scripts/patch-contractor-access-xlsx.ts
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient, type Prisma } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
import { sniffAllowed } from "../src/documents/scan";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const FORM_NAME = "Mandatory design documents";
const FIELD_KEY = "contractor_access_form";
const FIELD_LABEL = "Contractor Access Form";
const ASSET_FILENAME = "Contractor_Access_Form_2.xlsx";
const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const SOURCE = path.join(process.env.USERPROFILE || "", "Downloads", "Contractor Access Form 2.xlsx");

async function putAssetBytes(key: string, body: Buffer, settings: ReturnType<typeof effectiveSettings>) {
  const ready = Boolean(settings.storageEndpoint && settings.storageBucket && settings.storageAccessKey && settings.storageSecret);
  if (!ready || process.env.STORAGE_DRIVER === "local") {
    const root = path.resolve(process.env.STORAGE_LOCAL_DIR || "storage");
    const target = path.resolve(root, key);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
    return;
  }
  const endpoint = (settings.storageEndpoint || "").replace(/\/$/, "");
  const pathStyle = settings.storagePathStyle || /storageapi\.dev|localhost|127\.0\.0\.1/i.test(endpoint);
  const client = new S3Client({
    region: settings.storageRegion || "auto",
    endpoint: endpoint || undefined,
    forcePathStyle: pathStyle,
    credentials: { accessKeyId: settings.storageAccessKey, secretAccessKey: settings.storageSecret },
  });
  await client.send(
    new PutObjectCommand({
      Bucket: settings.storageBucket,
      Key: key,
      Body: body,
      ContentType: XLSX_MIME,
    }),
  );
}

async function main() {
  const bytes = readFileSync(SOURCE);
  const scan = sniffAllowed(bytes, ASSET_FILENAME, XLSX_MIME);
  if (!scan.clean) throw new Error(scan.details || "The Excel file was rejected.");

  const summary = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const form = await tx.formTemplate.findFirst({
        where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
        include: {
          organization: { select: { id: true, settings: true } },
          versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 1 },
          assets: { select: { id: true, filename: true } },
        },
      });
      if (!form?.versions[0]) throw new Error(`${FORM_NAME} was not found.`);

      const admin = await tx.user.findFirst({
        where: { organizationId: form.organizationId, vendorId: null, status: "ACTIVE" },
        orderBy: { createdAt: "asc" },
        select: { id: true },
      });
      if (!admin) throw new Error("An active administrator account was not found.");

      const settings = effectiveSettings(parseStored(form.organization.settings as Prisma.JsonValue));
      const schema = formSchemaDefinition.parse(form.versions[0].schema);

      let field = schema.fields.find((candidate) => candidate.key === FIELD_KEY);
      const vehicle = schema.fields.find((candidate) => candidate.key === "vehicle_access_pass_form");
      const sectionId =
        field?.sectionId ||
        vehicle?.sectionId ||
        schema.sections.find((section) => /order|access|document|compliance/i.test(section.title))?.id ||
        schema.sections[0]?.id;
      if (!sectionId) throw new Error("No form section was found for Contractor Access Form.");

      const assetId = randomUUID();
      const storageKey = `org/${form.organizationId}/forms/${form.id}/${assetId}`;
      await putAssetBytes(storageKey, bytes, settings);
      const checksum = createHash("sha256").update(bytes).digest("hex");
      await tx.formAsset.create({
        data: {
          id: assetId,
          organizationId: form.organizationId,
          templateId: form.id,
          storageKey,
          filename: ASSET_FILENAME,
          mimeType: XLSX_MIME,
          sizeBytes: bytes.length,
          checksum,
          uploadedById: admin.id,
        },
      });

      const template = { assetId, filename: ASSET_FILENAME };
      if (!field) {
        const sectionCount = schema.fields.filter((item) => item.sectionId === sectionId).length;
        const insertOrder = vehicle?.order ?? sectionCount + 1;
        if (vehicle) {
          for (const item of schema.fields) {
            if (item.sectionId === sectionId && item.order >= insertOrder) item.order += 1;
          }
        }
        field = {
          id: randomUUID(),
          key: FIELD_KEY,
          type: "reupload",
          label: FIELD_LABEL,
          required: true,
          description: "Download the Excel template, complete it, then upload your filled copy (.xlsx).",
          sectionId,
          order: insertOrder,
          conditional: null,
          file: { accept: [".xlsx", ".xls", ".pdf"], maxSizeBytes: 500_000_000, maxFiles: 1 },
          template,
        };
        schema.fields.push(field);
      } else {
        field.type = "reupload";
        field.label = FIELD_LABEL;
        field.required = true;
        field.description = "Download the Excel template, complete it, then upload your filled copy (.xlsx).";
        field.file = { accept: [".xlsx", ".xls", ".pdf"], maxSizeBytes: 500_000_000, maxFiles: 1 };
        field.template = template;
      }

      const parsed = formSchemaDefinition.parse(schema);
      const schemaChecksum = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
      await tx.formVersion.update({
        where: { id: form.versions[0].id },
        data: { schema: parsed as object, checksum: schemaChecksum },
      });
      await tx.formTemplate.update({
        where: { id: form.id },
        data: { draftSchema: parsed as object },
      });

      const saved = parsed.fields.find((item) => item.key === FIELD_KEY)!;
      return {
        form: form.name,
        versionNumber: form.versions[0].versionNumber,
        asset: { id: assetId, filename: ASSET_FILENAME, sizeBytes: bytes.length },
        field: {
          key: saved.key,
          label: saved.label,
          required: saved.required,
          type: saved.type,
          accept: saved.file?.accept ?? [],
          template: saved.template?.filename ?? null,
        },
      };
    },
    { timeout: 120_000 },
  );

  console.log(JSON.stringify(summary, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
