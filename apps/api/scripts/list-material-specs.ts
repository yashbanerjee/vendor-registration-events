import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const rows = await prisma.materialSpecification.findMany({
    where: { filename: { not: "" }, storageKey: { not: "" } },
    include: {
      vendor: {
        select: {
          companyName: true,
          contactName: true,
          email: true,
          standNumber: true,
          sponsorCompanyName: true,
          stands: { orderBy: { sortOrder: "asc" }, select: { standNumber: true, sponsorCompanyName: true } },
        },
      },
    },
    orderBy: [{ submittedAt: "desc" }, { uploadedAt: "desc" }],
  });
  const mapped = rows.map((row) => ({
    id: row.id,
    status: row.status,
    filename: row.filename,
    uploadedAt: row.uploadedAt,
    submittedAt: row.submittedAt,
    contractorName: row.vendor.contactName,
    email: row.vendor.email,
    companyName: row.vendor.companyName,
    sponsorName:
      row.vendor.stands.map((s) => s.sponsorCompanyName).filter(Boolean).join("; ") ||
      row.vendor.sponsorCompanyName ||
      "",
    standNumber:
      row.vendor.stands.map((s) => s.standNumber).filter(Boolean).join(", ") || row.vendor.standNumber || "",
  }));
  writeFileSync(
    "storage/power-order-exports/material-specs.json",
    JSON.stringify({ count: mapped.length, rows: mapped }, null, 2),
  );
  console.log(
    JSON.stringify(
      {
        count: mapped.length,
        submitted: mapped.filter((r) => r.submittedAt).length,
        awaiting: mapped.filter((r) => !r.submittedAt).length,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
