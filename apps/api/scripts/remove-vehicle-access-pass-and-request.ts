/**
 * Remove the Vehicle Access Pass Form upload on selected stands and email those contractors
 * the new template with a link to upload a filled copy that includes delivery date and time.
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/remove-vehicle-access-pass-and-request.ts --stands=TE-G03,H5-D03
 * Remove and send:
 *   npx tsx --env-file=.env scripts/remove-vehicle-access-pass-and-request.ts --stands=TE-G03,H5-D03 --send
 */
import { createHash } from "node:crypto";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import { canCompleteMissingFields, formSchemaDefinition, normalizeStandKey, type AssignmentStatus } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { chooseLockRevision, revisionValues, staffIdsForRevisions } from "../src/common/form-baseline";
import { currentUploadSet } from "../src/common/latest-files";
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
const TEMPLATE = "vehicle-access-pass-reupload";
const REMOVED_ACTION = "submission.vehicle_access_pass_removed";
const SUBJECT = "Action required: Reupload your Vehicle Access Pass Form – iktva 2027";
const TITLE = "Reupload your Vehicle Access Pass Form";
const ACTION_LABEL = "Upload new form";
const ATTACHMENT = "Vehicle_Access_Pass_Form_New.pdf";

function mailBody(company: string, stand: string, resubmit: boolean) {
  return [
    `Dear ${company},`,
    "The Vehicle Access Pass Form you uploaded uses the previous version of the form, so it has been removed from your submission.",
    "Please find attached the new Vehicle Access Pass Form, which includes a Delivery Date for each vehicle.",
    "Kindly complete the new form with the date, your contractor details, and the details of each vehicle. In the Delivery Date column, please add both the delivery date and the delivery time for each vehicle, for example January 4, 2027 - 12:00 PM.",
    `Then open your form on the portal using the link below and upload the filled new PDF under Additional Documents → Vehicle Access Pass Form. Press ${resubmit ? "Submit again" : "Submit"} once it is uploaded.`,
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
  if (!STANDS.length) throw new Error("Pass --stands=TE-G03,H5-D03.");

  const setup = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: "Mandatory design documents", mode: "insensitive" } },
      include: { organization: true, versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    const version = form?.versions[0];
    if (!form || !version) throw new Error("Mandatory design documents form was not found.");
    const field = formSchemaDefinition.parse(version.schema).fields.find((item) => item.key === FIELD_KEY);
    if (!field?.template?.assetId) throw new Error("Vehicle Access Pass Form template was not found.");
    const asset = await tx.formAsset.findFirstOrThrow({ where: { id: field.template.assetId } });
    return { org: form.organization, versionId: version.id, field, asset };
  }, { timeout: 60_000, maxWait: 30_000 });

  const { org, field, asset } = setup;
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
      const documents = await tx.document.findMany({
        where: { organizationId: org.id, assignmentId: assignment.id, fieldId: field.id, deletedAt: null, status: "AVAILABLE" },
        include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
      });
      let documentId: string;
      let state: string;
      if (documents.length) {
        const current = currentUploadSet(documents)[0]!;
        documentId = current.id;
        const locked = canCompleteMissingFields(assignment.status as AssignmentStatus);
        if (!locked && !["INVITED", "IN_PROGRESS", "EXPIRED", "CORRECTION_REQUESTED"].includes(assignment.status)) {
          throw new Error(`${stand}: unsupported status ${assignment.status}.`);
        }
        const submission = await tx.submission.findFirstOrThrow({
          where: { assignmentId: assignment.id },
          include: { revisions: { orderBy: { revisionNumber: "asc" } } },
        });
        const latest = submission.revisions.at(-1);
        if (!latest) throw new Error(`${stand}: missing submission.`);
        state = `${SEND ? "removed" : "will remove"} ${current.versions[0]?.filename}`;
        if (SEND) {
          await tx.document.updateMany({
            where: { organizationId: org.id, assignmentId: assignment.id, fieldId: field.id, deletedAt: null, status: { in: ["AVAILABLE", "REPLACED"] } },
            data: { status: "ARCHIVED", archivedAt: new Date() },
          });
          const revision = { organizationId: org.id, submissionId: submission.id, formVersionId: assignment.formVersionId };
          const cleared = { ...revisionValues(latest.data) };
          delete cleared[field.id];
          let number = latest.revisionNumber;
          const staff = await staffIdsForRevisions(tx, submission.revisions);
          const baseline = revisionValues(chooseLockRevision(submission.revisions, assignment.submittedAt, staff)?.data);
          const vendorUserId = assignment.vendor.users[0]?.id;
          const keepsBaseline = Boolean(assignment.submittedAt && vendorUserId) && JSON.stringify(baseline) !== JSON.stringify(revisionValues(latest.data));
          if (keepsBaseline) {
            // Keep the existing lock baseline so other open fields stay open.
            const unlocked = { ...baseline };
            delete unlocked[field.id];
            await tx.submissionRevision.create({ data: { ...revision, revisionNumber: ++number, data: unlocked as object, createdById: admin.id } });
          }
          const next = await tx.submissionRevision.create({
            data: { ...revision, revisionNumber: ++number, data: cleared as object, createdById: keepsBaseline ? vendorUserId! : admin.id },
          });
          await tx.submission.update({ where: { id: submission.id }, data: { currentRevisionId: next.id } });
          await tx.formAssignment.update({ where: { id: assignment.id }, data: { lockVersion: { increment: 1 } } });
          await tx.auditLog.create({
            data: {
              organizationId: org.id,
              actorId: admin.id,
              actorRole: "admin",
              action: REMOVED_ACTION,
              resourceType: "assignment",
              resourceId: assignment.id,
              vendorId: assignment.vendorId,
              fieldId: field.id,
              newValue: { documentId, filename: current.versions[0]?.filename ?? "" },
            },
          });
        }
      } else {
        // A retry after a failed email reuses the earlier removal.
        const earlier = await tx.auditLog.findFirst({
          where: { organizationId: org.id, resourceType: "assignment", resourceId: assignment.id, action: REMOVED_ACTION },
          orderBy: { createdAt: "desc" },
        });
        const removed = (earlier?.newValue as { documentId?: string } | null)?.documentId;
        if (!removed) throw new Error(`${stand}: no Vehicle Access Pass Form upload to remove.`);
        documentId = removed;
        state = "already removed";
      }
      const idempotencyKey = `${TEMPLATE}:${documentId}`;
      const sent = Boolean(await tx.emailMessage.findUnique({ where: { idempotencyKey }, select: { id: true } }));
      result.push({
        stand,
        companyName: assignment.vendor.companyName.trim(),
        email: assignment.vendor.email.trim().toLowerCase(),
        url: `${PUBLIC_ORIGIN}/vendor/assignments/${assignment.id}`,
        resubmit: assignment.status === "CORRECTION_REQUESTED" || canCompleteMissingFields(assignment.status as AssignmentStatus),
        idempotencyKey,
        sent,
        state: sent ? `${state}, already emailed` : state,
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
    console.log(`${mailBody(sample.companyName, sample.stand, sample.resubmit)}\n\n${ACTION_LABEL}: ${sample.url}`);
    return;
  }

  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  for (const row of recipients.filter((item) => !item.sent)) {
    const rendered = renderEmail({
      template: TEMPLATE,
      audience: "vendor",
      organizationName: org.name,
      title: TITLE,
      body: mailBody(row.companyName, row.stand, row.resubmit),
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
