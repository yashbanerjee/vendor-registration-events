import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: "Mandatory design documents", mode: "insensitive" } },
      include: {
        versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 1 },
        assets: { select: { id: true, filename: true, mimeType: true, createdAt: true }, orderBy: { createdAt: "desc" } },
      },
    });
    if (!form?.versions[0]) throw new Error("Form not found");
    const schema = formSchemaDefinition.parse(form.versions[0].schema);
    const fields = schema.fields
      .filter((field) => /access|contractor_access|vehicle/i.test(`${field.key} ${field.label}`))
      .sort((a, b) => a.order - b.order)
      .map((field) => ({
        key: field.key,
        label: field.label,
        required: field.required,
        type: field.type,
        order: field.order,
        sectionId: field.sectionId,
        template: field.template,
        accept: field.file?.accept,
      }));
    return {
      assets: form.assets.filter((asset) => /access|contractor/i.test(asset.filename)),
      fields,
    };
  });
  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
