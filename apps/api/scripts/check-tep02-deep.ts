/**
 * Deep search for TE-P02 history / neighbors.
 *   npx tsx --env-file=.env scripts/check-tep02-deep.ts
 */
import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

async function main() {
  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const audits = await tx.$queryRawUnsafe<
      Array<{ action: string; resource_type: string; created_at: Date; prev: string; neu: string }>
    >(`
      SELECT action, resource_type, created_at,
        left(coalesce(previous_value::text,''), 500) as prev,
        left(coalesce(new_value::text,''), 500) as neu
      FROM audit_logs
      WHERE previous_value::text ILIKE '%TE-P02%' OR new_value::text ILIKE '%TE-P02%'
         OR previous_value::text ILIKE '%TE P02%' OR new_value::text ILIKE '%TE P02%'
         OR previous_value::text ILIKE '%TEP02%' OR new_value::text ILIKE '%TEP02%'
      ORDER BY created_at DESC
      LIMIT 50`);

    const neighbors = await tx.vendorStand.findMany({
      where: {
        OR: [
          { standNumber: { contains: "TE-P01", mode: "insensitive" } },
          { standNumber: { contains: "TE-P03", mode: "insensitive" } },
          { standNumber: { contains: "TE P01", mode: "insensitive" } },
          { standNumber: { contains: "TE P03", mode: "insensitive" } },
          { standNumber: { contains: "TE-P05", mode: "insensitive" } },
          { standNumber: { contains: "TE P05", mode: "insensitive" } },
        ],
      },
      select: {
        standNumber: true,
        sponsorCompanyName: true,
        vendor: {
          select: {
            id: true,
            companyName: true,
            contactName: true,
            email: true,
            archivedAt: true,
            status: true,
            standNumber: true,
            stands: { select: { standNumber: true, sponsorCompanyName: true }, orderBy: { sortOrder: "asc" } },
          },
        },
      },
    });

    const allTeP = await tx.vendorStand.findMany({
      where: {
        OR: [
          { standNumber: { startsWith: "TE-P", mode: "insensitive" } },
          { standNumber: { startsWith: "TE P", mode: "insensitive" } },
        ],
      },
      select: {
        standNumber: true,
        sponsorCompanyName: true,
        vendor: {
          select: {
            companyName: true,
            contactName: true,
            email: true,
            archivedAt: true,
            status: true,
            hidden: true,
          },
        },
      },
      orderBy: { standNumber: "asc" },
    });

    const files = await tx.$queryRawUnsafe<Array<{ filename: string; name: string }>>(`
      SELECT filename, name FROM exhibition_form_files
      WHERE filename ILIKE '%TE-P02%' OR filename ILIKE '%TEP02%' OR name ILIKE '%TE-P02%'
      LIMIT 20`);

    const tables = await tx.$queryRawUnsafe<Array<{ table_name: string }>>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public'
        AND (table_name ILIKE '%revision%' OR table_name ILIKE '%submission%' OR table_name ILIKE '%answer%')
      ORDER BY 1`);

    return { audits, neighbors, allTeP, files, tables };
  });

  let revisionHits: unknown[] = [];
  const tables = out.tables.map((t) => t.table_name);
  const revTable = tables.find((n) => n.includes("revision"));
  if (revTable) {
    revisionHits = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const cols = await tx.$queryRawUnsafe<Array<{ column_name: string }>>(
        `SELECT column_name FROM information_schema.columns WHERE table_name = $1`,
        revTable,
      );
      const colNames = cols.map((c) => c.column_name);
      const dataCol = colNames.find((c) => ["data", "answers", "payload"].includes(c));
      if (!dataCol) return [{ revTable, colNames }];
      return tx.$queryRawUnsafe(
        `SELECT left(${dataCol}::text, 400) as snippet FROM "${revTable}"
         WHERE ${dataCol}::text ILIKE '%TE-P02%' OR ${dataCol}::text ILIKE '%TE P02%'
         LIMIT 20`,
      );
    });
  }

  console.log(JSON.stringify({ ...out, revisionHits }, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
