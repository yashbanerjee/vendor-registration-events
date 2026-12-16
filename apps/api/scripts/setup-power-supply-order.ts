/**
 * Sets up the Electrical Power Supply Order PDF for all contractors.
 *
 * Default (safe): create/reuse the form, link vendors, print email preview. NO mass email.
 *   npx tsx --env-file=.env scripts/setup-power-supply-order.ts
 *
 * Send ONE test email (with PDF attached + upload link):
 *   npx tsx --env-file=.env scripts/setup-power-supply-order.ts --test-to=you@example.com
 *
 * Send only to contractors who have NOT uploaded the filled power-order PDF yet:
 *   npx tsx --env-file=.env scripts/setup-power-supply-order.ts --send-missing
 *
 * Mass send to every active contractor (only when you explicitly ask):
 *   npx tsx --env-file=.env scripts/setup-power-supply-order.ts --send-all
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import { composeEmailTemplate } from "../src/jobs/email-catalog";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const FORM_NAME = "Electrical Power Supply Order Form";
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

const testTo = (process.argv.find((arg) => arg.startsWith("--test-to="))?.slice("--test-to=".length) || "").trim();
const sendAll = process.argv.includes("--send-all");
const sendMissing = process.argv.includes("--send-missing");
const rawOrigin = (process.env.SAMPLE_MAIL_ORIGIN || process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(/\/$/, "");
const PUBLIC_ORIGIN = /localhost|127\.0\.0\.1/i.test(rawOrigin) ? "https://iktva.raa-controldeck.com" : rawOrigin;

function loadPdf() {
  for (const candidate of PDF_CANDIDATES) {
    try {
      const buffer = readFileSync(candidate);
      if (buffer.length) return { buffer, path: candidate, filename: "Electrical_Power_Supply_Order_Form.pdf" };
    } catch {
      // try next
    }
  }
  throw new Error("Could not find Electrical_Power_Supply_Order_Form.pdf in attachments or Downloads.");
}

async function putPdf(key: string, body: Buffer, settings: ReturnType<typeof effectiveSettings>) {
  const ready = Boolean(settings.storageEndpoint && settings.storageBucket && settings.storageAccessKey && settings.storageSecret);
  if (!ready || process.env.STORAGE_DRIVER === "local") {
    const root = path.resolve(process.env.STORAGE_LOCAL_DIR || "storage");
    const target = path.resolve(root, key);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
    return;
  }
  const endpoint = (settings.storageEndpoint || "").replace(/\/$/, "");
  const pathStyle = settings.storagePathStyle || /storageapi\.dev|localhost|127\.0\.0\.1/i.test(endpoint);
  const client = new S3Client({
    region: settings.storageRegion || "auto",
    endpoint: endpoint || undefined,
    forcePathStyle: pathStyle,
    credentials: { accessKeyId: settings.storageAccessKey, secretAccessKey: settings.storageSecret },
  });
  await client.send(
    new PutObjectCommand({
      Bucket: settings.storageBucket,
      Key: key,
      Body: body,
      ContentType: "application/pdf",
    }),
  );
}

async function main() {
  const pdf = loadPdf();
  const checksum = createHash("sha256").update(pdf.buffer).digest("hex");

  const setup = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const org = await tx.organization.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true, name: true, settings: true } });
      if (!org) throw new Error("No organization found.");
      const exhibition = await tx.exhibition.findFirst({
        where: { organizationId: org.id, status: { not: "ARCHIVED" } },
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true },
      });
      if (!exhibition) throw new Error("No exhibition found.");
      const admin = await tx.user.findFirst({
        where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
        select: { id: true, email: true },
        orderBy: { createdAt: "asc" },
      });
      if (!admin) throw new Error("No admin user found to own the form.");

      let form = await tx.exhibitionForm.findFirst({
        where: { organizationId: org.id, exhibitionId: exhibition.id, name: FORM_NAME },
      });

      const settings = effectiveSettings(parseStored(org.settings));
      const storageKey = form?.storageKey || `org/${org.id}/exhibitions/${exhibition.id}/forms/${randomUUID()}`;
      if (!form || form.checksum !== checksum) {
        await putPdf(storageKey, pdf.buffer, settings);
      }

      if (!form) {
        form = await tx.exhibitionForm.create({
          data: {
            organizationId: org.id,
            exhibitionId: exhibition.id,
            name: FORM_NAME,
            storageKey,
            filename: pdf.filename,
            mimeType: "application/pdf",
            sizeBytes: pdf.buffer.length,
            checksum,
            createdById: admin.id,
          },
        });
      } else if (form.checksum !== checksum) {
        form = await tx.exhibitionForm.update({
          where: { id: form.id },
          data: {
            storageKey,
            filename: pdf.filename,
            mimeType: "application/pdf",
            sizeBytes: pdf.buffer.length,
            checksum,
          },
        });
      }

      const vendors = await tx.vendor.findMany({
        where: { organizationId: org.id, archivedAt: null, hidden: false },
        select: {
          id: true,
          companyName: true,
          email: true,
          standNumber: true,
          users: { select: { id: true }, take: 1 },
        },
        orderBy: { companyName: "asc" },
      });

      const existingLinks = await tx.vendorExhibition.findMany({
        where: { organizationId: org.id, exhibitionId: exhibition.id, vendorId: { in: vendors.map((v) => v.id) } },
        select: { vendorId: true },
      });
      const linked = new Set(existingLinks.map((row) => row.vendorId));
      const fresh = vendors.filter((vendor) => !linked.has(vendor.id));
      if (fresh.length) {
        await tx.vendorExhibition.createMany({
          data: fresh.map((vendor) => ({ organizationId: org.id, vendorId: vendor.id, exhibitionId: exhibition.id })),
        });
      }

      const uploadedReturns = await tx.exhibitionFormReturn.findMany({
        where: {
          organizationId: org.id,
          exhibitionFormId: form.id,
          storageKey: { not: "" },
          filename: { not: "" },
        },
        select: { vendorId: true },
      });
      const uploadedVendorIds = new Set(uploadedReturns.map((row) => row.vendorId));
      const missingVendors = vendors.filter((vendor) => !uploadedVendorIds.has(vendor.id));

      return { org, exhibition, form, admin, vendors, missingVendors, uploadedCount: uploadedVendorIds.size };
    },
    { timeout: 120_000 },
  );

  const uploadPath = `/vendor?pdf=${setup.form.id}`;
  const uploadUrl = `${PUBLIC_ORIGIN}${uploadPath}`;
  const sampleVendor = setup.vendors[0];
  const vars = {
    companyName: sampleVendor?.companyName || "Sample Contractor LLC",
    exhibitionName: setup.exhibition.name,
    formName: FORM_NAME,
  };
  const copy = composeEmailTemplate("packet-urgent", vars, parseStored(setup.org.settings).emailTemplates);
  const recipients = sendMissing ? setup.missingVendors : setup.vendors;

  console.log("\n========== EMAIL PREVIEW (not sent to contractors yet) ==========");
  console.log("Subject:", copy.subject);
  console.log("Title  :", copy.title);
  console.log("Button :", copy.actionLabel);
  console.log("Link   :", uploadUrl);
  console.log("Body:\n");
  console.log(copy.body);
  console.log("\nAttachment:", pdf.filename, `(${pdf.buffer.length} bytes)`);
  console.log("================================================================\n");
  console.log(
    JSON.stringify(
      {
        formId: setup.form.id,
        exhibition: setup.exhibition.name,
        contractorsLinked: setup.vendors.length,
        alreadyUploaded: setup.uploadedCount,
        missingUpload: setup.missingVendors.length,
        uploadUrl,
        mode: sendMissing ? "SEND_MISSING" : sendAll ? "SEND_ALL" : testTo ? `TEST_TO:${testTo}` : "PREVIEW_ONLY",
      },
      null,
      2,
    ),
  );

  if (!testTo && !sendAll && !sendMissing) {
    console.log("\nNo email sent. Review the preview above.");
    console.log("To send a test:  npx tsx --env-file=.env scripts/setup-power-supply-order.ts --test-to=you@example.com");
    console.log("To email only contractors who have not uploaded yet:");
    console.log("  npx tsx --env-file=.env scripts/setup-power-supply-order.ts --send-missing");
    return;
  }

  if (testTo) {
    const mail = effectiveSettings(parseStored(setup.org.settings));
    const graph = graphMailFromSettings(mail);
    if (!graph) throw new Error("Microsoft Graph is not configured.");
    const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
    const rendered = renderEmail({
      template: "packet-urgent",
      audience: "vendor",
      organizationName: setup.org.name,
      title: `[TEST] ${copy.title}`,
      body: `THIS IS A TEST MESSAGE — contractors have not been emailed yet.\n\n${copy.body}`,
      actionLabel: copy.actionLabel,
      actionUrl: uploadUrl,
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    await sendGraphMail(graph, {
      to: testTo,
      subject: `[TEST] ${copy.subject}`,
      html: rendered.html,
      text: rendered.text,
      fromName: mail.emailFromName,
      replyTo: mail.emailFromAddress || graph.sender,
      attachments: [{ filename: pdf.filename, contentType: "application/pdf", content: pdf.buffer }],
    });
    console.log(`\nTest email sent to ${testTo}`);
    return;
  }

  // --send-all / --send-missing: urgent mail with blank PDF attached via Graph.
  if (!recipients.length) {
    console.log("\nNo recipients to email (everyone already uploaded, or no contractors).");
    return;
  }
  const mail = effectiveSettings(parseStored(setup.org.settings));
  const graph = graphMailFromSettings(mail);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  let sent = 0;
  const failures: { email: string; error: string }[] = [];
  for (const vendor of recipients) {
    const vendorVars = {
      companyName: vendor.companyName,
      exhibitionName: setup.exhibition.name,
      formName: FORM_NAME,
    };
    const vendorCopy = composeEmailTemplate("packet-urgent", vendorVars, parseStored(setup.org.settings).emailTemplates);
    const rendered = renderEmail({
      template: "packet-urgent",
      audience: "vendor",
      organizationName: setup.org.name,
      title: vendorCopy.title,
      body: vendorCopy.body,
      actionLabel: vendorCopy.actionLabel,
      actionUrl: uploadUrl,
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    try {
      await sendGraphMail(graph, {
        to: vendor.email,
        subject: vendorCopy.subject,
        html: rendered.html,
        text: rendered.text,
        fromName: mail.emailFromName,
        replyTo: mail.emailFromAddress || graph.sender,
        attachments: [{ filename: pdf.filename, contentType: "application/pdf", content: pdf.buffer }],
      });
      sent += 1;
      console.log(`Sent ${sent}/${recipients.length}: ${vendor.email}`);
    } catch (error) {
      failures.push({ email: vendor.email, error: error instanceof Error ? error.message : String(error) });
      console.error(`Failed ${vendor.email}:`, error instanceof Error ? error.message : error);
    }
  }
  console.log(JSON.stringify({ mode: sendMissing ? "SEND_MISSING" : "SEND_ALL", sent, failed: failures.length, failures }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
