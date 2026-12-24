/**
 * Ask آفاق / Avatar (TE-P11, Samer Issa) to fill and re-upload the Electrical Power Supply Order.
 * The file uploaded on 23 Dec 2026 is the blank template.
 *
 * Reopen upload only:
 *   npx tsx --env-file=.env scripts/send-tep11-blank-power-reupload.ts --reopen
 *
 * Test copy:
 *   npx tsx --env-file=.env scripts/send-tep11-blank-power-reupload.ts --test-to=you@example.com
 *
 * Live:
 *   npx tsx --env-file=.env scripts/send-tep11-blank-power-reupload.ts --send
 */
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import { composeEmailTemplate } from "../src/jobs/email-catalog";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const REOPEN_ONLY = process.argv.includes("--reopen");
const testToArg = process.argv.find((arg) => arg.startsWith("--test-to="));
const TEST_TO = (testToArg?.slice("--test-to=".length) || "").trim().toLowerCase();
const TARGET_EMAIL = "marketing@avatarksa.com";
const TARGET_STAND = "TE-P11";
const FORM_ID = "dc44384c-66c1-4cca-985e-d2b3253a7762";
const RETURN_ID = "38487f53-30b6-4d04-a931-d041aaf3c64d";
const FORM_NAME = "Electrical Power Supply Order Form";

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

async function loadBlankPdf(storageKey: string) {
  const client = new S3Client({
    region: process.env.REGION || "auto",
    endpoint: process.env.ENDPOINT,
    forcePathStyle: (process.env.AWS_S3_URL_STYLE || "path") === "path",
    credentials: {
      accessKeyId: process.env.ACCESS_KEY_ID || "",
      secretAccessKey: process.env.SECRET_ACCESS_KEY || "",
    },
  });
  const object = await client.send(new GetObjectCommand({ Bucket: process.env.BUCKET || "", Key: storageKey }));
  const buffer = Buffer.from(await object.Body!.transformToByteArray());
  if (!buffer.length) throw new Error("Blank power form PDF is empty.");
  return { buffer, filename: "Electrical_Power_Supply_Order_Form.pdf" };
}

