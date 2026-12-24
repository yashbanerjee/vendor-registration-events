/**
 * Reminder that today's contractor briefing is at 4:00 PM.
 *
 * Test copy only:
 *   npx tsx --env-file=.env scripts/send-contractor-briefing-reminder.ts --test-to=you@example.com
 *
 * Send to contractors:
 *   npx tsx --env-file=.env scripts/send-contractor-briefing-reminder.ts --send
 */
import { PrismaClient } from "@prisma/client";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const testToArg = process.argv.find((arg) => arg.startsWith("--test-to="));
const TEST_TO = (testToArg?.slice("--test-to=".length) || "").trim().toLowerCase();
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const MEETING_URL = "https://teams.microsoft.com/meet/2911117052974619?p=JpSavMESucUQGN6NZN";
const SUBJECT = "REMINDER – Contractor briefing today at 4:00 PM";
const TITLE = "REMINDER – CONTRACTOR BRIEFING TODAY";
const ACTION_LABEL = "Click here to join the meeting";
const BODY = [
  "This is a reminder that the contractor briefing is today, Thursday, 24 December 2026.",
  "The meeting is now at 4:00 PM.",
  "All contractors are required to attend. The meeting will cover key event requirements, technical submissions, site regulations and operational procedures.",
  `Join the online meeting via Microsoft Teams:\n${MEETING_URL}`,
  "Please ensure you join on time.",
].join("\n\n");
const ACTIVE = { archivedAt: null, hidden: false, status: { not: "ARCHIVED" as const } };

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (!SEND && !TEST_TO) throw new Error("Pass --test-to=your@email.com for a test copy, or --send.");
  if (SEND && TEST_TO) throw new Error("Use either --test-to=... or --send, not both.");

  const prepared = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const org = await tx.organization.findFirst({ orderBy: { createdAt: "asc" } });
    if (!org) throw new Error("Organization not found.");
    const vendors = await tx.vendor.findMany({
      where: ACTIVE,
      orderBy: { companyName: "asc" },
      select: { id: true, companyName: true, email: true },
    });
    const recipients = vendors
      .map((vendor) => ({ ...vendor, email: vendor.email.trim().toLowerCase() }))
      .filter((vendor) => vendor.email.includes("@"));
    const alreadySent = SEND
      ? new Set(
          (
            await tx.emailMessage.findMany({
              where: {
                template: "contractor-briefing",
                status: "SENT",
                subject: SUBJECT,
              },
              select: { toAddress: true },
            })
          ).map((row) => row.toAddress.trim().toLowerCase()),
        )
      : new Set<string>();
    return {
      org,
      settings: effectiveSettings(parseStored(org.settings)),
      recipients: recipients.filter((vendor) => !alreadySent.has(vendor.email)),
      skipped: recipients.filter((vendor) => alreadySent.has(vendor.email)).length,
    };
  }, { timeout: 60_000 });

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);

  console.log(JSON.stringify({
    mode: SEND ? "SEND_TO_CONTRACTORS" : "TEST_ONLY",
    testTo: TEST_TO || null,
    contractors: prepared.recipients.length,
    skipped: prepared.skipped,
    meetingUrl: MEETING_URL,
    subject: SUBJECT,
  }, null, 2));

  async function sendOne(to: string, testNote: string) {
    const rendered = renderEmail({
      template: "contractor-briefing",
      audience: "vendor",
      organizationName: prepared.org.name,
      title: TITLE,
      body: `${BODY}${testNote}`,
      actionUrl: MEETING_URL,
      actionLabel: ACTION_LABEL,
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    const subject = SEND ? SUBJECT : `[TEST] ${SUBJECT}`;
    const info = await sendGraphMail(graph, {
      to,
      subject,
      html: rendered.html,
      text: rendered.text,
      fromName: prepared.settings.emailFromName,
      replyTo: prepared.settings.emailFromAddress || graph.sender,
    });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      await tx.emailMessage.create({
        data: {
          organizationId: prepared.org.id,
          toAddress: to,
          template: "contractor-briefing",
          subject,
          status: "SENT",
          idempotencyKey: `contractor-briefing-reminder:${SEND ? "live" : "test"}:${to}:${Date.now()}`,
          providerMessageId: info.providerMessageId,
          attemptCount: 1,
        },
      });
    });
  }

  if (!SEND) {
    const note = `\n\n---\nTEST COPY ONLY. This contractor briefing reminder is ready for ${prepared.recipients.length} contractors. No contractor has been emailed yet.`;
    await sendOne(TEST_TO, note);
    console.log(`OK → ${TEST_TO}`);
    return;
  }

  const results: { to: string; ok: boolean; error?: string }[] = [];
  for (const [index, vendor] of prepared.recipients.entries()) {
    try {
      await sendOne(vendor.email, "");
      results.push({ to: vendor.email, ok: true });
      console.log(`OK → ${vendor.companyName} <${vendor.email}>`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ to: vendor.email, ok: false, error: message });
      console.error(`FAIL → ${vendor.companyName} <${vendor.email}>: ${message}`);
    }
    if ((index + 1) % 15 === 0 && index + 1 < prepared.recipients.length) await sleep(60_000);
  }
  console.log(JSON.stringify({
    sent: results.filter((row) => row.ok).length,
    failed: results.filter((row) => !row.ok).length,
  }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
