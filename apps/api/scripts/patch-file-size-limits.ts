import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition, type FormField } from "@vmp/shared";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";

const MB = 1_000_000;
const PDF_MAX = 500 * MB;
const CAD_MAX = 300 * MB;
const OTHER_MAX = 300 * MB;

const CAD_KEYS = new Set(["cad_drawings"]);
const OTHER_KEYS = new Set([
  "renders_3d",
  "electrical_layout",
  "structural_calculations",
]);

function limitFor(field: FormField) {
  if (CAD_KEYS.has(field.key) || /cad/i.test(field.key) || /cad/i.test(field.label)) return CAD_MAX;
  if (OTHER_KEYS.has(field.key)) return OTHER_MAX;
  return PDF_MAX;
}

function cleanDescription(field: FormField, maxBytes: number) {
  const raw = (field.description || "").replace(/\s*\(Max File Support\s*\d+\s*MB\)\s*/gi, " ").trim();
  if (OTHER_KEYS.has(field.key) || CAD_KEYS.has(field.key)) {
    return raw && !/^add one or more files$/i.test(raw) ? raw : "Add one or more files";
  }
  if (!raw) return field.type === "image" ? "Image" : "PDF or image";
  return raw;
}

async function main() {
  const summary = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    if (!form?.versions[0]) throw new Error("Mandatory design documents form was not found.");
    const schema = formSchemaDefinition.parse(form.versions[0].schema);

    const updated: { key: string; maxMb: number }[] = [];
    for (const field of schema.fields) {
      if (!["file", "files", "image", "reupload"].includes(field.type)) continue;
      const maxSizeBytes = limitFor(field);
      const accept =
        CAD_KEYS.has(field.key)
          ? Array.from(new Set([...(field.file?.accept ?? []), ".pdf", ".dwg", ".dxf"]))
          : field.file?.accept;
      field.file = {
        ...(field.file ?? {}),
        ...(accept ? { accept } : {}),
        maxSizeBytes,
      };
      field.description = cleanDescription(field, maxSizeBytes);
      updated.push({ key: field.key, maxMb: Math.round(maxSizeBytes / MB) });
    }

    const parsed = formSchemaDefinition.parse(schema);
    const checksum = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
    await tx.formVersion.update({
      where: { id: form.versions[0].id },
      data: { schema: parsed as object, checksum },
    });
    await tx.formTemplate.update({
      where: { id: form.id },
      data: { draftSchema: parsed as object },
    });

    return {
      formId: form.id,
      versionId: form.versions[0].id,
      updated,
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
