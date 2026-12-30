/**
 * Arrival notice: contractors must notify the Exhibition Team at least 24 hours
 * before stand build-up. Contractors for H2-P01 and H3-D01 are excluded.
 *
 * Test copy only:
 *   npx tsx --env-file=.env scripts/send-buildup-notice.ts --test-to=you@example.com
 * Send to contractors after approval:
 *   npx tsx --env-file=.env scripts/send-buildup-notice.ts --send
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const TEST_TO = (process.argv.find((arg) => arg.startsWith("--test-to="))?.slice("--test-to=".length) || "").trim().toLowerCase();
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const TEMPLATE = "buildup-arrival-notice";
const SUBJECT = "Advance notice required before stand build-up – iktva 2027";
const TITLE = "Advance notice required";
const EXCLUDE_STANDS = ["H2-P01", "H3-D01"];
const BODY = [
  "Dear Contractors,",
  "Greetings from the Exhibition Team.",
  "Please be advised that all contractors are required to notify the Exhibition Team at least 24 hours prior to commencing any stand build-up activities on-site.",
  "This advance notification is mandatory to ensure that the necessary arrangements are made and that contractors are accommodated in accordance with the approved build-up schedule.",
  "Please note that failure to provide the required advance notice may result in delays or the inability to accommodate your team at the requested time.",
  "We appreciate your cooperation and strict adherence to this requirement to ensure a smooth and well-coordinated build-up process.",
  "Kind regards,\nExhibition Team",
].join("\n\n");

type Recipient = { id: string; companyName: string; email: string; stands: string[] };

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  if (SEND && TEST_TO) throw new Error("Use either --test-to=... or --send, not both.");
  if (!SEND && !TEST_TO) throw new Error("Pass --test-to=your@email.com for a test copy, or --send.");

  const exclude = new Set(EXCLUDE_STANDS.map(normalizeStandKey));
  const prepared = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const org = await tx.organization.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true, name: true, settings: true } });
    if (!org) throw new Error("Organization not found.");
    const vendors = await tx.vendor.findMany({
      where: { organizationId: org.id, ...ACTIVE_CONTRACTOR },
      orderBy: { companyName: "asc" },
      select: { id: true, companyName: true, email: true, stands: { select: { standNumber: true } } },
    });
    const excluded = vendors.filter((vendor) => vendor.stands.some((stand) => exclude.has(normalizeStandKey(stand.standNumber))));
    const matched = new Set(excluded.flatMap((vendor) => vendor.stands.map((stand) => normalizeStandKey(stand.standNumber))).filter((key) => exclude.has(key)));
    const missing = EXCLUDE_STANDS.filter((stand) => !matched.has(normalizeStandKey(stand)));
    const byEmail = new Map<string, Recipient>();
    for (const vendor of vendors) {
      const email = vendor.email.trim().toLowerCase();
      if (!email.includes("@")) continue;
      if (excluded.some((row) => row.id === vendor.id)) continue;
      const existing = byEmail.get(email);
      const stands = vendor.stands.map((stand) => stand.standNumber);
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
      excluded: excluded.map((vendor) => ({ companyName: vendor.companyName, email: vendor.email, stands: vendor.stands.map((stand) => stand.standNumber) })),
      missing,
      recipients: recipients.filter((row) => !alreadySent.has(row.email)),
      skipped: recipients.filter((row) => alreadySent.has(row.email)).length,
    };
  }, { timeout: 60_000 });

  if (prepared.missing.length) throw new Error(`Excluded stand was not found: ${prepared.missing.join(", ")}`);

  console.log(JSON.stringify({
    mode: SEND ? "SEND_TO_CONTRACTORS" : "TEST_ONLY",
    excluded: prepared.excluded,
    recipients: prepared.recipients.length,
    skipped: prepared.skipped,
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
    const note = `\n\n---\nTEST COPY ONLY. This arrival notice is ready for ${prepared.recipients.length} contractors. H2-P01 and H3-D01 are excluded. No contractor has been emailed yet.`;
    await sendOne(TEST_TO, note);
    console.log(`OK → ${TEST_TO}`);
    return;
  }

  if (!prepared.recipients.length) throw new Error("No contractors to email.");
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
