import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

function codes(value: string) {
  return [...value].map((ch) => `${ch}:${ch.charCodeAt(0)}`).join(" ");
}

async function main() {
  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const vendors = await tx.vendor.findMany({
      where: {
        OR: [
          { email: { contains: "paulo", mode: "insensitive" } },
          { email: { contains: "habi", mode: "insensitive" } },
          { companyName: { contains: "HABI", mode: "insensitive" } },
        ],
      },
      select: {
        id: true,
        companyName: true,
        contactName: true,
        email: true,
        additionalEmails: true,
        archivedAt: true,
        status: true,
        users: { select: { id: true, email: true, status: true } },
      },
    });
    return vendors.map((vendor) => ({
      ...vendor,
      emailCodes: codes(vendor.email),
      userEmails: vendor.users.map((user) => ({ ...user, codes: codes(user.email) })),
    }));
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
