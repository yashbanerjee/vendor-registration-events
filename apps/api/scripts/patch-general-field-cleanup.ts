import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";
const pdfAccept = [".pdf"];
const REMOVE_KEYS = new Set(["letter_of_undertaking", "contractor_details_checklist"]);

async function main() {
  const summary = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    if (!form?.versions[0]) throw new Error("Mandatory design documents form was not found.");

    const schema = formSchemaDefinition.parse(form.versions[0].schema);
    const removed = schema.fields.filter((field) => REMOVE_KEYS.has(field.key)).map((field) => field.key);
    schema.fields = schema.fields.filter((field) => !REMOVE_KEYS.has(field.key));

    for (const field of schema.fields) {
      if (field.key !== "insurance") continue;
      field.type = "file";
      field.label = "Insurance";
      field.required = true;
      field.description = undefined;
      field.template = undefined;
      field.file = { accept: pdfAccept, maxSizeBytes: 500_000_000 };
    }

    const next = formSchemaDefinition.parse(schema);
    await tx.formVersion.update({
      where: { id: form.versions[0].id },
      data: { schema: next as object },
    });
    await tx.formTemplate.update({
      where: { id: form.id },
      data: { draftSchema: next as object },
    });

    const insurance = next.fields.find((field) => field.key === "insurance");
    return {
      formId: form.id,
      versionId: form.versions[0].id,
      removed,
      stillPresent: next.fields.filter((field) => REMOVE_KEYS.has(field.key)).map((field) => field.key),
      insurance: insurance
        ? {
            type: insurance.type,
            label: insurance.label,
            required: insurance.required,
            hasTemplate: Boolean(insurance.template?.assetId),
          }
        : null,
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
