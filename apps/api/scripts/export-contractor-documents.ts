/**
 * Excel of every active contractor stand.
 *
 *   npx tsx --env-file=.env scripts/export-contractor-documents.ts
 */
import os from "node:os";
import path from "node:path";
import { writeFile } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";
import { buildContractorDocumentsReport } from "../src/platform/contractor-documents-report";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

async function main() {
  const report = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const org = await tx.organization.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true } });
      if (!org) throw new Error("Organization not found.");
      return buildContractorDocumentsReport(tx, org.id);
    },
    { timeout: 120_000 },
  );
  const outPath = path.join(os.homedir(), "Downloads", report.filename);
  await writeFile(outPath, report.buffer);
  console.log(JSON.stringify({ ok: true, path: outPath, contractors: report.contractors, counts: report.counts }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
