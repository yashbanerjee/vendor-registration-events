import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const org = await prisma.organization.findFirst({ select: { id: true, name: true, settings: true } });
  const form = await prisma.formTemplate.findFirst({
    where: { archivedAt: null, name: { contains: "Mandatory", mode: "insensitive" } },
    include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
  });
  if (!form?.versions[0]) throw new Error("form missing");
  const schema = formSchemaDefinition.parse(form.versions[0].schema);
  const files = schema.fields
    .filter((field) => ["file", "files", "reupload", "image"].includes(field.type))
    .map((field) => ({
      key: field.key,
      type: field.type,
      label: field.label,
      accept: field.file?.accept ?? null,
      maxSizeBytes: field.file?.maxSizeBytes ?? null,
      description: field.description ?? null,
    }));
  console.log(JSON.stringify({
    org: { id: org?.id, name: org?.name, maxUploadMb: (org?.settings as { maxUploadMb?: number } | null)?.maxUploadMb },
    files,
  }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
