/**
 * Add mandatory fields to Mandatory design documents:
 *  1. National Address (text)
 *  2. VAT Certificate (PDF upload)
 *
 * Placed directly after Sponsor / Exhibitor Company Name.
 *
 *   npx tsx --env-file=.env scripts/patch-national-address-vat.ts
 */
import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition, type FormField } from "@vmp/shared";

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
      const undertaking =
        schema.sections.find((item) => /undertaking|declaration/i.test(item.title)) ||
        schema.sections.find((item) => /compliance|documents/i.test(item.title)) ||
        schema.sections.sort((a, b) => a.order - b.order)[0];
      if (!undertaking) throw new Error("No suitable form section was found.");

      const ensureField = (input: {
        key: string;
        type: FormField["type"];
        label: string;
        description?: string;
        placeholder?: string;
        file?: FormField["file"];
      }) => {
        let field = schema.fields.find((candidate) => candidate.key === input.key);
        if (!field) {
          field = {
            id: randomUUID(),
            key: input.key,
            type: input.type,
            label: input.label,
            description: input.description,
            required: true,
            placeholder: input.placeholder,
            sectionId: undertaking.id,
            order: 0,
            conditional: null,
            ...(input.file ? { file: input.file } : {}),
          };
          schema.fields.push(field);
          return { key: input.key, action: "added" as const };
        }
        field.label = input.label;
        field.type = input.type;
        field.required = true;
        field.sectionId = undertaking.id;
        if (input.description) field.description = input.description;
        if (input.placeholder) field.placeholder = input.placeholder;
        if (input.file) field.file = input.file;
        return { key: input.key, action: "updated" as const };
      };

      const national = ensureField({
        key: "national_address",
        type: "text",
        label: "National Address",
        placeholder: "Enter national address",
      });
      const vat = ensureField({
        key: "vat_certificate",
        type: "file",
        label: "VAT Certificate",
        description: "Upload the VAT certificate as a PDF.",
        file: { accept: PDF_ACCEPT, maxSizeBytes: PDF_MAX, maxFiles: 1 },
      });

      // Stable order: keep existing relative order, but pin the two new fields
      // immediately after Sponsor / Exhibitor Company Name.
      const sectionFields = schema.fields
        .filter((field) => field.sectionId === undertaking.id)
        .sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
      const withoutNew = sectionFields.filter(
        (field) => field.key !== "national_address" && field.key !== "vat_certificate",
      );
      const sponsorIndex = withoutNew.findIndex((field) => field.key === "sponsor_exhibitor_company_name");
      const insertAt = sponsorIndex >= 0 ? sponsorIndex + 1 : Math.min(5, withoutNew.length);
      const nationalField = schema.fields.find((field) => field.key === "national_address")!;
      const vatField = schema.fields.find((field) => field.key === "vat_certificate")!;
      const ordered = [
        ...withoutNew.slice(0, insertAt),
        nationalField,
        vatField,
        ...withoutNew.slice(insertAt),
      ];
      ordered.forEach((field, index) => {
        field.order = index + 1;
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

      return {
        form: form.name,
        versionId: form.versions[0].id,
        versionNumber: form.versions[0].versionNumber,
        section: undertaking.title,
        changes: [
          { ...national, order: nationalField.order },
          { ...vat, order: vatField.order },
        ],
        sectionFields: parsed.fields
          .filter((field) => field.sectionId === undertaking.id)
          .sort((a, b) => a.order - b.order)
          .map((field) => `${field.order}. ${field.label}${field.required ? " *" : ""} (${field.type}/${field.key})`),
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
