import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
const link = await prisma.registrationLink.findFirst({
  where: { active: true },
  orderBy: { createdAt: "desc" },
  select: { token: true },
});
await prisma.$disconnect();
if (!link) {
  console.log(JSON.stringify({ link: false }));
  process.exit(1);
}

async function preview(origin) {
  const res = await fetch(`${origin}/api/v1/auth/register/preview`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-requested-with": "vendor-portal" },
    body: JSON.stringify({ token: link.token }),
  });
  const json = await res.json().catch(() => null);
  const options = json?.data?.standOptions ?? [];
  return {
    origin,
    status: res.status,
    count: options.length,
    has: options.includes("H5-S09"),
    around: options.slice(Math.max(0, options.indexOf("H5-S09") - 1), options.indexOf("H5-S09") + 2),
  };
}

const local = await preview("http://localhost:3001");
let production = null;
try {
  production = await preview("https://iktva.raa-controldeck.com");
} catch (error) {
  production = { error: error instanceof Error ? error.message : "failed" };
}
console.log(JSON.stringify({ local, production, token: link.token }, null, 2));
