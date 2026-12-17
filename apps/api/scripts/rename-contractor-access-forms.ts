/**
 * Rename Contractor Access Form fields to Form 1 (PDF) and Form 2 (Excel).
 *
 *   npx tsx --env-file=.env scripts/rename-contractor-access-forms.ts
 */
import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const FORM_NAME = "Mandatory design documents";

async function main() {
  const summary = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const form = await tx.formTemplate.findFirst({
        where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
        include: { versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 1 } },
      });
      if (!form?.versions[0]) throw new Error(`${FORM_NAME} was not found.`);

      const schema = formSchemaDefinition.parse(form.versions[0].schema);
      const pdf = schema.fields.find((field) => field.key === "contractor_access_form");
      const excel = schema.fields.find((field) => field.key === "contractor_access_form_excel");
      if (!pdf) throw new Error("Contractor Access Form (PDF) field was not found.");
      if (!excel) throw new Error("Contractor Access Form (Excel) field was not found.");

      pdf.label = "Contractor Access Form 1";
      pdf.description = "Download the PDF template, complete it, then upload your filled PDF.";
      excel.label = "Contractor Access Form 2";
      excel.description = "Download the Excel template, complete it, then upload your filled copy (.xlsx).";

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
        form: form.name,
        fields: [pdf, excel].map((field) => ({
          key: field.key,
          label: field.label,
          required: field.required,
          template: field.template?.filename ?? null,
        })),
      };
    },
    { timeout: 60_000 },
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
