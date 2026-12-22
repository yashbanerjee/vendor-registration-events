/**
 * Reminder for contractors who have not submitted the Electrical Power Requirement form.
 *
 * Test copy only:
 *   npx tsx --env-file=.env scripts/send-power-deadline-reminder.ts --test-to=you@example.com
 *
 * Send to those contractors after approval:
 *   npx tsx --env-file=.env scripts/send-power-deadline-reminder.ts --send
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
const ACTIVE = { archivedAt: null, hidden: false, status: { not: "ARCHIVED" as const } };

function cookieValue(headers: Headers, name: string) {
  const raw = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  for (const row of raw) {
    const part = row.split(";")[0] ?? "";
    if (part.startsWith(`${name}=`)) return part.slice(name.length + 1);
  }
  return "";
}

async function loadBlankPdf(formId: string, filename: string) {
  const password = process.env.SEED_ADMIN_PASSWORD ?? "";
  if (!password) return null;
  const login = await fetch("http://127.0.0.1:3001/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", "x-requested-with": "vendor-portal" },
    body: JSON.stringify({ email: "admin@projects7.com", password }),
  });
  if (!login.ok) return null;
  const sid = cookieValue(login.headers, "sid");
  const csrf = cookieValue(login.headers, "csrf");
  const file = await fetch(`http://127.0.0.1:3001/api/v1/pdf-forms/${formId}/file?disposition=attachment`, {
    headers: {
      "x-requested-with": "vendor-portal",
      "x-csrf-token": csrf,
      cookie: `sid=${sid}; csrf=${csrf}`,
    },
  });
  if (!file.ok) return null;
  const buffer = Buffer.from(await file.arrayBuffer());
  if (!buffer.length) return null;
  return { buffer, filename: filename || "Electrical_Power_Supply_Order_Form.pdf" };
}

function mailBody(stands: string, testNote: string) {
  return [
    "Dear Contractors,",
    "",
    "This is a reminder that you have not submitted your Electrical Power Requirement form.",
    "",
    "Tomorrow, 23 December 2026 at 10:00 AM, is the deadline to submit. After that, if the form is submitted, we are not able to provide you with an electric connection.",
    "",
    "Please download the Electrical Power Supply Order Form, fill it in for your stand, upload the completed PDF, and press Send before the deadline.",
    stands ? `Stand number: ${stands}` : "",
    "If you have more than one stand, upload one filled form for each stand and put the stand number in the file name.",
    "",
    "Thank you.",
    "",
    "Exhibition Administration Team",
    "iktva 2027",
    testNote,
  ]
    .filter((line, index, lines) => line !== "" || lines[index - 1] !== "")
    .join("\n");
}

async function main() {
  if (!SEND && !TEST_TO) throw new Error("Pass --test-to=your@email.com for a test copy, or --send after approval.");
  if (SEND && TEST_TO) throw new Error("Use either --test-to=... or --send, not both.");

  const prepared = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const org = await tx.organization.findFirst({
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true, settings: true },
      });
      if (!org) throw new Error("No organization found.");
      const admin = await tx.user.findFirst({
        where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
        select: { id: true },
        orderBy: { createdAt: "asc" },
      });
      if (!admin) throw new Error("No admin user found.");
      const form = await tx.exhibitionForm.findFirst({
        where: {
          organizationId: org.id,
          name: { contains: "Power", mode: "insensitive" },
          exhibition: { status: { not: "ARCHIVED" } },
        },
        select: { id: true, name: true, filename: true },
        orderBy: { createdAt: "desc" },
      });
      if (!form) throw new Error("Electrical Power form was not found.");
      const vendors = await tx.vendor.findMany({
        where: { organizationId: org.id, ...ACTIVE },
        orderBy: { companyName: "asc" },
        select: {
          id: true,
          companyName: true,
          contactName: true,
          email: true,
          standNumber: true,
          stands: { orderBy: { sortOrder: "asc" }, select: { standNumber: true } },
          pdfReturns: {
            where: { exhibitionFormId: form.id },
            select: { status: true },
          },
        },
      });
      const missing = vendors
        .filter((vendor) => (vendor.pdfReturns[0]?.status ?? "AWAITING") !== "SUBMITTED")
        .map((vendor) => ({
          id: vendor.id,
          companyName: vendor.companyName,
          contactName: vendor.contactName,
          email: vendor.email.trim(),
          stands:
            vendor.stands.map((stand) => stand.standNumber).filter(Boolean).join(", ") || vendor.standNumber || "",
          status: vendor.pdfReturns[0]?.status ?? "NO_RETURN",
        }));
      return { org, admin, settings: effectiveSettings(parseStored(org.settings)), form, missing };
    },
    { timeout: 90_000 },
  );

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  if (!prepared.missing.length) throw new Error("Every active contractor has submitted the power form.");

  const pdf = await loadBlankPdf(prepared.form.id, prepared.form.filename);
  const uploadUrl = `${PUBLIC_ORIGIN}/vendor?pdf=${prepared.form.id}`;
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const subjectLive = "Reminder: Electrical Power Requirement form deadline tomorrow at 10:00 AM";

  console.log(
    JSON.stringify(
      {
        mode: SEND ? "SEND_TO_CONTRACTORS" : "TEST_ONLY",
        testTo: TEST_TO || null,
        missingCount: prepared.missing.length,
        hasPdfAttachment: Boolean(pdf),
        uploadUrl,
        targets: prepared.missing.map((row) => ({
          companyName: row.companyName,
          email: row.email,
          stands: row.stands,
          status: row.status,
        })),
      },
      null,
      2,
    ),
  );

  const results: { to: string; ok: boolean; error?: string }[] = [];

  if (!SEND) {
    const sample = prepared.missing[0]!;
    const body = mailBody(
      sample.stands,
      `\n\n---\nTEST COPY ONLY. This reminder is ready for ${prepared.missing.length} contractors who have not submitted the Electrical Power Requirement form. No contractor has been emailed yet.`,
    );
    const rendered = renderEmail({
      template: "packet-urgent",
      audience: "vendor",
      organizationName: prepared.org.name,
      title: "Electrical Power Requirement form deadline",
      body,
      actionUrl: uploadUrl,
      actionLabel: "Upload filled PDF now",
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    const subject = `[TEST] ${subjectLive}`;
    const info = await sendGraphMail(graph, {
      to: TEST_TO,
      subject,
      html: rendered.html,
      text: rendered.text,
      fromName: prepared.settings.emailFromName,
      replyTo: prepared.settings.emailFromAddress || graph.sender,
      ...(pdf ? { attachments: [{ filename: pdf.filename, contentType: "application/pdf", content: pdf.buffer }] } : {}),
    });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      await tx.emailMessage.create({
        data: {
          organizationId: prepared.org.id,
          toAddress: TEST_TO,
          template: "packet-urgent",
          subject,
          status: "SENT",
          idempotencyKey: `power-deadline-reminder:test:${Date.now()}`,
          providerMessageId: info.providerMessageId,
          attemptCount: 1,
        },
      });
    });
    results.push({ to: TEST_TO, ok: true });
    console.log(`OK → ${TEST_TO}`);
  } else {
    for (const vendor of prepared.missing) {
      const body = mailBody(vendor.stands, "");
      const rendered = renderEmail({
        template: "packet-urgent",
        audience: "vendor",
        organizationName: prepared.org.name,
        title: "Electrical Power Requirement form deadline",
        body,
        actionUrl: uploadUrl,
        actionLabel: "Upload filled PDF now",
        fromAddress: graph.sender,
        logoUrl: logo,
      });
      try {
        const info = await sendGraphMail(graph, {
          to: vendor.email,
          subject: subjectLive,
          html: rendered.html,
          text: rendered.text,
          fromName: prepared.settings.emailFromName,
          replyTo: prepared.settings.emailFromAddress || graph.sender,
          ...(pdf ? { attachments: [{ filename: pdf.filename, contentType: "application/pdf", content: pdf.buffer }] } : {}),
        });
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
          await tx.emailMessage.create({
            data: {
              organizationId: prepared.org.id,
              toAddress: vendor.email,
              template: "packet-urgent",
              subject: subjectLive,
              status: "SENT",
              idempotencyKey: `power-deadline-reminder:live:${vendor.id}:${Date.now()}`,
              providerMessageId: info.providerMessageId,
              attemptCount: 1,
            },
          });
          await tx.auditLog.create({
            data: {
              organizationId: prepared.org.id,
              actorId: prepared.admin.id,
              actorRole: "admin",
              action: "exhibition_form.power_deadline_reminder_sent",
              resourceType: "exhibition_form",
              resourceId: prepared.form.id,
              vendorId: vendor.id,
              newValue: { stands: vendor.stands, status: vendor.status },
            },
          });
        });
        results.push({ to: vendor.email, ok: true });
        console.log(`OK → ${vendor.email}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ to: vendor.email, ok: false, error: message });
        console.error(`FAIL → ${vendor.email}: ${message}`);
      }
    }
  }

  console.log(JSON.stringify({ sent: results.filter((row) => row.ok).length, failed: results.filter((row) => !row.ok).length, results }, null, 2));
  if (!SEND) console.log("\nTest only. Contractor mail waits for approval.");
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
