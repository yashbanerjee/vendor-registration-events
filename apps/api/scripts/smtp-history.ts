import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/** Prints recent email attempts and organization settings changes (secrets redacted). */
async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const emails = await tx.emailMessage.findMany({
      orderBy: { createdAt: "desc" },
      take: 25,
      select: { createdAt: true, toAddress: true, template: true, status: true, lastError: true, providerMessageId: true },
    });
    const audits = await tx.auditLog.findMany({
      where: { action: { contains: "organization" } },
      orderBy: { createdAt: "desc" },
      take: 15,
      select: { createdAt: true, action: true, previousValue: true, newValue: true },
    });
    return { emails, audits };
  });
  const redact = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(redact);
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => /smtp|email|mail|from/i.test(key))
        .map(([key, v]) => [key, /password|secret|enc/i.test(key) ? (v ? "[set]" : v) : v]),
    );
  };
  console.log(JSON.stringify({
    emails: result.emails.map((e) => ({ ...e, lastError: e.lastError.slice(0, 180) })),
    audits: result.audits.map((a) => ({ ...a, previousValue: redact(a.previousValue), newValue: redact(a.newValue) })),
  }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
