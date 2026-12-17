/**
 * Send reminders to:
 *  1) contractors who have not submitted the main form (INVITED / IN_PROGRESS)
 *  2) contractors who have not uploaded/updated the Electrical Power Supply Order
 *     (skips anyone who already uploaded the Power Orders PDF or filled the form field)
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/send-pending-reminders.ts
 *
 * Send:
 *   npx tsx --env-file=.env scripts/send-pending-reminders.ts --send
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
import { randomToken, sha256 } from "../src/common/crypto";
import { composeEmailTemplate } from "../src/jobs/email-catalog";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const rawOrigin = (process.env.SAMPLE_MAIL_ORIGIN || process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(/\/$/, "");
const PUBLIC_ORIGIN = /localhost|127\.0\.0\.1/i.test(rawOrigin) ? "https://iktva.raa-controldeck.com" : rawOrigin;
const FORM_NAME = "Electrical Power Supply Order Form";
const POWER_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);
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

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasUpload(value: unknown): boolean {
  if (!value) return false;
  if (Array.isArray(value)) return value.some(hasUpload);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.documentId === "string" && record.documentId) return true;
    return Object.values(record).some(hasUpload);
  }
  return false;
}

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
    { timeout: 180_000 },
  );
}

async function main() {
  const pdf = loadPdf();
  const prepared = await withBypass(async (tx) => {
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
    const settings = effectiveSettings(parseStored(org.settings));
    const invitationHours = settings.invitationTtlHours;

    const incomplete = await tx.formAssignment.findMany({
      where: {
        organizationId: org.id,
        status: { in: ["INVITED", "IN_PROGRESS"] },
        vendor: { archivedAt: null, hidden: false, status: { in: ["ACTIVE", "INVITED"] } },
        exhibition: { status: { not: "ARCHIVED" } },
      },
      select: {
        id: true,
        status: true,
        deadline: true,
        updatedAt: true,
        vendor: {
          select: {
            id: true,
            email: true,
            companyName: true,
            reference: true,
            users: { select: { id: true }, take: 1 },
          },
        },
        exhibition: { select: { name: true } },
        formVersion: { select: { template: { select: { name: true } }, schema: true } },
        submission: {
          select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } },
        },
      },
      orderBy: [{ updatedAt: "desc" }],
    });

    // One form reminder per contractor email (use the most recently updated incomplete assignment).
    const formByEmail = new Map<string, (typeof incomplete)[number]>();
    for (const row of incomplete) {
      const key = row.vendor.email.trim().toLowerCase();
      if (!key) continue;
      if (!formByEmail.has(key)) formByEmail.set(key, row);
    }

    const powerForm = await tx.exhibitionForm.findFirst({
      where: {
        organizationId: org.id,
        name: { contains: "Power", mode: "insensitive" },
        exhibition: { status: { not: "ARCHIVED" } },
      },
      select: { id: true, name: true, exhibition: { select: { id: true, name: true } } },
      orderBy: { createdAt: "desc" },
    });

    const vendors = await tx.vendor.findMany({
      where: { organizationId: org.id, archivedAt: null, hidden: false },
      select: {
        id: true,
        email: true,
        companyName: true,
        users: { select: { id: true }, take: 1 },
      },
      orderBy: { companyName: "asc" },
    });

    const returns = powerForm
      ? await tx.exhibitionFormReturn.findMany({
          where: { organizationId: org.id, exhibitionFormId: powerForm.id },
          select: {
            vendorId: true,
            status: true,
            storageKey: true,
            filename: true,
            files: { select: { storageKey: true, filename: true } },
          },
        })
      : [];

    const uploadedReturnVendorIds = new Set(
      returns
        .filter((row) => {
          const hasReturnFile = Boolean(row.storageKey && row.filename);
          const hasChildFile = row.files.some((file) => Boolean(file.storageKey && file.filename));
          return hasReturnFile || hasChildFile || row.status === "SUBMITTED";
        })
        .map((row) => row.vendorId),
    );

    // Also treat the in-form electrical power order upload as "already updated".
    const fieldUploadedVendorIds = new Set<string>();
    for (const row of incomplete) {
      const parsed = formSchemaDefinition.safeParse(row.formVersion.schema);
      if (!parsed.success) continue;
      const fieldIds = parsed.data.fields.filter((field) => POWER_KEYS.has(field.key)).map((field) => field.id);
      if (!fieldIds.length) continue;
      const raw = row.submission?.revisions[0]?.data;
      const values = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      if (fieldIds.some((id) => hasUpload(values[id]))) fieldUploadedVendorIds.add(row.vendor.id);
    }

    // Check submitted assignments too for the in-form power upload.
    const submitted = await tx.formAssignment.findMany({
      where: {
        organizationId: org.id,
        status: {
          in: [
            "SUBMITTED_PENDING_REVIEW",
            "RESUBMITTED_PENDING_REVIEW",
            "CORRECTION_REQUESTED",
            "APPROVED",
            "REJECTED",
          ],
        },
        vendor: { archivedAt: null, hidden: false },
      },
      select: {
        vendorId: true,
        formVersion: { select: { schema: true } },
        submission: {
          select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } },
        },
      },
      take: 500,
    });
    for (const row of submitted) {
      const parsed = formSchemaDefinition.safeParse(row.formVersion.schema);
      if (!parsed.success) continue;
      const fieldIds = parsed.data.fields.filter((field) => POWER_KEYS.has(field.key)).map((field) => field.id);
      if (!fieldIds.length) continue;
      const raw = row.submission?.revisions[0]?.data;
      const values = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      if (fieldIds.some((id) => hasUpload(values[id]))) fieldUploadedVendorIds.add(row.vendorId);
    }

    const powerTargets = vendors.filter(
      (vendor) => !uploadedReturnVendorIds.has(vendor.id) && !fieldUploadedVendorIds.has(vendor.id),
    );

    return {
      org,
      admin,
      settings,
      invitationHours,
      formTargets: [...formByEmail.values()],
      powerForm,
      powerTargets,
      skippedPowerBecauseUploaded: uploadedReturnVendorIds.size,
      skippedPowerBecauseFormField: fieldUploadedVendorIds.size,
    };
  });

  console.log(
    JSON.stringify(
      {
        mode: SEND ? "SEND" : "PREVIEW",
        organization: prepared.org.name,
        formReminders: prepared.formTargets.length,
        powerReminders: prepared.powerTargets.length,
        skippedPowerPdfUploaded: prepared.skippedPowerBecauseUploaded,
        skippedPowerFormFieldUpdated: prepared.skippedPowerBecauseFormField,
        hasPowerPdfAttachment: Boolean(pdf),
        formSample: prepared.formTargets.slice(0, 5).map((row) => ({
          email: row.vendor.email,
          company: row.vendor.companyName,
          status: row.status,
        })),
        powerSample: prepared.powerTargets.slice(0, 5).map((row) => ({
          email: row.email,
          company: row.companyName,
        })),
      },
      null,
      2,
    ),
  );

  if (!SEND) {
    console.log("\nPreview only. Re-run with --send to email contractors.");
    return;
  }

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const templates = parseStored(prepared.org.settings).emailTemplates;

  const formResults: { email: string; company: string; ok: boolean; error?: string }[] = [];
  for (const row of prepared.formTargets) {
    try {
      const token = randomToken();
      const expiresAt = new Date(Date.now() + prepared.invitationHours * 60 * 60 * 1000);
      await withBypass(async (tx) => {
        await tx.invitation.updateMany({
          where: { assignmentId: row.id, purpose: "FORM_ASSIGNMENT", usedAt: null, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        await tx.invitation.create({
          data: {
            organizationId: prepared.org.id,
            purpose: "FORM_ASSIGNMENT",
            email: row.vendor.email,
            tokenHash: sha256(token),
            vendorId: row.vendor.id,
            assignmentId: row.id,
            expiresAt,
            createdById: prepared.admin.id,
          },
        });
      });

      const link = `${PUBLIC_ORIGIN}/invite/${token}`;
      const deadline = row.deadline
        ? row.deadline.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
        : "the submission deadline";
      const vars = {
        companyName: row.vendor.companyName,
        formName: row.formVersion.template.name,
        exhibitionName: row.exhibition.name,
        deadline,
        intro: "This is a friendly reminder that your contractor submission is still pending.",
        link,
        invitationHours: prepared.invitationHours,
      };
      const copy = composeEmailTemplate("reminder", vars, templates);
      const rendered = renderEmail({
        template: "reminder",
        audience: "vendor",
        organizationName: prepared.org.name,
        title: copy.title,
        body: copy.body,
        actionUrl: link,
        actionLabel: copy.actionLabel,
        fromAddress: graph.sender,
        logoUrl: logo,
      });
      const info = await sendGraphMail(graph, {
        to: row.vendor.email,
        subject: copy.subject,
        html: rendered.html,
        text: rendered.text,
        fromName: prepared.settings.emailFromName,
        replyTo: prepared.settings.emailFromAddress || graph.sender,
      });
      await withBypass(async (tx) => {
        await tx.emailMessage.create({
          data: {
            organizationId: prepared.org.id,
            toAddress: row.vendor.email,
            template: "reminder",
            subject: copy.subject,
            status: "SENT",
            idempotencyKey: `bulk-reminder:${row.id}:${Date.now()}`,
            providerMessageId: info.providerMessageId,
            attemptCount: 1,
          },
        });
        await tx.auditLog.create({
          data: {
            organizationId: prepared.org.id,
            actorId: prepared.admin.id,
            actorRole: "admin",
            action: "reminder.sent",
            resourceType: "assignment",
            resourceId: row.id,
            vendorId: row.vendor.id,
            newValue: { source: "send-pending-reminders" },
          },
        });
      });
      formResults.push({ email: row.vendor.email, company: row.vendor.companyName, ok: true });
      console.log(`Form reminder OK: ${row.vendor.email}`);
      await sleep(350);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      formResults.push({ email: row.vendor.email, company: row.vendor.companyName, ok: false, error: message });
      console.error(`Form reminder FAIL: ${row.vendor.email}: ${message}`);
    }
  }

  const powerResults: { email: string; company: string; ok: boolean; error?: string }[] = [];
  if (!prepared.powerForm) {
    console.log("No Electrical Power form found — skipping power reminders.");
  } else {
    const uploadUrl = `${PUBLIC_ORIGIN}/vendor?pdf=${prepared.powerForm.id}`;
    for (const vendor of prepared.powerTargets) {
      try {
        const vars = {
          companyName: vendor.companyName,
          exhibitionName: prepared.powerForm.exhibition.name,
          formName: prepared.powerForm.name || FORM_NAME,
        };
        const copy = composeEmailTemplate("packet-urgent", vars, templates);
        const rendered = renderEmail({
          template: "packet-urgent",
          audience: "vendor",
          organizationName: prepared.org.name,
          title: copy.title,
          body: copy.body,
          actionUrl: uploadUrl,
          actionLabel: copy.actionLabel,
          fromAddress: graph.sender,
          logoUrl: logo,
        });
        const info = await sendGraphMail(graph, {
          to: vendor.email,
          subject: copy.subject,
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
              toAddress: vendor.email,
              template: "packet-urgent",
              subject: copy.subject,
              status: "SENT",
              idempotencyKey: `bulk-power-reminder:${vendor.id}:${Date.now()}`,
              providerMessageId: info.providerMessageId,
              attemptCount: 1,
            },
          });
          await tx.auditLog.create({
            data: {
              organizationId: prepared.org.id,
              actorId: prepared.admin.id,
              actorRole: "admin",
              action: "exhibition_form.power_reminder_sent",
              resourceType: "exhibition_form",
              resourceId: prepared.powerForm!.id,
              vendorId: vendor.id,
              newValue: { source: "send-pending-reminders", skippedIfUploaded: true },
            },
          });
        });
        powerResults.push({ email: vendor.email, company: vendor.companyName, ok: true });
        console.log(`Power reminder OK: ${vendor.email}`);
        await sleep(350);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        powerResults.push({ email: vendor.email, company: vendor.companyName, ok: false, error: message });
        console.error(`Power reminder FAIL: ${vendor.email}: ${message}`);
      }
    }
  }

  console.log(
    JSON.stringify(
      {
        formSent: formResults.filter((row) => row.ok).length,
        formFailed: formResults.filter((row) => !row.ok).length,
        powerSent: powerResults.filter((row) => row.ok).length,
        powerFailed: powerResults.filter((row) => !row.ok).length,
        formFailures: formResults.filter((row) => !row.ok),
        powerFailures: powerResults.filter((row) => !row.ok),
      },
      null,
      2,
    ),
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
