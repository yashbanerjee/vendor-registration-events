import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

async function main() {
  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const paulo = await tx.vendor.findFirst({
      where: { email: "paulo@habiarabia.com", archivedAt: null },
      select: {
        id: true,
        organizationId: true,
        reference: true,
        companyName: true,
        contactName: true,
        email: true,
        phone: true,
        status: true,
        source: true,
        standNumber: true,
        sponsorCompanyName: true,
        stands: { orderBy: { sortOrder: "asc" } },
        users: { select: { id: true, email: true, name: true, status: true } },
        exhibitions: true,
        assignments: {
          select: {
            id: true,
            status: true,
            vendorStandId: true,
            exhibitionId: true,
            formVersionId: true,
            vendorStand: { select: { standNumber: true } },
          },
        },
        pdfReturns: {
          select: {
            id: true,
            filename: true,
            status: true,
            exhibitionFormId: true,
            files: { select: { id: true, filename: true, name: true } },
          },
        },
      },
    });

    const rheyUsers = await tx.user.findMany({
      where: { email: { contains: "rhey", mode: "insensitive" } },
      select: { id: true, email: true, vendorId: true, status: true },
    });
    const rheyVendors = await tx.vendor.findMany({
      where: {
        OR: [
          { email: { contains: "rhey", mode: "insensitive" } },
          { contactName: { contains: "Rhey", mode: "insensitive" } },
        ],
      },
      select: {
        id: true,
        email: true,
        contactName: true,
        companyName: true,
        archivedAt: true,
        status: true,
        stands: { select: { standNumber: true } },
      },
    });

    const tep04 = paulo?.stands.find((s) => s.standNumber.replace(/\s+/g, "").toUpperCase() === "TE-P04");
    const tep04Assignments = paulo?.assignments.filter((a) => a.vendorStandId === tep04?.id) ?? [];
    const docs = tep04Assignments.length
      ? await tx.document.findMany({
          where: { assignmentId: { in: tep04Assignments.map((a) => a.id) }, deletedAt: null },
          select: { id: true, status: true, fieldId: true, assignmentId: true },
        })
      : [];

    return { paulo, rheyUsers, rheyVendors, tep04, tep04Assignments, docsCount: docs.length };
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
