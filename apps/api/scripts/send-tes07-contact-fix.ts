/**
 * Ask Fairplatz design (TE-S07, Haritha Jose) to correct the contact number
 * and upload the form documents.
 *
 * Test copy:
 *   npx tsx --env-file=.env scripts/send-tes07-contact-fix.ts --test-to=you@example.com
 *
 * Live:
 *   npx tsx --env-file=.env scripts/send-tes07-contact-fix.ts --send
 */
import { PrismaClient } from "@prisma/client";
import { composeEmailTemplate } from "../src/jobs/email-catalog";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const testToArg = process.argv.find((arg) => arg.startsWith("--test-to="));
const TEST_TO = (testToArg?.slice("--test-to=".length) || "").trim().toLowerCase();
const TARGET_EMAIL = "submissions.ksa@fairplatz.com";
const TARGET_STAND = "TE-S07";
const ASSIGNMENT_ID = "129afa1d-d667-4209-b2b9-2be2a7bc86c8";
const VENDOR_ID = "7f008900-b7ea-4a8f-bfb6-447e61103878";

const rawOrigin = (process.env.SAMPLE_MAIL_ORIGIN || process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(/\/$/, "");
const PUBLIC_ORIGIN = /localhost|127\.0\.0\.1/i.test(rawOrigin) ? "https://iktva.raa-controldeck.com" : rawOrigin;

async function withBypass<T>(fn: (tx: Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0]) => Promise<T>) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      return fn(tx);
    },
    { timeout: 120_000 },
  );
}

