import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient, type Prisma } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
import { sniffAllowed } from "../src/documents/scan";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";

/** Usage: tsx patch-order-form-templates.ts [order|additional|general] [folder] */
const PRESETS: Record<string, { dir: string; templates: { key: string; source: string }[] }> = {
  // Order Forms section: field key -> real PDF supplied by the client (matched by the PDF name).
  order: {
    dir: "C:\\Users\\DELL\\Downloads\\Order Forms",
    templates: [
      { key: "handling_order_form_stand_builders", source: "1. Handling Order Form - Stand Builders.pdf" },
      { key: "handling_order_form_freight_forwarders", source: "2. Handling Order Form - Freight Forwarders.pdf" },
      { key: "handling_order_form_local_exhibitors", source: "3. Handling Order Form - Local Exhibitors - Exhibits.pdf" },
      { key: "internet_order_form", source: "4. Internet Connection Order Form.pdf" },
      { key: "water_connection_order_form", source: "5. Water Connection Order Form.pdf" },
      { key: "security_order_form", source: "6. Security Order Form.pdf" },
      { key: "waste_skips_order_form", source: "7. Water Skips Order Form.pdf" },
      { key: "storage_order_form", source: "8. Storage Order Form.pdf" },
    ],
  },
  // GENERAL section (Method Statement becomes a template + upload field).
  general: {
    dir: "C:\\Users\\DELL\\Downloads\\General Forms\\General Forms",
    templates: [
      { key: "rams", source: "1. Risk Assessment Form.pdf" },
      { key: "method_statement", source: "2. Method Statement Form.pdf" },
    ],
  },
  // Additional Documents section.
  additional: {
    dir: "C:\\Users\\DELL\\Downloads\\Additional Forms\\Additional Forms",
    templates: [
      { key: "contractor_access_form", source: "1. Contractor Access Form.pdf" },
      { key: "vehicle_access_pass_form", source: "2. Vehicle Access Pass Form.pdf" },
      { key: "performance_bond_form", source: "3. Performance Bond Form.pdf" },
      { key: "on_stand_activity_form", source: "4. On Stand Activity Form.pdf" },
    ],
  },
};
const preset = PRESETS[process.argv[2] || "order"];
if (!preset) throw new Error(`Unknown preset. Use one of: ${Object.keys(PRESETS).join(", ")}`);
const SOURCE_DIR = process.argv[3] || preset.dir;
const TEMPLATES = preset.templates;

const displayName = (source: string) => source.replace(/^\d+\.\s*/, "");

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
    new PutObjectCommand({ Bucket: settings.storageBucket, Key: key, Body: body, ContentType: "application/pdf" }),
  );
}

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const form = await prisma.formTemplate.findFirst({
    where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
    include: {
      organization: { select: { id: true, settings: true } },
      versions: { orderBy: { versionNumber: "desc" }, take: 1 },
    },
  });
  if (!form?.versions[0]) throw new Error("Mandatory design documents form was not found.");

  const settings = effectiveSettings(parseStored(form.organization.settings as Prisma.JsonValue));
  const admin = await prisma.user.findFirst({
    where: { organizationId: form.organizationId, vendorId: null, status: "ACTIVE" },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  if (!admin) throw new Error("An active administrator account was not found.");

  const schema = formSchemaDefinition.parse(form.versions[0].schema);

  // Upload outside the DB transaction (storage can be slow); only DB writes happen inside it.
  const created: { id: string; storageKey: string; filename: string; sizeBytes: number; checksum: string }[] = [];
  for (const item of TEMPLATES) {
    const field = schema.fields.find((candidate) => candidate.key === item.key);
    if (!field) throw new Error(`Field ${item.key} was not found in the form.`);
    const bytes = await readFile(path.join(SOURCE_DIR, item.source));
    const filename = displayName(item.source);
    const scan = sniffAllowed(bytes, filename, "application/pdf");
    if (!scan.clean) throw new Error(`${filename}: ${scan.details}`);
    const assetId = randomUUID();
    const storageKey = `org/${form.organizationId}/forms/${form.id}/${assetId}`;
    await putAssetBytes(storageKey, bytes, settings);
    const checksum = createHash("sha256").update(bytes).digest("hex");
    created.push({ id: assetId, storageKey, filename, sizeBytes: bytes.length, checksum });
    field.template = { assetId, filename };
    if (field.type !== "reupload") {
      // A template needs the "download template + upload completed copy" field type.
      field.type = "reupload";
      field.description = field.description || "PDF or image";
      field.file = { ...(field.file ?? {}), accept: field.file?.accept?.length ? field.file.accept : [".pdf"], maxSizeBytes: field.file?.maxSizeBytes ?? 500_000_000 };
    }
  }

  const next = formSchemaDefinition.parse(schema);
  const checksum = createHash("sha256").update(JSON.stringify(next)).digest("hex");

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    for (const asset of created) {
      await tx.formAsset.create({
        data: {
          id: asset.id,
          organizationId: form.organizationId,
          templateId: form.id,
          storageKey: asset.storageKey,
          filename: asset.filename,
          mimeType: "application/pdf",
          sizeBytes: asset.sizeBytes,
          checksum: asset.checksum,
          uploadedById: admin.id,
        },
      });
    }
    await tx.formVersion.update({ where: { id: form.versions[0].id }, data: { schema: next as object, checksum } });
    await tx.formTemplate.update({ where: { id: form.id }, data: { draftSchema: next as object } });
  }, { timeout: 60_000 });

  console.log(JSON.stringify(
    TEMPLATES.map((item) => {
      const field = next.fields.find((candidate) => candidate.key === item.key)!;
      return { label: field.label, required: field.required, template: field.template?.filename };
    }),
    null,
    2,
  ));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
