import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";

/** Order, key and label of the contractor details at the top of the CONTRACTOR UNDERTAKING section. */
const layout: { key: string; label: string; order: number }[] = [
  { key: "client_name", label: "Client (Contractor) Name", order: 1 },
  { key: "mobile", label: "Contractor Mobile Number", order: 2 },
  { key: "email", label: "Contractor Email Address", order: 3 },
  { key: "stand_number", label: "Stand Number", order: 4 },
  { key: "sponsor_exhibitor_company_name", label: "Sponsor / Exhibitor Company Name", order: 5 },
];

async function main() {
  const summary = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    if (!form?.versions[0]) throw new Error("Form not found");
    const schema = formSchemaDefinition.parse(form.versions[0].schema);
    const section = schema.sections.find((item) => /undertaking|declaration/i.test(item.title));
    if (!section) throw new Error("CONTRACTOR UNDERTAKING section missing");

    let sponsor = schema.fields.find((field) => field.key === "sponsor_exhibitor_company_name");
    if (!sponsor) {
      sponsor = {
        id: randomUUID(),
        key: "sponsor_exhibitor_company_name",
        type: "text",
        label: "Sponsor / Exhibitor Company Name",
        required: true,
        placeholder: "Enter sponsor / exhibitor company name",
        sectionId: section.id,
        order: 5,
        conditional: null,
      } as (typeof schema.fields)[number];
      schema.fields.push(sponsor);
    }
    for (const item of layout) {
      const field = schema.fields.find((candidate) => candidate.key === item.key && candidate.sectionId === section.id);
      if (!field) throw new Error(`Field ${item.key} was not found in the undertaking section.`);
      field.label = item.label;
      field.order = item.order;
      field.required = true;
    }

    const parsed = formSchemaDefinition.parse(schema);
    const checksum = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
    await tx.formVersion.update({ where: { id: form.versions[0].id }, data: { schema: parsed as object, checksum } });
    await tx.formTemplate.update({ where: { id: form.id }, data: { draftSchema: parsed as object } });
    return parsed.fields
      .filter((field) => field.sectionId === section.id)
      .sort((a, b) => a.order - b.order)
      .map((field) => `${field.order}. ${field.label}${field.required ? " *" : ""} (${field.type})`);
  }, { timeout: 60_000 });
  console.log(JSON.stringify(summary, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
