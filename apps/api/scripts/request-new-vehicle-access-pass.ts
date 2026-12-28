/**
 * Reopen the Vehicle Access Pass Form upload on selected stands and email those contractors
 * the current template, asking them to upload a filled copy of the new form.
 * The form status and the current file stay until the contractor uploads the new one.
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/request-new-vehicle-access-pass.ts --stands=H5-D03,H2-S01
 * Reopen and send:
 *   npx tsx --env-file=.env scripts/request-new-vehicle-access-pass.ts --stands=H5-D03,H2-S01 --send
 */
import { createHash } from "node:crypto";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import { canCompleteMissingFields, formSchemaDefinition, normalizeStandKey, unfilledFieldIds, validateSubmission, type AssignmentStatus } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { chooseLockRevision, revisionValues, staffIdsForRevisions } from "../src/common/form-baseline";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";
import type { Tx } from "../src/prisma/prisma.service";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const STANDS = (process.argv.find((arg) => arg.startsWith("--stands="))?.slice("--stands=".length) || "")
  .split(",")
  .map((stand) => normalizeStandKey(stand))
  .filter(Boolean);
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const FIELD_KEY = "vehicle_access_pass_form";
const TEMPLATE = "vehicle-access-pass-update";
const SUBJECT = "Action required: Update your Vehicle Access Pass Form – iktva 2027";
const TITLE = "Update your Vehicle Access Pass Form";
const ACTION_LABEL = "Upload updated form";
const ATTACHMENT = "Vehicle_Access_Pass_Form_New.pdf";

function mailBody(company: string, stand: string) {
  return [
    `Dear ${company},`,
    "Thank you for uploading your Vehicle Access Pass Form. The copy you uploaded uses the previous version of the form.",
    "Please find attached the new Vehicle Access Pass Form, which now includes a Delivery Date for each vehicle.",
    "Kindly complete the new form with the date, your contractor details, and the delivery date and details of each vehicle, including the driver name, mobile number, vehicle registration number, and vehicle make, model and color.",
    "Then open your form using the link below and upload the filled new PDF under Additional Documents → Vehicle Access Pass Form. Press Submit again once it is uploaded.",
    `Stand number: ${stand}`,
    "Thank you.\n\nExhibition Administration Team\niktva 2027",
  ].join("\n\n");
}

async function readAsset(key: string, checksum: string, settings: ReturnType<typeof effectiveSettings>) {
  if (!settings.storageEndpoint || !settings.storageBucket || !settings.storageAccessKey || !settings.storageSecret) {
    throw new Error("File storage is not configured.");
  }
  const endpoint = settings.storageEndpoint.replace(/\/$/, "");
  const client = new S3Client({
    region: settings.storageRegion || "auto",
    endpoint,
    forcePathStyle: settings.storagePathStyle || /storageapi\.dev|localhost|127\.0\.0\.1/i.test(endpoint),
    credentials: { accessKeyId: settings.storageAccessKey, secretAccessKey: settings.storageSecret },
  });
  const stored = await client.send(new GetObjectCommand({ Bucket: settings.storageBucket, Key: key }));
  const bytes = Buffer.from((await stored.Body?.transformToByteArray()) ?? []);
  if (createHash("sha256").update(bytes).digest("hex") !== checksum) throw new Error("The stored template could not be verified.");
  return bytes;
}

async function recordSent(organizationId: string, toAddress: string, idempotencyKey: string, providerMessageId: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
        await tx.emailMessage.upsert({
          where: { idempotencyKey },
          update: {},
          create: { organizationId, toAddress, template: TEMPLATE, subject: SUBJECT, status: "SENT", idempotencyKey, providerMessageId, attemptCount: 1 },
        });
      }, { timeout: 30_000, maxWait: 30_000 });
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
}

