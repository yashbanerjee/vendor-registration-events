import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient, type Prisma } from "@prisma/client";
import { formSchemaDefinition, type FormField } from "@vmp/shared";
import { sniffAllowed } from "../src/documents/scan";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";
const pdfAccept = [".pdf"];

type ReuploadSpec = { key: string; label: string; required: boolean; filename: string };

/** Final Order Forms list (all optional, with templates). */
const ORDER_FORMS: ReuploadSpec[] = [
  { key: "handling_order_form_stand_builders", label: "Handling Order Form - Stand Builders", required: false, filename: "Handling_Order_Form_Stand_Builders.pdf" },
  { key: "handling_order_form_freight_forwarders", label: "Handling Order Form - Freight Forwarders", required: false, filename: "Handling_Order_Form_Freight_Forwarders.pdf" },
  { key: "handling_order_form_local_exhibitors", label: "Handling Order Form - Local Exhibitors / Exhibits", required: false, filename: "Handling_Order_Form_Local_Exhibitors.pdf" },
  { key: "internet_order_form", label: "Internet Connection Order Form", required: false, filename: "Internet_Connection_Order_Form.pdf" },
  { key: "water_connection_order_form", label: "Water Connection Order Form", required: false, filename: "Water_Connection_Order_Form.pdf" },
  { key: "security_order_form", label: "Security Order Form", required: false, filename: "Security_Order_Form.pdf" },
  { key: "waste_skips_order_form", label: "Waste Skips Order Form", required: false, filename: "Waste_Skips_Order_Form.pdf" },
  { key: "storage_order_form", label: "Storage Order Form", required: false, filename: "Storage_Order_Form.pdf" },
];

const RETIRED_ORDER_KEYS = new Set([
  "handling_order_form",
  "five_star_cleaning_order_form",
  "cleaning_order_form",
  "catering_order_form",
  "av_order_form",
  "furniture_order_form",
  "electrical_order_form",
]);

