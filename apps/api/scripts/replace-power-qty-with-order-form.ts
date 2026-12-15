/**
 * Replace the Electric Power Order quantity selects with a compulsory download/reupload
 * template (Electrical_Power_Order_Form.pdf), then email contractors who already submitted
 * so they reupload the filled form.
 *
 * Usage: npx tsx --env-file=.env scripts/replace-power-qty-with-order-form.ts
 */
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient, type Prisma } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
import { randomToken, sha256 } from "../src/common/crypto";
import { composeEmailTemplate } from "../src/jobs/email-catalog";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const FORM_NAME = "Mandatory design documents";
const PDF_PATH =
  process.env.POWER_ORDER_PDF ||
  path.join(
    process.env.USERPROFILE || "C:\\Users\\DELL",
    ".cursor",
    "projects",
    "d-Projects-vendor-registration-events",
    "attachments",
    "38a0987b-025d-44e4-b1d6-b83e8da6a02c",
    "Electrical_Power_Order_Form.pdf",
  );
const PUBLIC_ORIGIN = (process.env.WEB_ORIGIN || "https://iktva.raa-controldeck.com").replace(/\/$/, "");
const FIELD_KEY = "electrical_power_order_form";
const FIELD_LABEL = "Electrical Power Order Form";
const REMOVE_KEYS = new Set([
  "power_qty_32a_single",
  "power_qty_63a_single",
  "power_qty_32a_380",
  "power_qty_63a_380",
  "power_qty_100a_380",
  "power_qty_200a_380",
  "power_qty_connection",
]);
const NOTE =
  "The Electric Power Order quantity fields have been replaced by a compulsory template. Please download the Electrical Power Order Form, complete it, and upload the filled copy.";

async function withBypass<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>, timeout = 60_000) {
  return prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      return fn(tx);
    },
    { timeout, maxWait: 20_000 },
  );
}

async function putAssetBytes(key: string, body: Buffer, settings: ReturnType<typeof effectiveSettings>) {
  const ready = Boolean(settings.storageEndpoint && settings.storageBucket && settings.storageAccessKey && settings.storageSecret);
  if (!ready || process.env.STORAGE_DRIVER === "local") {
    const root = path.resolve(process.env.STORAGE_LOCAL_DIR || "storage");
    const target = path.resolve(root, key);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, body);
    return;
  }
  const endpoint = (settings.storageEndpoint || "").replace(/\/$/, "");
  const pathStyle = settings.storagePathStyle || /storageapi\.dev|localhost|127\.0\.0\.1/i.test(endpoint);
  const client = new S3Client({
    region: settings.storageRegion || "auto",
    endpoint: endpoint || undefined,
    forcePathStyle: pathStyle,
    credentials: { accessKeyId: settings.storageAccessKey, secretAccessKey: settings.storageSecret },
  });
  await client.send(
    new PutObjectCommand({
      Bucket: settings.storageBucket,
      Key: key,
      Body: body,
      ContentType: "application/pdf",
    }),
  );
}

