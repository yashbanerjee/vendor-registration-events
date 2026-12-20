import { createHash, randomUUID } from "node:crypto";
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
const pdfImageAccept = [".pdf", ".png", ".jpg", ".jpeg"];

const declaration = [
  "I, the undersigned, being the authorized representative of the above-mentioned company / organization, hereby declare and undertake that we have read, understood and agree to comply with the following requirements throughout our participation in the exhibition:",
  "",
  "A. Health, Safety and Environmental Requirements",
  "1. We shall comply with all applicable health, safety, fire safety and environmental protection requirements.",
  "2. We shall maintain a safe and clean working environment within our assigned exhibition space.",
  "3. We shall ensure that our booth setup, electrical installations, equipment, displays and materials meet the applicable safety standards and have the required approvals.",
  "4. We shall not obstruct emergency exits, fire extinguishers, fire alarms, emergency access routes or other safety equipment.",
  "5. We shall ensure that appropriate precautions are taken to prevent accidents, injuries, fire hazards and other potential risks.",
  "6. We shall immediately report any accident, injury, unsafe condition or safety incident to the Exhibition Organizing Team or relevant venue authorities.",
  "7. We shall cooperate with all health and safety inspections, emergency procedures and instructions issued by authorized personnel.",
  "",
  "B. Responsibility and Accountability",
  "1. We acknowledge responsibility for the conduct and activities of our employees, contractors, agents, suppliers and representatives.",
  "2. We shall ensure that all personnel working on our behalf are adequately briefed on relevant safety procedures and venue requirements.",
  "3. We shall take responsibility for any damage, loss or incident arising from our activities, to the extent of our responsibility under applicable law.",
  "4. We understand that failure to comply with the applicable laws, venue regulations or safety requirements may result in corrective action, suspension of activities or removal from the exhibition, subject to the applicable rules and procedures.",
  "",
  "C. Acknowledgement and Agreement",
  "We confirm that the information provided in this declaration is accurate and complete.",
  "We further confirm that we have read, understood and agreed to comply with the applicable laws of the country, the venue rules and regulations, and all relevant health, safety and operational guidelines issued by the Exhibition Organizers and Venue Management.",
  "We undertake to communicate these obligations to all personnel and third parties working on our behalf during the exhibition.",
  "",
  "Authorized Representative Confirmation",
  "By signing below, I confirm that I am authorized to make this declaration on behalf of the company / organization and agree to the terms and conditions stated above.",
].join("\n");

const importantNotice =
  "This declaration is a mandatory acknowledgement of compliance for exhibition participation. Failure to comply with applicable legal requirements, venue regulations or health and safety guidelines may affect the company's participation in the exhibition.";

type ReuploadSpec = { key: string; label: string; required: boolean; filename: string };

const orderForms: ReuploadSpec[] = [
  { key: "handling_order_form_stand_builders", label: "Handling Order Form - Stand Builders", required: false, filename: "Handling_Order_Form_Stand_Builders.pdf" },
  { key: "handling_order_form_freight_forwarders", label: "Handling Order Form - Freight Forwarders", required: false, filename: "Handling_Order_Form_Freight_Forwarders.pdf" },
  { key: "handling_order_form_local_exhibitors", label: "Handling Order Form - Local Exhibitors / Exhibits", required: false, filename: "Handling_Order_Form_Local_Exhibitors.pdf" },
  { key: "internet_order_form", label: "Internet Connection Order Form", required: false, filename: "Internet_Connection_Order_Form.pdf" },
  { key: "water_connection_order_form", label: "Water Connection Order Form", required: false, filename: "Water_Connection_Order_Form.pdf" },
  { key: "security_order_form", label: "Security Order Form", required: false, filename: "Security_Order_Form.pdf" },
  { key: "waste_skips_order_form", label: "Waste Skips Order Form", required: false, filename: "Waste_Skips_Order_Form.pdf" },
  { key: "storage_order_form", label: "Storage Order Form", required: false, filename: "Storage_Order_Form.pdf" },
];

