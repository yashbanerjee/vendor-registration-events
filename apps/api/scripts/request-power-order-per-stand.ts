import { PrismaClient } from "@prisma/client";
import { composeEmailTemplate } from "../src/jobs/email-catalog";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const PUBLIC_ORIGIN = (process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(/\/$/, "");
const POWER_ORDER_NAME = /electric(al)?\s+power(\s+supply)?\s+order/i;

const TARGET_EMAILS = ["rhey@habiarabia.com", "masood.tp@flashd-sa.com"];

/**
 * Asks multi-stand contractors to re-upload Electrical Power Supply Order once per stand.
 * Usage: npx tsx --env-file=.env scripts/request-power-order-per-stand.ts
 */
async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const org = await tx.organization.findFirst({
      select: { id: true, name: true, settings: true },
      orderBy: { createdAt: "asc" },
    });
    if (!org) throw new Error("No organization found.");

    const vendors = await tx.vendor.findMany({
      where: {
        organizationId: org.id,
        email: { in: TARGET_EMAILS, mode: "insensitive" },
        archivedAt: null,
      },
      select: {
        id: true,
        email: true,
        companyName: true,
        contactName: true,
        stands: {
          orderBy: { sortOrder: "asc" },
          select: { standNumber: true, sponsorCompanyName: true },
        },
        pdfReturns: {
          where: { form: { name: { contains: "Power", mode: "insensitive" } } },
          select: {
            id: true,
            status: true,
            form: { select: { id: true, name: true, exhibition: { select: { name: true } } } },
          },
        },
      },
    });

    return { org, vendors };
  });

  const mail = effectiveSettings(parseStored(result.org.settings));
  const graph = graphMailFromSettings(mail);
  if (mail.mailMethod !== "microsoft_graph" || !graph) {
    throw new Error("Organization mail is not configured for Microsoft Graph.");
  }

  const sent: unknown[] = [];
  for (const vendor of result.vendors) {
    const powerReturn =
      vendor.pdfReturns.find((row) => POWER_ORDER_NAME.test(row.form.name)) || vendor.pdfReturns[0];
    if (!powerReturn) {
      sent.push({ email: vendor.email, skipped: "no power-order return" });
      continue;
    }

    const standLines =
      vendor.stands.length > 0
        ? vendor.stands
            .map(
              (stand, index) =>
                `${index + 1}. Stand ${stand.standNumber}${stand.sponsorCompanyName ? ` — ${stand.sponsorCompanyName}` : ""}`,
            )
            .join("\n")
        : "1. (Please complete one form for each of your registered stands.)";

    const note = [
      "Please upload a separate Electrical Power Supply Order PDF for EACH stand listed below.",
      "",
      standLines,
      "",
      "How to submit:",
      "1. Download the blank Electrical Power Supply Order form in your contractor portal.",
      "2. Fill one form per stand (include the correct stand number and sponsor/exhibitor).",
      "3. Name each PDF with the stand number (example: TE-P04_Electrical_Power_Supply_Order.pdf).",
      "4. Upload each filled PDF in the portal and press Send.",
      "",
      "Do not combine multiple stands into a single PDF.",
    ].join("\n");

    const formName = powerReturn.form.name;
    const exhibitionName = powerReturn.form.exhibition.name;
    const requestedAt = new Date();

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      await tx.exhibitionFormReturn.update({
        where: { id: powerReturn.id },
        data: { status: "REUPLOAD", adminNote: note, requestedAt },
      });
    });

    const vars = {
      itemName: formName,
      exhibitionName,
      note,
      bodyText: `${formName} for ${exhibitionName} needs a new upload.\n\n${note}\n\nSign in, replace the file(s), and submit again.`,
      companyName: vendor.companyName,
      formName,
    };
    const copy = composeEmailTemplate("packet-reupload", vars, mail.emailTemplates);
    const rendered = renderEmail({
      template: "packet-reupload",
      audience: "vendor",
      organizationName: result.org.name,
      title: copy.title,
      body: copy.body,
      actionUrl: `${PUBLIC_ORIGIN}/vendor`,
      actionLabel: copy.actionLabel,
      fromAddress: graph.sender,
      logoUrl: publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH),
    });

    const info = await sendGraphMail(graph, {
      to: vendor.email,
      subject: copy.subject,
      text: rendered.text,
      html: rendered.html,
      fromName: mail.emailFromName,
      replyTo: mail.emailFromAddress,
    });

    sent.push({
      company: vendor.companyName,
      email: vendor.email,
      stands: vendor.stands.map((stand) => stand.standNumber),
      returnId: powerReturn.id,
      status: "REUPLOAD",
      mail: info,
    });
  }

  const missing = TARGET_EMAILS.filter(
    (email) => !result.vendors.some((vendor) => vendor.email.toLowerCase() === email.toLowerCase()),
  );
  console.log(JSON.stringify({ sent, missing }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
