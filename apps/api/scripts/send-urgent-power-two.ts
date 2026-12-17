/**
 * Urgent Electrical Power Order reminder for two specific contractors.
 *
 * Preview / test only (default — sends to --test-to, not the contractors):
 *   npx tsx --env-file=.env scripts/send-urgent-power-two.ts --test-to=you@example.com
 *
 * Send to the two contractors (after you confirm the test looks good):
 *   npx tsx --env-file=.env scripts/send-urgent-power-two.ts --send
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
const TEST_TO = (testToArg?.slice("--test-to=".length) || process.env.SAMPLE_MAIL_TO || "").trim().toLowerCase();
const FORM_NAME = "Electrical Power Supply Order Form";
const TARGET_EMAILS = ["550866015@qq.com", "sara.yasser@escapetheroomsa.com"];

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
  if (!SEND && !TEST_TO) {
    throw new Error("Pass --test-to=your@email.com for a test copy, or --send after you confirm.");
  }
  if (SEND && TEST_TO) {
    throw new Error("Use either --test-to=... or --send, not both.");
  }

  const pdf = loadPdf();
  const prepared = await withBypass(async (tx) => {
    const org = await tx.organization.findFirst({
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true, settings: true },
    });
    if (!org) throw new Error("No organization found.");
    const admin = await tx.user.findFirst({
      where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
      select: { id: true, email: true, name: true },
      orderBy: { createdAt: "asc" },
    });
    if (!admin) throw new Error("No admin user found.");

    const vendors = await tx.vendor.findMany({
      where: {
        organizationId: org.id,
        archivedAt: null,
        hidden: false,
        email: { in: TARGET_EMAILS, mode: "insensitive" },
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
      },
    });

    const powerForm = await tx.exhibitionForm.findFirst({
      where: {
        organizationId: org.id,
        name: { contains: "Power", mode: "insensitive" },
        exhibition: { status: { not: "ARCHIVED" } },
      },
      select: { id: true, name: true, exhibition: { select: { id: true, name: true } } },
      orderBy: { createdAt: "desc" },
    });

    return {
      org,
      admin,
      settings: effectiveSettings(parseStored(org.settings)),
      vendors,
      powerForm,
    };
  });

  const missing = TARGET_EMAILS.filter(
    (email) => !prepared.vendors.some((vendor) => vendor.email.trim().toLowerCase() === email.toLowerCase()),
  );
  if (missing.length) {
    console.warn("Could not find vendors for:", missing);
  }
  if (!prepared.vendors.length) throw new Error("None of the two contractors were found.");
  if (!prepared.powerForm) throw new Error("Electrical Power form was not found.");

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");

  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const templates = parseStored(prepared.org.settings).emailTemplates;
  const uploadUrl = `${PUBLIC_ORIGIN}/vendor?pdf=${prepared.powerForm.id}`;
  const formName = prepared.powerForm.name || FORM_NAME;

  console.log(
    JSON.stringify(
      {
        mode: SEND ? "SEND_TO_CONTRACTORS" : "TEST_ONLY",
        testTo: TEST_TO || null,
        organization: prepared.org.name,
        form: formName,
        exhibition: prepared.powerForm.exhibition.name,
        hasPdfAttachment: Boolean(pdf),
        uploadUrl,
        targets: prepared.vendors.map((vendor) => ({
          company: vendor.companyName,
          contact: vendor.contactName,
          email: vendor.email,
          stand: vendor.stands.map((stand) => stand.standNumber).filter(Boolean).join(", ") || vendor.standNumber,
          sponsor:
            vendor.stands.map((stand) => stand.sponsorCompanyName).filter(Boolean).join("; ") ||
            vendor.sponsorCompanyName,
        })),
      },
      null,
      2,
    ),
  );

  const results: { to: string; forContractor: string; ok: boolean; error?: string }[] = [];

  for (const vendor of prepared.vendors) {
    const standLabel =
      vendor.stands.map((stand) => stand.standNumber).filter(Boolean).join(", ") || vendor.standNumber || "—";
    const vars = {
      companyName: vendor.companyName,
      exhibitionName: prepared.powerForm.exhibition.name,
      formName,
    };
    const copy = composeEmailTemplate("packet-urgent", vars, templates);
    const subject = SEND
      ? copy.subject
      : `[TEST for ${vendor.email}] ${copy.subject}`;
    const body =
      copy.body +
      `\n\nStand number: ${standLabel}` +
      (SEND
        ? ""
        : `\n\n---\nTEST COPY ONLY — intended recipient: ${vendor.email} (${vendor.companyName} / ${vendor.contactName}). Not sent to the contractor yet.`);

    const rendered = renderEmail({
      template: "packet-urgent",
      audience: "vendor",
      organizationName: prepared.org.name,
      title: copy.title,
      body,
      actionUrl: uploadUrl,
      actionLabel: copy.actionLabel,
      fromAddress: graph.sender,
      logoUrl: logo,
    });

    const to = SEND ? vendor.email : TEST_TO;
    try {
      const info = await sendGraphMail(graph, {
        to,
        subject,
        html: rendered.html,
        text: rendered.text,
        fromName: prepared.settings.emailFromName,
        replyTo: prepared.settings.emailFromAddress || graph.sender,
        ...(pdf
          ? { attachments: [{ filename: pdf.filename, contentType: "application/pdf", content: pdf.buffer }] }
          : {}),
      });
      await withBypass(async (tx) => {
        await tx.emailMessage.create({
          data: {
            organizationId: prepared.org.id,
            toAddress: to,
            template: "packet-urgent",
            subject,
            status: "SENT",
            idempotencyKey: `urgent-power-two:${SEND ? "live" : "test"}:${vendor.id}:${Date.now()}`,
            providerMessageId: info.providerMessageId,
            attemptCount: 1,
          },
        });
        await tx.auditLog.create({
          data: {
            organizationId: prepared.org.id,
            actorId: prepared.admin.id,
            actorRole: "admin",
            action: SEND ? "exhibition_form.power_reminder_sent" : "exhibition_form.power_reminder_test",
            resourceType: "exhibition_form",
            resourceId: prepared.powerForm!.id,
            vendorId: vendor.id,
            newValue: {
              source: "send-urgent-power-two",
              mode: SEND ? "live" : "test",
              testTo: TEST_TO || null,
              stand: standLabel,
            },
          },
        });
      });
      results.push({ to, forContractor: vendor.email, ok: true });
      console.log(`OK → ${to} (for ${vendor.companyName})`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ to, forContractor: vendor.email, ok: false, error: message });
      console.error(`FAIL → ${to}: ${message}`);
    }
  }

  console.log(JSON.stringify({ results }, null, 2));
  if (!SEND) {
    console.log("\nTest only. After you confirm the email looks good, re-run with --send to email the two contractors.");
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
