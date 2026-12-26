import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

const templates = await prisma.formTemplate.findMany({
  select: {
    name: true,
    archivedAt: true,
    draftSchema: true,
    versions: { orderBy: { versionNumber: "desc" }, select: { versionNumber: true, publishedAt: true, schema: true } },
  },
});

function standInfo(schema) {
  const parsed = formSchemaDefinition.safeParse(schema);
  if (!parsed.success) return { parsed: false };
  const field = parsed.data.fields.find((item) => item.key === "stand_number" || /stand/i.test(item.label || ""));
  if (!field) return { parsed: true, standField: false };
  const options = (field.options ?? []).map((option) => option.value);
  return { parsed: true, key: field.key, type: field.type, count: options.length, has: options.includes("H5-S09") };
}

console.log(JSON.stringify(templates.map((template) => ({
  name: template.name,
  archived: Boolean(template.archivedAt),
  draft: standInfo(template.draftSchema),
  versions: template.versions.map((version) => ({ version: version.versionNumber, published: Boolean(version.publishedAt), ...standInfo(version.schema) })),
})), null, 2));
await prisma.$disconnect();