/** Stand numbers from "Portal - Stand Numbers.xlsx" (see stand-numbers.json). */
const STAND_NUMBER_OPTIONS: { value: string; label: string }[] = (
  JSON.parse(readFileSync(path.resolve(__dirname, "stand-numbers.json"), "utf8")) as string[]
).map((value) => ({ value, label: value }));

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
    new PutObjectCommand({
      Bucket: settings.storageBucket,
      Key: key,
      Body: body,
      ContentType: "application/pdf",
    }),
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
  const orderSection = schema.sections.find((section) => /order forms/i.test(section.title));
  if (!orderSection) throw new Error("Order Forms section was not found.");

  // 4) Construction Schedule & Contractor Scope of Work — mandatory, no template.
  for (const field of schema.fields) {
    if (field.key !== "construction_phase_plan") continue;
    field.type = "file";
    field.label = "Construction Schedule & Contractor Scope of Work";
    field.required = true;
    field.description = undefined;
    field.template = undefined;
    field.file = { accept: pdfAccept, maxSizeBytes: 500_000_000 };
  }

  // 5–6) Electrical grid plan + structural calculations — single file only.
  for (const field of schema.fields) {
    if (field.key === "electrical_layout") {
      field.type = "file";
      field.label = "Electrical Grid Plan";
      field.required = true;
      field.description = undefined;
      field.file = { accept: pdfAccept, maxSizeBytes: 300_000_000, maxFiles: 1 };
    }
    if (field.key === "structural_calculations") {
      field.type = "file";
      field.label = "Structural Calculations & Drawings For Complex Structures (Only For Double Decker)";
      field.description = undefined;
      field.file = { accept: pdfAccept, maxSizeBytes: 300_000_000, maxFiles: 1 };
    }
  }

  // 7) Replace Order Forms with the final optional template list.
  const keepOrderKeys = new Set(ORDER_FORMS.map((item) => item.key));
  schema.fields = schema.fields.filter((field) => {
    if (RETIRED_ORDER_KEYS.has(field.key)) return false;
    if (field.sectionId === orderSection.id && /order_form/i.test(field.key) && !keepOrderKeys.has(field.key)) return false;
    return true;
  });

  const assetByFilename = new Map(form.assets.map((asset) => [asset.filename, asset]));
  const createdAssets: { id: string; storageKey: string; filename: string; sizeBytes: number; checksum: string }[] = [];
  let orderIndex = 1;
  for (const spec of ORDER_FORMS) {
    const existing = schema.fields.find((field) => field.key === spec.key);
    let template = existing?.template;
    const matchingAsset = template?.assetId
      ? form.assets.find((asset) => asset.id === template!.assetId)
      : assetByFilename.get(spec.filename);
    if (matchingAsset && matchingAsset.filename === spec.filename) {
      template = { assetId: matchingAsset.id, filename: matchingAsset.filename };
    } else {
      const assetId = randomUUID();
      const storageKey = `org/${form.organizationId}/forms/${form.id}/${assetId}`;
      const bytes = pdfForSpec(spec);
      await putAssetBytes(storageKey, bytes, settings);
      const checksum = createHash("sha256").update(bytes).digest("hex");
      createdAssets.push({ id: assetId, storageKey, filename: spec.filename, sizeBytes: bytes.length, checksum });
      template = { assetId, filename: spec.filename };
      assetByFilename.set(spec.filename, { id: assetId, filename: spec.filename });
    }

    if (existing) {
      existing.type = "reupload";
      existing.label = spec.label;
      existing.required = false;
      existing.description = "PDF or image";
      existing.sectionId = orderSection.id;
      existing.order = orderIndex++;
      existing.file = { accept: pdfAccept, maxSizeBytes: 500_000_000 };
      existing.template = template;
    } else {
      schema.fields.push({
        id: randomUUID(),
        key: spec.key,
        type: "reupload",
        label: spec.label,
        required: false,
        description: "PDF or image",
        sectionId: orderSection.id,
        order: orderIndex++,
        conditional: null,
        file: { accept: pdfAccept, maxSizeBytes: 500_000_000 },
        template,
      });
    }
  }

  // 8) Undertaking: Sponsor → Contractor, Plot → Stand Number dropdown, remove Iqama.
  schema.fields = schema.fields.filter((field) => field.key !== "id_iqama");
  for (const field of schema.fields) {
    if (field.key === "client_name") {
      field.label = "Client (contractor) name";
      field.required = true;
    }
    if (field.key === "plot_number" || field.key === "stand_number") {
      field.key = "stand_number";
      field.type = "select";
      field.label = "Stand Number";
      field.required = true;
      field.placeholder = "Select stand number";
      field.description = undefined;
      field.options = STAND_NUMBER_OPTIONS;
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
    await tx.formVersion.update({
      where: { id: form.versions[0].id },
      data: { schema: next as object, checksum },
    });
    await tx.formTemplate.update({
      where: { id: form.id },
      data: { draftSchema: next as object },
    });
  }, { timeout: 60_000 });

  const byKey = (key: string) => next.fields.find((field) => field.key === key);
  const summary = {
    formId: form.id,
    versionId: form.versions[0].id,
    createdAssets: createdAssets.map((item) => item.filename),
    construction: byKey("construction_phase_plan")
      ? {
          label: byKey("construction_phase_plan")!.label,
          type: byKey("construction_phase_plan")!.type,
          required: byKey("construction_phase_plan")!.required,
          hasTemplate: Boolean(byKey("construction_phase_plan")!.template?.assetId),
        }
      : null,
    electrical: byKey("electrical_layout")
      ? { type: byKey("electrical_layout")!.type, description: byKey("electrical_layout")!.description ?? null, maxFiles: byKey("electrical_layout")!.file?.maxFiles ?? null }
      : null,
    structural: byKey("structural_calculations")
      ? { type: byKey("structural_calculations")!.type, description: byKey("structural_calculations")!.description ?? null }
      : null,
    orderForms: next.fields
      .filter((field) => field.sectionId === orderSection.id)
      .sort((a, b) => a.order - b.order)
      .map((field) => ({ key: field.key, label: field.label, required: field.required, hasTemplate: Boolean(field.template?.assetId) })),
    clientName: byKey("client_name")?.label ?? null,
    standNumber: byKey("stand_number")
      ? { type: byKey("stand_number")!.type, label: byKey("stand_number")!.label, options: byKey("stand_number")!.options?.length ?? 0 }
      : null,
    iqamaPresent: next.fields.some((field) => field.key === "id_iqama"),
  };

  console.log(JSON.stringify(summary, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
