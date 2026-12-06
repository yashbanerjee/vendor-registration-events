import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();

/** Lists sections and fields (with template filenames) of the Mandatory design documents form. */
async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const form = await prisma.formTemplate.findFirst({
    where: { archivedAt: null, name: { equals: "Mandatory design documents", mode: "insensitive" } },
    include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
  });
  if (!form?.versions[0]) throw new Error("Form not found.");
  const schema = formSchemaDefinition.parse(form.versions[0].schema);
  const sections = [...schema.sections].sort((a, b) => a.order - b.order);
  console.log(JSON.stringify(sections.map((section) => ({
    section: section.title,
    fields: schema.fields
      .filter((field) => field.sectionId === section.id && (field.type === "reupload" || field.template || /form|risk|method/i.test(field.label)))
      .sort((a, b) => a.order - b.order)
      .map((field) => ({ key: field.key, label: field.label, type: field.type, required: field.required, template: field.template?.filename ?? null })),
  })).filter((item) => item.fields.length), null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
