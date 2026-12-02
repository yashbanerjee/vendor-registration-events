import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";
const SECTION_DESCRIPTION = "Select quantities for the power points you need. No prices are shown in this section.";
const QTY_OPTIONS = Array.from({ length: 10 }, (_, index) => {
  const value = String(index + 1);
  return { value, label: value };
});

async function main() {
  const summary = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    if (!form?.versions[0]) throw new Error("Mandatory design documents form was not found.");
    const schema = formSchemaDefinition.parse(form.versions[0].schema);

    const section = schema.sections.find((item) => /electric(al)? power order/i.test(item.title));
    if (section) section.description = SECTION_DESCRIPTION;

    let qtyFields = 0;
    for (const field of schema.fields) {
      if (!field.key.startsWith("power_qty_")) continue;
      field.type = "select";
      field.placeholder = "Select qty";
      field.options = QTY_OPTIONS;
      field.validation = { min: 1, max: 10 };
      field.description = undefined;
      qtyFields += 1;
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
      sectionDescription: section?.description ?? null,
      qtyFields,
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
