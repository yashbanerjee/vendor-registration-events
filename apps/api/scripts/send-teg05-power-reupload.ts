/**
 * Ask WADI AL-AJYAL (suhail@saudistand.com) to upload the correct Electrical Power
 * Order for stand TE-G05. The file currently shown for TE-G05 is the TE-G03 form.
 *
 *   npx tsx --env-file=.env scripts/send-teg05-power-reupload.ts --send
 */
import { readFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const TARGET_EMAIL = "suhail@saudistand.com";
const TARGET_STAND = "TE-G05";
const TARGET_SPONSOR = "NOV Saudi Arabia";
const WRONG_STAND = "TE-G03";
const ASSIGNMENT_ID = "a8e067f1-3789-4444-aa1d-8ac47aef0dc6";
const FORM_NAME = "Electrical Power Supply Order Form";

const rawOrigin = (process.env.SAMPLE_MAIL_ORIGIN || process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(
  /\/$/,
  "",
);
const PUBLIC_ORIGIN = /localhost|127\.0\.0\.1/i.test(rawOrigin) ? "https://iktva.raa-controldeck.com" : rawOrigin;

const REFERENCE_IMAGES = [
  {
    path: "C:\\Users\\DELL\\.cursor\\projects\\d-Projects-vendor-registration-events\\assets\\image-e8916917-4a53-43fc-85d9-260a44074570.png",
    filename: "TE-G05-power-requirement-row.png",
  },
  {
    path: "C:\\Users\\DELL\\.cursor\\projects\\d-Projects-vendor-registration-events\\assets\\image-3c5f31f0-f084-4bea-8d32-10aef324efd0.png",
    filename: "TE-G05-submitted-TE-G03-power-form.png",
  },
];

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
  if (!SEND) throw new Error("Pass --send to email the contractor.");

  const images = REFERENCE_IMAGES.map((image) => {
    const content = readFileSync(image.path);
    if (!content.length) throw new Error(`Reference image is empty: ${image.filename}`);
    return { filename: image.filename, contentType: "image/png", content };
  });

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

    const assignment = await tx.formAssignment.findFirst({
      where: { id: ASSIGNMENT_ID, vendorId: vendor.id, status: { not: "REVOKED" } },
      select: { id: true, status: true, vendorStand: { select: { standNumber: true } } },
    });
    if (!assignment || assignment.vendorStand?.standNumber?.trim().toUpperCase() !== TARGET_STAND) {
      throw new Error("TE-G05 assignment was not found.");
    }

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
    if (!formReturn) throw new Error("Power order return was not found.");

    return {
      org,
      admin,
      settings: effectiveSettings(parseStored(org.settings)),
      vendor,
      stand,
      assignment,
      powerForm,
      formReturn,
    };
  });

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");

  const formName = prepared.powerForm.name || FORM_NAME;
  const exhibitionName = prepared.powerForm.exhibition.name;
  const contact = prepared.vendor.contactName || prepared.vendor.companyName;
  const uploadUrl = `${PUBLIC_ORIGIN}/vendor?pdf=${prepared.powerForm.id}`;
  const standFormUrl = `${PUBLIC_ORIGIN}/vendor/assignments/${prepared.assignment.id}`;
  const blankPdfUrl = `${PUBLIC_ORIGIN}/api/v1/pdf-forms/${prepared.powerForm.id}/file?disposition=attachment`;

  const note = [
    `The Electrical Power Order currently shown for stand ${TARGET_STAND} (${TARGET_SPONSOR}) is the ${WRONG_STAND} form.`,
    `That PDF is filled for stand ${WRONG_STAND} (TECNIMONT ARABIA CO. LTD) and cannot be used for ${TARGET_STAND}.`,
    "",
    `Please upload a separate filled ${formName} for stand ${TARGET_STAND} (${TARGET_SPONSOR}).`,
    "",
    "The two images attached to this email are the reference of what was submitted:",
    `1. The ${TARGET_STAND} row, which currently opens the wrong PDF.`,
    `2. The PDF itself, which shows stand ${WRONG_STAND}.`,
    "",
    "How to upload:",
    "1. Sign in with your existing contractor password. Use Forgot password on the login page if you need to reset it.",
    "2. Open the upload link in this email.",
    "3. Download the blank Electrical Power Supply Order form.",
    `4. Fill it for stand ${TARGET_STAND} and sponsor ${TARGET_SPONSOR}.`,
    `5. Name the PDF with the stand number, for example: ${TARGET_STAND}_Electrical_Power_Supply_Order.pdf.`,
    `6. Under Add document, enter the document name ${TARGET_STAND} — ${TARGET_SPONSOR}, choose that PDF, and click Add.`,
    "7. Press Send.",
    `8. Then open the ${TARGET_STAND} stand form and replace the Electrical Power Order file with the same ${TARGET_STAND} PDF.`,
    "",
    `Do not replace the power PDFs already submitted for TE-S01, TE-D05, or ${WRONG_STAND}.`,
  ].join("\n");

  const bodyText =
    `Dear ${contact},\n\n` +
    `Greetings from the ${exhibitionName} administration team.\n\n` +
    `${note}\n\n` +
    `Upload link:\n${uploadUrl}\n\n` +
    `${TARGET_STAND} stand form:\n${standFormUrl}\n\n` +
    `Blank form:\n${blankPdfUrl}\n\n` +
    `Thank you for your prompt attention.\n\n` +
    `Best regards,\nExhibition Administration Team\n${exhibitionName}`;

  const subject = `Action required: Re-upload ${formName} for stand ${TARGET_STAND}`;
  const title = `Please re-upload the power form for stand ${TARGET_STAND}`;
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const rendered = renderEmail({
    template: "packet-reupload",
    audience: "vendor",
    organizationName: prepared.org.name,
    title,
    body: bodyText,
    actionUrl: uploadUrl,
    actionLabel: "Open upload portal",
    fromAddress: graph.sender,
    logoUrl: logo,
  });

  console.log(
    JSON.stringify(
      {
        mode: "SEND_LIVE",
        vendor: {
          company: prepared.vendor.companyName,
          contact: prepared.vendor.contactName,
          email: prepared.vendor.email,
          stand: TARGET_STAND,
          sponsor: prepared.stand.sponsorCompanyName,
        },
        formReturn: prepared.formReturn,
        assignment: prepared.assignment,
        uploadUrl,
        standFormUrl,
        attachments: images.map((image) => image.filename),
      },
      null,
      2,
    ),
  );

  await withBypass(async (tx) => {
    await tx.exhibitionFormReturn.update({
      where: { id: prepared.formReturn.id },
      data: {
        status: "REUPLOAD",
        adminNote: `Please add a separate Electrical Power PDF for stand ${TARGET_STAND} (${TARGET_SPONSOR}). Do not replace the TE-S01, TE-D05, or ${WRONG_STAND} files. Name the PDF with ${TARGET_STAND}, add it as an extra document, then press Send.`,
      },
    });
  });

  const info = await sendGraphMail(graph, {
    to: prepared.vendor.email,
    subject,
    html: rendered.html,
    text: rendered.text,
    fromName: prepared.settings.emailFromName,
    replyTo: prepared.settings.emailFromAddress || graph.sender,
    attachments: images,
  });

  await withBypass(async (tx) => {
    await tx.emailMessage.create({
      data: {
        organizationId: prepared.org.id,
        toAddress: prepared.vendor.email,
        template: "packet-reupload",
        subject,
        status: "SENT",
        idempotencyKey: `teg05-power-reupload:live:${prepared.vendor.id}:${Date.now()}`,
        providerMessageId: info.providerMessageId,
        attemptCount: 1,
      },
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
          source: "send-teg05-power-reupload",
          stand: TARGET_STAND,
          reason: "TE-G05 form shows the TE-G03 electrical power PDF",
          uploadUrl,
          standFormUrl,
          attachments: images.map((image) => image.filename),
        },
      },
    });
  });

  console.log(JSON.stringify({ ok: true, to: prepared.vendor.email, subject, uploadUrl, standFormUrl }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
