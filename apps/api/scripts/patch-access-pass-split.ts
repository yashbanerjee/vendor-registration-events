import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient, type Prisma } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
import { sniffAllowed } from "../src/documents/scan";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";
const OLD_KEY = "contractor_vehicle_access_pass";

type ReuploadSpec = { key: string; label: string; filename: string };

/** Contractor & Vehicle Access Pass is split into two mandatory template fields. */
const SPLIT: ReuploadSpec[] = [
  { key: "contractor_access_form", label: "Contractor Access Form", filename: "Contractor_Access_Form.pdf" },
  { key: "vehicle_access_pass_form", label: "Vehicle Access Pass Form", filename: "Vehicle_Access_Pass_Form.pdf" },
];

function pdfForSpec(spec: ReuploadSpec) {
  const escape = (value: string) => value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const lines = [spec.label, "", `Document: ${spec.filename}`, "Complete and sign this form, then upload your completed copy."];
  const commands = ["BT", "/F1 12 Tf", "72 740 Td", "16 TL"];
  for (const line of lines) {
    commands.push(`(${escape(line)}) Tj`, "T*");
  }
  commands.push("ET");
  const stream = commands.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let content = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(content));
    content += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(content);
  content += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let index = 1; index < offsets.length; index += 1) content += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  content += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  const bytes = Buffer.from(content);
  const scan = sniffAllowed(bytes, spec.filename, "application/pdf");
  if (!scan.clean) throw new Error(scan.details);
  return bytes;
}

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
      assets: { select: { id: true, filename: true } },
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
  const anchor =
    schema.fields.find((field) => field.key === OLD_KEY)
    ?? schema.fields.find((field) => field.key === SPLIT[0].key);
  if (!anchor) throw new Error("Contractor & Vehicle Access Pass field was not found.");
  const sectionId = anchor.sectionId;
  const baseOrder = anchor.order;

  // Shift later fields in the section to make room for the second field.
  const hasSecond = schema.fields.some((field) => field.key === SPLIT[1].key);
  if (!hasSecond) {
    for (const field of schema.fields) {
      if (field.sectionId === sectionId && field.order > baseOrder) field.order += 1;
    }
  }

  const assetByFilename = new Map(form.assets.map((asset) => [asset.filename, asset]));
  const createdAssets: { id: string; storageKey: string; filename: string; sizeBytes: number; checksum: string }[] = [];

  for (const [index, spec] of SPLIT.entries()) {
    let template: { assetId: string; filename: string };
    const existingAsset = assetByFilename.get(spec.filename);
    if (existingAsset) {
      template = { assetId: existingAsset.id, filename: existingAsset.filename };
    } else {
      const assetId = randomUUID();
      const storageKey = `org/${form.organizationId}/forms/${form.id}/${assetId}`;
      const bytes = pdfForSpec(spec);
      await putAssetBytes(storageKey, bytes, settings);
      const checksum = createHash("sha256").update(bytes).digest("hex");
      createdAssets.push({ id: assetId, storageKey, filename: spec.filename, sizeBytes: bytes.length, checksum });
      template = { assetId, filename: spec.filename };
    }

    const target =
      index === 0
        ? anchor
        : schema.fields.find((field) => field.key === spec.key);
    if (target) {
      target.key = spec.key;
      target.type = "reupload";
      target.label = spec.label;
      target.required = true;
      target.description = "PDF or image";
      target.sectionId = sectionId;
      target.order = baseOrder + index;
      target.file = { accept: [".pdf"], maxSizeBytes: 500_000_000 };
      target.template = template;
    } else {
      schema.fields.push({
        id: randomUUID(),
        key: spec.key,
        type: "reupload",
        label: spec.label,
        required: true,
        description: "PDF or image",
        sectionId,
        order: baseOrder + index,
        conditional: null,
        file: { accept: [".pdf"], maxSizeBytes: 500_000_000 },
        template,
      });
    }
  }

  const next = formSchemaDefinition.parse(schema);
  const checksum = createHash("sha256").update(JSON.stringify(next)).digest("hex");

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    for (const asset of createdAssets) {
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

  const section = next.sections.find((item) => item.id === sectionId);
  console.log(JSON.stringify({
    formId: form.id,
    section: section?.title,
    createdAssets: createdAssets.map((item) => item.filename),
    oldFieldPresent: next.fields.some((field) => field.key === OLD_KEY),
    fields: next.fields
      .filter((field) => field.sectionId === sectionId)
      .sort((a, b) => a.order - b.order)
      .map((field) => ({ key: field.key, label: field.label, required: field.required, template: field.template?.filename ?? null })),
  }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