async function main() {
  const modes = [SEND, REOPEN_ONLY, Boolean(TEST_TO)].filter(Boolean).length;
  if (modes !== 1) throw new Error("Pass exactly one of --reopen, --test-to=your@email.com, or --send.");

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
        stands: {
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
          select: { standNumber: true, sponsorCompanyName: true },
        },
      },
    });
    if (!vendor) throw new Error(`Vendor not found: ${TARGET_EMAIL}`);
    const stand = vendor.stands.find((row) => row.standNumber.trim().toUpperCase() === TARGET_STAND);
    if (!stand) throw new Error(`Stand ${TARGET_STAND} was not found for this contractor.`);

    const powerForm = await tx.exhibitionForm.findFirst({
      where: { id: FORM_ID, organizationId: org.id },
      select: { id: true, name: true, filename: true, storageKey: true, exhibition: { select: { name: true } } },
    });
    if (!powerForm?.storageKey) throw new Error("Electrical Power form was not found.");

    const formReturn = await tx.exhibitionFormReturn.findFirst({
      where: { id: RETURN_ID, organizationId: org.id, vendorId: vendor.id, exhibitionFormId: powerForm.id },
      select: { id: true, status: true, filename: true, uploadedAt: true, requestedAt: true, adminNote: true },
    });
    if (!formReturn) throw new Error("Power order return was not found.");

    return {
      org,
      admin,
      settings: effectiveSettings(parseStored(org.settings)),
      vendor,
      stand,
      powerForm,
      formReturn,
    };
  });

  const formName = prepared.powerForm.name || FORM_NAME;
  const exhibitionName = prepared.powerForm.exhibition.name;
  const contact = prepared.vendor.contactName || prepared.vendor.companyName;
  const sponsor = prepared.stand.sponsorCompanyName.trim();
  const uploadUrl = `${PUBLIC_ORIGIN}/vendor?pdf=${prepared.powerForm.id}`;
  const blankPdfUrl = `${PUBLIC_ORIGIN}/api/v1/pdf-forms/${prepared.powerForm.id}/file?disposition=attachment`;
  const note = [
    `The Electrical Power Supply Order uploaded for stand ${TARGET_STAND} (${sponsor}) is the blank form.`,
    "Company name, stand number, quantities, and signature are empty, so this PDF cannot be used.",
    "",
    `Please fill the attached ${formName} for stand ${TARGET_STAND} and sponsor ${sponsor}, then upload the completed PDF and press Send.`,
    "",
    "How to upload:",
    "1. Sign in with your existing contractor password. Use Forgot password on the login page if you need to reset it.",
    "2. Open the upload link in this email.",
    "3. Download the blank Electrical Power Supply Order form, or use the PDF attached to this email.",
    `4. Fill every required field, including stand ${TARGET_STAND}, the power quantities, totals, and signature.`,
    `5. Name the PDF with the stand number, for example: ${TARGET_STAND}_Electrical_Power_Supply_Order.pdf.`,
    "6. Upload the filled PDF, then press Send.",
  ].join("\n");

  if (REOPEN_ONLY || SEND) {
    const requestedAt = new Date();
    await withBypass(async (tx) => {
      await tx.exhibitionFormReturn.update({
        where: { id: prepared.formReturn.id },
        data: { status: "REUPLOAD", adminNote: note, requestedAt },
      });
      await tx.auditLog.create({
        data: {
          organizationId: prepared.org.id,
          actorId: prepared.admin.id,
          actorRole: "admin",
          action: "exhibition_form.reupload_requested",
          resourceType: "exhibition_form_return",
          resourceId: prepared.formReturn.id,
          vendorId: prepared.vendor.id,
          newValue: {
            source: "send-tep11-blank-power-reupload",
            mode: SEND ? "live" : "reopen",
            stand: TARGET_STAND,
            requestedAt: requestedAt.toISOString(),
          },
        },
      });
    });
    console.log(JSON.stringify({
      reopened: true,
      vendor: prepared.vendor.email,
      stand: TARGET_STAND,
      previousStatus: prepared.formReturn.status,
      previousUploadedAt: prepared.formReturn.uploadedAt,
      previousRequestedAt: prepared.formReturn.requestedAt,
      requestedAt: requestedAt.toISOString(),
    }, null, 2));
    if (REOPEN_ONLY) return;
  }

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const pdf = await loadBlankPdf(prepared.powerForm.storageKey);

  const bodyText =
    `Dear ${contact},\n\n` +
    `Greetings from the ${exhibitionName} administration team.\n\n` +
    `${note}\n\n` +
    `Upload link:\n${uploadUrl}\n\n` +
    `Blank form:\n${blankPdfUrl}\n\n` +
    `Thank you for your prompt attention.\n\n` +
    `Best regards,\nExhibition Administration Team\n${exhibitionName}`;

  const vars = {
    itemName: formName,
    exhibitionName,
    note,
    bodyText,
    companyName: prepared.vendor.companyName,
    formName,
  };
  void composeEmailTemplate("packet-reupload", vars, parseStored(prepared.org.settings).emailTemplates);

  const subject = SEND
    ? `Action required: Fill and re-upload ${formName} for stand ${TARGET_STAND}`
    : `[TEST for ${prepared.vendor.email}] Action required: Fill and re-upload ${formName} for stand ${TARGET_STAND}`;
  const title = `Please fill and re-upload the power form for stand ${TARGET_STAND}`;
  const finalBody =
    bodyText +
    (SEND
      ? ""
      : `\n\n---\nTEST COPY ONLY — intended recipient: ${prepared.vendor.email} (${prepared.vendor.companyName}). Not sent to the contractor yet.`);

  const to = SEND ? prepared.vendor.email : TEST_TO;
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const rendered = renderEmail({
    template: "packet-reupload",
    audience: "vendor",
    organizationName: prepared.org.name,
    title,
    body: finalBody,
    actionUrl: uploadUrl,
    actionLabel: "Open upload portal",
    fromAddress: graph.sender,
    logoUrl: logo,
  });

  console.log(JSON.stringify({
    mode: SEND ? "SEND_LIVE" : "TEST_ONLY",
    to,
    intended: prepared.vendor.email,
    stand: TARGET_STAND,
    sponsor,
    uploadUrl,
    attachment: pdf.filename,
    attachmentBytes: pdf.buffer.length,
  }, null, 2));

  const info = await sendGraphMail(graph, {
    to,
    subject,
    html: rendered.html,
    text: rendered.text,
    fromName: prepared.settings.emailFromName,
    replyTo: prepared.settings.emailFromAddress || graph.sender,
    attachments: [{ filename: pdf.filename, contentType: "application/pdf", content: pdf.buffer }],
  });

  await withBypass(async (tx) => {
    await tx.emailMessage.create({
      data: {
        organizationId: prepared.org.id,
        toAddress: to,
        template: "packet-reupload",
        subject,
        status: "SENT",
        idempotencyKey: `tep11-blank-power-reupload:${SEND ? "live" : "test"}:${prepared.vendor.id}:${Date.now()}`,
        providerMessageId: info.providerMessageId,
        attemptCount: 1,
      },
    });
    await tx.auditLog.create({
      data: {
        organizationId: prepared.org.id,
        actorId: prepared.admin.id,
        actorRole: "admin",
        action: SEND ? "exhibition_form.reupload_requested" : "exhibition_form.reupload_test",
        resourceType: "exhibition_form_return",
        resourceId: prepared.formReturn.id,
        vendorId: prepared.vendor.id,
        newValue: {
          source: "send-tep11-blank-power-reupload",
          mode: SEND ? "live" : "test",
          to,
          stand: TARGET_STAND,
          uploadUrl,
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