async function main() {
  if (!SEND && !TEST_TO) throw new Error("Pass --test-to=your@email.com or --send.");
  if (SEND && TEST_TO) throw new Error("Use either --test-to=... or --send, not both.");

  const prepared = await withBypass(async (tx) => {
    const org = await tx.organization.findFirst({
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true, settings: true },
    });
    if (!org) throw new Error("No organization found.");
    const admin = await tx.user.findFirst({
      where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
      select: { id: true, email: true },
      orderBy: { createdAt: "asc" },
    });
    if (!admin) throw new Error("No admin user found.");

    const vendor = await tx.vendor.findFirst({
      where: {
        id: VENDOR_ID,
        organizationId: org.id,
        archivedAt: null,
        hidden: false,
        email: { equals: TARGET_EMAIL, mode: "insensitive" },
      },
      select: {
        id: true,
        companyName: true,
        contactName: true,
        email: true,
        phone: true,
        stands: { select: { standNumber: true, sponsorCompanyName: true } },
      },
    });
    if (!vendor) throw new Error(`Vendor not found: ${TARGET_EMAIL}`);
    const stand = vendor.stands.find((row) => row.standNumber.trim().toUpperCase() === TARGET_STAND);
    if (!stand) throw new Error(`Stand ${TARGET_STAND} was not found for this contractor.`);

    const assignment = await tx.formAssignment.findFirst({
      where: { id: ASSIGNMENT_ID, vendorId: vendor.id, status: { not: "REVOKED" } },
      select: {
        id: true,
        status: true,
        exhibition: { select: { name: true } },
        formVersion: { select: { template: { select: { name: true } } } },
      },
    });
    if (!assignment) throw new Error("TE-S07 stand form was not found.");

    return {
      org,
      admin,
      settings: effectiveSettings(parseStored(org.settings)),
      vendor,
      stand,
      assignment,
    };
  });

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");

  const contact = prepared.vendor.contactName || prepared.vendor.companyName;
  const exhibitionName = prepared.assignment.exhibition.name;
  const formName = prepared.assignment.formVersion.template.name;
  const sponsor = prepared.stand.sponsorCompanyName.trim();
  const formUrl = `${PUBLIC_ORIGIN}/vendor/assignments/${prepared.assignment.id}`;
  const portalUrl = `${PUBLIC_ORIGIN}/vendor`;
  const currentPhone = prepared.vendor.phone?.trim() || "not provided";

  const note = [
    `The contact number currently recorded for ${prepared.vendor.companyName}, stand ${TARGET_STAND} (${sponsor}), is ${currentPhone}.`,
    "This contact number is wrong.",
    "",
    `Please open your ${formName} form, enter the correct contractor mobile number, and upload the required form documents so all of your contractor data can be recorded properly.`,
    "",
    "How to update:",
    "1. Sign in with your existing contractor password. Use Forgot password on the login page if you need to reset it.",
    "2. Open the form link in this email.",
    "3. Enter the correct Contractor Mobile Number.",
    "4. Upload the required form documents.",
    "5. Save and submit the form.",
  ].join("\n");

  const bodyText =
    `Dear ${contact},\n\n` +
    `Greetings from the ${exhibitionName} administration team.\n\n` +
    `${note}\n\n` +
    `Form link:\n${formUrl}\n\n` +
    `Contractor portal:\n${portalUrl}\n\n` +
    `Thank you for your prompt attention.\n\n` +
    `Best regards,\nExhibition Administration Team\n${exhibitionName}`;

  const vars = {
    companyName: prepared.vendor.companyName,
    formName,
    exhibitionName,
    intro: note,
    link: formUrl,
    bodyText,
  };
  void composeEmailTemplate("reminder", vars, parseStored(prepared.org.settings).emailTemplates);

  const subject = SEND
    ? `Action required: Correct contact number and upload form documents for stand ${TARGET_STAND}`
    : `[TEST for ${prepared.vendor.email}] Action required: Correct contact number and upload form documents for stand ${TARGET_STAND}`;
  const title = `Please correct the contact number and upload the form documents for stand ${TARGET_STAND}`;
  const finalBody =
    bodyText +
    (SEND
      ? ""
      : `\n\n---\nTEST COPY ONLY — intended recipient: ${prepared.vendor.email} (${prepared.vendor.companyName}). Not sent to the contractor yet.`);

  const to = SEND ? prepared.vendor.email : TEST_TO;
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const rendered = renderEmail({
    template: "reminder",
    audience: "vendor",
    organizationName: prepared.org.name,
    title,
    body: finalBody,
    actionUrl: formUrl,
    actionLabel: "Open TE-S07 form",
    fromAddress: graph.sender,
    logoUrl: logo,
  });

  console.log(JSON.stringify({
    mode: SEND ? "SEND_LIVE" : "TEST_ONLY",
    to,
    intended: prepared.vendor.email,
    company: prepared.vendor.companyName,
    contact,
    stand: TARGET_STAND,
    sponsor,
    currentPhone,
    formUrl,
  }, null, 2));

  const info = await sendGraphMail(graph, {
    to,
    subject,
    html: rendered.html,
    text: rendered.text,
    fromName: prepared.settings.emailFromName,
    replyTo: prepared.settings.emailFromAddress || graph.sender,
  });

  await withBypass(async (tx) => {
    await tx.emailMessage.create({
      data: {
        organizationId: prepared.org.id,
        toAddress: to,
        template: "reminder",
        subject,
        status: "SENT",
        idempotencyKey: `tes07-contact-fix:${SEND ? "live" : "test"}:${prepared.vendor.id}:${Date.now()}`,
        providerMessageId: info.providerMessageId,
        attemptCount: 1,
      },
    });
    await tx.auditLog.create({
      data: {
        organizationId: prepared.org.id,
        actorId: prepared.admin.id,
        actorRole: "admin",
        action: SEND ? "vendor.contact_correction_requested" : "vendor.contact_correction_test",
        resourceType: "vendor",
        resourceId: prepared.vendor.id,
        vendorId: prepared.vendor.id,
        newValue: {
          source: "send-tes07-contact-fix",
          mode: SEND ? "live" : "test",
          to,
          stand: TARGET_STAND,
          currentPhone,
          formUrl,
        },
      },
    });
  });

  console.log(JSON.stringify({ ok: true, to, subject, providerMessageId: info.providerMessageId }, null, 2));
  if (!SEND) console.log("\nTest only. After you confirm, re-run with --send to email the contractor.");
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
