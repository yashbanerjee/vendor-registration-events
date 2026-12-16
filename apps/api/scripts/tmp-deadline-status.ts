import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const byStatus = await prisma.formAssignment.groupBy({ by: ["status"], _count: true });
  const overdueOpen = await prisma.formAssignment.count({
    where: {
      deadline: { lt: new Date() },
      status: { in: ["INVITED", "IN_PROGRESS", "CORRECTION_REQUESTED"] },
      vendor: { hidden: false, archivedAt: null },
    },
  });
  const expired = await prisma.formAssignment.count({ where: { status: "EXPIRED" } });
  console.log(JSON.stringify({ byStatus, overdueOpen, expired }, null, 2));
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