async function updateForm(pdfBytes: Buffer) {
  return withBypass(async (tx) => {
    const form = await tx.formTemplate.findFirst({
      where: { name: FORM_NAME, archivedAt: null },
      include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    if (!form?.versions[0]) throw new Error(`Form not found: ${FORM_NAME}`);
    const version = form.versions[0];
    const schema = formSchemaDefinition.parse(version.schema);
    const powerSection = schema.sections.find((section) => /electric|power/i.test(section.title));
    if (!powerSection) throw new Error("Electric Power Order section not found.");

    const org = await tx.organization.findUnique({ where: { id: form.organizationId }, select: { id: true, name: true, settings: true } });
    if (!org) throw new Error("Organization missing.");
    const settings = effectiveSettings(parseStored(org.settings));

    const uploader = await tx.user.findFirst({
      where: { organizationId: form.organizationId, vendorId: null, status: "ACTIVE" },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    if (!uploader) throw new Error("No staff user found to own the uploaded template.");

    const assetId = randomUUID();
    const filename = "Electrical_Power_Order_Form.pdf";
    const storageKey = `org/${form.organizationId}/forms/${form.id}/${assetId}`;
    await putAssetBytes(storageKey, pdfBytes, settings);
    await tx.formAsset.create({
      data: {
        id: assetId,
        organizationId: form.organizationId,
        templateId: form.id,
        storageKey,
        filename,
        mimeType: "application/pdf",
        sizeBytes: pdfBytes.length,
        checksum: createHash("sha256").update(pdfBytes).digest("hex"),
        uploadedById: uploader.id,
      },
    });

    const removed = schema.fields.filter((field) => REMOVE_KEYS.has(field.key)).map((field) => field.key);
    let fields = schema.fields.filter((field) => !REMOVE_KEYS.has(field.key));
    const existing = fields.find((field) => field.key === FIELD_KEY || field.key === "electrical_order_form");
    const fieldId = existing?.id || randomUUID();
    const nextField = {
      id: fieldId,
      key: FIELD_KEY,
      type: "reupload" as const,
      label: FIELD_LABEL,
      required: true,
      description: "Download the template, complete it, then upload your filled PDF.",
      sectionId: powerSection.id,
      order: 1,
      conditional: null,
      file: { accept: [".pdf"], maxSizeBytes: 500_000_000 },
      template: { assetId, filename },
    };
    fields = existing
      ? fields.map((field) => (field.id === existing.id ? { ...field, ...nextField, id: existing.id } : field))
      : [...fields, nextField];

    const sections = schema.sections.map((section) =>
      section.id === powerSection.id
        ? {
            ...section,
            description: "Download the Electrical Power Order Form, complete it, and upload your filled copy. This is compulsory.",
          }
        : section,
    );
    await tx.formVersion.update({
      where: { id: version.id },
      data: { schema: formSchemaDefinition.parse({ ...schema, sections, fields }) as object },
    });

    const admin = await tx.user.findFirst({
      where: { organizationId: form.organizationId, vendorId: null, status: "ACTIVE", roles: { some: { role: { name: "ORG_ADMIN" } } } },
      select: { id: true },
      orderBy: { createdAt: "asc" },
    });
    if (!admin) throw new Error("No ORG_ADMIN user found.");

    return {
      organizationId: form.organizationId,
      orgName: org.name,
      orgSettings: org.settings,
      formId: form.id,
      formName: form.name,
      versionId: version.id,
      versionNumber: version.versionNumber,
      assetId,
      filename,
      removed,
      fieldId,
      adminId: admin.id,
      invitationHours: settings.invitationTtlHours,
      settings,
    };
  });
}

async function notifyOne(
  ctx: Awaited<ReturnType<typeof updateForm>>,
  assignment: {
    id: string;
    status: string;
    deadline: Date | null;
    vendor: { id: string; reference: string; companyName: string; email: string };
    exhibitionName: string;
    formName: string;
    submissionId: string;
    revisionId: string;
  },
) {
  const token = randomToken();
  const invitation = await withBypass(async (tx) => {
    await tx.correctionRequest.updateMany({
      where: { submissionId: assignment.submissionId, status: "OPEN" },
      data: { status: "SUPERSEDED", resolvedAt: new Date() },
    });
    await tx.correctionRequest.create({
      data: {
        organizationId: ctx.organizationId,
        submissionId: assignment.submissionId,
        revisionId: assignment.revisionId,
        requestedById: ctx.adminId,
        fields: {
          create: [{ organizationId: ctx.organizationId, fieldId: ctx.fieldId, note: NOTE }],
        },
      },
    });
    await tx.formAssignment.update({
      where: { id: assignment.id },
      data: {
        status: "CORRECTION_REQUESTED",
        formVersionId: ctx.versionId,
        lockVersion: { increment: 1 },
      },
    });
    await tx.invitation.updateMany({
      where: { assignmentId: assignment.id, purpose: "CORRECTION", usedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return tx.invitation.create({
      data: {
        organizationId: ctx.organizationId,
        purpose: "CORRECTION",
        email: assignment.vendor.email,
        tokenHash: sha256(token),
        vendorId: assignment.vendor.id,
        assignmentId: assignment.id,
        expiresAt: new Date(Date.now() + ctx.invitationHours * 60 * 60 * 1000),
        createdById: ctx.adminId,
      },
    });
  });

  const link = `${PUBLIC_ORIGIN}/invite/${token}`;
  const vars = {
    companyName: assignment.vendor.companyName,
    formName: assignment.formName,
    exhibitionName: assignment.exhibitionName,
    email: assignment.vendor.email,
    password: "",
    passwordLine: "",
    loginInstructions:
      "Login Instructions:\n1. Click the secure update link below (or open the contractor portal).\n2. Sign in with your existing password.\n3. Use Forgot password on the login page if you need to reset it.",
    portal: `${PUBLIC_ORIGIN}/login`,
    vendorId: assignment.vendor.reference,
    intro: NOTE,
    fieldList: `1.  ${FIELD_LABEL}  —  ${NOTE}`,
    deadline: assignment.deadline
      ? assignment.deadline.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
      : "as soon as possible",
    link,
    invitationHours: ctx.invitationHours,
    fieldCount: 1,
    fieldCountPlural: "",
  };
  const copy = composeEmailTemplate("correction", vars, parseStored(ctx.orgSettings).emailTemplates);
  const graph = graphMailFromSettings(ctx.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const rendered = renderEmail({
    template: "correction",
    audience: "vendor",
    organizationName: ctx.orgName,
    title: copy.title,
    body: copy.body,
    actionUrl: link,
    actionLabel: copy.actionLabel,
    fromAddress: graph.sender,
    logoUrl: publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH),
  });
  const info = await sendGraphMail(graph, {
    to: assignment.vendor.email,
    subject: copy.subject,
    text: rendered.text,
    html: rendered.html,
    fromName: ctx.settings.emailFromName,
    replyTo: ctx.settings.emailFromAddress || graph.sender,
  });
  await withBypass(async (tx) => {
    await tx.emailMessage.create({
      data: {
        organizationId: ctx.organizationId,
        toAddress: assignment.vendor.email,
        template: "correction",
        subject: copy.subject,
        status: "SENT",
        idempotencyKey: `electrical-power-order:${assignment.id}:${invitation.id}`,
        providerMessageId: info.providerMessageId,
        attemptCount: 1,
      },
    });
  });
  return { company: assignment.vendor.companyName, email: assignment.vendor.email, previousStatus: assignment.status };
}

async function main() {
  const pdfBytes = readFileSync(PDF_PATH);
  if (!pdfBytes.length) throw new Error(`PDF is empty: ${PDF_PATH}`);

  const ctx = await updateForm(pdfBytes);
  const targets = await withBypass(async (tx) =>
    tx.formAssignment.findMany({
      where: {
        organizationId: ctx.organizationId,
        formVersion: { templateId: ctx.formId },
        status: { in: ["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "APPROVED", "CORRECTION_REQUESTED"] },
        vendor: { archivedAt: null, hidden: false },
      },
      select: {
        id: true,
        status: true,
        deadline: true,
        vendor: { select: { id: true, reference: true, companyName: true, email: true } },
        exhibition: { select: { name: true } },
        formVersion: { select: { template: { select: { name: true } } } },
        submission: { select: { id: true, currentRevisionId: true } },
      },
      orderBy: { submittedAt: "desc" },
    }),
  );

  const mailed: { company: string; email: string; previousStatus: string }[] = [];
  const skipped: { company: string; reason: string }[] = [];
  const failed: { company: string; error: string }[] = [];

  for (const assignment of targets) {
    if (!assignment.submission?.currentRevisionId) {
      skipped.push({ company: assignment.vendor.companyName, reason: "No submission revision" });
      continue;
    }
    try {
      mailed.push(
        await notifyOne(ctx, {
          id: assignment.id,
          status: assignment.status,
          deadline: assignment.deadline,
          vendor: assignment.vendor,
          exhibitionName: assignment.exhibition.name,
          formName: assignment.formVersion.template.name,
          submissionId: assignment.submission.id,
          revisionId: assignment.submission.currentRevisionId,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 350));
    } catch (error) {
      failed.push({
        company: assignment.vendor.companyName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  console.log(
    JSON.stringify(
      {
        form: ctx.formName,
        versionId: ctx.versionId,
        versionNumber: ctx.versionNumber,
        assetId: ctx.assetId,
        filename: ctx.filename,
        removed: ctx.removed,
        fieldId: ctx.fieldId,
        mailCount: mailed.length,
        skippedCount: skipped.length,
        failedCount: failed.length,
        mailed,
        skipped,
        failed,
      },
      null,
      2,
    ),
  );
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
