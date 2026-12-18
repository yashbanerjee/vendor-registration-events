/**
 * Reminder for La Gloire / TE-G04 — five electric options still have empty Qty.
 *
 * Test:
 *   npx tsx --env-file=.env scripts/send-lagloire-qty-fix.ts --test-to=you@example.com
 *
 * Live (also marks Power Order as REUPLOAD):
 *   npx tsx --env-file=.env scripts/send-lagloire-qty-fix.ts --send
 */
import { readFileSync } from "node:fs";
import path from "node:path";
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
const TARGET_EMAIL = "m.shaeth@lagloire.sa";
const TARGET_STAND = "TE-G04";
const FORM_NAME = "Electrical Power Supply Order Form";

const rawOrigin = (process.env.SAMPLE_MAIL_ORIGIN || process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(/\/$/, "");
const PUBLIC_ORIGIN = /localhost|127\.0\.0\.1/i.test(rawOrigin) ? "https://iktva.raa-controldeck.com" : rawOrigin;

const PDF_CANDIDATES = [
  path.resolve(
    process.env.USERPROFILE || "",
    ".cursor",
    "projects",
    "d-Projects-vendor-registration-events",
    "attachments",
    "38a0987b-025d-44e4-b1d6-b83e8da6a02c",
    "Electrical_Power_Supply_Order_Form.pdf",
  ),
  path.join(process.env.USERPROFILE || "", "Downloads", "Electrical_Power_Supply_Order_Form.pdf"),
];

function loadPdf() {
  for (const candidate of PDF_CANDIDATES) {
    try {
      const buffer = readFileSync(candidate);
      if (buffer.length) return { buffer, filename: "Electrical_Power_Supply_Order_Form.pdf" };
    } catch {
      // try next
    }
  }
  return null;
}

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

  const pdf = loadPdf();
  if (!pdf) throw new Error("Blank Electrical Power Supply Order PDF was not found to attach / link.");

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
        phone: true,
        standNumber: true,
        sponsorCompanyName: true,
        stands: {
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
          select: { standNumber: true, sponsorCompanyName: true },
        },
        users: { select: { id: true }, take: 1 },
      },
    });
    if (!vendor) throw new Error(`Vendor not found: ${TARGET_EMAIL}`);

    const powerForm = await tx.exhibitionForm.findFirst({
      where: {
        organizationId: org.id,
        name: { contains: "Power", mode: "insensitive" },
        exhibition: { status: { not: "ARCHIVED" } },
      },
      select: { id: true, name: true, exhibition: { select: { name: true } } },
      orderBy: { createdAt: "desc" },
    });
    if (!powerForm) throw new Error("Electrical Power form was not found.");

    const formReturn = await tx.exhibitionFormReturn.findFirst({
      where: {
        organizationId: org.id,
        exhibitionFormId: powerForm.id,
        vendorId: vendor.id,
      },
      select: { id: true, status: true, filename: true },
    });

    return {
      org,
      admin,
      settings: effectiveSettings(parseStored(org.settings)),
      vendor,
      powerForm,
      formReturn,
    };
  });

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");

  const stand =
    prepared.vendor.stands.find((row) => row.standNumber.trim().toUpperCase() === TARGET_STAND)?.standNumber ||
    TARGET_STAND;
  const sponsor =
    prepared.vendor.stands.find((row) => row.standNumber.trim().toUpperCase() === TARGET_STAND)?.sponsorCompanyName ||
    prepared.vendor.sponsorCompanyName ||
    "ITT";

  const uploadUrl = `${PUBLIC_ORIGIN}/vendor?pdf=${prepared.powerForm.id}`;
  // Authenticated blank-form download in the portal (also attached to this email).
  const blankPdfUrl = `${PUBLIC_ORIGIN}/api/v1/pdf-forms/${prepared.powerForm.id}/file?disposition=attachment`;
  const formName = prepared.powerForm.name || FORM_NAME;
  const exhibitionName = prepared.powerForm.exhibition.name;
  const contact = prepared.vendor.contactName || prepared.vendor.companyName;
  const note = [
    `We reviewed your ${formName} for stand ${stand} (${sponsor}).`,
    "",
    "Issue: five electric options still have no Qty filled:",
    "• 63A Single Phase Power Point",
    "• 32A /380 Phase Power Point",
    "• 63A /380 Phase Power Point",
    "• 200A/380V Three Phase Power Point",
    "• Electrical connection (no cables/breakers)",
    "",
    "Please complete the Qty column for every electric option (enter 0 if you do not need that option), then re-upload the corrected Electrical Power document using the portal link below.",
  ].join("\n");

  const bodyText =
    `Dear ${contact},\n\n` +
    `Greetings from the ${exhibitionName} administration team.\n\n` +
    `${note}\n\n` +
    `Re-upload link (open this, upload the corrected PDF, then press Send):\n${uploadUrl}\n\n` +
    `Blank form (also attached):\n${blankPdfUrl}\n\n` +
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
  const copy = composeEmailTemplate("packet-reupload", vars, parseStored(prepared.org.settings).emailTemplates);
  void copy;
  const subject = SEND
    ? `Action required: Fill Qty on ${formName} – stand ${stand}`
    : `[TEST for ${prepared.vendor.email}] Action required: Fill Qty on ${formName} – stand ${stand}`;
  const title = `Please fill Qty and re-upload ${formName}`;
  const finalBody =
    bodyText +
    (SEND
      ? ""
      : `\n\n---\nTEST COPY ONLY — intended recipient: ${prepared.vendor.email} (${prepared.vendor.companyName}). Not sent to the contractor yet.`);

  console.log(
    JSON.stringify(
      {
        mode: SEND ? "SEND_LIVE" : "TEST_ONLY",
        testTo: TEST_TO || null,
        vendor: {
          company: prepared.vendor.companyName,
          contact: prepared.vendor.contactName,
          email: prepared.vendor.email,
          stand,
          sponsor,
        },
        formReturn: prepared.formReturn,
        blankPdfUrl,
        uploadUrl,
        hasPdfAttachment: true,
      },
      null,
      2,
    ),
  );

  const to = SEND ? prepared.vendor.email : TEST_TO;
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const rendered = renderEmail({
    template: "packet-reupload",
    audience: "vendor",
    organizationName: prepared.org.name,
    title,
    body: finalBody,
    actionUrl: uploadUrl,
    actionLabel: "Re-upload electrical document",
    fromAddress: graph.sender,
    logoUrl: logo,
  });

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
    if (SEND && prepared.formReturn) {
      await tx.exhibitionFormReturn.update({
        where: { id: prepared.formReturn.id },
        data: {
          status: "REUPLOAD",
          adminNote: note,
          requestedAt: new Date(),
        },
      });
    }
    await tx.emailMessage.create({
      data: {
        organizationId: prepared.org.id,
        toAddress: to,
        template: "packet-reupload",
        subject,
        status: "SENT",
        idempotencyKey: `te-g04-qty-reupload:${SEND ? "live" : "test"}:${prepared.vendor.id}:${Date.now()}`,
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
        resourceId: prepared.formReturn?.id,
        vendorId: prepared.vendor.id,
        newValue: {
          source: "send-lagloire-qty-fix",
          mode: SEND ? "live" : "test",
          stand,
          reason: "five electric options still have empty Qty fields",
          blankPdfUrl,
          uploadUrl,
        },
      },
    });
  });

  console.log(JSON.stringify({ ok: true, to, subject, blankPdfUrl, uploadUrl }, null, 2));
  if (!SEND) {
    console.log("\nTest only. After you confirm, re-run with --send to email the contractor.");
  }
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
