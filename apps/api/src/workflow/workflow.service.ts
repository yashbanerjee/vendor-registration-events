import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Algorithm, hash as argonHash } from "@node-rs/argon2";
import { createHash, randomInt, randomUUID } from "node:crypto";
import {
  assertLockedFieldsUnchanged,
  stripUnknownAnswers,
  assertTransition,
  canCompleteMissingFields,
  canVendorEdit,
  collectDocumentIds,
  exportableFields,
  fieldAnswers,
  formatAnswerForExport,
  formSchemaDefinition,
  isElectricPowerOrderField,
  isReviewable,
  lockedUploadedPowerFieldIds,
  organizerReopenedFieldIds,
  toCsv,
  unfilledFieldIds,
  validateSubmission,
  withAddressPdfRequirement,
  type AssignmentStatus,
  type FormSchemaDefinition,
} from "@vmp/shared";
import { z } from "zod";
import type { AuthContext } from "../common/auth";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";
import { randomToken, sha256 } from "../common/crypto";
import { decodeCursor, encodeCursor } from "../common/http";
import {
  chooseLockRevision,
  fileEntries,
  formBaselines,
  formLockBaseline,
  pickSubmitBaseline,
  revisionValues,
  staffIdsForRevisions,
} from "../common/form-baseline";
import {
  ADDED_FILE_CATEGORY,
  RETIRED_FILE_PREFIX,
  latestDocumentsByAssignmentField,
  previousUploadSet,
  withLatestFileAnswers,
} from "../common/latest-files";
import {
  detailsFromValues,
  hasText,
  mergeProvidedDetails,
  withLiveStandAnswers,
  providedDetailFields,
  replaceVendorStands,
  standsFromLegacy,
  syncStandAssignments,
  withoutProvidedDetails,
  type StandSponsor,
} from "../common/vendor-details";
import { env } from "../config/env";
import {
  formAnswerUpdateMail,
  hasRemovableTextAnswer,
  isRemovableTextField,
  submissionChanges,
  submissionDetailsForMail,
  textAnswerForMail,
  type SubmissionChanges,
} from "./form-answer-mail";
import { AuditService } from "../audit/audit.service";
import { catalogKeyFor, composeEmailTemplate, type EmailTemplateKey } from "../jobs/email-catalog";
import { OutboxProcessor, OutboxService } from "../jobs/jobs.service";
import { effectiveSettings, parseStored } from "../platform/org-settings";
import { TenantService, type Tx } from "../prisma/prisma.service";
import { mimeForFilename, prepareUploadFilename, scanBuffer } from "../documents/scan";
import { StorageService } from "../storage/storage.service";
import { PacketsService } from "../packets/packets.service";

/** Files a reviewer can attach to one field's comment, and how big each may be (they travel by email). */
const CORRECTION_FILES_PER_FIELD = 5;
const CORRECTION_FILE_MAX_BYTES = 10 * 1024 * 1024;

const argonOptions = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };
/** Minimum wait between invitation send and Send again. */
const INVITE_RESEND_COOLDOWN_MS = 30 * 60 * 1000;

function temporaryPassword() {
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digits = "23456789";
  const alphabet = `${lower}${upper}${digits}`;
  const chars = [lower[randomInt(lower.length)], upper[randomInt(upper.length)], digits[randomInt(digits.length)]];
  while (chars.length < 16) chars.push(alphabet[randomInt(alphabet.length)]);
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const swap = randomInt(index + 1);
    [chars[index], chars[swap]] = [chars[swap], chars[index]];
  }
  return chars.join("");
}

const assignSchema = z.object({
  vendorId: z.string().uuid(),
  exhibitionId: z.string().uuid(),
  formVersionId: z.string().uuid(),
  deadline: z.string().datetime().optional(),
});

const valuesSchema = z.object({
  lockVersion: z.number().int().nonnegative(),
  values: z.record(z.unknown()),
});

const correctionSchema = z.object({
  lockVersion: z.number().int().nonnegative(),
  fields: z
    .array(
      z.object({
        fieldId: z.string().uuid(),
        note: z.string().min(3).max(2000),
        attachmentIds: z.array(z.string().uuid()).max(CORRECTION_FILES_PER_FIELD).default([]),
      }),
    )
    .min(1)
    .max(100),
});

