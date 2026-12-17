/**
 * Reminder / correction request for contractors who already submitted Mandatory design documents
 * but still need the 3 additional details:
 *   1. National Address
 *   2. VAT Certificate
 *   3. Contractor Access Form 2
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/send-additional-details-reminder.ts
 *
 * Test one copy:
 *   npx tsx --env-file=.env scripts/send-additional-details-reminder.ts --test-to=you@example.com
 *
 * Send to all matching contractors:
 *   npx tsx --env-file=.env scripts/send-additional-details-reminder.ts --send
 */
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
const testToArg = process.argv.find((arg) => arg.startsWith("--test-to="));
const TEST_TO = (testToArg?.slice("--test-to=".length) || "").trim().toLowerCase();

const FORM_NAME = "Mandatory design documents";
const DETAIL_KEYS = [
  { key: "national_address", label: "National Address", note: "Please enter your National Address." },
  { key: "vat_certificate", label: "VAT Certificate", note: "Please upload your VAT Certificate as a PDF." },
  {
    key: "contractor_access_form_excel",
    label: "Contractor Access Form 2",
    note: "Please download Contractor Access Form 2 (Excel), complete it, and upload the filled file.",
  },
] as const;

const SUBMITTED_STATUSES = [
  "SUBMITTED_PENDING_REVIEW",
  "RESUBMITTED_PENDING_REVIEW",
  "APPROVED",
  "CORRECTION_REQUESTED",
] as const;

