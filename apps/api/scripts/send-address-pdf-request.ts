/**
 * Ask contractors on the listed stands to upload their National Address PDF.
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/send-address-pdf-request.ts
 * Test copy only:
 *   npx tsx --env-file=.env scripts/send-address-pdf-request.ts --test-to=you@example.com
 * Send to contractors after approval:
 *   npx tsx --env-file=.env scripts/send-address-pdf-request.ts --send
 */
import { PrismaClient } from "@prisma/client";
import { ADDRESS_PDF_KEY, ADDRESS_PDF_REQUIRED_STANDS, formSchemaDefinition, normalizeStandKey } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const TEST_TO = (process.argv.find((arg) => arg.startsWith("--test-to="))?.slice("--test-to=".length) || "").trim().toLowerCase();
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const TEMPLATE = "address-pdf-request";
const SUBJECT = "Action required: Upload your National Address PDF – iktva 2027";
const TITLE = "Upload your National Address PDF";
const ACTION_LABEL = "Open your form";

type StandTarget = {
  standNumber: string;
  assignmentId: string;
  uploaded: boolean;
};

type Recipient = {
  email: string;
  contactName: string;
  companyName: string;
  stands: StandTarget[];
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasUpload(value: unknown) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && (value as { documentId?: string }).documentId);
}

function standLabel(stands: StandTarget[]) {
  const numbers = stands.map((stand) => stand.standNumber);
  if (numbers.length === 1) return `stand ${numbers[0]}`;
  if (numbers.length === 2) return `stands ${numbers[0]} and ${numbers[1]}`;
  return `stands ${numbers.slice(0, -1).join(", ")}, and ${numbers[numbers.length - 1]}`;
}

function formLink(recipient: Recipient) {
  if (recipient.stands.length === 1) return `${PUBLIC_ORIGIN}/vendor/assignments/${recipient.stands[0].assignmentId}`;
  return `${PUBLIC_ORIGIN}/vendor`;
}

function mailBody(recipient: Recipient) {
  const greeting = recipient.contactName.trim() ? `Dear ${recipient.contactName.trim()},` : "Dear Contractor,";
  const fieldLine =
    recipient.stands.length === 1
      ? "Please open the form and upload your National Address as a PDF in the Address PDF field."
      : "Please open each stand form and upload your National Address as a PDF in the Address PDF field.";
  return [
    greeting,
    `Please upload your National Address for ${standLabel(recipient.stands)}.`,
    fieldLine,
    "This upload is mandatory for your stand.",
    `Open your form here:\n${formLink(recipient)}`,
    "Sign in with your contractor account, upload the PDF, and submit the form if it is still open.",
    "iktva 2027",
  ].join("\n\n");
}

