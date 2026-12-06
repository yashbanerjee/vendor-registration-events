import { PrismaClient } from "@prisma/client";
import nodemailer from "nodemailer";
import { senderIdentity, transactionalHeaders } from "../src/jobs/mail-route";
import { smtpTransportOptions } from "../src/jobs/smtp-options";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

// The Railway TCP proxy can take 20+ seconds to accept a connection from some networks.
const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const to = process.argv[2] || "saadbhati1002@gmail.com";

/**
 * Sends a test email using the SMTP details saved in the database (Admin > Settings).
 * Refuses to run if the database has no saved SMTP host, so env defaults are never used by mistake.
 */
async function main() {
  const org = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    return tx.organization.findFirst({ select: { id: true, name: true, settings: true }, orderBy: { createdAt: "asc" } });
  });
  if (!org) throw new Error("No organization found.");
  const stored = parseStored(org.settings);
  if (!stored.smtpHost) throw new Error("The database has no saved SMTP host. Save SMTP details in Admin > Settings first.");
  if (!stored.smtpUser || !stored.smtpPasswordEnc) throw new Error("The database has no saved SMTP username/password.");
  const mail = effectiveSettings(stored);
  const identity = senderIdentity({ fromName: mail.emailFromName, fromAddress: mail.emailFromAddress, smtpUser: mail.smtpUser });
  const options = smtpTransportOptions({
    host: mail.smtpHost,
    port: mail.smtpPort,
    secure: mail.smtpSecure,
    user: mail.smtpUser,
    password: mail.smtpPassword,
    name: identity.domain,
  });
  console.log(JSON.stringify({
    source: "database",
    org: org.name,
    savedHost: stored.smtpHost,
    savedPort: stored.smtpPort ?? null,
    host: options.host,
    port: options.port,
    secure: options.secure,
    requireTLS: options.requireTLS,
    tlsMin: options.tls?.minVersion ?? null,
    user: mail.smtpUser,
    passwordSaved: true,
    from: identity.from,
    to,
  }, null, 2));

  const transport = nodemailer.createTransport(options);
  await transport.verify();
  console.log("SMTP login OK");
  const info = await transport.sendMail({
    from: identity.from,
    replyTo: identity.replyTo,
    envelope: { from: identity.envelopeFrom, to },
    messageId: identity.messageId,
    to,
    subject: "iktva 2027 SMTP test",
    text: "This is a test email from the iktva 2027 vendor portal. It was sent with the SMTP details saved in the database.",
    headers: transactionalHeaders(),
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