const rawOrigin = (process.env.SAMPLE_MAIL_ORIGIN || process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(
  /\/$/,
  "",
);
const PUBLIC_ORIGIN = /localhost|127\.0\.0\.1/i.test(rawOrigin) ? "https://iktva.raa-controldeck.com" : rawOrigin;

const INTRO =
  "Three additional details are now required on your Mandatory design documents submission. Please complete the items listed below and resubmit as soon as possible.";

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

function hasText(value: unknown): boolean {
  return typeof value === "string" && Boolean(value.trim());
}

function valuePresent(key: string, value: unknown) {
  if (key === "national_address") return hasText(value);
  return hasUpload(value);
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
  if (SEND && TEST_TO) throw new Error("Use either --test-to=... or --send, not both.");

  const prepared = await withBypass(async (tx) => {
    const org = await tx.organization.findFirst({
      orderBy: { createdAt: "asc" },
      select: { id: true, name: true, settings: true },
    });
    if (!org) throw new Error("No organization found.");
    const admin = await tx.user.findFirst({
      where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
      select: { id: true, email: true },
      orderBy: { createdAt: "asc" },
    });
    if (!admin) throw new Error("No admin user found.");

    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      select: {
        id: true,
        name: true,
        versions: {
          orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }],
          take: 1,
          select: { id: true, schema: true, template: { select: { name: true } } },
        },
      },
    });
    if (!form?.versions[0]) throw new Error(`${FORM_NAME} was not found.`);
    const version = form.versions[0];
    const schema = formSchemaDefinition.parse(version.schema);
    const detailFields = DETAIL_KEYS.map((detail) => {
      const field = schema.fields.find((item) => item.key === detail.key);
      if (!field) throw new Error(`Field missing on form: ${detail.key}`);
      return { ...detail, fieldId: field.id };
    });

    const assignments = await tx.formAssignment.findMany({
      where: {
        organizationId: org.id,
        formVersion: { templateId: form.id },
        status: { in: [...SUBMITTED_STATUSES] },
        vendor: { archivedAt: null, hidden: false, status: { in: ["ACTIVE", "INVITED"] } },
        exhibition: { status: { not: "ARCHIVED" } },
      },
      select: {
        id: true,
        status: true,
        deadline: true,
        vendor: { select: { id: true, reference: true, companyName: true, email: true } },
        exhibition: { select: { name: true } },
        formVersion: { select: { id: true, schema: true, template: { select: { name: true } } } },
        submission: {
          select: {
            id: true,
            currentRevisionId: true,
            revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { id: true, data: true } },
          },
        },
      },
      orderBy: [{ submittedAt: "desc" }, { updatedAt: "desc" }],
    });

    const targets = [];
    const alreadyComplete = [];
    const skippedNoSubmission = [];

    for (const assignment of assignments) {
      const revision = assignment.submission?.revisions[0];
      if (!assignment.submission?.id || !assignment.submission.currentRevisionId || !revision) {
        skippedNoSubmission.push({
          email: assignment.vendor.email,
          company: assignment.vendor.companyName,
          status: assignment.status,
        });
        continue;
      }

      const assignmentSchema = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const fields = assignmentSchema.success
        ? DETAIL_KEYS.map((detail) => {
            const field = assignmentSchema.data.fields.find((item) => item.key === detail.key);
            return field ? { ...detail, fieldId: field.id } : null;
          }).filter((item): item is (typeof detailFields)[number] => Boolean(item))
        : detailFields;

      // Prefer latest published field IDs when assignment schema is missing a key (version lag).
      const effectiveFields = fields.length === DETAIL_KEYS.length ? fields : detailFields;

      const raw = revision.data;
      const values = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
      const missing = effectiveFields.filter((field) => !valuePresent(field.key, values[field.fieldId]));

      if (!missing.length) {
        alreadyComplete.push({
          email: assignment.vendor.email,
          company: assignment.vendor.companyName,
          status: assignment.status,
        });
        continue;
      }

      targets.push({
        id: assignment.id,
        status: assignment.status,
        deadline: assignment.deadline,
        vendor: assignment.vendor,
        exhibitionName: assignment.exhibition.name,
        formName: assignment.formVersion.template.name,
        formVersionId: version.id,
        submissionId: assignment.submission.id,
        revisionId: assignment.submission.currentRevisionId,
        missing,
      });
    }

    // One reminder per contractor email (most recent submitted assignment wins).
    const byEmail = new Map<string, (typeof targets)[number]>();
    for (const row of targets) {
      const key = row.vendor.email.trim().toLowerCase();
      if (!key) continue;
      if (!byEmail.has(key)) byEmail.set(key, row);
    }

    return {
      org,
      admin,
      settings: effectiveSettings(parseStored(org.settings)),
      invitationHours: effectiveSettings(parseStored(org.settings)).invitationTtlHours,
      detailFields,
      targets: [...byEmail.values()],
      alreadyComplete,
      skippedNoSubmission,
      totalSubmitted: assignments.length,
    };
  });

  console.log(
    JSON.stringify(
      {
        mode: SEND ? "SEND" : TEST_TO ? `TEST -> ${TEST_TO}` : "PREVIEW",
        organization: prepared.org.name,
        form: FORM_NAME,
        details: prepared.detailFields.map((field) => field.label),
        totalSubmittedAssignments: prepared.totalSubmitted,
        toRemind: prepared.targets.length,
        alreadyComplete: prepared.alreadyComplete.length,
        skippedNoSubmission: prepared.skippedNoSubmission.length,
        sample: prepared.targets.slice(0, 10).map((row) => ({
          email: row.vendor.email,
          company: row.vendor.companyName,
          status: row.status,
          missing: row.missing.map((field) => field.label),
        })),
      },
      null,
      2,
    ),
  );

  if (!SEND && !TEST_TO) {
    console.log("\nPreview only. Re-run with --test-to=... or --send.");
    return;
  }

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const templates = parseStored(prepared.org.settings).emailTemplates;

  const queue = TEST_TO ? prepared.targets.slice(0, 1) : prepared.targets;
  if (!queue.length) {
    console.log("No contractors need the additional-details reminder.");
    return;
  }

  const results: { email: string; company: string; ok: boolean; deliveredTo: string; missing: string[]; error?: string }[] = [];

  for (const row of queue) {
    const deliveredTo = TEST_TO || row.vendor.email;
    try {
      const token = randomToken();
      const fieldList = row.missing
        .map((field, index) => `${index + 1}.  ${field.label}  —  ${field.note}`)
        .join("\n");

      await withBypass(async (tx) => {
        if (!TEST_TO) {
          await tx.correctionRequest.updateMany({
            where: { submissionId: row.submissionId, status: "OPEN" },
            data: { status: "SUPERSEDED", resolvedAt: new Date() },
          });
          await tx.correctionRequest.create({
            data: {
              organizationId: prepared.org.id,
              submissionId: row.submissionId,
              revisionId: row.revisionId,
              requestedById: prepared.admin.id,
              fields: {
                create: row.missing.map((field) => ({
                  organizationId: prepared.org.id,
                  fieldId: field.fieldId,
                  note: field.note,
                })),
              },
            },
          });
          await tx.formAssignment.update({
            where: { id: row.id },
            data: {
              status: "CORRECTION_REQUESTED",
              formVersionId: row.formVersionId,
              lockVersion: { increment: 1 },
            },
          });
          await tx.invitation.updateMany({
            where: { assignmentId: row.id, purpose: "CORRECTION", usedAt: null, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }

        await tx.invitation.create({
          data: {
            organizationId: prepared.org.id,
            purpose: "CORRECTION",
            email: row.vendor.email,
            tokenHash: sha256(token),
            vendorId: row.vendor.id,
            assignmentId: row.id,
            expiresAt: new Date(Date.now() + prepared.invitationHours * 60 * 60 * 1000),
            createdById: prepared.admin.id,
          },
        });
      });

      const link = `${PUBLIC_ORIGIN}/invite/${token}`;
      const vars = {
        companyName: row.vendor.companyName,
        formName: row.formName,
        exhibitionName: row.exhibitionName,
        email: row.vendor.email,
        password: "",
        passwordLine: "",
        loginInstructions:
          "Login Instructions:\n1. Click the secure update link below (or open the contractor portal).\n2. Sign in with your existing password.\n3. Use Forgot password on the login page if you need to reset it.",
        portal: `${PUBLIC_ORIGIN}/login`,
        vendorId: row.vendor.reference,
        intro: INTRO,
        fieldList,
        deadline: row.deadline
          ? row.deadline.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
          : "as soon as possible",
        link,
        invitationHours: prepared.invitationHours,
        fieldCount: row.missing.length,
        fieldCountPlural: row.missing.length === 1 ? "" : "s",
      };
      const copy = composeEmailTemplate("correction", vars, templates);
      const subject = TEST_TO
        ? `[TEST for ${row.vendor.email}] ${copy.subject}`
        : copy.subject;
      const rendered = renderEmail({
        template: "correction",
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
        to: deliveredTo,
        subject,
        html: rendered.html,
        text: rendered.text,
        fromName: prepared.settings.emailFromName,
        replyTo: prepared.settings.emailFromAddress || graph.sender,
      });

      await withBypass(async (tx) => {
        await tx.emailMessage.create({
          data: {
            organizationId: prepared.org.id,
            toAddress: deliveredTo,
            template: "correction",
            subject,
            status: "SENT",
            idempotencyKey: `additional-details:${row.id}:${Date.now()}`,
            providerMessageId: info.providerMessageId,
            attemptCount: 1,
          },
        });
        if (!TEST_TO) {
          await tx.auditLog.create({
            data: {
              organizationId: prepared.org.id,
              actorId: prepared.admin.id,
              actorRole: "admin",
              action: "correction.requested",
              resourceType: "assignment",
              resourceId: row.id,
              vendorId: row.vendor.id,
              newValue: {
                source: "send-additional-details-reminder",
                missing: row.missing.map((field) => field.key),
              },
            },
          });
        }
      });

      results.push({
        email: row.vendor.email,
        company: row.vendor.companyName,
        ok: true,
        deliveredTo,
        missing: row.missing.map((field) => field.label),
      });
      console.log(`OK: ${row.vendor.email} -> ${deliveredTo} (${row.missing.map((f) => f.label).join(", ")})`);
      await sleep(350);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({
        email: row.vendor.email,
        company: row.vendor.companyName,
        ok: false,
        deliveredTo,
        missing: row.missing.map((field) => field.label),
        error: message,
      });
      console.error(`FAIL: ${row.vendor.email}: ${message}`);
    }
  }

  console.log(
    JSON.stringify(
      {
        sent: results.filter((row) => row.ok).length,
        failed: results.filter((row) => !row.ok).length,
        results,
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
