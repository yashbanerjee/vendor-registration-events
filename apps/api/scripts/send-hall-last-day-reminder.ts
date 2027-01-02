/**
 * Stand build deadline reminder for hall contractors.
 * Recipients are active, visible contractors with at least one H-prefix stand.
 * Tent-only contractors are excluded.
 *
 * Test copy only:
 *   npx tsx --env-file=.env scripts/send-hall-last-day-reminder.ts --test-to=you@example.com
 * Send to hall contractors after approval:
 *   npx tsx --env-file=.env scripts/send-hall-last-day-reminder.ts --send
 */
import { PrismaClient } from "@prisma/client";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const TEST_TO = (process.argv.find((arg) => arg.startsWith("--test-to="))?.slice("--test-to=".length) || "").trim().toLowerCase();
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const TEMPLATE = "hall-build-deadline-reminder";
const SUBJECT = "Stand build deadlines – commence by 10pm tonight – iktva 2027";
const TITLE = "STAND BUILD DEADLINES";
const BODY = [
  "Dear Contractor,",
  "All stand contractors who have not yet commenced their build must commence build activities by 10pm tonight.",
  "Final deadline for all stands to be completed by the 6th of January at 6:00 PM.",
  "Please ensure adequate manpower and resources are in place to meet the deadlines.",
  "Thank you for your cooperation and support.",
  "Best Regards,\nSabrina Yusuf\nExhibition Operations Director",
].join("\n\n");

type Recipient = { id: string; companyName: string; email: string; stands: string[] };

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function standPrefix(stand: string) {
  const key = stand.trim().toUpperCase();
  if (key.startsWith("TE")) return "TE";
  if (key.startsWith("H")) return "H";
  return key.split(/[-_\s]/)[0] || "OTHER";
}

function hasHallStand(stands: string[]) {
  return stands.some((stand) => standPrefix(stand) === "H");
}

async function main() {
  if (SEND && TEST_TO) throw new Error("Use either --test-to=... or --send, not both.");
  if (!SEND && !TEST_TO) throw new Error("Pass --test-to=your@email.com for a test copy, or --send.");

  const prepared = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const org = await tx.organization.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true, name: true, settings: true } });
    if (!org) throw new Error("Organization not found.");
    const vendors = await tx.vendor.findMany({
      where: { organizationId: org.id, ...ACTIVE_CONTRACTOR },
      orderBy: { companyName: "asc" },
      select: { id: true, companyName: true, email: true, stands: { select: { standNumber: true } }, standNumber: true },
    });
    const byEmail = new Map<string, Recipient>();
    let tentOnly = 0;
    for (const vendor of vendors) {
      const stands = (vendor.stands.length ? vendor.stands.map((stand) => stand.standNumber) : [vendor.standNumber]).filter(Boolean);
      if (!hasHallStand(stands)) {
        tentOnly += 1;
        continue;
      }
      const email = vendor.email.trim().toLowerCase();
      if (!email.includes("@")) continue;
      const existing = byEmail.get(email);
      if (existing) existing.stands.push(...stands);
      else byEmail.set(email, { id: vendor.id, companyName: vendor.companyName, email, stands });
    }
    const alreadySent = SEND
      ? new Set(
          (
            await tx.emailMessage.findMany({
              where: { template: TEMPLATE, status: "SENT", subject: SUBJECT },
              select: { toAddress: true },
            })
          ).map((row) => row.toAddress.trim().toLowerCase()),
        )
      : new Set<string>();
    const recipients = [...byEmail.values()];
    return {
      org,
      settings: effectiveSettings(parseStored(org.settings)),
      tentOnly,
      recipients: recipients.filter((row) => !alreadySent.has(row.email)),
      skipped: recipients.filter((row) => alreadySent.has(row.email)).length,
    };
  }, { timeout: 60_000 });

  console.log(JSON.stringify({
    mode: SEND ? "SEND_TO_HALL_CONTRACTORS" : "TEST_ONLY",
    hallContractors: prepared.recipients.length + prepared.skipped,
    recipients: prepared.recipients.length,
    skipped: prepared.skipped,
    tentOnlyExcluded: prepared.tentOnly,
    subject: SUBJECT,
  }, null, 2));

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);

  async function sendOne(to: string, testNote: string) {
    const rendered = renderEmail({
      template: TEMPLATE,
      audience: "vendor",
      organizationName: prepared.org.name,
      title: TITLE,
      body: `${BODY}${testNote}`,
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
          template: TEMPLATE,
          subject,
          status: "SENT",
          idempotencyKey: `${TEMPLATE}:${SEND ? "live" : "test"}:${to}:${Date.now()}`,
          providerMessageId: info.providerMessageId,
          attemptCount: 1,
        },
      });
    });
  }

  if (!SEND) {
    const note = `\n\n---\nTEST COPY ONLY. This stand build deadline reminder is ready for ${prepared.recipients.length} hall contractors. Tent-only contractors are not included. No contractor has been emailed yet.`;
    await sendOne(TEST_TO, note);
    console.log(`OK → ${TEST_TO}`);
    return;
  }

  if (!prepared.recipients.length) throw new Error("No hall contractors to email.");
  const failed: string[] = [];
  let ok = 0;
  for (const [index, recipient] of prepared.recipients.entries()) {
    try {
      await sendOne(recipient.email, "");
      ok += 1;
      console.log(`OK → ${recipient.companyName} <${recipient.email}>`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push(`${recipient.companyName}: ${message}`);
      console.error(`FAIL → ${recipient.companyName} <${recipient.email}>: ${message}`);
    }
    if ((index + 1) % 15 === 0 && index + 1 < prepared.recipients.length) await sleep(60_000);
  }
  console.log(JSON.stringify({ sent: ok, failed }, null, 2));
  if (failed.length) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