@Injectable()
export class WorkflowService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OutboxProcessor) private readonly processor: OutboxProcessor,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(PacketsService) private readonly packets: PacketsService,
  ) {}

  /** Stores one file on a field's comment. It is sent with the email once the correction is requested. */
  async uploadCorrectionFile(
    user: AuthContext,
    assignmentId: string,
    fieldId: string,
    file: { buffer: Buffer; originalname: string; mimetype: string; size: number } | undefined,
  ) {
    const id = z.string().uuid().parse(assignmentId);
    const field = z.string().uuid().parse(fieldId);
    if (!file?.buffer?.length) throw new ConflictException("Choose a file to attach.");
    if (file.size > CORRECTION_FILE_MAX_BYTES) throw new ConflictException("Each file can be up to 10 MB so it can go by email.");
    const filename = prepareUploadFilename(file.originalname, file.buffer, file.mimetype || "", "attachment");
    const mimeType = mimeForFilename(filename, file.mimetype || "");
    const scan = await scanBuffer(file.buffer, filename, mimeType, { host: env().CLAMAV_HOST, port: env().CLAMAV_PORT });
    if (!scan.clean) throw new ConflictException(scan.details || "This file was rejected.");

    return this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      if (!isReviewable(assignment.status)) throw new ConflictException("This submission is not waiting for review.");
      const schema = formSchemaDefinition.parse(assignment.formVersion.schema);
      if (!schema.fields.some((item) => item.id === field && item.type !== "heading" && item.type !== "info")) {
        throw new ConflictException("That field is not part of this form.");
      }
      const already = await tx.correctionAttachment.count({
        where: { organizationId: user.organizationId, assignmentId: id, fieldId: field, correctionRequestId: null },
      });
      if (already >= CORRECTION_FILES_PER_FIELD) {
        throw new ConflictException(`You can attach up to ${CORRECTION_FILES_PER_FIELD} files to one comment.`);
      }
      const attachmentId = randomUUID();
      const storageKey = `org/${user.organizationId}/corrections/${id}/${attachmentId}`;
      try {
        await this.storage.put(user.organizationId, storageKey, file.buffer, mimeType);
      } catch (error) {
        throw new ConflictException(`The file could not be stored. ${error instanceof Error ? error.message : "Storage failed."}`);
      }
      const saved = await tx.correctionAttachment.create({
        data: {
          id: attachmentId,
          organizationId: user.organizationId,
          assignmentId: id,
          fieldId: field,
          storageKey,
          filename,
          mimeType,
          sizeBytes: file.size,
          checksum: createHash("sha256").update(file.buffer).digest("hex"),
          uploadedById: user.id,
        },
      });
      return { data: { id: saved.id, fieldId: saved.fieldId, filename: saved.filename, sizeBytes: saved.sizeBytes } };
    });
  }

  /** Takes back a file that has not been sent yet. */
  async removeCorrectionFile(user: AuthContext, assignmentId: string, fileId: string) {
    const id = z.string().uuid().parse(assignmentId);
    const attachmentId = z.string().uuid().parse(fileId);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      await this.load(tx, user, id);
      const removed = await tx.correctionAttachment.deleteMany({
        where: { id: attachmentId, organizationId: user.organizationId, assignmentId: id, correctionRequestId: null },
      });
      if (removed.count !== 1) throw new NotFoundException("That file was not found, or it was already sent.");
      return { data: { id: attachmentId } };
    });
  }

  async list(user: AuthContext, query: { cursor?: string; status?: string; q?: string; limit?: string }) {
    this.assertCanRead(user);
    const limit = Math.min(Number(query.limit ?? 25) || 25, 100);
    const cursor = decodeCursor(query.cursor);
    const filters: object[] = [];
    if (query.q) {
      filters.push({
        OR: [
          { vendor: { companyName: { contains: query.q, mode: "insensitive" } } },
          { vendor: { contactName: { contains: query.q, mode: "insensitive" } } },
          { vendor: { email: { contains: query.q, mode: "insensitive" } } },
          { vendor: { standNumber: { contains: query.q, mode: "insensitive" } } },
          { vendor: { sponsorCompanyName: { contains: query.q, mode: "insensitive" } } },
          { vendor: { stands: { some: { standNumber: { contains: query.q, mode: "insensitive" } } } } },
          { vendor: { stands: { some: { sponsorCompanyName: { contains: query.q, mode: "insensitive" } } } } },
          { vendorStand: { standNumber: { contains: query.q, mode: "insensitive" } } },
          { vendorStand: { sponsorCompanyName: { contains: query.q, mode: "insensitive" } } },
          { exhibition: { name: { contains: query.q, mode: "insensitive" } } },
          { formVersion: { template: { name: { contains: query.q, mode: "insensitive" } } } },
        ],
      });
    }
    if (cursor) {
      filters.push({
        OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }],
      });
    }
    const rows = await this.tenant.transaction(user.organizationId, async (tx) => {
      if (user.vendorId) {
        await syncStandAssignments(tx, {
          organizationId: user.organizationId,
          vendorId: user.vendorId,
          createdById: user.id,
        });
      }
      const found = await tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          ...(user.vendorId
            ? { vendorId: user.vendorId, vendor: { archivedAt: null } }
            : { vendor: ACTIVE_CONTRACTOR }),
          ...(query.status ? { status: query.status as AssignmentStatus } : user.vendorId ? { status: { not: "REVOKED" } } : {}),
          ...(filters.length ? { AND: filters } : {}),
        },
        include: assignmentInclude,
        orderBy: [
          { vendorStand: { sortOrder: "asc" } },
          { createdAt: "desc" },
          { id: "desc" },
        ],
        take: limit + 1,
      });
      for (const assignment of found) await this.adoptLatestPublished(tx, assignment);
      const latestFiles = await latestDocumentsByAssignmentField(
        tx,
        user.organizationId,
        found.map((row) => row.id),
      );
      const baselines = await this.baselineMap(tx, found);
      return { found, latestFiles, baselines };
    }, { timeout: 25_000, maxWait: 10_000 });
    const page = rows.found.slice(0, limit);
    const last = page.at(-1);
    return {
      data: page.map((row) => {
        const baselines = rows.baselines.get(row.id);
        return this.present(row, Boolean(user.vendorId), rows.latestFiles, baselines?.lock, baselines?.submitted);
      }),
      nextCursor: rows.found.length > limit && last ? encodeCursor(last.createdAt, last.id) : null,
    };
  }

  async get(user: AuthContext, id: string) {
    const row = await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      await this.adoptLatestPublished(tx, assignment);
      // Per-admin receipt only — never clears unread for other admins.
      if (!user.vendorId) {
        await this.markAssignmentRead(tx, user, assignment.id, assignment.updatedAt);
      }
      const latestFiles = await latestDocumentsByAssignmentField(tx, user.organizationId, [assignment.id]);
      const baselines = assignment.submission
        ? await formBaselines(tx, assignment.submission.id, assignment.submittedAt)
        : { lock: {}, submitted: {} };
      const staffFiles = !user.vendorId && user.permissions.includes("documents.read");
      const retired = staffFiles
        ? await tx.document.findMany({
            where: {
              organizationId: user.organizationId,
              assignmentId: assignment.id,
              deletedAt: null,
              status: "ARCHIVED",
              category: { startsWith: RETIRED_FILE_PREFIX },
            },
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              category: true,
              createdAt: true,
              versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true, createdAt: true } },
            },
          })
        : [];
      const schema = formSchemaDefinition.parse(assignment.formVersion.schema);
      const renderFields = schema.fields.filter((field) => field.key === "renders_3d" || field.key === "files_7");
      const previous = staffFiles && renderFields.length
        ? await tx.document.findMany({
            where: {
              organizationId: user.organizationId,
              assignmentId: assignment.id,
              fieldId: { in: renderFields.map((field) => field.id) },
              deletedAt: null,
              status: { in: ["AVAILABLE", "ARCHIVED", "REPLACED"] },
            },
            select: {
              id: true,
              fieldId: true,
              assignmentId: true,
              category: true,
              status: true,
              createdAt: true,
              versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true, createdAt: true, checksum: true } },
            },
          })
        : [];
      return { assignment, latestFiles, baseline: baselines.lock, submitted: baselines.submitted, retired, previous, renderFields };
    }, { timeout: 25_000, maxWait: 10_000 });
    return {
      data: {
        ...this.present(row.assignment, Boolean(user.vendorId), row.latestFiles, row.baseline, row.submitted),
        unread: false,
        ...(user.vendorId
          ? {}
          : {
              retiredFiles: row.retired.map((file) => ({
                documentId: file.id,
                fieldKey: file.category.slice(RETIRED_FILE_PREFIX.length),
                filename: file.versions[0]?.filename || "Uploaded file",
                uploadedAt: file.versions[0]?.createdAt ?? file.createdAt,
              })),
              previousFiles: row.renderFields.flatMap((field) => {
                const group = row.previous.filter((file) => file.fieldId === field.id);
                return previousUploadSet(group).map((file) => ({
                  documentId: file.id,
                  fieldKey: field.key,
                  filename: file.versions[0]?.filename || "Uploaded file",
                  uploadedAt: file.versions[0]?.createdAt ?? file.createdAt,
                }));
              }),
            }),
      },
    };
  }

  async assign(user: AuthContext, body: unknown) {
    const input = assignSchema.parse(body);
    const data = await this.tenant.transaction(user.organizationId, (tx) => this.createAssignment(tx, user, input));
    return this.get(user, data);
  }

  async assignMany(user: AuthContext, body: unknown) {
    const input = z.object({
      vendorIds: z.array(z.string().uuid()).min(1).max(500),
      exhibitionId: z.string().uuid(),
      formVersionId: z.string().uuid(),
    }).parse(body);
    const chunkSize = 25;
    let assigned = 0;
    const failed: string[] = [];
    for (let offset = 0; offset < input.vendorIds.length; offset += chunkSize) {
      const vendorIds = input.vendorIds.slice(offset, offset + chunkSize);
      try {
        assigned += await this.tenant.transaction(user.organizationId, async (tx) => {
          for (const vendorId of vendorIds) {
            await this.createAssignment(tx, user, {
              vendorId,
              exhibitionId: input.exhibitionId,
              formVersionId: input.formVersionId,
            }, { notifyAdmins: false });
          }
          return vendorIds.length;
        }, { timeout: 25_000, maxWait: 10_000 });
      } catch {
        for (const vendorId of vendorIds) {
          try {
            await this.tenant.transaction(user.organizationId, (tx) => this.createAssignment(tx, user, {
              vendorId,
              exhibitionId: input.exhibitionId,
              formVersionId: input.formVersionId,
            }, { notifyAdmins: false }), { timeout: 15_000, maxWait: 5_000 });
            assigned += 1;
          } catch {
            failed.push(vendorId);
          }
        }
      }
    }
    if (assigned > 0) {
      const idempotencyKey = `bulk-assign:${input.exhibitionId}:${input.formVersionId}:${sha256([...input.vendorIds].sort().join(","))}`;
      const bodyText = `${assigned} vendors were assigned the form. Send each invitation from the Vendors list.${failed.length ? ` ${failed.length} could not be assigned.` : ""}`;
      await this.tenant.transaction(user.organizationId, (tx) => this.notifyAdmins(tx, user.organizationId, {
        idempotencyKey,
        template: "invitations-queued",
        vars: { assigned, bodyText },
        link: "/admin/vendors",
      }), { timeout: 15_000, maxWait: 5_000 });
    }
    return { data: { assigned, failed: failed.length, failedVendorIds: failed } };
  }

  async mailSummary(user: AuthContext, body: unknown) {
    const input = z.object({
      vendorIds: z.array(z.string().uuid()).max(500),
      expectInvitation: z.boolean().optional(),
    }).parse(body);
    const data = await this.tenant.transaction(user.organizationId, (tx) => this.mailRows(tx, user.organizationId, input.vendorIds, Boolean(input.expectInvitation)));
    return { data };
  }

  async resendFailedMail(user: AuthContext, body: unknown) {
    const input = z.object({
      vendorIds: z.array(z.string().uuid()).min(1).max(500),
      exhibitionId: z.string().uuid().optional(),
      formVersionId: z.string().uuid().optional(),
    }).parse(body);
    const rows = await this.tenant.transaction(user.organizationId, (tx) => this.mailRows(tx, user.organizationId, input.vendorIds, Boolean(input.formVersionId)));
    let resent = 0;
    for (const row of rows.failedVendors) {
      if (row.outboxId && row.outboxStatus === "FAILED") {
        const updated = await this.processor.retry(user.organizationId, row.outboxId);
        if (updated) resent += 1;
        continue;
      }
      if (row.outboxId || !input.exhibitionId || !input.formVersionId) continue;
      await this.tenant.transaction(user.organizationId, (tx) => this.createAssignment(tx, user, {
        vendorId: row.id,
        exhibitionId: input.exhibitionId!,
        formVersionId: input.formVersionId!,
      }, { notifyAdmins: false }), { timeout: 15_000, maxWait: 5_000 });
      resent += 1;
    }
    return { data: { resent } };
  }

  async createAssignment(tx: Tx, user: AuthContext, input: z.infer<typeof assignSchema>, _options?: { notifyAdmins?: boolean }) {
    const [vendor, exhibition, version] = await Promise.all([
      tx.vendor.findFirst({
        where: { id: input.vendorId, organizationId: user.organizationId, archivedAt: null },
        include: { users: { select: { id: true } } },
      }),
      tx.exhibition.findFirst({ where: { id: input.exhibitionId, organizationId: user.organizationId } }),
      tx.formVersion.findFirst({
        where: { id: input.formVersionId, organizationId: user.organizationId },
        include: { template: true },
      }),
    ]);
    if (!vendor || !exhibition || !version) throw new NotFoundException("Vendor, exhibition, or form version was not found.");
    if (version.template.archivedAt) throw new ConflictException("This form is archived.");
    const deadline = new Date(input.deadline ?? env().DEFAULT_FORM_DEADLINE);
    const stands = await tx.vendorStand.findMany({
      where: { organizationId: user.organizationId, vendorId: vendor.id },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    const standIds = stands.length ? stands.map((stand) => stand.id) : [null];
    let firstId = "";
    for (const vendorStandId of standIds) {
      const existing = await tx.formAssignment.findFirst({
        where: {
          organizationId: user.organizationId,
          vendorId: vendor.id,
          exhibitionId: exhibition.id,
          formVersionId: version.id,
          vendorStandId,
          status: { not: "REVOKED" },
        },
        select: { id: true },
      });
      if (existing) {
        if (!firstId) firstId = existing.id;
        continue;
      }
      const assignment = await tx.formAssignment.create({
        data: {
          organizationId: user.organizationId,
          vendorId: vendor.id,
          exhibitionId: exhibition.id,
          formVersionId: version.id,
          vendorStandId,
          deadline,
          createdById: user.id,
          status: "INVITED",
        },
      });
      if (!firstId) firstId = assignment.id;
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "assignment.created",
        resourceType: "assignment",
        resourceId: assignment.id,
        vendorId: vendor.id,
        newValue: { formVersionId: version.id, exhibitionId: exhibition.id, vendorStandId },
      });
    }
    await tx.vendorExhibition.upsert({
      where: { vendorId_exhibitionId: { vendorId: vendor.id, exhibitionId: exhibition.id } },
      update: {},
      create: { organizationId: user.organizationId, vendorId: vendor.id, exhibitionId: exhibition.id },
    });
    // Invitation email is sent later from the Vendors list (one-time Send mail button).
    return firstId;
  }

  /** Queues the combined contractor account + submission invitation email. */
  async sendInvite(user: AuthContext, id: string, body: unknown = {}) {
    const input = z.object({ force: z.boolean().optional() }).parse(body ?? {});
    await this.tenant.transaction(user.organizationId, async (tx) => {
      await this.queueInviteEmail(tx, user, id, { force: Boolean(input.force) });
    });
    await this.kickMailQueue();
    return this.get(user, id);
  }

  /** Bulk-queue invitation emails for selected assignments. */
  async sendInvites(user: AuthContext, body: unknown) {
    const input = z.object({
      assignmentIds: z.array(z.string().uuid()).min(1).max(200),
      force: z.boolean().optional(),
    }).parse(body);
    const uniqueIds = [...new Set(input.assignmentIds)];
    let sent = 0;
    const skipped: { assignmentId: string; reason: string }[] = [];
    for (const assignmentId of uniqueIds) {
      try {
        await this.tenant.transaction(user.organizationId, async (tx) => {
          await this.queueInviteEmail(tx, user, assignmentId, { force: Boolean(input.force) });
        });
        sent += 1;
      } catch (error) {
        const reason = error instanceof ConflictException || error instanceof NotFoundException
          ? error.message
          : "Could not queue invitation email.";
        skipped.push({ assignmentId, reason });
      }
    }
    if (sent > 0) await this.kickMailQueue(Math.min(20, sent + 2));
    return { data: { sent, skipped, requested: uniqueIds.length } };
  }

  /** Create a fresh invite/portal link an organizer can copy and send manually. */
  async inviteLink(user: AuthContext, id: string) {
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      if (["APPROVED", "REVOKED", "REJECTED"].includes(assignment.status)) {
        throw new ConflictException("This assignment no longer has an open invite link.");
      }
      const purpose = assignment.status === "CORRECTION_REQUESTED" ? "CORRECTION" : "FORM_ASSIGNMENT";
      const invite = await this.createInviteToken(tx, user, {
        vendor: assignment.vendor,
        assignmentId: assignment.id,
        purpose,
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "invitation.link_created",
        resourceType: "assignment",
        resourceId: id,
        vendorId: assignment.vendorId,
      });
      return {
        data: {
          link: invite.link,
          portal: invite.portal,
          expiresAt: invite.expiresAt.toISOString(),
        },
      };
    });
  }

  private async queueInviteEmail(
    tx: Tx,
    user: AuthContext,
    id: string,
    options: { force?: boolean } = {},
  ) {
    const assignment = await this.load(tx, user, id);
    if (assignment.invitationSentAt && !options.force) {
      throw new ConflictException("The invitation email was already sent for this form. Use Send again to resend it.");
    }
    if (assignment.invitationSentAt) {
      const elapsedMs = Date.now() - new Date(assignment.invitationSentAt).getTime();
      if (elapsedMs < INVITE_RESEND_COOLDOWN_MS) {
        const minutesLeft = Math.max(1, Math.ceil((INVITE_RESEND_COOLDOWN_MS - elapsedMs) / 60_000));
        throw new ConflictException(
          `Please wait ${minutesLeft} more minute${minutesLeft === 1 ? "" : "s"} before sending this invitation again.`,
        );
      }
    }
    if (["APPROVED", "REVOKED", "REJECTED"].includes(assignment.status)) {
      throw new ConflictException("This assignment can no longer be invited.");
    }

    // Regenerate a temporary password for first-time contractors so the email can include it
    // for the change-password screen (current temporary password is required there).
    let password: string | undefined;
    const vendorUserId = assignment.vendor.users?.[0]?.id;
    if (vendorUserId) {
      const account = await tx.user.findUnique({
        where: { id: vendorUserId },
        select: { id: true, mustChangePassword: true },
      });
      if (account?.mustChangePassword) {
        password = temporaryPassword();
        await tx.user.update({
          where: { id: account.id },
          data: {
            passwordHash: await argonHash(password, argonOptions),
            mustChangePassword: true,
            status: "ACTIVE",
          },
        });
      }
    }

    await this.issueInvitation(tx, user, {
      vendor: assignment.vendor,
      assignmentId: assignment.id,
      purpose: "FORM_ASSIGNMENT",
      kind: "invitation",
      formName: assignment.formVersion.template.name,
      exhibitionName: assignment.exhibition.name,
      intro: `${user.name} assigned ${assignment.formVersion.template.name} for ${assignment.exhibition.name}.`,
      password,
      notifyAdmins: false,
    });
    // Stamp every send/resend so the 30-minute cooldown applies from the latest mail.
    await tx.formAssignment.update({
      where: { id: assignment.id },
      data: { invitationSentAt: new Date() },
    });
    await this.audit.record(tx, {
      organizationId: user.organizationId,
      actorId: user.id,
      actorRole: user.roles.join(","),
      action: options.force ? "invitation.resent" : "invitation.sent",
      resourceType: "assignment",
      resourceId: id,
      vendorId: assignment.vendorId,
    });
  }

  async resend(user: AuthContext, id: string) {
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      if (["APPROVED", "REVOKED", "REJECTED"].includes(assignment.status)) {
        throw new ConflictException("This assignment can no longer be re-invited.");
      }
      const purpose = assignment.status === "CORRECTION_REQUESTED" ? "CORRECTION" : "FORM_ASSIGNMENT";
      await this.issueInvitation(tx, user, {
        vendor: assignment.vendor,
        assignmentId: assignment.id,
        purpose,
        kind: purpose === "CORRECTION" ? "correction" : "reminder",
        formName: assignment.formVersion.template.name,
        exhibitionName: assignment.exhibition.name,
        intro: purpose === "CORRECTION" ? "Some answers need to be corrected." : "This is a reminder to complete your assigned form.",
        deadline: assignment.deadline
          ? assignment.deadline.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
          : "the submission deadline",
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "invitation.resent",
        resourceType: "assignment",
        resourceId: id,
        vendorId: assignment.vendorId,
      });
    });
    return this.get(user, id);
  }

  /** Queue the Submission Deadline Reminder email for one assignment. */
  async sendDeadlineReminder(user: AuthContext, id: string) {
    await this.tenant.transaction(user.organizationId, async (tx) => {
      await this.queueDeadlineReminder(tx, user, id);
    });
    await this.kickMailQueue();
    return this.get(user, id);
  }

  /** Queue deadline reminders for many assignments (single or multi-select from Vendors). */
  async sendDeadlineReminders(user: AuthContext, body: unknown) {
    const input = z.object({
      assignmentIds: z.array(z.string().uuid()).min(1).max(200),
    }).parse(body);
    const uniqueIds = [...new Set(input.assignmentIds)];
    let sent = 0;
    const skipped: { assignmentId: string; reason: string }[] = [];
    for (const assignmentId of uniqueIds) {
      try {
        await this.tenant.transaction(user.organizationId, async (tx) => {
          await this.queueDeadlineReminder(tx, user, assignmentId);
        });
        sent += 1;
      } catch (error) {
        const reason = error instanceof ConflictException || error instanceof NotFoundException
          ? error.message
          : "Could not queue reminder.";
        skipped.push({ assignmentId, reason });
      }
    }
    if (sent > 0) await this.kickMailQueue(Math.min(20, sent + 2));
    return { data: { sent, skipped, requested: uniqueIds.length } };
  }

  private async queueDeadlineReminder(tx: Tx, user: AuthContext, assignmentId: string) {
    const assignment = await this.load(tx, user, assignmentId);
    if (["APPROVED", "REVOKED", "REJECTED"].includes(assignment.status)) {
      throw new ConflictException("Deadline reminders cannot be sent for closed assignments.");
    }
    await this.issueInvitation(tx, user, {
      vendor: assignment.vendor,
      assignmentId: assignment.id,
      purpose: "FORM_ASSIGNMENT",
      kind: "reminder",
      formName: assignment.formVersion.template.name,
      exhibitionName: assignment.exhibition.name,
      intro: "This is a friendly reminder that your contractor submission is still pending.",
      deadline: assignment.deadline
        ? assignment.deadline.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
        : "the submission deadline",
    });
    await this.audit.record(tx, {
      organizationId: user.organizationId,
      actorId: user.id,
      actorRole: user.roles.join(","),
      action: "reminder.sent",
      resourceType: "assignment",
      resourceId: assignmentId,
      vendorId: assignment.vendorId,
    });
  }

  async replaceForm(user: AuthContext, id: string, body: unknown) {
    const input = z.object({ formVersionId: z.string().uuid() }).parse(body);
    const assignmentId = await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      if (assignment.status === "REVOKED") throw new NotFoundException();
      const version = await tx.formVersion.findFirst({
        where: { id: input.formVersionId, organizationId: user.organizationId },
        include: { template: true },
      });
      if (!version || version.template.archivedAt) throw new NotFoundException("That published form was not found.");

      // Reset every stand copy for this exhibition so multi-stand contractors stay on the same form.
      const siblings = await tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          vendorId: assignment.vendorId,
          exhibitionId: assignment.exhibitionId,
          status: { not: "REVOKED" },
        },
        include: { submission: { select: { id: true } } },
      });
      const targets = siblings.length ? siblings : [assignment];
      let primaryId = assignment.id;

      for (const target of targets) {
        if (target.formVersionId === version.id) {
          if (target.id === assignment.id) primaryId = target.id;
          continue;
        }
        const taken = await tx.formAssignment.findFirst({
          where: {
            organizationId: user.organizationId,
            vendorId: target.vendorId,
            exhibitionId: target.exhibitionId,
            formVersionId: version.id,
            vendorStandId: target.vendorStandId,
            status: { not: "REVOKED" },
            NOT: { id: target.id },
          },
        });
        if (taken) {
          await this.retireAssignment(tx, user, target.id, target.vendorId, version.id);
          if (["REVOKED", "REJECTED", "WITHDRAWN", "EXPIRED"].includes(taken.status)) {
            await tx.formAssignment.update({
              where: { id: taken.id },
              data: {
                status: "INVITED",
                invitationSentAt: null,
                submittedAt: null,
                approvedAt: null,
                approvedById: null,
                approvedRevisionId: null,
                lockVersion: { increment: 1 },
              },
            });
          } else {
            await tx.formAssignment.update({
              where: { id: taken.id },
              data: { invitationSentAt: null },
            });
          }
          if (target.id === assignment.id) primaryId = taken.id;
          continue;
        }
        if (target.submission) {
          await tx.correctionRequest.updateMany({
            where: { submissionId: target.submission.id, status: "OPEN" },
            data: { status: "RESOLVED", resolvedAt: new Date() },
          });
        }
        await tx.formAssignment.update({
          where: { id: target.id },
          data: {
            formVersionId: version.id,
            status: "INVITED",
            invitationSentAt: null,
            submittedAt: null,
            approvedAt: null,
            approvedById: null,
            approvedRevisionId: null,
            lockVersion: { increment: 1 },
          },
        });
        await this.audit.record(tx, {
          organizationId: user.organizationId,
          actorId: user.id,
          actorRole: user.roles.join(","),
          action: "assignment.form_changed",
          resourceType: "assignment",
          resourceId: target.id,
          vendorId: target.vendorId,
          newValue: {
            formVersionId: version.id,
            previousStatus: target.status,
            vendorStandId: target.vendorStandId,
          },
        });
        if (target.id === assignment.id) primaryId = target.id;
      }
      return primaryId;
    });
    return this.get(user, assignmentId);
  }

  async revoke(user: AuthContext, id: string) {
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      assertTransition(assignment.status, "REVOKED");
      await tx.formAssignment.update({ where: { id }, data: { status: "REVOKED", lockVersion: { increment: 1 } } });
      await tx.invitation.updateMany({
        where: { assignmentId: id, usedAt: null, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "assignment.revoked",
        resourceType: "assignment",
        resourceId: id,
        vendorId: assignment.vendorId,
      });
    });
    return this.get(user, id);
  }

  async saveDraft(user: AuthContext, id: string, body: unknown) {
    const input = valuesSchema.parse(body);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      await this.adoptLatestPublished(tx, assignment);
      this.assertVendorActor(user, assignment.vendorId);
      const completing = canCompleteMissingFields(assignment.status as AssignmentStatus);
      // Submitted forms stay locked except for answers the organizer cleared.
      if (!canVendorEdit(assignment.status as AssignmentStatus) && !completing) {
        throw new ConflictException("This form is not open for editing.");
      }
      // Correction-requested and already-submitted forms keep their status until Submit.
      // Invited / expired reopen into in-progress.
      const nextStatus: AssignmentStatus =
        assignment.status === "CORRECTION_REQUESTED" || completing
          ? (assignment.status as AssignmentStatus)
          : "IN_PROGRESS";
      if (assignment.status === "INVITED" || assignment.status === "EXPIRED") {
        assertTransition(assignment.status, "IN_PROGRESS");
      }
      const submission = await this.ensureSubmission(tx, assignment.organizationId, assignment.id);
      const draftSchema = formSchemaDefinition.parse(assignment.formVersion.schema);
      const previous = this.currentValues(assignment);
      const vendorDetails = { stands: this.assignmentStands(assignment) };
      const latestFiles = await latestDocumentsByAssignmentField(tx, user.organizationId, [assignment.id]);
      const draftValues = withLatestFileAnswers(
        draftSchema,
        stripUnknownAnswers(
          draftSchema.fields,
          mergeProvidedDetails(
            draftSchema,
            vendorDetails,
            previous,
            input.values,
          ),
        ),
        latestFiles,
        assignment.id,
      );
      if (completing) {
        const baseline = withLiveStandAnswers(draftSchema, vendorDetails, await this.baselineValues(tx, assignment));
        const editable = new Set(await this.reopenedFieldIds(tx, assignment, draftSchema, vendorDetails));
        if (!editable.size) throw new ConflictException("This form is not open for editing.");
        for (const field of providedDetailFields(draftSchema, vendorDetails)) {
          const live = withLiveStandAnswers(draftSchema, vendorDetails, {});
          if (live[field.id] === undefined) delete draftValues[field.id];
          else draftValues[field.id] = live[field.id];
        }
        assertLockedFieldsUnchanged({
          fields: draftSchema.fields,
          previous: withLatestFileAnswers(draftSchema, baseline, latestFiles, assignment.id),
          next: draftValues,
          editableFieldIds: editable,
        });
      } else if (assignment.status === "CORRECTION_REQUESTED") {
        const baseline = withLiveStandAnswers(draftSchema, vendorDetails, await this.baselineValues(tx, assignment));
        const open = assignment.submission?.corrections.find((correction) => correction.status === "OPEN");
        const editable = new Set([
          ...(open?.fields.map((field) => field.fieldId) ?? []),
          ...(await this.reopenedFieldIds(tx, assignment, draftSchema, vendorDetails)),
        ]);
        for (const field of providedDetailFields(draftSchema, vendorDetails)) {
          if (editable.has(field.id)) continue;
          const live = withLiveStandAnswers(draftSchema, vendorDetails, {});
          if (live[field.id] === undefined) delete draftValues[field.id];
          else draftValues[field.id] = live[field.id];
        }
        assertLockedFieldsUnchanged({
          fields: draftSchema.fields,
          previous: withLatestFileAnswers(draftSchema, baseline, latestFiles, assignment.id),
          next: draftValues,
          editableFieldIds: editable,
        });
        this.assertUploadedPowerUnchanged(
          draftSchema,
          withLatestFileAnswers(draftSchema, withLiveStandAnswers(draftSchema, vendorDetails, previous), latestFiles, assignment.id),
          draftValues,
          assignment,
        );
      } else {
        this.assertUploadedPowerUnchanged(
          draftSchema,
          withLatestFileAnswers(draftSchema, withLiveStandAnswers(draftSchema, vendorDetails, previous), latestFiles, assignment.id),
          draftValues,
          assignment,
        );
      }
      await this.appendRevision(tx, assignment, submission.id, draftValues, user.id);
      const updated = await tx.formAssignment.updateMany({
        where: { id, lockVersion: input.lockVersion, status: assignment.status },
        data: { status: nextStatus, lockVersion: { increment: 1 } },
      });
      if (updated.count !== 1) throw new ConflictException("This record was updated by someone else. Reload and try again.");
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "submission.draft_saved",
        resourceType: "assignment",
        resourceId: id,
        vendorId: assignment.vendorId,
      });
    }, { timeout: 25_000, maxWait: 10_000 });
    return this.get(user, id);
  }

  async submit(user: AuthContext, id: string, body: unknown) {
    const input = valuesSchema.parse(body);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      await this.adoptLatestPublished(tx, assignment);
      this.assertVendorActor(user, assignment.vendorId);
      const correcting = assignment.status === "CORRECTION_REQUESTED";
      const completing = canCompleteMissingFields(assignment.status as AssignmentStatus);
      const next = correcting || completing ? "RESUBMITTED_PENDING_REVIEW" : "SUBMITTED_PENDING_REVIEW";
      if (!(completing && assignment.status === "RESUBMITTED_PENDING_REVIEW")) {
        assertTransition(assignment.status, next);
      }
      const schema = this.formSchemaFor(assignment);
      const previous = this.currentValues(assignment);
      // Only this stand's number / sponsor are filled in — each booth has its own form copy.
      const vendorDetails = { stands: this.assignmentStands(assignment) };
      const latestFiles = await latestDocumentsByAssignmentField(tx, user.organizationId, [assignment.id]);
      const values = withLatestFileAnswers(
        schema,
        stripUnknownAnswers(schema.fields, mergeProvidedDetails(schema, vendorDetails, previous, input.values)),
        latestFiles,
        assignment.id,
      );
      let storedValues = values;
      let changes: SubmissionChanges | undefined;
      const skipFieldIds = new Set(providedDetailFields(schema, vendorDetails).map((field) => field.id));
      if (completing) {
        const baseline = withLiveStandAnswers(schema, vendorDetails, await this.baselineValues(tx, assignment));
        const editable = new Set(await this.reopenedFieldIds(tx, assignment, schema, vendorDetails));
        if (!editable.size) throw new ConflictException("This form is not open for editing.");
        for (const field of providedDetailFields(schema, vendorDetails)) {
          if (editable.has(field.id)) continue;
          const live = withLiveStandAnswers(schema, vendorDetails, {});
          if (live[field.id] === undefined) delete values[field.id];
          else values[field.id] = live[field.id];
        }
        assertLockedFieldsUnchanged({
          fields: schema.fields,
          previous: withLatestFileAnswers(schema, baseline, latestFiles, assignment.id),
          next: values,
          editableFieldIds: editable,
        });
        const filledMissing = [...editable].some((fieldId) => !unfilledFieldIds(schema, values).includes(fieldId));
        if (!filledMissing) throw new ConflictException("Fill at least one empty field before submitting.");
        validateSubmission({ schema, values });
        storedValues = values;
        changes = submissionChanges({ schema, previous: baseline, next: values, fieldIds: editable, skipFieldIds });
      } else if (correcting) {
        const open = assignment.submission?.corrections[0];
        if (!open) throw new ConflictException("There is no open correction request.");
        const submitted = await this.baselineValues(tx, assignment);
        const baseline = withLiveStandAnswers(schema, vendorDetails, Object.keys(submitted).length ? submitted : previous);
        const editable = new Set([
          ...open.fields.map((field) => field.fieldId),
          ...(await this.reopenedFieldIds(tx, assignment, schema, vendorDetails)),
        ]);
        for (const field of providedDetailFields(schema, vendorDetails)) {
          if (editable.has(field.id)) continue;
          // Locked stand / sponsor fields always follow the live contractor profile.
          const live = withLiveStandAnswers(schema, vendorDetails, {});
          if (live[field.id] === undefined) delete values[field.id];
          else values[field.id] = live[field.id];
        }
        assertLockedFieldsUnchanged({
          fields: schema.fields,
          previous: withLatestFileAnswers(schema, baseline, latestFiles, assignment.id),
          next: values,
          editableFieldIds: editable,
        });
        validateSubmission({ schema, values, editableFieldIds: editable });
        storedValues = values;
        changes = submissionChanges({ schema, previous: baseline, next: values, fieldIds: editable, skipFieldIds });
        await tx.correctionRequest.update({
          where: { id: open.id },
          data: { status: "RESOLVED", resolvedAt: new Date() },
        });
      } else {
        // Deadline is informational only — INVITED / IN_PROGRESS / EXPIRED can all still submit.
        if (assignment.status !== "IN_PROGRESS" && assignment.status !== "INVITED" && assignment.status !== "EXPIRED") {
          throw new ConflictException("This form cannot be submitted from its current state.");
        }
        this.assertUploadedPowerUnchanged(
          schema,
          withLatestFileAnswers(schema, withLiveStandAnswers(schema, vendorDetails, previous), latestFiles, assignment.id),
          values,
          assignment,
        );
        validateSubmission({ schema, values });
      }
      // Remember stand / sponsor on the profile so they are not asked again.
      const typedDetails = detailsFromValues(schema, storedValues);
      if (!hasText(assignment.vendor.standNumber) && !hasText(assignment.vendor.sponsorCompanyName) && typedDetails.stands?.length) {
        await replaceVendorStands(tx, assignment.organizationId, assignment.vendorId, typedDetails.stands, {
          actorId: user.id,
        });
      }
      await this.assertDocuments(tx, assignment, schema, storedValues);
      const submission = await this.ensureSubmission(tx, assignment.organizationId, assignment.id);
      const revision = await this.appendRevision(tx, assignment, submission.id, storedValues, user.id);
      await tx.document.updateMany({
        where: { organizationId: assignment.organizationId, vendorId: assignment.vendorId, assignmentId: assignment.id },
        data: { submissionRevisionId: revision.id },
      });
      const updated = await tx.formAssignment.updateMany({
        where: { id, lockVersion: input.lockVersion, status: assignment.status },
        data: {
          status: next,
          lockVersion: { increment: 1 },
          submittedAt: new Date(),
          ...(completing && assignment.status === "APPROVED"
            ? { approvedAt: null, approvedById: null, approvedRevisionId: null }
            : {}),
        },
      });
      if (updated.count !== 1) throw new ConflictException("This record was updated by someone else. Reload and try again.");
      // Demo contractors never trigger mail to admins or the extra recipients.
      const stand = this.assignmentStands(assignment)[0];
      const standLabel = stand?.standNumber
        ? `stand ${stand.standNumber}${stand.sponsorCompanyName ? ` (${stand.sponsorCompanyName})` : ""}`
        : "";
      const summary = completing
        ? `${assignment.vendor.companyName} filled in fields that were left empty on ${assignment.formVersion.template.name} for ${assignment.exhibition.name}${standLabel ? ` · ${standLabel}` : ""}.`
        : `${assignment.vendor.companyName} ${correcting ? "resubmitted" : "submitted"} ${assignment.formVersion.template.name} for ${assignment.exhibition.name}${standLabel ? ` · ${standLabel}` : ""}.`;
      const details = submissionDetailsForMail({
        companyName: assignment.vendor.companyName,
        contactName: assignment.vendor.contactName,
        email: user.email || assignment.vendor.email,
        standNumber: stand?.standNumber,
        sponsorCompanyName: stand?.sponsorCompanyName,
        changes,
      });
      if (!assignment.vendor.hidden) await this.notifyReviewers(tx, user.organizationId, {
        idempotencyKey: `submission:${revision.id}`,
        link: `/admin/reviews/${assignment.id}`,
        assignmentId: assignment.id,
        vendorEmail: assignment.vendor.email,
        vendorUserId: assignment.vendor.users[0]?.id,
        vars: {
          companyName: assignment.vendor.companyName,
          formName: assignment.formVersion.template.name,
          exhibitionName: assignment.exhibition.name,
          subjectLine: completing
            ? `Missing details from ${assignment.vendor.companyName}${stand?.standNumber ? ` · ${stand.standNumber}` : ""}`
            : correcting
              ? `Resubmission from ${assignment.vendor.companyName}${stand?.standNumber ? ` · ${stand.standNumber}` : ""}`
              : `Submission from ${assignment.vendor.companyName}${stand?.standNumber ? ` · ${stand.standNumber}` : ""}`,
          bodyText: `${summary}\n\n${details}`,
          vendorSubjectLine: completing
            ? `We received your completed details – ${assignment.exhibition.name}${stand?.standNumber ? ` · ${stand.standNumber}` : ""}`
            : correcting
              ? `We received your corrections – ${assignment.exhibition.name}${stand?.standNumber ? ` · ${stand.standNumber}` : ""}`
              : `We received your submission – ${assignment.exhibition.name}${stand?.standNumber ? ` · ${stand.standNumber}` : ""}`,
          vendorBodyText: completing
            ? `Dear ${assignment.vendor.companyName},\n\nThank you. The details you added to ${assignment.formVersion.template.name}${standLabel ? ` (${standLabel})` : ""} were received and are waiting for review.\n\nOur team will review them and contact you if anything else is needed. You can follow the status at any time in your contractor portal.`
            : correcting
              ? `Dear ${assignment.vendor.companyName},\n\nThank you. Your corrections for ${assignment.formVersion.template.name}${standLabel ? ` (${standLabel})` : ""} were received and are waiting for review.\n\nOur team will review them and contact you if anything else is needed. You can follow the status at any time in your contractor portal.`
              : `Dear ${assignment.vendor.companyName},\n\nThank you. We received your submission for ${assignment.formVersion.template.name}${standLabel ? ` (${standLabel})` : ""} (${assignment.exhibition.name}). It is now waiting for review.\n\nOur team will check your documents and contact you if anything needs to be corrected. You can follow the status at any time in your contractor portal.`,
        },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: correcting || completing ? "submission.resubmitted" : "submission.submitted",
        resourceType: "submission_revision",
        resourceId: revision.id,
        vendorId: assignment.vendorId,
        newValue: { assignmentId: id, revisionNumber: revision.revisionNumber },
      });
    }, { timeout: 25_000, maxWait: 10_000 });
    await this.kickMailQueue(10);
    return this.get(user, id);
  }

  async requestCorrection(user: AuthContext, id: string, body: unknown) {
    const input = correctionSchema.parse(body);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      if (!isReviewable(assignment.status)) throw new ConflictException("This submission is not waiting for review.");
      const schema = formSchemaDefinition.parse(assignment.formVersion.schema);
      const known = new Set(schema.fields.filter((field) => field.type !== "heading" && field.type !== "info").map((field) => field.id));
      for (const field of input.fields) {
        if (!known.has(field.fieldId)) throw new ConflictException("A selected field is not part of this form version.");
      }
      assertTransition(assignment.status, "CORRECTION_REQUESTED");
      const revisionId = assignment.submission?.currentRevisionId;
      if (!revisionId || !assignment.submission) throw new ConflictException("There is no submission to correct.");
      // Files attached to the comments: they must be unsent files of this form, on the field they are listed under.
      const attachmentIds = input.fields.flatMap((field) => field.attachmentIds);
      if (new Set(attachmentIds).size !== attachmentIds.length) throw new ConflictException("A file was attached twice.");
      const stagedFiles = attachmentIds.length
        ? await tx.correctionAttachment.findMany({
            where: { id: { in: attachmentIds }, organizationId: user.organizationId, assignmentId: assignment.id, correctionRequestId: null },
          })
        : [];
      if (stagedFiles.length !== attachmentIds.length) throw new ConflictException("An attached file is no longer available. Attach it again.");
      for (const field of input.fields) {
        for (const attachmentId of field.attachmentIds) {
          if (stagedFiles.find((file) => file.id === attachmentId)?.fieldId !== field.fieldId) {
            throw new ConflictException("An attached file does not belong to that field.");
          }
        }
      }
      await tx.correctionRequest.updateMany({
        where: { submissionId: assignment.submission.id, status: "OPEN" },
        data: { status: "SUPERSEDED", resolvedAt: new Date() },
      });
      const correction = await tx.correctionRequest.create({
        data: {
          organizationId: user.organizationId,
          submissionId: assignment.submission.id,
          revisionId,
          requestedById: user.id,
          fields: {
            create: input.fields.map((field) => ({
              organizationId: user.organizationId,
              fieldId: field.fieldId,
              note: field.note,
            })),
          },
        },
      });
      const updated = await tx.formAssignment.updateMany({
        where: { id, lockVersion: input.lockVersion, status: assignment.status },
        data: { status: "CORRECTION_REQUESTED", lockVersion: { increment: 1 } },
      });
      if (updated.count !== 1) throw new ConflictException("This record was updated by someone else. Reload and try again.");
      if (stagedFiles.length) {
        await tx.correctionAttachment.updateMany({
          where: { id: { in: attachmentIds }, organizationId: user.organizationId },
          data: { correctionRequestId: correction.id },
        });
      }
      const fieldList = input.fields
        .map((field, index) => {
          const match = schema.fields.find((item) => item.id === field.fieldId);
          const names = field.attachmentIds.map((attachmentId) => stagedFiles.find((file) => file.id === attachmentId)?.filename).filter(Boolean);
          const attached = names.length ? `\n      Attached file${names.length === 1 ? "" : "s"}: ${names.join(", ")}` : "";
          return `${index + 1}.  ${match?.label ?? field.fieldId}  —  ${field.note}${attached}`;
        })
        .join("\n");
      await this.issueInvitation(tx, user, {
        vendor: assignment.vendor,
        assignmentId: assignment.id,
        purpose: "CORRECTION",
        kind: "correction",
        formName: assignment.formVersion.template.name,
        exhibitionName: assignment.exhibition.name,
        fieldCount: input.fields.length,
        attachments: stagedFiles.map((file) => ({ storageKey: file.storageKey, filename: file.filename, mimeType: file.mimeType })),
        intro: input.fields.map((field) => field.note).join("\n"),
        fieldList,
        deadline: assignment.deadline
          ? assignment.deadline.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })
          : "as soon as possible",
        notifyAdmins: false,
      });
      for (const field of input.fields) {
        await this.audit.record(tx, {
          organizationId: user.organizationId,
          actorId: user.id,
          actorRole: user.roles.join(","),
          action: "correction.requested",
          resourceType: "correction_request",
          resourceId: correction.id,
          vendorId: assignment.vendorId,
          fieldId: field.fieldId,
          newValue: { note: field.note },
        });
      }
    });
    await this.kickMailQueue(5);
    return this.get(user, id);
  }

  async approve(user: AuthContext, id: string, body: unknown) {
    const input = z.object({ lockVersion: z.number().int().nonnegative() }).parse(body);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      if (!isReviewable(assignment.status)) throw new ConflictException("This submission is not waiting for approval.");
      const revisionId = assignment.submission?.currentRevisionId;
      if (!revisionId) throw new ConflictException("There is no revision to approve.");
      assertTransition(assignment.status, "APPROVED");
      const updated = await tx.formAssignment.updateMany({
        where: { id, lockVersion: input.lockVersion, status: assignment.status },
        data: {
          status: "APPROVED",
          lockVersion: { increment: 1 },
          approvedAt: new Date(),
          approvedById: user.id,
          approvedRevisionId: revisionId,
        },
      });
      if (updated.count !== 1) throw new ConflictException("This record was updated by someone else. Reload and try again.");
      // Design / form approval stays internal. Contractors are not emailed.
      const idempotencyKey = `approval:${revisionId}`;
      const approvalVars = {
        companyName: assignment.vendor.companyName,
        formName: assignment.formVersion.template.name,
        exhibitionName: assignment.exhibition.name,
      };
      await this.notifyAdmins(tx, user.organizationId, {
        idempotencyKey,
        template: "approved",
        vars: approvalVars,
        link: `/admin/reviews/${assignment.id}`,
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "submission.approved",
        resourceType: "submission_revision",
        resourceId: revisionId,
        vendorId: assignment.vendorId,
        newValue: { assignmentId: id },
      });
    });
    await this.kickMailQueue(5);
    return this.get(user, id);
  }

  async reject(user: AuthContext, id: string, body: unknown) {
    const input = z.object({ lockVersion: z.number().int().nonnegative(), reason: z.string().min(3).max(2000) }).parse(body);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      if (!isReviewable(assignment.status)) throw new ConflictException("This submission cannot be rejected.");
      assertTransition(assignment.status, "REJECTED");
      const updated = await tx.formAssignment.updateMany({
        where: { id, lockVersion: input.lockVersion, status: assignment.status },
        data: { status: "REJECTED", lockVersion: { increment: 1 } },
      });
      if (updated.count !== 1) throw new ConflictException("This record was updated by someone else. Reload and try again.");
      const rejectionKey = `rejection:${id}:${input.lockVersion}`;
      const rejectionVars = {
        companyName: assignment.vendor.companyName,
        formName: assignment.formVersion.template.name,
        exhibitionName: assignment.exhibition.name,
        reason: input.reason,
      };
      const rejectedCopy = await this.mailCopy(tx, user.organizationId, "rejected", rejectionVars);
      await this.outbox.enqueue(tx, {
        organizationId: user.organizationId,
        type: "email.rejected",
        idempotencyKey: rejectionKey,
        payload: {
          to: assignment.vendor.email,
          userId: assignment.vendor.users[0]?.id,
          template: "rejected",
          audience: "vendor",
          subject: rejectedCopy.subject,
          title: rejectedCopy.title,
          text: rejectedCopy.body,
          actionLabel: rejectedCopy.actionLabel,
          vars: rejectionVars,
          link: `/vendor/assignments/${assignment.id}`,
          actionUrl: `${env().WEB_ORIGIN.replace(/\/$/, "")}/vendor/assignments/${assignment.id}`,
          idempotencyKey: rejectionKey,
        },
      });
      await this.notifyAdmins(tx, user.organizationId, {
        idempotencyKey: rejectionKey,
        template: "rejected",
        vars: rejectionVars,
        link: `/admin/reviews/${assignment.id}`,
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "submission.rejected",
        resourceType: "assignment",
        resourceId: id,
        vendorId: assignment.vendorId,
        newValue: { reason: input.reason },
      });
    });
    await this.kickMailQueue(5);
    return this.get(user, id);
  }

  async addNote(user: AuthContext, id: string, body: unknown) {
    const input = z.object({ body: z.string().min(1).max(4000) }).parse(body);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      const submission = await this.ensureSubmission(tx, assignment.organizationId, assignment.id);
      await tx.reviewNote.create({
        data: {
          organizationId: user.organizationId,
          submissionId: submission.id,
          authorId: user.id,
          body: input.body,
        },
      });
    });
    return this.get(user, id);
  }

  /** Organizer removes files or text answers, or uploads replacement files, then the contractor and reviewers are emailed. */
  async saveFormDocuments(user: AuthContext, id: string, body: unknown) {
    if (user.vendorId) throw new ForbiddenException("Only an organizer can change files on a submitted form.");
    if (!user.permissions.includes("submissions.review")) {
      throw new ForbiddenException("You do not have permission for this action.");
    }
    const input = z.object({
      lockVersion: z.number().int().nonnegative(),
      removedDocumentIds: z.array(z.string().uuid()).max(100).default([]),
      removedFieldIds: z.array(z.string().uuid()).max(100).default([]),
      uploads: z.array(z.object({
        fieldId: z.string().uuid(),
        documentId: z.string().uuid(),
        filename: z.string().min(1).max(180),
      })).max(100).default([]),
    }).parse(body);
    if (!input.removedDocumentIds.length && !input.removedFieldIds.length && !input.uploads.length) {
      throw new ConflictException("Remove an answer or upload a file before saving.");
    }
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await this.load(tx, user, id);
      if (assignment.status === "REVOKED" || assignment.status === "WITHDRAWN") {
        throw new ConflictException("This form can no longer be changed.");
      }
      const schema = formSchemaDefinition.parse(assignment.formVersion.schema);
      const fileFields = new Map(schema.fields.filter((field) => ["file", "files", "image", "reupload"].includes(field.type)).map((field) => [field.id, field]));
      const submission = await this.ensureSubmission(tx, assignment.organizationId, assignment.id);
      const latestFiles = await latestDocumentsByAssignmentField(tx, user.organizationId, [assignment.id]);
      const values = withLatestFileAnswers(schema, this.currentValues(assignment), latestFiles, assignment.id);
      const removed = new Set(input.removedDocumentIds);
      const removedLabels: string[] = [];
      const uploadedLabels: string[] = [];
      const removedAnswers: { label: string; text: string }[] = [];
      let removedPowerField = false;
      let removedPowerStorageKeys: string[] = [];
      const standForDetails = this.assignmentStands(assignment)[0] ?? null;
      const fieldsById = new Map(schema.fields.map((field) => [field.id, field]));
      for (const fieldId of [...new Set(input.removedFieldIds)]) {
        const field = fieldsById.get(fieldId);
        if (!field || !isRemovableTextField(field, standForDetails)) {
          throw new ConflictException("That text field cannot be removed.");
        }
        const previous = values[field.id];
        if (!hasRemovableTextAnswer(previous)) {
          throw new ConflictException(`${field.label} has no text to remove.`);
        }
        removedAnswers.push({ label: field.label, text: textAnswerForMail(field, previous) });
        delete values[field.id];
      }

      if (removed.size) {
        const documents = await tx.document.findMany({
          where: {
            id: { in: [...removed] },
            organizationId: user.organizationId,
            assignmentId: assignment.id,
            vendorId: assignment.vendorId,
            deletedAt: null,
          },
          select: {
            id: true,
            fieldId: true,
            versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { storageKey: true } },
          },
        });
        if (documents.length !== removed.size) throw new ConflictException("A file to remove was not found on this form.");
        removedPowerStorageKeys = documents
          .filter((document) => {
            const field = document.fieldId ? fileFields.get(document.fieldId) : undefined;
            return Boolean(field && isElectricPowerOrderField(field));
          })
          .map((document) => document.versions[0]?.storageKey)
          .filter((key): key is string => Boolean(key));
        removedPowerField = documents.some((document) => {
          const field = document.fieldId ? fileFields.get(document.fieldId) : undefined;
          return Boolean(field && isElectricPowerOrderField(field));
        });
        for (const field of fileFields.values()) {
          const current = fileEntries(values[field.id]);
          const removing = current.filter((file) => file.documentId && removed.has(file.documentId));
          if (!removing.length) continue;
          removedLabels.push(field.label);
          if (field.type === "files") {
            const kept = current.filter((file) => !file.documentId || !removed.has(file.documentId));
            if (kept.length) values[field.id] = kept;
            else delete values[field.id];
            await tx.document.updateMany({
              where: { id: { in: removing.map((file) => file.documentId) }, organizationId: user.organizationId },
              data: { status: "ARCHIVED", archivedAt: new Date() },
            });
            // Older uploads must not come back once the current set is trimmed.
            const keptIds = kept.map((file) => file.documentId);
            await tx.document.updateMany({
              where: {
                organizationId: user.organizationId,
                assignmentId: assignment.id,
                fieldId: field.id,
                deletedAt: null,
                status: "AVAILABLE",
                id: { notIn: [...keptIds, ...input.uploads.map((upload) => upload.documentId)] },
              },
              data: { status: "REPLACED", archivedAt: new Date() },
            });
            if (keptIds.length > 1) {
              await tx.document.updateMany({
                where: { organizationId: user.organizationId, id: { in: keptIds }, category: "form-upload" },
                data: { category: ADDED_FILE_CATEGORY },
              });
            }
          } else {
            delete values[field.id];
            await tx.document.updateMany({
              where: {
                organizationId: user.organizationId,
                assignmentId: assignment.id,
                fieldId: field.id,
                deletedAt: null,
                status: { in: ["AVAILABLE", "REPLACED"] },
              },
              data: { status: "ARCHIVED", archivedAt: new Date() },
            });
          }
        }
      }

      for (const upload of input.uploads) {
        const field = fileFields.get(upload.fieldId);
        if (!field) throw new ConflictException("That field does not accept files.");
        const document = await tx.document.findFirst({
          where: {
            id: upload.documentId,
            organizationId: user.organizationId,
            assignmentId: assignment.id,
            vendorId: assignment.vendorId,
            fieldId: upload.fieldId,
            status: "AVAILABLE",
            deletedAt: null,
          },
        });
        if (!document) throw new ConflictException("An uploaded file was not found on this form.");
        const entry = { documentId: upload.documentId, filename: upload.filename };
        if (field.type === "files") {
          const current = fileEntries(values[field.id]).filter((file) => file.documentId !== upload.documentId);
          values[field.id] = [entry, ...current];
        } else {
          values[field.id] = entry;
        }
        uploadedLabels.push(field.label);
      }

      const powerFieldIds = schema.fields.filter((field) => isElectricPowerOrderField(field)).map((field) => field.id);
      const powerStillFilled = powerFieldIds.some((fieldId) => {
        const value = values[fieldId];
        if (!value) return false;
        if (Array.isArray(value)) return value.length > 0;
        return typeof value === "object" && Boolean((value as { documentId?: string }).documentId);
      });
      if (removedPowerField && !powerStillFilled) {
        await this.packets.reopenPowerOrdersAfterRemoval(tx, {
          organizationId: user.organizationId,
          vendorId: assignment.vendorId,
          exhibitionId: assignment.exhibitionId,
          standNumber: standForDetails?.standNumber || assignment.vendor.standNumber || "",
          storageKeys: removedPowerStorageKeys,
        });
      }

      const revision = await this.appendRevision(tx, assignment, submission.id, values, user.id);
      const updated = await tx.formAssignment.updateMany({
        where: { id, lockVersion: input.lockVersion },
        data: { lockVersion: { increment: 1 } },
      });
      if (updated.count !== 1) throw new ConflictException("This record was updated by someone else. Reload and try again.");

      const stand = this.assignmentStands(assignment)[0];
      const standLabel = stand?.standNumber
        ? `stand ${stand.standNumber}${stand.sponsorCompanyName ? ` (${stand.sponsorCompanyName})` : ""}`
        : "";
      const mail = formAnswerUpdateMail({
        companyName: assignment.vendor.companyName,
        formName: assignment.formVersion.template.name,
        exhibitionName: assignment.exhibition.name,
        standLabel,
        standNumber: stand?.standNumber,
        removedFiles: removedLabels,
        uploadedFiles: uploadedLabels,
        removedAnswers,
      });
      if (!assignment.vendor.hidden) {
        await this.notifyReviewers(tx, user.organizationId, {
          idempotencyKey: `form-documents:${revision.id}`,
          link: `/admin/reviews/${assignment.id}`,
          assignmentId: assignment.id,
          vendorEmail: assignment.vendor.email,
          vendorUserId: assignment.vendor.users[0]?.id,
          vars: {
            companyName: assignment.vendor.companyName,
            formName: assignment.formVersion.template.name,
            exhibitionName: assignment.exhibition.name,
            subjectLine: mail.subjectLine,
            bodyText: mail.bodyText,
            vendorSubjectLine: mail.vendorSubjectLine,
            vendorBodyText: mail.vendorBodyText,
          },
        });
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "submission.documents_updated",
        resourceType: "submission_revision",
        resourceId: revision.id,
        vendorId: assignment.vendorId,
        newValue: { assignmentId: id, removed: removedLabels, uploaded: uploadedLabels, removedAnswers },
      });
    }, { timeout: 25_000, maxWait: 10_000 });
    await this.kickMailQueue(10);
    return this.get(user, id);
  }

  async submissions(user: AuthContext) {
    this.assertCanRead(user);
    if (user.vendorId) throw new ForbiddenException("Vendors cannot open the submissions list.");
    const submitted = new Set<string>(["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "APPROVED", "REJECTED", "CORRECTION_REQUESTED"]);
    const electricalKeys = new Set(["electrical_power_order_form", "electrical_order_form"]);
    const [assignments, vendors] = await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignmentRows = await tx.formAssignment.findMany({
        where: { organizationId: user.organizationId, status: { not: "REVOKED" }, vendor: ACTIVE_CONTRACTOR },
        select: {
          id: true,
          status: true,
          submittedAt: true,
          createdAt: true,
          updatedAt: true,
          vendor: {
            select: {
              id: true,
              reference: true,
              companyName: true,
              contactName: true,
              email: true,
              standNumber: true,
              sponsorCompanyName: true,
              stands: {
                orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
                select: { standNumber: true, sponsorCompanyName: true },
              },
            },
          },
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          exhibition: { select: { id: true, name: true } },
          formVersion: { select: { id: true, versionNumber: true, schema: true, template: { select: { name: true } } } },
          submission: { select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } } },
        },
        orderBy: [{ submittedAt: "desc" }, { updatedAt: "desc" }, { createdAt: "desc" }],
        take: 2000,
      });
      const vendorRows = await tx.vendor.findMany({
        where: { organizationId: user.organizationId, ...ACTIVE_CONTRACTOR, assignments: { none: {} } },
        select: {
          id: true,
          reference: true,
          companyName: true,
          contactName: true,
          email: true,
          standNumber: true,
          sponsorCompanyName: true,
          createdAt: true,
          stands: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { standNumber: true, sponsorCompanyName: true },
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 2000,
      });
      return [assignmentRows, vendorRows] as const;
    }, { timeout: 30_000, maxWait: 10_000 });
    const rows = assignments.map((assignment) => {
      const latest = assignment.submission?.revisions[0]?.data;
      const values = latest && typeof latest === "object" && !Array.isArray(latest) ? (latest as Record<string, unknown>) : {};
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const schema = parsed.success
        ? withAddressPdfRequirement(parsed.data, this.assignmentStands(assignment).map((stand) => stand.standNumber))
        : null;
      const fields = schema ? fieldAnswers(schema, values) : [];
      const electrical = parsed.success
        ? parsed.data.fields
            .filter((field) => electricalKeys.has(field.key))
            .map((field) => ({
              key: field.key,
              label: field.label,
              value: formatAnswerForExport(values[field.id]),
            }))
        : [];
      // Prefer this assignment's stand copy; otherwise expose vendor stands for one-row-per-stand expansion.
      const standNumber = assignment.vendorStand?.standNumber || "";
      const sponsorCompanyName = assignment.vendorStand?.sponsorCompanyName || "";
      const stands = assignment.vendorStand
        ? [{ standNumber, sponsorCompanyName }]
        : assignment.vendor.stands.length
          ? assignment.vendor.stands.map((stand) => ({
              standNumber: stand.standNumber || "",
              sponsorCompanyName: stand.sponsorCompanyName || "",
            }))
          : standsFromLegacy(assignment.vendor.standNumber || "", assignment.vendor.sponsorCompanyName || "");
      return {
        id: assignment.id,
        status: assignment.status,
        submitted: submitted.has(assignment.status),
        submittedAt: assignment.submittedAt,
        createdAt: assignment.createdAt,
        standNumber,
        sponsorCompanyName,
        stands,
        electrical,
        vendor: {
          id: assignment.vendor.id,
          reference: assignment.vendor.reference,
          companyName: assignment.vendor.companyName,
          contactName: assignment.vendor.contactName,
          email: assignment.vendor.email,
        },
        exhibition: assignment.exhibition,
        form: {
          versionId: assignment.formVersion.id,
          name: assignment.formVersion.template.name,
          versionNumber: assignment.formVersion.versionNumber,
        },
        fields,
        filledCount: fields.filter((field) => field.filled).length,
        fieldCount: fields.length,
      };
    });
    const waiting = vendors.map((vendor) => ({
      id: null as string | null,
      status: "NOT_ASSIGNED",
      submitted: false,
      submittedAt: null as Date | null,
      createdAt: vendor.createdAt,
      standNumber: "",
      sponsorCompanyName: "",
      stands: vendor.stands.length
        ? vendor.stands.map((stand) => ({
            standNumber: stand.standNumber || "",
            sponsorCompanyName: stand.sponsorCompanyName || "",
          }))
        : standsFromLegacy(vendor.standNumber || "", vendor.sponsorCompanyName || ""),
      electrical: [] as { key: string; label: string; value: string }[],
      vendor: {
        id: vendor.id,
        reference: vendor.reference,
        companyName: vendor.companyName,
        contactName: vendor.contactName,
        email: vendor.email,
      },
      exhibition: null,
      form: null,
      fields: [] as { id: string; label: string; filled: boolean }[],
      filledCount: 0,
      fieldCount: 0,
    }));
    // Newest activity first (submittedAt, else createdAt); oldest last.
    const data = [...rows, ...waiting].sort((left, right) => {
      const leftStamp = left.submittedAt ?? left.createdAt;
      const rightStamp = right.submittedAt ?? right.createdAt;
      const leftAt = leftStamp ? new Date(leftStamp).getTime() : 0;
      const rightAt = rightStamp ? new Date(rightStamp).getTime() : 0;
      if (leftAt !== rightAt) return rightAt - leftAt;
      if (left.submitted !== right.submitted) return left.submitted ? -1 : 1;
      return left.vendor.companyName.localeCompare(right.vendor.companyName);
    });
    return { data };
  }

  async reviewQueue(user: AuthContext) {
    const rows = await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignments = await tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          // Keep re-requested forms visible — status shows "Needs changes" until they resubmit.
          status: { in: ["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "CORRECTION_REQUESTED"] },
          vendor: ACTIVE_CONTRACTOR,
        },
        include: assignmentInclude,
        orderBy: [{ updatedAt: "desc" }, { submittedAt: "desc" }],
        // High enough for multi-stand contractors (one assignment row per stand).
        take: 500,
      });
      const unreadById = await this.unreadMap(
        tx,
        user.organizationId,
        user.id,
        assignments.map((row) => ({ id: row.id, updatedAt: row.updatedAt })),
      );
      const latestFiles = await latestDocumentsByAssignmentField(
        tx,
        user.organizationId,
        assignments.map((row) => row.id),
      );
      return assignments.map((row) => ({
        ...this.present(row, false, latestFiles),
        unread: unreadById.get(row.id) ?? true,
      }));
    }, { timeout: 25_000, maxWait: 10_000 });
    const unreadCount = rows.filter((row) => row.unread).length;
    return { data: rows, unreadCount };
  }

  async reviewUnreadCount(user: AuthContext) {
    const count = await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignments = await tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          status: { in: ["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "CORRECTION_REQUESTED"] },
          vendor: ACTIVE_CONTRACTOR,
        },
        select: { id: true, updatedAt: true },
        take: 500,
      });
      const unreadById = await this.unreadMap(tx, user.organizationId, user.id, assignments);
      return [...unreadById.values()].filter(Boolean).length;
    }, { timeout: 25_000, maxWait: 10_000 });
    return { data: { unreadCount: count } };
  }

  /** Contractors whose submitted form has been approved. */
  async approvedQueue(user: AuthContext) {
    const data = await this.tenant.transaction(user.organizationId, async (tx) => {
      const rows = await tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          status: "APPROVED",
          vendor: ACTIVE_CONTRACTOR,
        },
        include: assignmentInclude,
        orderBy: [{ approvedAt: "desc" }, { updatedAt: "desc" }],
        take: 500,
      });
      const latestFiles = await latestDocumentsByAssignmentField(tx, user.organizationId, rows.map((row) => row.id));
      return rows.map((row) => this.present(row, false, latestFiles));
    }, { timeout: 25_000, maxWait: 10_000 });
    return { data };
  }

  /** Contractors who were invited or started but have not submitted yet. */
  async incompleteQueue(user: AuthContext) {
    const rows = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          status: { in: ["INVITED", "IN_PROGRESS", "REJECTED", "EXPIRED"] },
          vendor: ACTIVE_CONTRACTOR,
          exhibition: { status: { not: "ARCHIVED" } },
        },
        include: {
          vendor: {
            select: {
              id: true,
              companyName: true,
              contactName: true,
              email: true,
              phone: true,
              standNumber: true,
              sponsorCompanyName: true,
              stands: {
                orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
                select: { standNumber: true, sponsorCompanyName: true },
              },
            },
          },
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          formVersion: { select: { schema: true, template: { select: { name: true } } } },
          submission: {
            select: {
              revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } },
            },
          },
        },
        orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
        take: 2000,
      }),
    { timeout: 25_000, maxWait: 10_000 });

    return {
      data: rows.map((row) => {
        const latest = row.submission?.revisions[0]?.data;
        const values = latest && typeof latest === "object" && !Array.isArray(latest) ? (latest as Record<string, unknown>) : {};
        const parsed = formSchemaDefinition.safeParse(row.formVersion.schema);
        const fields = parsed.success ? fieldAnswers(parsed.data, values) : [];
        const filledCount = fields.filter((field) => field.filled).length;
        const fieldCount = fields.length;
        const percent = fieldCount ? Math.round((filledCount / fieldCount) * 100) : 0;
        const stands = row.vendorStand
          ? [
              {
                standNumber: row.vendorStand.standNumber || "",
                sponsorCompanyName: row.vendorStand.sponsorCompanyName || "",
              },
            ]
          : row.vendor.stands.length
            ? row.vendor.stands.map((stand) => ({
                standNumber: stand.standNumber || "",
                sponsorCompanyName: stand.sponsorCompanyName || "",
              }))
            : standsFromLegacy(row.vendor.standNumber || "", row.vendor.sponsorCompanyName || "");
        const stand = stands[0] ?? { standNumber: "", sponsorCompanyName: "" };
        return {
          id: row.id,
          status: row.status,
          filledCount,
          fieldCount,
          percent,
          form: { name: row.formVersion.template.name },
          vendor: {
            companyName: row.vendor.companyName,
            contactName: row.vendor.contactName,
            email: row.vendor.email,
            phone: row.vendor.phone,
          },
          stand,
          stands,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      }),
    };
  }

  private async mailRows(tx: Tx, organizationId: string, vendorIds: string[], expectInvitation: boolean) {
    const vendors = await tx.vendor.findMany({
      where: { id: { in: vendorIds }, organizationId, ...ACTIVE_CONTRACTOR },
      select: { id: true, companyName: true, email: true },
    });
    const invitations = await tx.invitation.findMany({
      where: { organizationId, vendorId: { in: vendors.map((vendor) => vendor.id) }, purpose: { in: ["FORM_ASSIGNMENT", "CORRECTION"] } },
      orderBy: { createdAt: "desc" },
      select: { id: true, vendorId: true },
    });
    const latestInvitation = new Map<string, string>();
    for (const invitation of invitations) {
      if (invitation.vendorId && !latestInvitation.has(invitation.vendorId)) latestInvitation.set(invitation.vendorId, invitation.id);
    }
    const keys = [
      ...vendors.map((vendor) => `credentials:${vendor.id}`),
      ...[...latestInvitation.values()].map((id) => `invitation:${id}`),
    ];
    const [messages, events] = keys.length
      ? await Promise.all([
          tx.emailMessage.findMany({
            where: { organizationId, idempotencyKey: { in: keys } },
            select: { idempotencyKey: true, status: true, lastError: true, template: true, createdAt: true },
          }),
          tx.outboxEvent.findMany({
            where: { organizationId, idempotencyKey: { in: keys } },
            select: { id: true, idempotencyKey: true, status: true, lastError: true },
          }),
        ])
      : [[], []];
    const messageByKey = new Map(messages.map((message) => [message.idempotencyKey, message]));
    const eventByKey = new Map(events.map((event) => [event.idempotencyKey, event]));
    const failedVendors: { id: string; companyName: string; email: string; error: string; outboxId: string | null; outboxStatus: string | null }[] = [];
    let sent = 0;
    let sending = 0;
    let failed = 0;
    for (const vendor of vendors) {
      const invitationKey = latestInvitation.has(vendor.id) ? `invitation:${latestInvitation.get(vendor.id)}` : "";
      const credentialKey = `credentials:${vendor.id}`;
      const invitationMessage = invitationKey ? messageByKey.get(invitationKey) : undefined;
      const credentialMessage = messageByKey.get(credentialKey);
      const chosenKey = invitationMessage && (!credentialMessage || invitationMessage.createdAt >= credentialMessage.createdAt)
        ? invitationKey
        : credentialMessage
          ? credentialKey
          : invitationKey || credentialKey;
      const message = messageByKey.get(chosenKey);
      const event = eventByKey.get(chosenKey);
      const missingInvitation = expectInvitation && !invitationKey;
      const failedMail = message?.status === "FAILED" || message?.status === "BOUNCED" || event?.status === "FAILED" || missingInvitation;
      const sentMail = !failedMail && (message?.status === "SENT" || message?.status === "DELIVERED");
      if (sentMail) {
        sent += 1;
        continue;
      }
      if (failedMail) {
        failed += 1;
        failedVendors.push({
          id: vendor.id,
          companyName: vendor.companyName,
          email: vendor.email,
          error: message?.lastError || event?.lastError || (missingInvitation ? "The invitation was not queued." : "The message was not accepted."),
          outboxId: event?.status === "FAILED" ? event.id : null,
          outboxStatus: event?.status ?? null,
        });
        continue;
      }
      sending += 1;
    }
    return { transferred: vendors.length, sent, sending, failed, failedVendors };
  }

  private async mailCopy(
    tx: Tx,
    organizationId: string,
    key: EmailTemplateKey,
    vars: Record<string, string | number | undefined | null>,
  ) {
    const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
    return composeEmailTemplate(key, vars, parseStored(organization?.settings).emailTemplates);
  }

  /** Push queued emails out promptly when the API runs jobs inline. */
  private async kickMailQueue(limit = 5) {
    if (env().JOBS_MODE === "inline") await this.processor.flush(limit);
  }

  private async createInviteToken(
    tx: Tx,
    user: AuthContext,
    input: {
      vendor: { id: string; email: string };
      assignmentId: string;
      purpose: "FORM_ASSIGNMENT" | "CORRECTION";
    },
  ) {
    await tx.invitation.updateMany({
      where: { assignmentId: input.assignmentId, purpose: input.purpose, usedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const organization = await tx.organization.findUnique({ where: { id: user.organizationId }, select: { settings: true } });
    const stored = parseStored(organization?.settings);
    const invitationHours = effectiveSettings(stored).invitationTtlHours;
    const token = randomToken();
    const expiresAt = new Date(Date.now() + invitationHours * 60 * 60 * 1000);
    const invitation = await tx.invitation.create({
      data: {
        organizationId: user.organizationId,
        purpose: input.purpose,
        email: input.vendor.email,
        tokenHash: sha256(token),
        vendorId: input.vendor.id,
        assignmentId: input.assignmentId,
        expiresAt,
        createdById: user.id,
      },
    });
    const origin = env().WEB_ORIGIN.replace(/\/$/, "");
    return {
      invitation,
      token,
      invitationHours,
      expiresAt,
      link: `${origin}/invite/${token}`,
      portal: `${origin}/login`,
      stored,
    };
  }

  private async issueInvitation(
    tx: Tx,
    user: AuthContext,
    input: {
      vendor: { id: string; email: string; companyName: string; reference?: string; users?: { id: string }[] };
      assignmentId: string;
      purpose: "FORM_ASSIGNMENT" | "CORRECTION";
      kind: "invitation" | "invitation-changed" | "reminder" | "correction";
      formName: string;
      exhibitionName: string;
      intro: string;
      password?: string;
      fieldCount?: number;
      fieldList?: string;
      deadline?: string;
      notifyAdmins?: boolean;
      /** Files sent along with the email (read from storage when it is sent). */
      attachments?: { storageKey: string; filename: string; mimeType: string }[];
    },
  ) {
    const invite = await this.createInviteToken(tx, user, {
      vendor: input.vendor,
      assignmentId: input.assignmentId,
      purpose: input.purpose,
    });
    const idempotencyKey = `invitation:${invite.invitation.id}`;
    const fieldCount = input.fieldCount ?? 0;
    const hasTempPassword = Boolean(input.password);
    const vars = {
      companyName: input.vendor.companyName,
      formName: input.formName,
      exhibitionName: input.exhibitionName,
      email: input.vendor.email,
      password: input.password || "",
      passwordLine: hasTempPassword ? `• Temporary Password: ${input.password}\n` : "",
      loginInstructions: hasTempPassword
        ? "Login Instructions:\n1. Click on the Contractor Login Link above (or open the portal link).\n2. Enter your Login Email and Temporary Password.\n3. Change your temporary password when prompted.\n4. Complete the required contractor information and registration process."
        : "Login Instructions:\n1. Click on the Contractor Login Link above (or open the portal link).\n2. Sign in with your existing password.\n3. Use Forgot password on the login page if you need to reset it.",
      portal: invite.portal,
      vendorId: input.vendor.reference || input.vendor.id,
      intro: input.intro,
      fieldList: input.fieldList || input.intro,
      deadline: input.deadline || "the submission deadline",
      link: invite.link,
      invitationHours: invite.invitationHours,
      actorName: user.name,
      fieldCount,
      fieldCountPlural: fieldCount === 1 ? "" : "s",
    };
    const templateKey: EmailTemplateKey = input.kind;
    const copy = composeEmailTemplate(templateKey, vars, invite.stored.emailTemplates);
    const outboxTemplate = input.purpose === "CORRECTION" ? "correction" : input.kind === "reminder" ? "reminder" : "invitation";
    await this.outbox.enqueue(tx, {
      organizationId: user.organizationId,
      type: `email.${outboxTemplate}`,
      idempotencyKey,
      payload: {
        to: input.vendor.email,
        userId: input.vendor.users?.[0]?.id,
        template: templateKey,
        subject: copy.subject,
        title: copy.title,
        text: copy.body,
        actionLabel: copy.actionLabel,
        vars,
        link: `/invite/${invite.token}`,
        actionUrl: invite.link,
        audience: "vendor",
        idempotencyKey,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      },
    });
    if (input.notifyAdmins === false) return;
    await this.notifyAdmins(tx, user.organizationId, {
      idempotencyKey,
      template: input.purpose === "CORRECTION" ? "correction" : "invitation",
      vars: {
        companyName: input.vendor.companyName,
        companyEmail: input.vendor.email,
      },
      link: `/admin/reviews`,
    });
  }

  private async notifyAdmins(
    tx: Tx,
    organizationId: string,
    input: {
      idempotencyKey: string;
      template: string;
      vars: Record<string, string | number | undefined | null>;
      link: string;
    },
  ) {
    const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
    const overrides = parseStored(organization?.settings).emailTemplates;
    const catalogKey = catalogKeyFor(input.template, "admin") ?? "invitation-admin";
    const copy = composeEmailTemplate(catalogKey, input.vars, overrides);
    const admins = await tx.user.findMany({
      where: { organizationId, status: "ACTIVE", vendorId: null, roles: { some: { role: { name: "ORG_ADMIN" } } } },
    });
    for (const admin of admins) {
      const key = `${input.idempotencyKey}:admin:${admin.id}`;
      await this.outbox.enqueue(tx, {
        organizationId,
        type: `email.${input.template}`,
        idempotencyKey: key,
        payload: {
          to: admin.email,
          userId: admin.id,
          template: input.template,
          audience: "admin",
          subject: copy.subject,
          title: copy.title,
          text: copy.body,
          actionLabel: copy.actionLabel,
          vars: input.vars,
          link: input.link,
          idempotencyKey: key,
        },
      });
    }
  }

  private async notifyReviewers(
    tx: Tx,
    organizationId: string,
    input: {
      idempotencyKey: string;
      link: string;
      assignmentId: string;
      vendorEmail: string;
      vendorUserId?: string;
      vars: Record<string, string | number | undefined | null>;
    },
  ) {
    const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
    const overrides = parseStored(organization?.settings).emailTemplates;
    const vendorVars = {
      ...input.vars,
      subjectLine: input.vars.vendorSubjectLine ?? input.vars.subjectLine,
      bodyText: input.vars.vendorBodyText ?? input.vars.bodyText,
    };
    const vendorCopy = composeEmailTemplate("submission-ack", vendorVars, overrides);
    const adminCopy = composeEmailTemplate("submission-admin", {
      ...input.vars,
      bodyText: input.vars.bodyText,
    }, overrides);
    const vendorKey = `${input.idempotencyKey}:vendor`;
    const vendorFormPath = `/vendor/assignments/${input.assignmentId}`;
    const vendorFormUrl = `${env().WEB_ORIGIN.replace(/\/$/, "")}${vendorFormPath}`;
    await this.outbox.enqueue(tx, {
      organizationId,
      type: "email.submission",
      idempotencyKey: vendorKey,
      payload: {
        to: input.vendorEmail,
        userId: input.vendorUserId,
        template: "submission-ack",
        subject: vendorCopy.subject,
        title: vendorCopy.title,
        text: vendorCopy.body,
        actionLabel: vendorCopy.actionLabel,
        vars: vendorVars,
        link: vendorFormPath,
        actionUrl: vendorFormUrl,
        audience: "vendor",
        idempotencyKey: vendorKey,
      },
    });
    const reviewers = await tx.user.findMany({
      where: {
        organizationId,
        status: "ACTIVE",
        roles: { some: { role: { permissions: { some: { permission: { key: "submissions.review" } } } } } },
      },
    });
    for (const reviewer of reviewers) {
      const key = `${input.idempotencyKey}:reviewer:${reviewer.id}`;
      await this.outbox.enqueue(tx, {
        organizationId,
        type: "email.submission",
        idempotencyKey: key,
        payload: {
          to: reviewer.email,
          userId: reviewer.id,
          template: "submission-ack",
          subject: adminCopy.subject,
          title: adminCopy.title,
          text: adminCopy.body,
          actionLabel: adminCopy.actionLabel,
          vars: input.vars,
          link: input.link,
          audience: "admin",
          idempotencyKey: key,
        },
      });
    }
    // Extra fixed recipients get the same admin-style copy (skip anyone already notified).
    const alreadyNotified = new Set([
      input.vendorEmail.toLowerCase(),
      ...reviewers.map((reviewer) => reviewer.email.toLowerCase()),
    ]);
    const extras = env()
      .SUBMISSION_NOTIFY_EMAILS.split(",")
      .map((address) => address.trim().toLowerCase())
      .filter((address) => address && !alreadyNotified.has(address));
    for (const address of [...new Set(extras)]) {
      const key = `${input.idempotencyKey}:extra:${address}`;
      await this.outbox.enqueue(tx, {
        organizationId,
        type: "email.submission",
        idempotencyKey: key,
        payload: {
          to: address,
          template: "submission-ack",
          subject: adminCopy.subject,
          title: adminCopy.title,
          text: adminCopy.body,
          actionLabel: adminCopy.actionLabel,
          vars: input.vars,
          link: input.link,
          actionUrl: `${env().WEB_ORIGIN.replace(/\/$/, "")}${input.link}`,
          audience: "admin",
          idempotencyKey: key,
        },
      });
    }
  }

  private async assertDocuments(
    tx: Tx,
    assignment: { id: string; organizationId: string; vendorId: string },
    schema: FormSchemaDefinition,
    values: Record<string, unknown>,
  ) {
    const ids = [...new Set(collectDocumentIds(schema.fields, values))];
    if (!ids.length) return;
    const documents = await tx.document.findMany({
      where: { id: { in: ids }, organizationId: assignment.organizationId, vendorId: assignment.vendorId },
    });
    if (documents.length !== ids.length) throw new ConflictException("A file is missing or belongs to another vendor.");
    for (const document of documents) {
      if (document.status !== "AVAILABLE") throw new ConflictException("A file is still being scanned or was rejected.");
      if (document.assignmentId && document.assignmentId !== assignment.id) {
        throw new ConflictException("A file belongs to another form.");
      }
    }
    await tx.document.updateMany({
      where: { id: { in: ids } },
      data: { assignmentId: assignment.id },
    });
  }

  private async ensureSubmission(tx: Tx, organizationId: string, assignmentId: string) {
    const existing = await tx.submission.findUnique({ where: { assignmentId } });
    if (existing) return existing;
    return tx.submission.create({ data: { organizationId, assignmentId } });
  }

  private async appendRevision(
    tx: Tx,
    assignment: { organizationId: string; formVersionId: string },
    submissionId: string,
    values: Record<string, unknown>,
    actorId: string,
  ) {
    const last = await tx.submissionRevision.findFirst({
      where: { submissionId },
      orderBy: { revisionNumber: "desc" },
    });
    const revision = await tx.submissionRevision.create({
      data: {
        organizationId: assignment.organizationId,
        submissionId,
        formVersionId: assignment.formVersionId,
        revisionNumber: (last?.revisionNumber ?? 0) + 1,
        data: values as object,
        createdById: actorId,
      },
    });
    await tx.submission.update({ where: { id: submissionId }, data: { currentRevisionId: revision.id } });
    return revision;
  }

  private async retireAssignment(tx: Tx, user: AuthContext, id: string, vendorId: string, formVersionId: string) {
    await tx.invitation.updateMany({
      where: { assignmentId: id, usedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await tx.formAssignment.update({
      where: { id },
      data: { status: "REVOKED", lockVersion: { increment: 1 } },
    });
    await this.audit.record(tx, {
      organizationId: user.organizationId,
      actorId: user.id,
      actorRole: user.roles.join(","),
      action: "assignment.replaced",
      resourceType: "assignment",
      resourceId: id,
      vendorId,
      newValue: { formVersionId },
    });
  }

  /** Unsubmitted forms follow the latest published copy, so a newly compulsory field is enforced. */
  private async adoptLatestPublished(tx: Tx, assignment: {
    id: string;
    status: string;
    organizationId: string;
    vendorId: string;
    exhibitionId: string;
    formVersionId: string;
    vendorStandId?: string | null;
    formVersion: { id: string; templateId: string };
  }) {
    if (assignment.status !== "INVITED" && assignment.status !== "IN_PROGRESS" && assignment.status !== "EXPIRED") return;
    const latest = await tx.formVersion.findFirst({
      where: { organizationId: assignment.organizationId, templateId: assignment.formVersion.templateId },
      orderBy: { versionNumber: "desc" },
      include: { template: true },
    });
    if (!latest || latest.template.archivedAt || latest.id === assignment.formVersionId) return;
    const clash = await tx.formAssignment.findFirst({
      where: {
        organizationId: assignment.organizationId,
        vendorId: assignment.vendorId,
        exhibitionId: assignment.exhibitionId,
        formVersionId: latest.id,
        vendorStandId: assignment.vendorStandId ?? null,
        status: { not: "REVOKED" },
        NOT: { id: assignment.id },
      },
      select: { id: true },
    });
    if (clash) return;
    await tx.formAssignment.update({ where: { id: assignment.id }, data: { formVersionId: latest.id } });
    assignment.formVersionId = latest.id;
    assignment.formVersion = latest;
  }

  /**
   * Stand pairs for this form copy.
   * Linked stand → that stand only. Unscoped legacy assignments → every stand so lists can expand one row each.
   */
  private assignmentStands(assignment: {
    vendorStand: { standNumber: string; sponsorCompanyName: string } | null;
    vendor: { standNumber: string; sponsorCompanyName: string };
  }): StandSponsor[] {
    if (assignment.vendorStand) {
      return [{
        standNumber: assignment.vendorStand.standNumber,
        sponsorCompanyName: assignment.vendorStand.sponsorCompanyName,
      }];
    }
    return standsFromLegacy(assignment.vendor.standNumber, assignment.vendor.sponsorCompanyName);
  }

  /** Published form, with the address PDF required only for listed stands. */
  private formSchemaFor(assignment: {
    formVersion: { schema: unknown };
    vendorStand: { standNumber: string; sponsorCompanyName: string } | null;
    vendor: { standNumber: string; sponsorCompanyName: string };
  }): FormSchemaDefinition {
    const schema = formSchemaDefinition.parse(assignment.formVersion.schema);
    return withAddressPdfRequirement(
      schema,
      this.assignmentStands(assignment).map((stand) => stand.standNumber),
    );
  }

  private async load(tx: Tx, user: AuthContext, id: string) {
    const assignment = await tx.formAssignment.findFirst({
      where: { id, organizationId: user.organizationId, ...(user.vendorId ? { vendorId: user.vendorId } : {}) },
      include: assignmentInclude,
    });
    if (!assignment) throw new NotFoundException("The assignment was not found.");
    return assignment;
  }

  private assertCanRead(user: AuthContext) {
    if (user.vendorId) return;
    if (!user.permissions.includes("assignments.read") && !user.permissions.includes("submissions.read")) {
      throw new ForbiddenException("You do not have permission for this action.");
    }
  }

  private assertVendorActor(user: AuthContext, vendorId: string) {
    if (!user.vendorId || user.vendorId !== vendorId) {
      throw new ForbiddenException("Only the assigned vendor can edit this form.");
    }
  }

  private currentValues(assignment: { submission: { revisions: { data: unknown }[] } | null }): Record<string, unknown> {
    const data = assignment.submission?.revisions[0]?.data;
    if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
    return {};
  }

  /** Answers the contractor is locked against. An organizer save after submit becomes the new baseline. */
  private async baselineValues(
    tx: Tx,
    assignment: { submittedAt: Date | null; submission: { id: string } | null },
  ): Promise<Record<string, unknown>> {
    if (!assignment.submission) return {};
    return formLockBaseline(tx, assignment.submission.id, assignment.submittedAt);
  }

  private async reopenedFieldIds(
    tx: Tx,
    assignment: { id: string; submittedAt: Date | null; submission: { id: string } | null },
    schema: FormSchemaDefinition,
    vendorDetails: { stands: { standNumber: string; sponsorCompanyName: string }[] },
  ) {
    if (!assignment.submission) return [];
    const baselines = await formBaselines(tx, assignment.submission.id, assignment.submittedAt);
    return organizerReopenedFieldIds(
      schema,
      withLiveStandAnswers(schema, vendorDetails, baselines.submitted),
      withLiveStandAnswers(schema, vendorDetails, baselines.lock),
    );
  }

  private async baselineMap(
    tx: Tx,
    assignments: { id: string; status: string; submittedAt: Date | null; submission: { id: string } | null }[],
  ) {
    const result = new Map<string, { lock: Record<string, unknown>; submitted: Record<string, unknown> }>();
    const relevant = assignments.filter((assignment) =>
      assignment.submission &&
      (canCompleteMissingFields(assignment.status as AssignmentStatus) || assignment.status === "CORRECTION_REQUESTED"),
    );
    if (!relevant.length) return result;
    const revisions = await tx.submissionRevision.findMany({
      where: { submissionId: { in: [...new Set(relevant.map((assignment) => assignment.submission!.id))] } },
      orderBy: { revisionNumber: "asc" },
      select: { submissionId: true, data: true, createdAt: true, revisionNumber: true, createdById: true },
    });
    const staffIds = await staffIdsForRevisions(tx, revisions);
    const bySubmission = new Map<string, typeof revisions>();
    for (const revision of revisions) {
      const list = bySubmission.get(revision.submissionId) ?? [];
      list.push(revision);
      bySubmission.set(revision.submissionId, list);
    }
    for (const assignment of relevant) {
      const submissionRevisions = bySubmission.get(assignment.submission!.id) ?? [];
      result.set(assignment.id, {
        lock: revisionValues(chooseLockRevision(submissionRevisions, assignment.submittedAt, staffIds)?.data),
        submitted: revisionValues(pickSubmitBaseline(submissionRevisions, assignment.submittedAt)?.data),
      });
    }
    return result;
  }

  private present(
    assignment: Awaited<ReturnType<WorkflowService["load"]>>,
    vendorView: boolean,
    latestFiles?: Awaited<ReturnType<typeof latestDocumentsByAssignmentField>>,
    baselineValues?: Record<string, unknown>,
    submittedValues?: Record<string, unknown>,
  ) {
    const fullSchema = this.formSchemaFor(assignment);
    const standDetails = { stands: this.assignmentStands(assignment) };
    // Contractors do not see stand / sponsor questions again — those come from this stand's registration.
    const schema = vendorView ? withoutProvidedDetails(fullSchema, standDetails) : fullSchema;
    const latest = assignment.submission?.revisions[0];
    const open = assignment.submission?.corrections.find((correction) => correction.status === "OPEN") ?? assignment.submission?.corrections[0];
    const stand = standDetails.stands[0] ?? null;
    const rawValues = (latest?.data as Record<string, unknown> | undefined) ?? {};
    const withStands = withLiveStandAnswers(fullSchema, standDetails, rawValues);
    const values = latestFiles
      ? withLatestFileAnswers(fullSchema, withStands, latestFiles, assignment.id)
      : withStands;
    // After submit, only answers the organizer cleared stay open. Fields the contractor never submitted stay locked.
    const lockValues = withLiveStandAnswers(
      schema,
      standDetails,
      canCompleteMissingFields(assignment.status as AssignmentStatus) || assignment.status === "CORRECTION_REQUESTED"
        ? (baselineValues ?? rawValues)
        : rawValues,
    );
    const submittedBaseline = withLiveStandAnswers(schema, standDetails, submittedValues ?? baselineValues ?? rawValues);
    const reopenedFieldIds =
      canCompleteMissingFields(assignment.status as AssignmentStatus) || assignment.status === "CORRECTION_REQUESTED"
        ? organizerReopenedFieldIds(schema, submittedBaseline, lockValues)
        : [];
    const openEditableFieldIds =
      assignment.status === "CORRECTION_REQUESTED"
        ? [...new Set([...(open?.fields.map((field) => field.fieldId) ?? []), ...reopenedFieldIds])]
        : assignment.status === "INVITED" || assignment.status === "IN_PROGRESS" || assignment.status === "EXPIRED"
          ? schema.fields.filter((field) => field.type !== "heading" && field.type !== "info").map((field) => field.id)
          : canCompleteMissingFields(assignment.status as AssignmentStatus)
            ? reopenedFieldIds
            : [];
    const lockedPowerFieldIds = vendorView
      ? lockedUploadedPowerFieldIds(
          schema.fields,
          values,
          assignment.status === "CORRECTION_REQUESTED" ? (open?.fields.map((field) => field.fieldId) ?? []) : [],
        )
      : new Set<string>();
    const editableFieldIds = openEditableFieldIds.filter((fieldId) => !lockedPowerFieldIds.has(fieldId));
    return {
      id: assignment.id,
      // Contractors never see an approval state. An approved form stays "Waiting for review".
      status: vendorView && assignment.status === "APPROVED" ? "SUBMITTED_PENDING_REVIEW" : assignment.status,
      lockVersion: assignment.lockVersion,
      deadline: assignment.deadline,
      submittedAt: assignment.submittedAt,
      approvedAt: vendorView ? null : assignment.approvedAt,
      approvedRevisionId: vendorView ? null : assignment.approvedRevisionId,
      stand: stand
        ? {
            id: assignment.vendorStandId,
            standNumber: stand.standNumber,
            sponsorCompanyName: stand.sponsorCompanyName,
          }
        : null,
      stands: standDetails.stands,
      vendor: {
        id: assignment.vendor.id,
        reference: assignment.vendor.reference,
        companyName: assignment.vendor.companyName,
        contactName: assignment.vendor.contactName,
        email: assignment.vendor.email,
        phone: assignment.vendor.phone,
      },
      exhibition: {
        id: assignment.exhibition.id,
        name: assignment.exhibition.name,
        code: assignment.exhibition.code,
        venue: assignment.exhibition.venue,
        startsAt: assignment.exhibition.startsAt,
        endsAt: assignment.exhibition.endsAt,
      },
      form: {
        templateId: assignment.formVersion.templateId,
        name: assignment.formVersion.template.name,
        versionId: assignment.formVersion.id,
        versionNumber: assignment.formVersion.versionNumber,
        schema,
      },
      // Live stand / sponsor + newest uploaded files for every download / preview button.
      values,
      revisionNumber: latest?.revisionNumber ?? 0,
      revisions: (assignment.submission?.revisions ?? []).map((revision) => ({
        id: revision.id,
        revisionNumber: revision.revisionNumber,
        createdAt: revision.createdAt,
        createdById: revision.createdById,
      })),
      correction: open
        ? {
            id: open.id,
            status: open.status,
            fields: open.fields.map((field) => ({
              fieldId: field.fieldId,
              note: field.note,
              files: open.attachments
                .filter((file) => file.fieldId === field.fieldId)
                .map((file) => ({ id: file.id, filename: file.filename, sizeBytes: file.sizeBytes })),
            })),
          }
        : null,
      editableFieldIds,
      notes: vendorView
        ? []
        : (assignment.submission?.notes ?? []).map((note) => ({
            id: note.id,
            body: note.body,
            authorId: note.authorId,
            createdAt: note.createdAt,
          })),
      createdAt: assignment.createdAt,
      updatedAt: assignment.updatedAt,
    };
  }

  /** Contractors cannot change an electric power requirement after it is uploaded, unless a correction marks that field. */
  private assertUploadedPowerUnchanged(
    schema: FormSchemaDefinition,
    previous: Record<string, unknown>,
    next: Record<string, unknown>,
    assignment: {
      status: string;
      submission: { corrections: { status: string; fields: { fieldId: string }[] }[] } | null;
    },
  ) {
    const correctionFieldIds =
      assignment.status === "CORRECTION_REQUESTED"
        ? (assignment.submission?.corrections.find((correction) => correction.status === "OPEN")?.fields.map((field) => field.fieldId) ?? [])
        : [];
    const locked = lockedUploadedPowerFieldIds(schema.fields, previous, correctionFieldIds);
    if (!locked.size) return;
    const editable = new Set(schema.fields.map((field) => field.id).filter((fieldId) => !locked.has(fieldId)));
    try {
      assertLockedFieldsUnchanged({
        fields: schema.fields,
        previous,
        next,
        editableFieldIds: editable,
      });
    } catch {
      throw new ConflictException("This electric power requirement was already uploaded and cannot be replaced.");
    }
  }

  /** Upserts a read receipt for this admin only (unique on assignmentId + userId). */
  private async markAssignmentRead(
    tx: Tx,
    user: AuthContext,
    assignmentId: string,
    activityAt: Date,
  ) {
    const readAt = activityAt.getTime() > Date.now() ? activityAt : new Date();
    await tx.assignmentRead.upsert({
      where: { assignmentId_userId: { assignmentId, userId: user.id } },
      create: {
        organizationId: user.organizationId,
        assignmentId,
        userId: user.id,
        readAt,
      },
      update: { readAt },
    });
  }

  /** Unread for this admin only — other admins' receipts are ignored. */
  private async unreadMap(
    tx: Tx,
    organizationId: string,
    userId: string,
    assignments: { id: string; updatedAt: Date }[],
  ) {
    const result = new Map<string, boolean>();
    if (!assignments.length) return result;
    const reads = await tx.assignmentRead.findMany({
      where: {
        organizationId,
        userId,
        assignmentId: { in: assignments.map((row) => row.id) },
      },
      select: { assignmentId: true, readAt: true },
    });
    const readAt = new Map(reads.map((row) => [row.assignmentId, row.readAt.getTime()] as const));
    for (const assignment of assignments) {
      const seen = readAt.get(assignment.id);
      result.set(assignment.id, seen === undefined || seen < assignment.updatedAt.getTime());
    }
    return result;
  }
}

const assignmentInclude = {
  vendor: { include: { users: { select: { id: true } } } },
  vendorStand: true,
  exhibition: true,
  formVersion: { include: { template: true } },
  submission: {
    include: {
      revisions: { orderBy: { revisionNumber: "desc" as const }, take: 20 },
      corrections: { orderBy: { createdAt: "desc" as const }, include: { fields: true, attachments: true }, take: 10 },
      notes: { orderBy: { createdAt: "desc" as const }, take: 20 },
    },
  },
};
