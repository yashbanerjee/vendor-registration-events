/**
 * Deadline reminders, split by the contractor's pending items:
 *  1. Electrical Power Requirement form only
 *  2. 3D render design only
 *  3. Both
 *
 * Test copies only:
 *   npx tsx --env-file=.env scripts/send-pending-deadline-reminders.ts --test-to=you@example.com
 *
 * Send to contractors after approval:
 *   npx tsx --env-file=.env scripts/send-pending-deadline-reminders.ts --send
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey } from "@vmp/shared";
import { composeEmailTemplate, type EmailTemplateKey } from "../src/jobs/email-catalog";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { render3dFieldIds } from "../src/platform/contractor-report";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const testToArg = process.argv.find((arg) => arg.startsWith("--test-to="));
const TEST_TO = (testToArg?.slice("--test-to=".length) || "").trim().toLowerCase();
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const ACTIVE = { archivedAt: null, hidden: false, status: { not: "ARCHIVED" as const } };

type Group = "power" | "render" | "both";

type Target = {
  id: string;
  companyName: string;
  email: string;
  stands: string;
  pendingRenderStands: string;
  group: Group;
};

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

function templateKey(group: Group): EmailTemplateKey {
  if (group === "power") return "power-deadline";
  if (group === "render") return "render-deadline";
  return "power-render-deadline";
}

function standLine(target: Target) {
  if (target.group === "render") return target.pendingRenderStands || target.stands;
  if (target.group === "both" && target.pendingRenderStands && target.pendingRenderStands !== target.stands) {
    return `${target.stands}\n3D render design still needed for: ${target.pendingRenderStands}`;
  }
  return target.stands;
}

async function main() {
  if (!SEND && !TEST_TO) throw new Error("Pass --test-to=your@email.com for test copies, or --send after approval.");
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
      const versions = await tx.formVersion.findMany({
        where: { organizationId: org.id },
        select: { schema: true },
      });
      const fieldIds = render3dFieldIds(versions.map((row) => row.schema));
      const vendors = await tx.vendor.findMany({
        where: { organizationId: org.id, ...ACTIVE },
        orderBy: { companyName: "asc" },
        select: {
          id: true,
          companyName: true,
          email: true,
          standNumber: true,
          stands: { orderBy: { sortOrder: "asc" }, select: { id: true, standNumber: true } },
          pdfReturns: { where: { exhibitionFormId: form.id }, select: { status: true } },
          assignments: {
            where: { status: { not: "REVOKED" } },
            select: { id: true, vendorStandId: true, vendorStand: { select: { standNumber: true } } },
          },
        },
      });
      const docs = fieldIds.length
        ? await tx.document.findMany({
            where: {
              organizationId: org.id,
              deletedAt: null,
              status: "AVAILABLE",
              fieldId: { in: fieldIds },
              vendor: ACTIVE,
            },
            select: { vendorId: true, assignmentId: true },
          })
        : [];
      const renderAssignments = new Set(docs.map((row) => row.assignmentId).filter((id): id is string => Boolean(id)));
      const renderVendors = new Set(docs.map((row) => row.vendorId));

      const targets: Target[] = [];
      for (const vendor of vendors) {
        const stands = vendor.stands.length
          ? vendor.stands.map((stand) => stand.standNumber)
          : vendor.standNumber.split(/[;,]/).map((part) => part.trim()).filter(Boolean);
        const missingRender = stands.filter((standNumber) => {
          const stand = vendor.stands.find((row) => normalizeStandKey(row.standNumber) === normalizeStandKey(standNumber));
          const assignment =
            vendor.assignments.find((row) => row.vendorStandId && stand && row.vendorStandId === stand.id) ||
            vendor.assignments.find((row) => normalizeStandKey(row.vendorStand?.standNumber || "") === normalizeStandKey(standNumber));
          if (assignment) return !renderAssignments.has(assignment.id);
          return !renderVendors.has(vendor.id);
        });
        const powerPending = (vendor.pdfReturns[0]?.status ?? "AWAITING") !== "SUBMITTED";
        const renderPending = missingRender.length > 0;
        if (!powerPending && !renderPending) continue;
        targets.push({
          id: vendor.id,
          companyName: vendor.companyName,
          email: vendor.email.trim(),
          stands: stands.join(", "),
          pendingRenderStands: missingRender.join(", "),
          group: powerPending && renderPending ? "both" : powerPending ? "power" : "render",
        });
      }
      return {
        org,
        admin,
        settings: effectiveSettings(parseStored(org.settings)),
        templates: parseStored(org.settings).emailTemplates,
        form,
        targets,
      };
    },
    { timeout: 90_000 },
  );

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");

  const pdf = await loadBlankPdf(prepared.form.id, prepared.form.filename);
  const powerUrl = `${PUBLIC_ORIGIN}/vendor?pdf=${prepared.form.id}`;
  const portalUrl = `${PUBLIC_ORIGIN}/vendor`;
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const groups: Group[] = ["power", "render", "both"];

  console.log(
    JSON.stringify(
      {
        mode: SEND ? "SEND_TO_CONTRACTORS" : "TEST_ONLY",
        testTo: TEST_TO || null,
        hasPdfAttachment: Boolean(pdf),
        counts: {
          power: prepared.targets.filter((row) => row.group === "power").length,
          render: prepared.targets.filter((row) => row.group === "render").length,
          both: prepared.targets.filter((row) => row.group === "both").length,
        },
        targets: prepared.targets.map((row) => ({
          group: row.group,
          companyName: row.companyName,
          email: row.email,
          stands: row.stands,
          pendingRenderStands: row.pendingRenderStands,
        })),
      },
      null,
      2,
    ),
  );

  const results: { group: Group; to: string; ok: boolean; error?: string }[] = [];

  async function sendOne(target: Target, to: string, testNote: string) {
    const key = templateKey(target.group);
    const copy = composeEmailTemplate(key, { standNumber: standLine(target), link: target.group === "power" ? powerUrl : portalUrl }, prepared.templates);
    const actionUrl = target.group === "power" ? powerUrl : portalUrl;
    const rendered = renderEmail({
      template: key,
      audience: "vendor",
      organizationName: prepared.org.name,
      title: copy.title,
      body: `${copy.body}${testNote}`,
      actionUrl,
      actionLabel: copy.actionLabel,
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    const attachPdf = target.group !== "render" && pdf;
    const info = await sendGraphMail(graph, {
      to,
      subject: SEND ? copy.subject : `[TEST] ${copy.subject}`,
      html: rendered.html,
      text: rendered.text,
      fromName: prepared.settings.emailFromName,
      replyTo: prepared.settings.emailFromAddress || graph.sender,
      ...(attachPdf ? { attachments: [{ filename: pdf.filename, contentType: "application/pdf", content: pdf.buffer }] } : {}),
    });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      await tx.emailMessage.create({
        data: {
          organizationId: prepared.org.id,
          toAddress: to,
          template: key,
          subject: SEND ? copy.subject : `[TEST] ${copy.subject}`,
          status: "SENT",
          idempotencyKey: `pending-deadline:${SEND ? "live" : "test"}:${target.group}:${SEND ? target.id : "sample"}:${Date.now()}`,
          providerMessageId: info.providerMessageId,
          attemptCount: 1,
        },
      });
      if (SEND) {
        await tx.auditLog.create({
          data: {
            organizationId: prepared.org.id,
            actorId: prepared.admin.id,
            actorRole: "admin",
            action: "exhibition_form.pending_deadline_reminder_sent",
            resourceType: "vendor",
            resourceId: target.id,
            vendorId: target.id,
            newValue: { group: target.group, stands: target.stands, pendingRenderStands: target.pendingRenderStands },
          },
        });
      }
    });
  }

  if (!SEND) {
    for (const group of groups) {
      const sample = prepared.targets.find((row) => row.group === group);
      if (!sample) {
        console.log(`No contractors in ${group}.`);
        continue;
      }
      const count = prepared.targets.filter((row) => row.group === group).length;
      const note = `\n\n---\nTEST COPY ONLY. This is the ${group === "power" ? "Electrical Power Requirement form" : group === "render" ? "3D render design" : "Electrical Power Requirement form and 3D render design"} reminder. It is ready for ${count} contractor${count === 1 ? "" : "s"}. Each contractor will receive their own stand number. No contractor has been emailed yet.`;
      try {
        await sendOne(sample, TEST_TO, note);
        results.push({ group, to: TEST_TO, ok: true });
        console.log(`OK → ${TEST_TO} (${group})`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ group, to: TEST_TO, ok: false, error: message });
        console.error(`FAIL → ${TEST_TO} (${group}): ${message}`);
      }
    }
  } else {
    for (const target of prepared.targets) {
      try {
        await sendOne(target, target.email, "");
        results.push({ group: target.group, to: target.email, ok: true });
        console.log(`OK → ${target.email} (${target.group})`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ group: target.group, to: target.email, ok: false, error: message });
        console.error(`FAIL → ${target.email}: ${message}`);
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
