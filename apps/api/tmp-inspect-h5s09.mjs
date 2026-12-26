import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

function standsOf(schema) {
  const parsed = formSchemaDefinition.safeParse(schema);
  if (!parsed.success) return null;
  const field = parsed.data.fields.find((item) => item.key === "stand_number");
  if (!field) return { hasField: false, type: null, count: 0, has: false, nearby: [] };
  const options = (field.options ?? []).map((option) => option.value);
  return {
    hasField: true,
    type: field.type,
    count: options.length,
    has: options.includes("H5-S09"),
    nearby: options.filter((value) => /^H5-S0/i.test(value)),
  };
}

await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

const templates = await prisma.formTemplate.findMany({
  where: { archivedAt: null },
  select: {
    id: true,
    name: true,
    draftSchema: true,
    versions: {
      orderBy: { versionNumber: "desc" },
      select: { id: true, versionNumber: true, publishedAt: true, schema: true },
    },
  },
});

const forms = templates.map((template) => ({
  name: template.name,
  draft: standsOf(template.draftSchema),
  versions: template.versions.map((version) => ({
    versionNumber: version.versionNumber,
    published: Boolean(version.publishedAt),
    ...standsOf(version.schema),
  })),
}));

const links = await prisma.registrationLink.findMany({
  where: { active: true },
  select: {
    id: true,
    formVersion: { select: { versionNumber: true, schema: true, template: { select: { name: true } } } },
  },
  take: 20,
});

const taken = await prisma.vendorStand.findMany({
  where: { standNumber: { equals: "H5-S09", mode: "insensitive" } },
  select: { standNumber: true, vendor: { select: { companyName: true, archivedAt: true } } },
});

console.log(JSON.stringify({
  forms,
  links: links.map((link) => ({
    form: link.formVersion.template.name,
    versionNumber: link.formVersion.versionNumber,
    ...standsOf(link.formVersion.schema),
  })),
  taken,
}, null, 2));

await prisma.$disconnect();
