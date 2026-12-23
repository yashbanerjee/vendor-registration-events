/**
 * Urgent final-deadline reminders, split by the contractor's pending items:
 *  1. Electrical Power Requirement form only
 *  2. 3D Designs only
 *  3. Both
 *
 * Test copies only:
 *   npx tsx --env-file=.env scripts/send-pending-deadline-reminders.ts --test-to=you@example.com
 *
 * Send to contractors after approval:
 *   npx tsx --env-file=.env scripts/send-pending-deadline-reminders.ts --send
 */
import { PrismaClient } from "@prisma/client";
import { matchStandFromFilename, normalizeStandKey } from "@vmp/shared";
import type { EmailTemplateKey } from "../src/jobs/email-catalog";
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
type Stand = { id: string; standNumber: string; sponsorCompanyName: string };

type Target = {
  id: string;
  companyName: string;
  email: string;
  stands: string;
  pendingPowerStands: string;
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
  for (const origin of ["http://127.0.0.1:3001", PUBLIC_ORIGIN]) {
    try {
      const login = await fetch(`${origin}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-requested-with": "vendor-portal" },
        body: JSON.stringify({ email: "admin@projects7.com", password }),
      });
      if (!login.ok) continue;
      const sid = cookieValue(login.headers, "sid");
      const csrf = cookieValue(login.headers, "csrf");
      const file = await fetch(`${origin}/api/v1/pdf-forms/${formId}/file?disposition=attachment`, {
        headers: {
          "x-requested-with": "vendor-portal",
          "x-csrf-token": csrf,
          cookie: `sid=${sid}; csrf=${csrf}`,
        },
      });
      if (!file.ok) continue;
      const buffer = Buffer.from(await file.arrayBuffer());
      if (!buffer.length) continue;
      return { buffer, filename: filename || "Electrical_Power_Supply_Order_Form.pdf" };
    } catch {
      continue;
    }
  }
  return null;
}

function powerCovered(
  stands: Stand[],
  packet: { filename: string; status: string; files: { name: string; filename: string; status: string }[] } | null,
) {
  const covered = new Map<string, string>();
  if (!packet) return covered;
  const options = stands.map((stand) => ({ standNumber: stand.standNumber, sponsorCompanyName: stand.sponsorCompanyName }));
  for (const file of packet.files) {
    if (!file.filename.trim()) continue;
    const matched =
      matchStandFromFilename(file.filename, options) ||
      matchStandFromFilename(file.name || "", options) ||
      options.find((stand) => {
        const sponsorKey = normalizeStandKey(stand.sponsorCompanyName);
        return Boolean(sponsorKey) && normalizeStandKey(file.name || "").includes(sponsorKey);
      }) ||
      null;
    if (!matched) continue;
    const key = normalizeStandKey(matched.standNumber);
    if (!key || covered.has(key)) continue;
    covered.set(key, file.status || packet.status);
  }
  if (packet.filename.trim()) {
    const matched = matchStandFromFilename(packet.filename, options);
    if (matched) {
      const key = normalizeStandKey(matched.standNumber);
      if (key && !covered.has(key)) covered.set(key, packet.status);
    } else if (!covered.size) {
      for (const stand of stands) {
        const key = normalizeStandKey(stand.standNumber);
        if (key && !covered.has(key)) covered.set(key, packet.status);
      }
    }
  }
  return covered;
}

function templateKey(group: Group): EmailTemplateKey {
  if (group === "power") return "power-deadline";
  if (group === "render") return "render-deadline";
  return "power-render-deadline";
}

function itemName(group: Group) {
  if (group === "power") return "Electrical Power Requirement form";
  if (group === "render") return "3D Designs";
  return "3D Designs and Electrical Power Requirement form";
}

function mailCopy(target: Target) {
  const name = itemName(target.group);
  const outstanding =
    target.group === "both"
      ? "your 3D Designs and Electrical Power Requirement form submissions remain outstanding"
      : `your ${name} submission remains outstanding`;
  const lines = [
    `URGENT: FINAL DEADLINE – ${name}`,
    "",
    "Dear Contractors,",
    "",
    `Our records indicate that ${outstanding}.`,
    "",
    "Please be advised that today, 23 December 2026, at 10:00 PM, is the strict and final deadline for submission.",
    "",
    "Failure of submission within the specified deadline may result in approvals not being provided in time.",
    "",
    "Please treat this matter with the utmost urgency. Failure to comply with the deadline may affect your permission to build certificate for your stand's readiness during the exhibition.",
    "",
  ];
  if (target.group === "render") {
    lines.push(`Stand number: ${target.pendingRenderStands || target.stands}`);
    lines.push("");
    lines.push("Please sign in to the contractor portal and upload the 3D Designs for the stand listed above.");
  } else if (target.group === "power") {
    lines.push(`Stand number: ${target.pendingPowerStands || target.stands}`);
    lines.push("");
    lines.push("The blank Electrical Power Supply Order Form is attached. Download it, fill it in for your stand, upload the completed PDF, and press Send.");
    lines.push("");
    lines.push("If you have more than one stand, upload one filled form for each stand and put the stand number in the file name.");
  } else {
    lines.push(`Stand number: ${target.stands}`);
    if (target.pendingRenderStands) lines.push(`3D Designs still needed for: ${target.pendingRenderStands}`);
    if (target.pendingPowerStands) lines.push(`Electrical Power Requirement form still needed for: ${target.pendingPowerStands}`);
    lines.push("");
    lines.push("Please upload the 3D Designs for the stand listed above. The blank Electrical Power Supply Order Form is attached. Download it, fill it in for your stand, upload the completed PDF, and press Send.");
    lines.push("");
    lines.push("If you have more than one stand, upload one filled power form for each stand and put the stand number in the file name.");
  }
  lines.push("");
  lines.push("Thank you");
  return {
    subject: `URGENT: FINAL DEADLINE – ${name}`,
    title: `URGENT: FINAL DEADLINE – ${name}`,
    actionLabel: target.group === "render" ? "Upload 3D Designs" : target.group === "power" ? "Upload filled PDF now" : "Open contractor portal",
    body: lines.join("\n"),
  };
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
          stands: { orderBy: { sortOrder: "asc" }, select: { id: true, standNumber: true, sponsorCompanyName: true } },
          pdfReturns: {
            where: { exhibitionFormId: form.id },
            select: {
              status: true,
              filename: true,
              files: { select: { name: true, filename: true, status: true } },
            },
          },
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
        const stands: Stand[] = vendor.stands.length
          ? vendor.stands
          : vendor.standNumber.split(/[;,]/).map((part) => part.trim()).filter(Boolean).map((standNumber, index) => ({
              id: `legacy-${index}`,
              standNumber,
              sponsorCompanyName: "",
            }));
        const covered = powerCovered(vendor.stands, vendor.pdfReturns[0] ?? null);
        const missingRender: string[] = [];
        const missingPower: string[] = [];
        for (const stand of stands) {
          const assignment =
            vendor.assignments.find((row) => row.vendorStandId && row.vendorStandId === stand.id) ||
            vendor.assignments.find((row) => normalizeStandKey(row.vendorStand?.standNumber || "") === normalizeStandKey(stand.standNumber));
          const hasRender = assignment ? renderAssignments.has(assignment.id) : renderVendors.has(vendor.id);
          if (!hasRender) missingRender.push(stand.standNumber);
          const key = normalizeStandKey(stand.standNumber);
          if ((key ? covered.get(key) : undefined) !== "SUBMITTED") missingPower.push(stand.standNumber);
        }
        const powerPending = missingPower.length > 0;
        const renderPending = missingRender.length > 0;
        if (!powerPending && !renderPending) continue;
        if (!vendor.email.trim()) continue;
        targets.push({
          id: vendor.id,
          companyName: vendor.companyName,
          email: vendor.email.trim(),
          stands: stands.map((stand) => stand.standNumber).join(", "),
          pendingPowerStands: missingPower.join(", "),
          pendingRenderStands: missingRender.join(", "),
          group: powerPending && renderPending ? "both" : powerPending ? "power" : "render",
        });
      }
      return {
        org,
        admin,
        settings: effectiveSettings(parseStored(org.settings)),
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
          pendingPowerStands: row.pendingPowerStands,
          pendingRenderStands: row.pendingRenderStands,
        })),
      },
      null,
      2,
    ),
  );

  if (!pdf) console.log("Blank power PDF was not attached.");

  const results: { group: Group; to: string; ok: boolean; error?: string }[] = [];

  async function sendOne(target: Target, to: string, testNote: string) {
    const key = templateKey(target.group);
    const copy = mailCopy(target);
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
          idempotencyKey: `urgent-deadline:${SEND ? "live" : "test"}:${target.group}:${SEND ? target.id : "sample"}:${Date.now()}`,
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
            action: "exhibition_form.urgent_deadline_reminder_sent",
            resourceType: "vendor",
            resourceId: target.id,
            vendorId: target.id,
            newValue: {
              group: target.group,
              stands: target.stands,
              pendingPowerStands: target.pendingPowerStands,
              pendingRenderStands: target.pendingRenderStands,
            },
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
      const note = `\n\n---\nTEST COPY ONLY. This is the ${itemName(group)} reminder. It is ready for ${count} contractor${count === 1 ? "" : "s"}. Each contractor will receive their own stand number. No contractor has been emailed yet.`;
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