async function main() {
  if (!STANDS.length) throw new Error("Pass --stands=H5-D03,H2-S01.");

  const setup = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: "Mandatory design documents", mode: "insensitive" } },
      include: { organization: true, versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    const version = form?.versions[0];
    if (!form || !version) throw new Error("Mandatory design documents form was not found.");
    const schema = formSchemaDefinition.parse(version.schema);
    const field = schema.fields.find((item) => item.key === FIELD_KEY);
    if (!field?.template?.assetId) throw new Error("Vehicle Access Pass Form template was not found.");
    const asset = await tx.formAsset.findFirstOrThrow({ where: { id: field.template.assetId } });
    return { org: form.organization, versionId: version.id, schema, field, asset };
  }, { timeout: 60_000, maxWait: 30_000 });

  const { org, schema, field, asset } = setup;
  const settings = effectiveSettings(parseStored(org.settings));
  const graph = graphMailFromSettings(settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const pdf = await readAsset(asset.storageKey, asset.checksum, settings);

  const recipients = await prisma.$transaction(async (raw) => {
    await raw.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const tx = raw as unknown as Tx;
    const admin = await tx.user.findFirstOrThrow({
      where: { organizationId: org.id, vendorId: null, status: "ACTIVE" },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    const assignments = (
      await tx.formAssignment.findMany({
        where: { organizationId: org.id, formVersionId: setup.versionId, status: { not: "REVOKED" }, vendor: ACTIVE_CONTRACTOR },
        include: {
          vendor: { select: { companyName: true, email: true, users: { select: { id: true }, take: 1 } } },
          vendorStand: { select: { standNumber: true } },
        },
      })
    ).filter((row) => STANDS.includes(normalizeStandKey(row.vendorStand?.standNumber || "")));
    const found = assignments.map((row) => normalizeStandKey(row.vendorStand?.standNumber || ""));
    if (assignments.length !== STANDS.length || STANDS.some((stand) => !found.includes(stand))) {
      throw new Error(`Expected one form per stand, found: ${found.join(", ") || "none"}.`);
    }

    const result = [];
    for (const assignment of assignments) {
      const stand = assignment.vendorStand!.standNumber.trim();
      const idempotencyKey = `${TEMPLATE}:${asset.id}:${assignment.id}`;
      const sent = await tx.emailMessage.findUnique({ where: { idempotencyKey }, select: { id: true } });
      let state = "already open";
      if (!sent && !["INVITED", "IN_PROGRESS", "EXPIRED"].includes(assignment.status)) {
        if (!canCompleteMissingFields(assignment.status as AssignmentStatus)) throw new Error(`${stand}: unsupported status ${assignment.status}.`);
        const submission = await tx.submission.findFirstOrThrow({
          where: { assignmentId: assignment.id },
          include: { revisions: { orderBy: { revisionNumber: "asc" } } },
        });
        const latest = submission.revisions.at(-1);
        const vendorUserId = assignment.vendor.users[0]?.id;
        if (!latest || !assignment.submittedAt || !vendorUserId) throw new Error(`${stand}: missing submission or contractor user.`);
        const staff = await staffIdsForRevisions(tx, submission.revisions);
        const baseline = revisionValues(chooseLockRevision(submission.revisions, assignment.submittedAt, staff)?.data);
        validateSubmission({ schema, values: revisionValues(latest.data) });
        if (!unfilledFieldIds(schema, baseline).includes(field.id)) {
          state = SEND ? "reopened" : "will reopen";
          if (SEND) {
            // The organizer revision becomes the lock baseline, so this field is open again.
            const unlocked = { ...baseline };
            delete unlocked[field.id];
            const revision = { organizationId: org.id, submissionId: submission.id, formVersionId: assignment.formVersionId };
            await tx.submissionRevision.create({
              data: { ...revision, revisionNumber: latest.revisionNumber + 1, data: unlocked as object, createdById: admin.id },
            });
            // Keep the contractor's current answers as the latest revision.
            const restored = await tx.submissionRevision.create({
              data: { ...revision, revisionNumber: latest.revisionNumber + 2, data: revisionValues(latest.data) as object, createdById: vendorUserId },
            });
            await tx.submission.update({ where: { id: submission.id }, data: { currentRevisionId: restored.id } });
            await tx.auditLog.create({
              data: {
                organizationId: org.id,
                actorId: admin.id,
                actorRole: "admin",
                action: "submission.field_reopened",
                resourceType: "assignment",
                resourceId: assignment.id,
                vendorId: assignment.vendorId,
                fieldId: field.id,
                newValue: { field: FIELD_KEY },
              },
            });
          }
        }
      }
      result.push({
        stand,
        companyName: assignment.vendor.companyName.trim(),
        email: assignment.vendor.email.trim().toLowerCase(),
        url: `${PUBLIC_ORIGIN}/vendor/assignments/${assignment.id}`,
        idempotencyKey,
        sent: Boolean(sent),
        state: sent ? "already sent" : state,
      });
    }
    return result;
  }, { timeout: 120_000, maxWait: 30_000 });

  console.log(JSON.stringify({
    mode: SEND ? "SEND" : "PREVIEW",
    template: asset.filename,
    attachment: `${ATTACHMENT} (${pdf.length} bytes)`,
    subject: SUBJECT,
    recipients: recipients.map((row) => `${row.stand} ${row.companyName} <${row.email}>: ${row.state}`),
  }, null, 2));
  if (!SEND) {
    const sample = recipients[0]!;
    console.log(`${mailBody(sample.companyName, sample.stand)}\n\n${ACTION_LABEL}: ${sample.url}`);
    return;
  }

  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  for (const row of recipients.filter((item) => !item.sent)) {
    const rendered = renderEmail({
      template: TEMPLATE,
      audience: "vendor",
      organizationName: org.name,
      title: TITLE,
      body: mailBody(row.companyName, row.stand),
      actionUrl: row.url,
      actionLabel: ACTION_LABEL,
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    const info = await sendGraphMail(graph, {
      to: row.email,
      subject: SUBJECT,
      html: rendered.html,
      text: rendered.text,
      fromName: settings.emailFromName,
      replyTo: settings.emailFromAddress || graph.sender,
      attachments: [{ filename: ATTACHMENT, contentType: "application/pdf", content: pdf }],
    });
    console.log(`OK → ${row.stand} ${row.companyName} <${row.email}>`);
    await recordSent(org.id, row.email, row.idempotencyKey, info.providerMessageId);
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
