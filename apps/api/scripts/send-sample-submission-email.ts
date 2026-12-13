import { PrismaClient } from "@prisma/client";
import nodemailer from "nodemailer";
import { composeEmailTemplate } from "../src/jobs/email-catalog";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { senderIdentity, transactionalHeaders } from "../src/jobs/mail-route";
import { smtpTransportOptions } from "../src/jobs/smtp-options";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const to = process.argv[2] || "saadbhati1002@gmail.com";
// Mail clients cannot load images from localhost, so the sample uses the public site.
const PUBLIC_ORIGIN = process.env.SAMPLE_MAIL_ORIGIN || "https://iktva.raa-controldeck.com";

/**
 * Sends a sample "submission received" contractor email (clearly marked as a sample).
 * Usage: npx tsx --env-file=.env scripts/send-sample-submission-email.ts [to]
 */
async function main() {
  const org = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    return tx.organization.findFirst({ select: { id: true, name: true, settings: true }, orderBy: { createdAt: "asc" } });
  });
  if (!org) throw new Error("No organization found.");
  const mail = effectiveSettings(parseStored(org.settings));

  const companyName = "Demo Contractor Co.";
  const formName = "Mandatory design documents";
  const exhibitionName = "iktva 2027";
  const vars = {
    companyName,
    formName,
    exhibitionName,
    subjectLine: `We received your submission – ${exhibitionName}`,
    bodyText: `Dear ${companyName},\n\nThank you. We received your submission for ${formName} (${exhibitionName}). It is now waiting for review.\n\nOur team will check your documents and contact you if anything needs to be corrected. You can follow the status at any time in your contractor portal.`,
  };
  const copy = composeEmailTemplate("submission-ack", vars, mail.emailTemplates);
  const subject = `[SAMPLE] ${copy.subject}`;
  const render = (fromAddress: string) => renderEmail({
    template: "submission-ack",
    audience: "vendor",
    organizationName: org.name,
    title: copy.title,
    body: copy.body,
    actionUrl: `${PUBLIC_ORIGIN}/vendor`,
    actionLabel: copy.actionLabel,
    fromAddress,
    logoUrl: publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH),
  });

  const graph = graphMailFromSettings(mail);
  if (mail.mailMethod === "microsoft_graph" && graph) {
    const rendered = render(graph.sender);
    const info = await sendGraphMail(graph, {
      to,
      subject,
      text: rendered.text,
      html: rendered.html,
      fromName: mail.emailFromName,
      replyTo: mail.emailFromAddress,
    });
    console.log(JSON.stringify({ route: "graph", to, subject, info }, null, 2));
    return;
  }

  const identity = senderIdentity({ fromName: mail.emailFromName, fromAddress: mail.emailFromAddress, smtpUser: mail.smtpUser });
  const transport = nodemailer.createTransport(
    smtpTransportOptions({ host: mail.smtpHost, port: mail.smtpPort, secure: mail.smtpSecure, user: mail.smtpUser, password: mail.smtpPassword, name: identity.domain }),
  );
  const rendered = render(identity.replyTo);
  const info = await transport.sendMail({
    from: identity.from,
    replyTo: identity.replyTo,
    envelope: { from: identity.envelopeFrom, to },
    messageId: identity.messageId,
    to,
    subject,
    text: rendered.text,
    html: rendered.html,
    headers: transactionalHeaders(),
  });
  console.log(JSON.stringify({ route: "smtp", to, subject, accepted: info.accepted, rejected: info.rejected }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
