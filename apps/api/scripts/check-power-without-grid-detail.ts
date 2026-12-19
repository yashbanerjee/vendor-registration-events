/**
 * Detail check: power files vs grid for vendors missing grid.
 *   npx tsx --env-file=.env scripts/check-power-without-grid-detail.ts
 */
import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const EMAILS = [
  "masood.tp@flashd-sa.com",
  "paulo@habiarabia.com",
  "adel@thejubileeco.com",
  "maria@mirajmedia.com",
  "msufiyan@spiro.com",
  "suhail@saudistand.com",
];

async function main() {
  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const vendors = await tx.vendor.findMany({
      where: { email: { in: EMAILS }, archivedAt: null },
      select: {
        companyName: true,
        email: true,
        stands: { select: { standNumber: true, sponsorCompanyName: true } },
        pdfReturns: {
          select: {
            filename: true,
            storageKey: true,
            status: true,
            form: { select: { name: true } },
            files: { select: { filename: true, name: true } },
          },
        },
      },
    });
    return vendors;
  });
  console.log(JSON.stringify(out, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
