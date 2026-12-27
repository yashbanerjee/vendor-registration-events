/**
 * Email every active contractor the iktva Forum 2027 Sponsorship Manual.
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/send-sponsorship-manual.ts --pdf=path/to/manual.pdf
 * Send to contractors:
 *   npx tsx --env-file=.env scripts/send-sponsorship-manual.ts --pdf=path/to/manual.pdf --send
 */
import { readFile } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { getGraphAccessToken, graphMailFromSettings } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const PDF_PATH = process.argv.find((arg) => arg.startsWith("--pdf="))?.slice("--pdf=".length) || "";
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const TEMPLATE = "sponsorship-manual";
const SUBJECT = "iktva Forum 2027 Sponsorship Manual";
const ATTACHMENT = "iktva_Forum_2027_Sponsorship_Manual.pdf";
const BODY = "Dear Contractors,\n\nPlease find attached the iktva Forum 2027 Sponsorship Manual.";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function recordSent(organizationId: string, vendor: { id: string; email: string }, providerMessageId: string) {
  const idempotencyKey = `${TEMPLATE}:live:${vendor.id}`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
        await tx.emailMessage.upsert({
          where: { idempotencyKey },
          update: {},
          create: {
            organizationId,
            toAddress: vendor.email,
            template: TEMPLATE,
            subject: SUBJECT,
            status: "SENT",
            idempotencyKey,
            providerMessageId,
            attemptCount: 1,
          },
        });
      }, { timeout: 30_000, maxWait: 30_000 });
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(5_000);
    }
  }
}

async function main() {
  if (!PDF_PATH) throw new Error("Pass --pdf=path/to/manual.pdf.");
  const pdf = await readFile(PDF_PATH);
  if (pdf.subarray(0, 5).toString() !== "%PDF-") throw new Error("The file is not a PDF.");

  const prepared = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const org = await tx.organization.findFirst({ orderBy: { createdAt: "asc" } });
    if (!org) throw new Error("Organization not found.");
    const vendors = await tx.vendor.findMany({
      where: { organizationId: org.id, ...ACTIVE_CONTRACTOR },
      orderBy: { companyName: "asc" },
      select: { id: true, companyName: true, email: true },
    });
    const sent = new Set(
      (
        await tx.emailMessage.findMany({
          where: { organizationId: org.id, template: TEMPLATE, status: "SENT", subject: SUBJECT },
          select: { toAddress: true },
        })
      ).map((row) => row.toAddress.trim().toLowerCase()),
    );
    const recipients = vendors
      .map((vendor) => ({ ...vendor, email: vendor.email.trim().toLowerCase() }))
      .filter((vendor) => vendor.email.includes("@"));
    return {
      org,
      settings: effectiveSettings(parseStored(org.settings)),
      recipients: recipients.filter((vendor) => !sent.has(vendor.email)),
      skipped: recipients.filter((vendor) => sent.has(vendor.email)).length,
    };
  }, { timeout: 60_000, maxWait: 30_000 });

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const rendered = renderEmail({
    template: TEMPLATE,
    audience: "vendor",
    organizationName: prepared.org.name,
    title: SUBJECT,
    body: BODY,
    fromAddress: graph.sender,
    logoUrl: publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH),
  });
  const from = { emailAddress: { address: graph.sender, name: prepared.settings.emailFromName || graph.sender } };
  const contentBytes = pdf.toString("base64");
  // JSON keeps the request under Graph's 4 MB limit; raw MIME would encode the file twice.
  const payload = (to: string) => JSON.stringify({
    message: {
      subject: SUBJECT,
      body: { contentType: "HTML", content: rendered.html },
      toRecipients: [{ emailAddress: { address: to } }],
      from,
      sender: from,
      replyTo: [{ emailAddress: { address: prepared.settings.emailFromAddress || graph.sender } }],
      attachments: [{ "@odata.type": "#microsoft.graph.fileAttachment", name: ATTACHMENT, contentType: "application/pdf", contentBytes }],
    },
    saveToSentItems: true,
  });

  console.log(JSON.stringify({
    mode: SEND ? "SEND_TO_CONTRACTORS" : "PREVIEW",
    contractors: prepared.recipients.length,
    alreadySent: prepared.skipped,
    attachment: `${ATTACHMENT} (${pdf.length} bytes)`,
    requestBytes: payload("contractor@example.com").length,
    subject: SUBJECT,
  }, null, 2));
  if (!SEND) {
    console.log(rendered.text);
    return;
  }

  let ok = 0;
  const failed: string[] = [];
  for (const [index, vendor] of prepared.recipients.entries()) {
    try {
      const token = await getGraphAccessToken(graph);
      const response = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(graph.sender)}/sendMail`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: payload(vendor.email),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push(`${vendor.email}: ${message}`);
      console.error(`FAIL → ${vendor.companyName} <${vendor.email}>: ${message}`);
      if (index === 0) break;
      continue;
    }
    ok += 1;
    console.log(`OK → ${vendor.companyName} <${vendor.email}>`);
    await recordSent(prepared.org.id, vendor, `graph:${graph.sender}:${Date.now()}`);
    if ((index + 1) % 15 === 0 && index + 1 < prepared.recipients.length) await sleep(60_000);
  }
  console.log(JSON.stringify({ sent: ok, failed }, null, 2));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
