import { PrismaClient } from "@prisma/client";
import nodemailer from "nodemailer";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const prisma = new PrismaClient();
const to = process.argv[2] || "saadbhati1002@gmail.com";

/** Sends a test email with the saved org SMTP settings and prints the full SMTP response or error. */
async function main() {
  const org = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    return tx.organization.findFirst({ select: { id: true, name: true, settings: true }, orderBy: { createdAt: "asc" } });
  });
  if (!org) throw new Error("No organization found.");
  const mail = effectiveSettings(parseStored(org.settings));
  console.log(JSON.stringify({
    org: org.name,
    host: mail.smtpHost,
    port: mail.smtpPort,
    secure: mail.smtpSecure,
    user: mail.smtpUser,
    passwordLength: mail.smtpPassword?.length ?? 0,
    from: mail.emailFrom,
  }, null, 2));

  const transport = nodemailer.createTransport({
    host: mail.smtpHost,
    port: mail.smtpPort,
    secure: mail.smtpSecure,
    requireTLS: !mail.smtpSecure && mail.smtpPort === 587,
    auth: mail.smtpUser ? { user: mail.smtpUser, pass: mail.smtpPassword } : undefined,
    logger: false,
  });
  await transport.verify();
  console.log("SMTP login OK");
  const info = await transport.sendMail({
    from: mail.emailFrom,
    to,
    subject: "iktva 2027 SMTP test",
    text: "This is a test email from the iktva 2027 vendor portal.",
  });
  console.log(JSON.stringify({ accepted: info.accepted, rejected: info.rejected, response: info.response }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    const e = error as { message?: string; code?: string; response?: string; responseCode?: number; command?: string };
    console.error(JSON.stringify({ message: e.message, code: e.code, responseCode: e.responseCode, command: e.command, response: e.response }, null, 2));
    await prisma.$disconnect();
    process.exit(1);
  });
