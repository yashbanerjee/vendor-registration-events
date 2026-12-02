import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();
/** Anything that is not already lowercase "iktva 2027". */
const pattern = /IKTVA\s*2027|IKTVA2027|Iktva Forum 2027|iktva Forum 2027|Iktva 2027/;

function scan(value: unknown, path: string, hits: string[]) {
  if (typeof value === "string") {
    if (pattern.test(value)) hits.push(`${path}: ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => scan(item, `${path}[${index}]`, hits));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      scan(item, `${path}.${key}`, hits);
    }
  }
}

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const hits: string[] = [];
  const orgs = await prisma.organization.findMany({ select: { id: true, name: true, settings: true } });
  const exhibitions = await prisma.exhibition.findMany({ select: { id: true, name: true } });
  for (const org of orgs) {
    if (pattern.test(org.name)) hits.push(`org:${org.id}.name: ${org.name}`);
    scan(org.settings, `org:${org.id}.settings`, hits);
  }
  for (const exhibition of exhibitions) {
    if (pattern.test(exhibition.name)) hits.push(`exhibition:${exhibition.id}.name: ${exhibition.name}`);
  }
  console.log(JSON.stringify({
    ok: hits.length === 0,
    hits,
    orgNames: orgs.map((item) => item.name),
    exhibitionNames: exhibitions.map((item) => item.name),
  }, null, 2));
  if (hits.length) process.exitCode = 1;
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
