import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const form = await prisma.exhibitionForm.findFirst({
    where: { name: { contains: "Power Supply", mode: "insensitive" } },
    select: { id: true, name: true },
  });
  if (!form) throw new Error("Power form not found");
  const returns = await prisma.exhibitionFormReturn.findMany({
    where: { exhibitionFormId: form.id, storageKey: { not: "" }, filename: { not: "" } },
    include: {
      vendor: {
        select: {
          id: true,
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
  const rows = returns.map((row) => ({
    returnId: row.id,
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
  writeFileSync("storage/power-order-exports/submissions.json", JSON.stringify({ form, count: rows.length, rows }, null, 2));
  console.log(JSON.stringify({ count: rows.length, submitted: rows.filter((r) => r.submittedAt).length, awaiting: rows.filter((r) => !r.submittedAt).length }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
