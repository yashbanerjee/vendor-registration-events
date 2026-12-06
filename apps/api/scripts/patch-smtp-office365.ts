import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

/** Office 365: smtp.office365.com, port 587, STARTTLS (secure=false). Username/password stay as saved in the admin panel. */
async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const orgs = await prisma.organization.findMany({ select: { id: true, name: true, settings: true } });
  const report: unknown[] = [];

  for (const org of orgs) {
    const settings = (org.settings && typeof org.settings === "object" && !Array.isArray(org.settings)
      ? { ...(org.settings as Record<string, unknown>) }
      : {}) as Record<string, unknown>;
    const before = {
      smtpHost: settings.smtpHost ?? null,
      smtpPort: settings.smtpPort ?? null,
      smtpSecure: settings.smtpSecure ?? null,
    };
    settings.smtpHost = "smtp.office365.com";
    settings.smtpPort = 587;
    settings.smtpSecure = false;
    await prisma.organization.update({ where: { id: org.id }, data: { settings: settings as object } });
    report.push({
      org: org.name,
      before,
      after: { smtpHost: settings.smtpHost, smtpPort: settings.smtpPort, smtpSecure: settings.smtpSecure },
      smtpUserSaved: Boolean(settings.smtpUser),
      smtpPasswordSaved: Boolean(settings.smtpPasswordEnc),
    });
  }

  console.log(JSON.stringify(report, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
