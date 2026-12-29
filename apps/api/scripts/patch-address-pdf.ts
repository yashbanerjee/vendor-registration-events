/**
 * Add an optional Address PDF upload to Mandatory design documents.
 * The field stays optional in the published schema. Listed stands are required in the app.
 *
 *   npx tsx --env-file=.env scripts/patch-address-pdf.ts
 */
import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { ADDRESS_PDF_KEY, formSchemaDefinition, type FormField } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const FORM_NAME = "Mandatory design documents";
const PDF_ACCEPT = [".pdf"];
const PDF_MAX = 500_000_000;

async function main() {
  const summary = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const form = await tx.formTemplate.findFirst({
        where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
        include: { versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 1 } },
      });
      if (!form?.versions[0]) throw new Error(`${FORM_NAME} form was not found.`);

      const schema = formSchemaDefinition.parse(form.versions[0].schema);
      const section =
        schema.fields.find((field) => field.key === "vat_certificate")?.sectionId ||
        schema.sections.sort((a, b) => a.order - b.order)[0]?.id;
      if (!section) throw new Error("No suitable form section was found.");

      let field = schema.fields.find((candidate) => candidate.key === ADDRESS_PDF_KEY);
      const action = field ? "updated" : "added";
      if (!field) {
        field = {
          id: randomUUID(),
          key: ADDRESS_PDF_KEY,
          type: "file",
          label: "Address PDF",
          description: "Upload the address document as a PDF.",
          required: false,
          sectionId: section,
          order: 0,
          conditional: null,
          file: { accept: PDF_ACCEPT, maxSizeBytes: PDF_MAX, maxFiles: 1 },
        } satisfies FormField;
        schema.fields.push(field);
      } else {
        field.label = "Address PDF";
        field.type = "file";
        field.required = false;
        field.sectionId = section;
        field.description = "Upload the address document as a PDF.";
        field.file = { accept: PDF_ACCEPT, maxSizeBytes: PDF_MAX, maxFiles: 1 };
      }

      const sectionFields = schema.fields
        .filter((item) => item.sectionId === section)
        .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
      const withoutPdf = sectionFields.filter((item) => item.key !== ADDRESS_PDF_KEY);
      const vatIndex = withoutPdf.findIndex((item) => item.key === "vat_certificate");
      const addressIndex = withoutPdf.findIndex((item) => item.key === "national_address");
      const insertAt = vatIndex >= 0 ? vatIndex + 1 : addressIndex >= 0 ? addressIndex + 1 : withoutPdf.length;
      const pdfField = schema.fields.find((item) => item.key === ADDRESS_PDF_KEY)!;
      const ordered = [...withoutPdf.slice(0, insertAt), pdfField, ...withoutPdf.slice(insertAt)];
      ordered.forEach((item, index) => {
        item.order = index + 1;
      });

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

      const placed = parsed.fields.find((item) => item.key === ADDRESS_PDF_KEY)!;
      return {
        versionId: form.versions[0].id,
        versionNumber: form.versions[0].versionNumber,
        action,
        required: placed.required,
        order: placed.order,
        sectionId: placed.sectionId,
      };
    },
    { timeout: 60_000 },
  );
  console.log(JSON.stringify(summary));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
