import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";

const REMOVE_KEYS = new Set([
  "cleaning_order_form",
  "catering_order_form",
  "av_order_form",
  "furniture_order_form",
]);

async function main() {
  const summary = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    if (!form?.versions[0]) throw new Error("Mandatory design documents form was not found.");
    const schema = formSchemaDefinition.parse(form.versions[0].schema);

    const before = schema.fields.length;
    schema.fields = schema.fields.filter((field) => !REMOVE_KEYS.has(field.key));
    const removed = before - schema.fields.length;

    const cad = schema.fields.find((field) => field.key === "cad_drawings");
    if (cad) {
      cad.type = "files";
      cad.label = "Technical Drawings in CAD & pdf";
      cad.description = "Add one or more files";
      cad.file = {
        ...(cad.file ?? {}),
        accept: [".pdf", ".dwg", ".dxf"],
        maxSizeBytes: cad.file?.maxSizeBytes ?? 300_000_000,
        maxFiles: cad.file?.maxFiles ?? 20,
      };
    }

    // Re-index remaining fields within each section.
    for (const section of schema.sections) {
      schema.fields
        .filter((field) => field.sectionId === section.id)
        .sort((left, right) => left.order - right.order || left.key.localeCompare(right.key))
        .forEach((field, index) => {
          field.order = index + 1;
        });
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
      removed,
      removedKeys: [...REMOVE_KEYS],
      cadType: cad?.type ?? null,
      cadAccept: cad?.file?.accept ?? null,
      remainingOrderKeys: schema.fields
        .filter((field) => /order|additional/i.test(schema.sections.find((section) => section.id === field.sectionId)?.title ?? ""))
        .map((field) => field.key),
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