async function main() {
  if (SEND && TEST_TO) throw new Error("Use either --test-to=... or --send, not both.");

  const prepared = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const org = await tx.organization.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true, name: true, settings: true } });
    if (!org) throw new Error("Organization not found.");

    const version = await tx.formVersion.findFirst({
      where: { template: { organizationId: org.id, archivedAt: null, name: { equals: "Mandatory design documents", mode: "insensitive" } } },
      orderBy: { versionNumber: "desc" },
      select: { schema: true },
    });
    if (!version) throw new Error("Mandatory design documents form was not found.");
    const schema = formSchemaDefinition.parse(version.schema);
    const pdf = schema.fields.find((field) => field.key === ADDRESS_PDF_KEY);
    if (!pdf) throw new Error("Address PDF field is missing from the form.");

    const wanted = new Set(ADDRESS_PDF_REQUIRED_STANDS.map(normalizeStandKey));
    const stands = await tx.vendorStand.findMany({
      where: { vendor: { organizationId: org.id, ...ACTIVE_CONTRACTOR } },
      select: {
        standNumber: true,
        vendor: { select: { companyName: true, contactName: true, email: true } },
        assignments: {
          where: { status: { not: "REVOKED" } },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: {
            id: true,
            submission: { select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } } },
          },
        },
      },
    });

    const matched = new Set<string>();
    const byEmail = new Map<string, Recipient>();
    const skipped: string[] = [];
    for (const stand of stands) {
      const key = normalizeStandKey(stand.standNumber);
      if (!wanted.has(key)) continue;
      matched.add(key);
      const assignment = stand.assignments[0];
      const email = stand.vendor.email.trim().toLowerCase();
      if (!assignment || !email.includes("@")) {
        skipped.push(`${stand.standNumber} ${stand.vendor.companyName}`);
        continue;
      }
      const values = (assignment.submission?.revisions[0]?.data ?? {}) as Record<string, unknown>;
      const target: StandTarget = {
        standNumber: stand.standNumber.trim(),
        assignmentId: assignment.id,
        uploaded: hasUpload(values[pdf.id]),
      };
      const existing = byEmail.get(email);
      if (existing) existing.stands.push(target);
      else {
        byEmail.set(email, {
          email,
          contactName: stand.vendor.contactName,
          companyName: stand.vendor.companyName,
          stands: [target],
        });
      }
    }

    const missing = ADDRESS_PDF_REQUIRED_STANDS.filter((stand) => !matched.has(normalizeStandKey(stand)));
    const recipients = [...byEmail.values()]
      .map((recipient) => ({
        ...recipient,
        stands: recipient.stands.sort((left, right) => left.standNumber.localeCompare(right.standNumber)),
      }))
      .sort((left, right) => left.companyName.localeCompare(right.companyName) || left.email.localeCompare(right.email));

    return {
      org,
      settings: effectiveSettings(parseStored(org.settings)),
      recipients,
      missing,
      skipped,
      alreadyUploaded: recipients.flatMap((recipient) => recipient.stands.filter((stand) => stand.uploaded).map((stand) => stand.standNumber)),
    };
  }, { timeout: 60_000 });

  console.log(JSON.stringify({
    mode: SEND ? "SEND" : TEST_TO ? `TEST -> ${TEST_TO}` : "PREVIEW",
    listedStands: ADDRESS_PDF_REQUIRED_STANDS.length,
    emails: prepared.recipients.length,
    missingStands: prepared.missing,
    skipped: prepared.skipped,
    alreadyUploaded: prepared.alreadyUploaded,
    sample: prepared.recipients.slice(0, 8).map((recipient) => ({
      company: recipient.companyName,
      email: recipient.email,
      stands: recipient.stands.map((stand) => stand.standNumber),
      link: formLink(recipient),
    })),
  }, null, 2));

  if (!SEND && !TEST_TO) {
    console.log("\nPreview only. Re-run with --test-to=... or --send.");
    return;
  }
  if (prepared.missing.length) throw new Error(`No active contractor matched: ${prepared.missing.join(", ")}`);
  if (!prepared.recipients.length) throw new Error("No contractors to email.");

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);

  async function sendOne(recipient: Recipient, to: string, testNote: string) {
    const link = formLink(recipient);
    const rendered = renderEmail({
      template: TEMPLATE,
      audience: "vendor",
      organizationName: prepared.org.name,
      title: TITLE,
      body: `${mailBody(recipient)}${testNote}`,
      actionUrl: link,
      actionLabel: ACTION_LABEL,
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    const subject = SEND ? SUBJECT : `[TEST for ${recipient.email}] ${SUBJECT}`;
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
    const sample = prepared.recipients[0];
    const note = `\n\n---\nTEST COPY ONLY. This National Address PDF request is ready for ${prepared.recipients.length} contractor emails covering ${ADDRESS_PDF_REQUIRED_STANDS.length} stands. No contractor has been emailed yet.`;
    await sendOne(sample, TEST_TO, note);
    console.log(`OK → ${TEST_TO}`);
    return;
  }

  const results: { email: string; ok: boolean; error?: string }[] = [];
  for (const [index, recipient] of prepared.recipients.entries()) {
    try {
      await sendOne(recipient, recipient.email, "");
      results.push({ email: recipient.email, ok: true });
      console.log(`OK → ${recipient.companyName} <${recipient.email}> ${recipient.stands.map((stand) => stand.standNumber).join(", ")}`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ email: recipient.email, ok: false, error: message });
      console.error(`FAIL → ${recipient.companyName} <${recipient.email}>: ${message}`);
    }
    if ((index + 1) % 15 === 0 && index + 1 < prepared.recipients.length) await sleep(60_000);
  }
  console.log(JSON.stringify({
    sent: results.filter((row) => row.ok).length,
    failed: results.filter((row) => !row.ok).length,
    failures: results.filter((row) => !row.ok),
  }, null, 2));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