const additionalDocs: ReuploadSpec[] = [
  { key: "contractor_access_form", label: "Contractor Access Form", required: true, filename: "Contractor_Access_Form.pdf" },
  { key: "vehicle_access_pass_form", label: "Vehicle Access Pass Form", required: true, filename: "Vehicle_Access_Pass_Form.pdf" },
  { key: "performance_bond_form", label: "Performance Bond Form", required: true, filename: "Performance_Bond_Form.pdf" },
  { key: "on_stand_activity_form", label: "On stand activity Form", required: false, filename: "On_stand_activity_Form.pdf" },
];

function ensureSection(
  sections: { id: string; title: string; description: string; order: number }[],
  match: RegExp,
  title: string,
  description: string,
  order: number,
) {
  const existing = sections.find((section) => match.test(section.title));
  if (existing) {
    existing.title = title;
    existing.description = description;
    existing.order = order;
    return existing.id;
  }
  const id = randomUUID();
  sections.push({ id, title, description, order });
  return id;
}

function pdfForSpec(spec: ReuploadSpec) {
  const escape = (value: string) => value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const lines = [
    spec.label,
    "",
    `Document: ${spec.filename}`,
    "Complete and sign this form, then upload your completed copy.",
  ];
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

function ensureReupload(
  fields: FormField[],
  sectionId: string,
  spec: ReuploadSpec,
  order: number,
  templateAsset: { assetId: string; filename: string },
) {
  const existing = fields.find((field) => field.key === spec.key);
  if (existing) {
    existing.label = spec.label;
    existing.required = spec.required;
    existing.type = "reupload";
    existing.sectionId = sectionId;
    existing.order = order;
    existing.description = "PDF or image";
    existing.file = { accept: pdfImageAccept, maxSizeBytes: 500_000_000 };
    existing.template = templateAsset;
    return;
  }
  fields.push({
    id: randomUUID(),
    key: spec.key,
    type: "reupload",
    label: spec.label,
    required: spec.required,
    description: "PDF or image",
    sectionId,
    order,
    conditional: null,
    file: { accept: pdfImageAccept, maxSizeBytes: 500_000_000 },
    template: templateAsset,
  });
}

async function main() {
  const summary = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: {
        organization: { select: { id: true, settings: true } },
        versions: { orderBy: { versionNumber: "desc" } },
        assets: { select: { id: true, filename: true } },
      },
    });
    if (!form?.versions[0]) throw new Error("Mandatory design documents form was not found.");

    const settings = effectiveSettings(parseStored(form.organization.settings as Prisma.JsonValue));
    const admin = await tx.user.findFirst({
      where: { organizationId: form.organizationId, vendorId: null, status: "ACTIVE" },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!admin) throw new Error("An active administrator account was not found.");

    const schema = formSchemaDefinition.parse(form.versions[0].schema);
    const assetById = new Map(form.assets.map((asset) => [asset.id, asset]));
    const assetCounts = new Map<string, number>();
    for (const field of schema.fields) {
      if (field.type === "reupload" && field.template?.assetId) {
        assetCounts.set(field.template.assetId, (assetCounts.get(field.template.assetId) ?? 0) + 1);
      }
    }

    const templateForSpec = async (spec: ReuploadSpec): Promise<{ assetId: string; filename: string }> => {
      const existingField = schema.fields.find((field) => field.key === spec.key);
      const currentId = existingField?.template?.assetId;
      const currentAsset = currentId ? assetById.get(currentId) : undefined;
      if (currentAsset && (assetCounts.get(currentId!) ?? 0) <= 1 && currentAsset.filename === spec.filename) {
        return { assetId: currentAsset.id, filename: currentAsset.filename };
      }
      const matchingAsset = form.assets.find((asset) => asset.filename === spec.filename && (assetCounts.get(asset.id) ?? 0) === 0);
      if (matchingAsset) {
        assetCounts.set(matchingAsset.id, 1);
        return { assetId: matchingAsset.id, filename: matchingAsset.filename };
      }
      const assetId = randomUUID();
      const storageKey = `org/${form.organizationId}/forms/${form.id}/${assetId}`;
      const bytes = pdfForSpec(spec);
      await putAssetBytes(storageKey, bytes, settings);
      await tx.formAsset.create({
        data: {
          id: assetId,
          organizationId: form.organizationId,
          templateId: form.id,
          storageKey,
          filename: spec.filename,
          mimeType: "application/pdf",
          sizeBytes: bytes.length,
          checksum: createHash("sha256").update(bytes).digest("hex"),
          uploadedById: admin.id,
        },
      });
      assetById.set(assetId, { id: assetId, filename: spec.filename });
      assetCounts.set(assetId, 1);
      return { assetId, filename: spec.filename };
    };

    const generalId = ensureSection(
      schema.sections,
      /general|compliance|company/i,
      "GENERAL",
      "Fields marked with * are mandatory.",
      0,
    );
    // Fold prior drawings section into GENERAL when present.
    const drawings = schema.sections.find((section) => /drawing|technical/i.test(section.title));
    if (drawings && drawings.id !== generalId) {
      for (const field of schema.fields) {
        if (field.sectionId === drawings.id) field.sectionId = generalId;
      }
      schema.sections = schema.sections.filter((section) => section.id !== drawings.id);
    }

    const orderId = ensureSection(
      schema.sections,
      /order form/i,
      "Order Forms",
      "Download each template, complete it, then upload your signed copy.",
      1,
    );
    const additionalId = ensureSection(
      schema.sections,
      /additional/i,
      "Additional Documents",
      "Download each template, complete it, then upload your signed copy.",
      2,
    );
    const undertakingId = ensureSection(
      schema.sections,
      /undertaking|declaration/i,
      "CONTRACTOR UNDERTAKING",
      "",
      3,
    );

    // Align GENERAL field labels with the UI overview where keys already exist.
    for (const field of schema.fields) {
      if (field.sectionId !== generalId) continue;
      switch (field.key) {
        case "trade_license":
          field.type = "file";
          field.label = "Trade License";
          field.description = undefined;
          field.template = undefined;
          field.file = { accept: [".pdf"], maxSizeBytes: 500_000_000 };
          break;
        case "insurance":
          field.type = "file";
          field.label = "Insurance";
          field.required = true;
          field.description = undefined;
          field.template = undefined;
          field.file = { accept: [".pdf"], maxSizeBytes: 500_000_000 };
          break;
        case "rams":
          field.label = "Risk assessment (template will be provided)";
          field.description = "PDF or image";
          break;
        case "construction_phase_plan":
          field.type = "file";
          field.label = "Construction Schedule & Contractor Scope of Work";
          field.required = true;
          field.description = undefined;
          field.template = undefined;
          field.file = { accept: [".pdf"], maxSizeBytes: 500_000_000 };
          break;
        case "renders_3d":
          field.label = "3D Renders";
          field.description = "Add one or more files";
          field.file = { ...(field.file ?? {}), accept: field.file?.accept ?? [".pdf", ".png", ".jpg", ".jpeg"], maxSizeBytes: 300_000_000 };
          break;
        case "cad_drawings":
          field.label = "Technical Drawings in CAD & pdf";
          field.type = "files";
          field.description = "Add one or more files";
          field.file = { ...(field.file ?? {}), accept: [".pdf", ".dwg", ".dxf"], maxSizeBytes: 300_000_000, maxFiles: 20 };
          break;
        case "electrical_layout":
          field.type = "file";
          field.label = "Electrical Grid Plan";
          field.description = undefined;
          field.file = { accept: [".pdf"], maxSizeBytes: 300_000_000, maxFiles: 1 };
          break;
        case "structural_calculations":
          field.type = "file";
          field.label = "Structural Calculations & Drawings For Complex Structures (Only For Double Decker)";
          field.description = undefined;
          field.file = { accept: [".pdf"], maxSizeBytes: 300_000_000, maxFiles: 1 };
          break;
        default:
          break;
      }
    }

    const resolvedTemplates = new Map<string, { assetId: string; filename: string }>();
    let order = Math.max(0, ...schema.fields.map((field) => field.order)) + 1;
    for (const spec of orderForms) {
      const resolved = await templateForSpec(spec);
      resolvedTemplates.set(spec.key, resolved);
      ensureReupload(schema.fields, orderId, spec, order++, resolved);
    }
    for (const spec of additionalDocs) {
      const resolved = await templateForSpec(spec);
      resolvedTemplates.set(spec.key, resolved);
      ensureReupload(schema.fields, additionalId, spec, order++, resolved);
    }

    // Drop retired order/additional fields that must not reappear on re-run.
    const retiredKeys = new Set([
      "cleaning_order_form",
      "catering_order_form",
      "av_order_form",
      "furniture_order_form",
      "electrical_order_form",
      "letter_of_undertaking",
      "contractor_details_checklist",
      "power_additional_notes",
      "handling_order_form",
      "five_star_cleaning_order_form",
      "id_iqama",
      "plot_number",
      "contractor_vehicle_access_pass",
    ]);
    schema.fields = schema.fields.filter((field) => !retiredKeys.has(field.key));

    for (const field of schema.fields) {
      if (field.sectionId !== undertakingId) continue;
      if (field.key === "declaration") {
        field.label = "CONTRACTOR UNDERTAKING";
        field.description = declaration;
        field.readOnly = true;
      }
      if (field.key === "how_to_submit") {
        field.label = "IMPORTANT NOTICE";
        field.description = importantNotice;
        field.readOnly = true;
      }
      if (field.key === "company_organization_name") {
        field.placeholder = "Enter company / organization name";
      }
      if (field.key === "authorized_representative_name") {
        field.placeholder = "Enter authorized representative name";
      }
      if (field.key === "designation") {
        field.placeholder = "Enter designation";
      }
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
        field.options = field.options ?? [];
      }
      if (field.key === "signature") {
        field.placeholder = "Sign here";
      }
    }

    if (!schema.fields.some((field) => field.key === "undertaking_confirm")) {
      schema.fields.push({
        id: randomUUID(),
        key: "undertaking_confirm",
        type: "checkbox",
        label: "Contractor undertaking confirmation",
        required: true,
        sectionId: undertakingId,
        order: order++,
        conditional: null,
        options: [{ value: "yes", label: "I confirm that I have read and agree to the contractor undertaking." }],
      });
    }

    // Keep confirmation just before the notice / actions.
    const confirm = schema.fields.find((field) => field.key === "undertaking_confirm");
    const notice = schema.fields.find((field) => field.key === "how_to_submit");
    if (confirm && notice) confirm.order = notice.order - 0.5;

    schema.sections.sort((a, b) => a.order - b.order);
    schema.sections.forEach((section, index) => {
      section.order = index;
    });
    schema.fields.sort((a, b) => a.order - b.order);
    schema.fields.forEach((field, index) => {
      field.order = index;
    });

    const parsed = formSchemaDefinition.parse(schema);
    const checksum = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
    await tx.formVersion.update({ where: { id: form.versions[0].id }, data: { schema: parsed, checksum } });

    // Repair any older published versions that still point multiple order/additional fields at one shared asset.
    for (const older of form.versions.slice(1)) {
      const olderSchema = formSchemaDefinition.parse(older.schema);
      let changed = false;
      for (const field of olderSchema.fields) {
        if (field.type !== "reupload") continue;
        const resolved = resolvedTemplates.get(field.key);
        if (!resolved) continue;
        if (field.template?.assetId !== resolved.assetId || field.template?.filename !== resolved.filename) {
          field.template = resolved;
          changed = true;
        }
      }
      if (changed) {
        const olderChecksum = createHash("sha256").update(JSON.stringify(olderSchema)).digest("hex");
        await tx.formVersion.update({ where: { id: older.id }, data: { schema: olderSchema, checksum: olderChecksum } });
      }
    }

    await tx.formTemplate.update({
      where: { id: form.id },
      data: {
        draftSchema: parsed,
        description:
          "iktva 2027 contractor pack: GENERAL documents, Order Forms, Additional Documents, and CONTRACTOR UNDERTAKING.",
      },
    });

    return {
      formId: form.id,
      versionId: form.versions[0].id,
      sections: parsed.sections.map((section) => section.title),
      fieldCount: parsed.fields.length,
    };
  });

  console.log(JSON.stringify(summary, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
