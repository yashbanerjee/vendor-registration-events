import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
const rows = await prisma.formAssignment.groupBy({
  by: ["formVersionId"],
  _count: { _all: true },
});
const versions = await prisma.formVersion.findMany({
  where: { id: { in: rows.map((row) => row.formVersionId) } },
  select: { id: true, versionNumber: true, template: { select: { name: true } } },
});
const byId = new Map(versions.map((version) => [version.id, version]));
console.log(JSON.stringify(rows.map((row) => ({
  version: byId.get(row.formVersionId)?.versionNumber,
  form: byId.get(row.formVersionId)?.template.name,
  assignments: row._count._all,
})), null, 2));
await prisma.$disconnect();
