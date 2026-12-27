/**
 * Open the Vehicle Access Pass Form upload on every contractor form.
 * Submitted forms keep their status and their current file; only this field becomes editable again.
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/open-vehicle-access-pass.ts
 * Apply:
 *   npx tsx --env-file=.env scripts/open-vehicle-access-pass.ts --apply
 */
import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition, unfilledFieldIds, validateSubmission } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { chooseLockRevision, revisionValues, staffIdsForRevisions } from "../src/common/form-baseline";
import type { Tx } from "../src/prisma/prisma.service";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const APPLY = process.argv.includes("--apply");
const FORM_NAME = "Mandatory design documents";
const FIELD_KEY = "vehicle_access_pass_form";
const DESCRIPTION = "Download the PDF template, fill in the date and your vehicle details, then upload your filled PDF.";
const NOTE = "Please fill in the date and your vehicle details on the Vehicle Access Pass Form and upload the filled PDF.";

async function main() {
  const summary = await prisma.$transaction(async (raw) => {
    await raw.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const tx = raw as unknown as Tx;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    const version = form?.versions[0];
    if (!form || !version) throw new Error(`${FORM_NAME} was not found.`);
    const schema = formSchemaDefinition.parse(version.schema);
    const field = schema.fields.find((item) => item.key === FIELD_KEY);
    if (!field?.template?.assetId) throw new Error("Vehicle Access Pass Form template was not found.");

    const admin = await tx.user.findFirst({
      where: { organizationId: form.organizationId, vendorId: null, status: "ACTIVE" },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!admin) throw new Error("An active administrator account was not found.");

    if (APPLY && field.description !== DESCRIPTION) {
      field.description = DESCRIPTION;
      const next = formSchemaDefinition.parse(schema);
      const checksum = createHash("sha256").update(JSON.stringify(next)).digest("hex");
      await tx.formVersion.update({ where: { id: version.id }, data: { schema: next as object, checksum } });
      const draft = formSchemaDefinition.safeParse(form.draftSchema);
      const draftField = draft.success ? draft.data.fields.find((item) => item.key === FIELD_KEY) : undefined;
      if (draft.success && draftField) {
        draftField.description = DESCRIPTION;
        await tx.formTemplate.update({ where: { id: form.id }, data: { draftSchema: draft.data as object } });
      }
    }

    const assignments = await tx.formAssignment.findMany({
      where: { organizationId: form.organizationId, status: { not: "REVOKED" }, vendor: ACTIVE_CONTRACTOR },
      include: {
        vendor: { select: { companyName: true, users: { select: { id: true }, take: 1 } } },
        vendorStand: { select: { standNumber: true } },
        submission: {
          include: {
            revisions: { orderBy: { revisionNumber: "asc" } },
            corrections: { where: { status: "OPEN" }, orderBy: { createdAt: "desc" }, include: { fields: true } },
          },
        },
      },
    });

    const opened: string[] = [];
    const blocked: string[] = [];
    const otherMissing: string[] = [];
    let alreadyOpen = 0;

    for (const assignment of assignments) {
      const label = `${assignment.vendorStand?.standNumber || "—"} ${assignment.vendor.companyName}`;
      if (assignment.formVersionId !== version.id) {
        blocked.push(`${label}: older form version`);
        continue;
      }
      if (["INVITED", "IN_PROGRESS", "EXPIRED"].includes(assignment.status)) {
        alreadyOpen += 1;
        continue;
      }
      const submission = assignment.submission;
      const latest = submission?.revisions.at(-1);
      if (!submission || !latest) {
        blocked.push(`${label}: no submission`);
        continue;
      }
      const staff = await staffIdsForRevisions(tx, submission.revisions);
      const baseline = revisionValues(chooseLockRevision(submission.revisions, assignment.submittedAt, staff)?.data);
      const correction = assignment.status === "CORRECTION_REQUESTED" ? submission.corrections[0] : undefined;
      if (unfilledFieldIds(schema, baseline).includes(field.id) || correction?.fields.some((item) => item.fieldId === field.id)) {
        alreadyOpen += 1;
        continue;
      }

      if (assignment.status === "CORRECTION_REQUESTED") {
        if (!correction) {
          blocked.push(`${label}: no open correction`);
          continue;
        }
        if (APPLY) {
          await tx.correctionRequestField.create({
            data: { organizationId: form.organizationId, correctionRequestId: correction.id, fieldId: field.id, note: NOTE },
          });
        }
      } else if (["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "APPROVED"].includes(assignment.status)) {
        const vendorUserId = assignment.vendor.users[0]?.id;
        if (!assignment.submittedAt || !vendorUserId) {
          blocked.push(`${label}: missing submit time or contractor user`);
          continue;
        }
        try {
          validateSubmission({ schema, values: revisionValues(latest.data) });
        } catch (error) {
          const issues = (error as { issues?: { fieldId: string }[] }).issues ?? [];
          otherMissing.push(`${label}: ${issues.map((issue) => schema.fields.find((item) => item.id === issue.fieldId)?.key ?? issue.fieldId).join(", ")}`);
        }
        if (APPLY) {
          // The organizer revision becomes the lock baseline, so this field is open again.
          const unlocked = { ...baseline };
          delete unlocked[field.id];
          await tx.submissionRevision.create({
            data: {
              organizationId: form.organizationId,
              submissionId: submission.id,
              formVersionId: assignment.formVersionId,
              revisionNumber: latest.revisionNumber + 1,
              data: unlocked as object,
              createdById: admin.id,
            },
          });
          // Keep the contractor's current answers as the latest revision.
          const restored = await tx.submissionRevision.create({
            data: {
              organizationId: form.organizationId,
              submissionId: submission.id,
              formVersionId: assignment.formVersionId,
              revisionNumber: latest.revisionNumber + 2,
              data: revisionValues(latest.data) as object,
              createdById: vendorUserId,
            },
          });
          await tx.submission.update({ where: { id: submission.id }, data: { currentRevisionId: restored.id } });
        }
      } else {
        blocked.push(`${label}: ${assignment.status}`);
        continue;
      }

      if (APPLY) {
        await tx.auditLog.create({
          data: {
            organizationId: form.organizationId,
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
      opened.push(`${label} (${assignment.status})`);
    }

    return { applied: APPLY, template: field.template.filename, forms: assignments.length, alreadyOpen, opened, blocked, otherMissing };
  }, { timeout: 180_000, maxWait: 30_000 });
  console.log(JSON.stringify(summary, null, 2));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
