import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";
const pdfAccept = [".pdf"];

async function main() {
  const summary = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    if (!form?.versions[0]) throw new Error("Mandatory design documents form was not found.");

    const schema = formSchemaDefinition.parse(form.versions[0].schema);
    const beforeCount = schema.fields.length;

    // Electrical: remove additional requirements / remarks.
    schema.fields = schema.fields.filter((field) => field.key !== "power_additional_notes");

    // Trade license: direct upload only (no downloadable template).
    for (const field of schema.fields) {
      if (field.key !== "trade_license") continue;
      field.type = "file";
      field.label = "Trade License";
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

    const trade = next.fields.find((field) => field.key === "trade_license");
    return {
      formId: form.id,
      versionId: form.versions[0].id,
      removedPowerNotes: beforeCount !== next.fields.length,
      tradeLicense: trade
        ? { type: trade.type, label: trade.label, hasTemplate: Boolean(trade.template?.assetId) }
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
