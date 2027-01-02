import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { ADDRESS_PDF_KEY, addressPdfRequiredForStands, canCompleteMissingFields, fieldAnswers, formSchemaDefinition, isElectricPowerOrderField, normalizeStandKey, organizerReopenedFieldIds, standFileDownloadFilename, type AssignmentStatus } from "@vmp/shared";
import { z } from "zod";
import type { AuthContext } from "../common/auth";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";
import { decodeCursor, encodeCursor } from "../common/http";
import { env } from "../config/env";
import { AuditService } from "../audit/audit.service";
import { OutboxProcessor, OutboxService } from "../jobs/jobs.service";
import { composeEmailTemplate } from "../jobs/email-catalog";
import { effectiveSettings, parseStored } from "../platform/org-settings";
import { TenantService, type Tx } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { formBaselines } from "../common/form-baseline";
import { assignmentsWithRemovedVerifiedDesign, verifiedDesignDocuments } from "./verified-designs";
import { ADDED_FILE_CATEGORY, RETIRED_FILE_PREFIX, retiredFileCategory, currentUploadSet, onlyCurrentUploads, previousUploadSet, resolveLatestDocumentId, supersededDocumentIds } from "../common/latest-files";
import { cellText } from "../platform/review-export";
import { extensionForMime, fileMatchesAccept, isPreviewableMime, mimeForFilename, prepareUploadFilename, scanBuffer } from "./scan";

const FILE_FIELD_TYPES = new Set(["file", "files", "image", "reupload"]);
const FIELD_KEY = /^[a-z][a-z0-9_]{0,79}$/;
const RETIRED_SUFFIX = "__old";

@Injectable()
export class DocumentsService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OutboxProcessor) private readonly processor: OutboxProcessor,
  ) {}

  async upload(
    user: AuthContext,
    file: { buffer: Buffer; originalname: string; mimetype: string; size: number } | undefined,
    fields: { vendorId?: string; assignmentId?: string; fieldId?: string; category?: string; append?: string },
  ) {
    if (!user.vendorId && !user.permissions.includes("documents.write") && !user.permissions.includes("submissions.review")) {
      throw new ForbiddenException("You do not have permission for this action.");
    }
    if (!file) throw new ConflictException("Choose a file to upload.");
    const uploadLimit = await this.tenant.transaction(user.organizationId, async (tx) => {
      const organization = await tx.organization.findUnique({ where: { id: user.organizationId }, select: { settings: true } });
      return effectiveSettings(parseStored(organization?.settings)).maxUploadBytes;
    });
    if (file.size > uploadLimit) throw new ConflictException("The file is larger than the allowed limit.");
    if (user.vendorId && fields.vendorId && fields.vendorId !== user.vendorId) throw new NotFoundException();
    const documentId = randomUUID();
    const versionId = randomUUID();
    const filename = prepareUploadFilename(file.originalname, file.buffer, file.mimetype || "");
    const mimeType = mimeForFilename(filename, file.mimetype || "");
    const scan = await scanBuffer(file.buffer, filename, mimeType, { host: env().CLAMAV_HOST, port: env().CLAMAV_PORT });
    if (!scan.clean) throw new ConflictException(scan.details || "This file was rejected.");
    const checksum = createHash("sha256").update(file.buffer).digest("hex");
    const saved = await this.tenant.transaction(user.organizationId, async (tx) => {
      let vendorId = user.vendorId ?? fields.vendorId ?? null;
      if (!vendorId && fields.assignmentId) {
        const linked = await tx.formAssignment.findFirst({
          where: { id: fields.assignmentId, organizationId: user.organizationId },
          select: { vendorId: true },
        });
        vendorId = linked?.vendorId ?? null;
      }
      if (!vendorId) throw new ForbiddenException("A vendor is required.");
      const vendor = await tx.vendor.findFirst({ where: { id: vendorId, organizationId: user.organizationId } });
      if (!vendor) throw new NotFoundException();
      const storageKey = `org/${user.organizationId}/vendor/${vendorId}/${documentId}/${versionId}`;
      let fieldUpload = false;
      let addressPdfUpload = false;
      let keepIds: string[] = [];
      let draftTarget: { fieldType: string; formVersionId: string } | null = null;
      if (fields.assignmentId) {
        const assignment = await tx.formAssignment.findFirst({
          where: { id: fields.assignmentId, organizationId: user.organizationId, vendorId },
          include: {
            formVersion: true,
            submission: {
              include: {
                revisions: { orderBy: { revisionNumber: "desc" }, take: 1 },
                corrections: { where: { status: "OPEN" }, include: { fields: true } },
              },
            },
          },
        });
        if (!assignment) throw new NotFoundException();
        // Same edit window as draft save: invited / in progress / expired / correction requested
        // (so the National Address + VAT popup can upload while a correction is open).
        // After submit, a file can be uploaded only for an answer the organizer cleared.
        const completingMissing = canCompleteMissingFields(assignment.status as AssignmentStatus);
        const openForUpload =
          assignment.status === "INVITED" ||
          assignment.status === "IN_PROGRESS" ||
          assignment.status === "EXPIRED" ||
          assignment.status === "CORRECTION_REQUESTED" ||
          completingMissing;
        if (user.vendorId && !openForUpload) throw new ConflictException("This form is not accepting files.");
        if (fields.fieldId) {
          const schema = formSchemaDefinition.parse(assignment.formVersion.schema);
          const field = schema.fields.find((item) => item.id === fields.fieldId);
          if (!field || !["file", "files", "image", "reupload"].includes(field.type)) throw new ConflictException("That field does not accept files.");
          if (user.vendorId && (completingMissing || assignment.status === "CORRECTION_REQUESTED")) {
            const baselines = assignment.submission
              ? await formBaselines(tx, assignment.submission.id, assignment.submittedAt)
              : { lock: {}, submitted: {} };
            const reopened = new Set(organizerReopenedFieldIds(schema, baselines.submitted, baselines.lock));
            const correctionFieldIds = assignment.status === "CORRECTION_REQUESTED"
              ? (assignment.submission?.corrections.flatMap((correction) => correction.fields.map((item) => item.fieldId)) ?? [])
              : [];
            if (!correctionFieldIds.includes(field.id) && !reopened.has(field.id)) {
              const answer = fieldAnswers(schema, baselines.lock).find((item) => item.id === field.id);
              if (!answer?.filled) throw new ConflictException("This field was not submitted and cannot be updated.");
              throw new ConflictException("This file was already submitted and cannot be replaced.");
            }
          }
          if (user.vendorId && isElectricPowerOrderField(field)) {
            const correctionAllowsReplace =
              assignment.status === "CORRECTION_REQUESTED" &&
              Boolean(assignment.submission?.corrections.some((correction) => correction.fields.some((item) => item.fieldId === field.id)));
            if (!correctionAllowsReplace) {
              const existingPower = await tx.document.findFirst({
                where: {
                  organizationId: user.organizationId,
                  assignmentId: assignment.id,
                  fieldId: field.id,
                  status: "AVAILABLE",
                  deletedAt: null,
                },
                select: { id: true },
              });
              if (existingPower) {
                throw new ConflictException("This electric power requirement was already uploaded and cannot be replaced.");
              }
            }
          }
          if (field.type === "image" && !mimeType.startsWith("image/")) throw new ConflictException(`${field.label} must be an image.`);
          if (field.file?.accept?.length && !fileMatchesAccept(field.file.accept, filename, mimeType)) {
            throw new ConflictException(`${field.label} must be uploaded as ${field.file.accept.join(", ")}.`);
          }
          if (field.file?.maxSizeBytes && file.size > field.file.maxSizeBytes) {
            const megabytes = Math.max(1, Math.round(field.file.maxSizeBytes / 1_000_000));
            throw new ConflictException(`${field.label} must be ${megabytes} MB or smaller.`);
          }
          fieldUpload = true;
          addressPdfUpload = field.key === ADDRESS_PDF_KEY;
          if (field.type === "files" && fields.append === "true") {
            const existing = await tx.document.findMany({
              where: { organizationId: user.organizationId, vendorId, assignmentId: assignment.id, fieldId: field.id, status: "AVAILABLE", deletedAt: null },
              select: {
                id: true,
                assignmentId: true,
                fieldId: true,
                category: true,
                createdAt: true,
                versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { createdAt: true, checksum: true } },
              },
            });
            const current = currentUploadSet(existing).filter((row) => row.versions[0]?.checksum !== checksum);
            const maxFiles = field.file?.maxFiles ?? 20;
            if (current.length >= maxFiles) throw new ConflictException(`${field.label} can hold up to ${maxFiles} files.`);
            keepIds = current.map((row) => row.id);
          }
          if (user.vendorId && openForUpload) {
            draftTarget = { fieldType: field.type, formVersionId: assignment.formVersionId };
          }
        }
      }
      try {
        await this.storage.put(user.organizationId, storageKey, file.buffer, mimeType);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Storage failed.";
        throw new ConflictException(`The file could not be stored. ${reason}`);
      }
      // A new upload replaces the field's previous files, except those kept in the same upload set.
      if (fieldUpload && fields.assignmentId && fields.fieldId) {
        await tx.document.updateMany({
          where: {
            organizationId: user.organizationId,
            vendorId,
            assignmentId: fields.assignmentId,
            fieldId: fields.fieldId,
            status: "AVAILABLE",
            deletedAt: null,
            id: { notIn: [documentId, ...keepIds] },
          },
          data: { status: "REPLACED", archivedAt: new Date() },
        });
      }
      const document = await tx.document.create({
        data: {
          id: documentId,
          organizationId: user.organizationId,
          vendorId,
          exhibitionId: null,
          assignmentId: fields.assignmentId ?? null,
          fieldId: fields.fieldId ?? null,
          category: keepIds.length
            ? ADDED_FILE_CATEGORY
            : fields.category && !fields.category.startsWith(RETIRED_FILE_PREFIX)
              ? fields.category.slice(0, 80)
              : "form-upload",
          status: "AVAILABLE",
          versions: {
            create: {
              id: versionId,
              organizationId: user.organizationId,
              versionNumber: 1,
              storageKey,
              filename,
              mimeType,
              sizeBytes: file.size,
              checksum,
              uploadedById: user.id,
              scanStatus: "clean",
              scanDetails: scan.details,
            },
          },
        },
        include: { versions: true },
      });
      if (fields.assignmentId) {
        const assignment = await tx.formAssignment.findFirst({ where: { id: fields.assignmentId } });
        if (assignment?.exhibitionId) {
          await tx.document.update({ where: { id: documentId }, data: { exhibitionId: assignment.exhibitionId } });
        }
      }
      // A new design file needs a fresh design review, unless the approved file was removed.
      // Form approval is unchanged.
      if (fields.assignmentId && fields.fieldId) {
        const fieldIds = await this.renderFieldIds(tx, user.organizationId);
        if (fieldIds.includes(fields.fieldId)) {
          const removedApproval = await tx.document.findFirst({
            where: {
              organizationId: user.organizationId,
              vendorId,
              assignmentId: fields.assignmentId,
              fieldId: fields.fieldId,
              deletedAt: null,
              status: "ARCHIVED",
              designApprovedAt: { not: null },
            },
            orderBy: { designApprovedAt: "desc" },
            select: { designApprovedAt: true, designApprovedById: true },
          });
          const otherApproved = await tx.document.count({
            where: {
              organizationId: user.organizationId,
              vendorId,
              assignmentId: fields.assignmentId,
              fieldId: fields.fieldId,
              deletedAt: null,
              status: "AVAILABLE",
              designApprovedAt: { not: null },
              id: { not: documentId },
            },
          });
          if (removedApproval?.designApprovedAt && otherApproved === 0) {
            await tx.document.updateMany({
              where: {
                organizationId: user.organizationId,
                vendorId,
                assignmentId: fields.assignmentId,
                fieldId: fields.fieldId,
                status: "AVAILABLE",
                deletedAt: null,
              },
              data: {
                designApprovedAt: removedApproval.designApprovedAt,
                designApprovedById: removedApproval.designApprovedById,
              },
            });
          } else {
            await tx.document.updateMany({
              where: {
                organizationId: user.organizationId,
                vendorId,
                assignmentId: fields.assignmentId,
                fieldId: fields.fieldId,
                status: "AVAILABLE",
                deletedAt: null,
              },
              data: { designApprovedAt: null, designApprovedById: null },
            });
          }
        }
      }
      // Record the file in the saved draft right away, so it is never lost even if the browser
      // closes before its own autosave runs.
      if (draftTarget && fields.assignmentId && fields.fieldId) {
        const submission =
          (await tx.submission.findUnique({ where: { assignmentId: fields.assignmentId } })) ??
          (await tx.submission.create({ data: { organizationId: user.organizationId, assignmentId: fields.assignmentId } }));
        const last = await tx.submissionRevision.findFirst({ where: { submissionId: submission.id }, orderBy: { revisionNumber: "desc" } });
        const previous = last?.data && typeof last.data === "object" && !Array.isArray(last.data) ? (last.data as Record<string, unknown>) : {};
        const entry = { documentId, filename };
        let nextValue: unknown = entry;
        if (draftTarget.fieldType === "files") {
          const kept = keepIds.length
            ? await tx.document.findMany({
                where: { id: { in: keepIds }, organizationId: user.organizationId },
                select: { id: true, versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true } } },
              })
            : [];
          const names = new Map(kept.map((row) => [row.id, row.versions[0]?.filename || "file"]));
          nextValue = [entry, ...keepIds.map((id) => ({ documentId: id, filename: names.get(id) || "file" }))];
        }
        const revision = await tx.submissionRevision.create({
          data: {
            organizationId: user.organizationId,
            submissionId: submission.id,
            formVersionId: draftTarget.formVersionId,
            revisionNumber: (last?.revisionNumber ?? 0) + 1,
            data: { ...previous, [fields.fieldId]: nextValue } as object,
            createdById: user.id,
          },
        });
        await tx.submission.update({ where: { id: submission.id }, data: { currentRevisionId: revision.id } });
      }
      const idempotencyKey = `scan:${versionId}`;
      await this.outbox.enqueue(tx, {
        organizationId: user.organizationId,
        type: "document.scan",
        idempotencyKey,
        payload: { documentId, versionId, idempotencyKey },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "document.uploaded",
        resourceType: "document",
        resourceId: documentId,
        vendorId,
        fieldId: fields.fieldId ?? null,
        newValue: { filename, size: file.size },
      });
      if (addressPdfUpload && fields.assignmentId) {
        await this.notifyAddressPdfReceived(tx, user.organizationId, {
          vendorId,
          assignmentId: fields.assignmentId,
          documentId,
          filename,
        });
      }
      return document;
    }, { timeout: 120_000, maxWait: 10_000 });
    // Do not wait for the mail/scan queue here. Awaiting it held the upload response open until
    // emails finished (several seconds), so the browser showed "Load failed" even when the file
    // was already saved. The 1s outbox timer still processes the jobs.
    if (env().JOBS_MODE === "inline") void this.processor.flush(5);
    const fresh = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.document.findFirst({ where: { id: saved.id }, include: { versions: true } }),
    );
    return { data: fresh };
  }

  async list(user: AuthContext, query: { cursor?: string; q?: string; vendorId?: string; exhibitionId?: string; status?: string; limit?: string }) {
    if (user.vendorId && query.vendorId && query.vendorId !== user.vendorId) throw new NotFoundException();
    const vendorId = user.vendorId ?? query.vendorId;
    const limit = Math.min(Number(query.limit ?? 25) || 25, 100);
    const cursor = decodeCursor(query.cursor);
    const rows = await this.tenant.transaction(user.organizationId, async (tx) => {
      const scope = {
        organizationId: user.organizationId,
        deletedAt: null,
        ...(vendorId ? { vendorId } : {}),
        ...(user.vendorId ? {} : { vendor: ACTIVE_CONTRACTOR }),
        ...(query.exhibitionId ? { exhibitionId: query.exhibitionId } : {}),
      };
      const superseded = await supersededDocumentIds(tx, scope);
      return tx.document.findMany({
        where: {
          ...scope,
          status: "AVAILABLE",
          AND: [
            { OR: [{ assignmentId: null }, { assignment: { status: { not: "REVOKED" } } }] },
            ...(superseded.length ? [{ id: { notIn: superseded } }] : []),
          ],
          ...(query.q
            ? {
                OR: [
                  { versions: { some: { filename: { contains: query.q, mode: "insensitive" } } } },
                  { vendor: { companyName: { contains: query.q, mode: "insensitive" } } },
                  { vendor: { standNumber: { contains: query.q, mode: "insensitive" } } },
                  { vendor: { stands: { some: { standNumber: { contains: query.q, mode: "insensitive" } } } } },
                ],
              }
            : {}),
          ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}),
        },
        include: {
          vendor: { select: { id: true, companyName: true, reference: true } },
          exhibition: { select: { id: true, name: true } },
          versions: { orderBy: { versionNumber: "desc" }, take: 1 },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      });
    }, { timeout: 25_000, maxWait: 10_000 });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      data: page.map((row) => {
        const { designApprovedAt: _designApprovedAt, designApprovedById: _designApprovedById, ...visible } = row;
        return {
          ...(user.vendorId ? visible : row),
          active: row.status === "AVAILABLE",
          replaced: row.status === "REPLACED",
        };
      }),
      nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null,
    };
  }

  async archiveTree(user: AuthContext, vendorId: string) {
    if (user.vendorId && user.vendorId !== vendorId) throw new NotFoundException();
    const data = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendor = await tx.vendor.findFirst({ where: { id: vendorId, organizationId: user.organizationId } });
      if (!vendor) throw new NotFoundException();
      const documents = await tx.document.findMany({
        where: {
          organizationId: user.organizationId,
          vendorId,
          deletedAt: null,
          status: "AVAILABLE",
          OR: [{ assignmentId: null }, { assignment: { status: { not: "REVOKED" } } }],
        },
        include: {
          exhibition: true,
          assignment: { include: { formVersion: { include: { template: true } } } },
          versions: { orderBy: { versionNumber: "desc" }, take: 1 },
        },
        orderBy: { createdAt: "desc" },
      });
      return { vendor, documents: onlyCurrentUploads(documents) };
    });
    if (!user.vendorId) return { data };
    return {
      data: {
        ...data,
        documents: data.documents.map(({ designApprovedAt: _designApprovedAt, designApprovedById: _designApprovedById, ...document }) => document),
      },
    };
  }

  /** Admin list of 3D / design render uploads (Check Answers–style rows). */
  async listRenders3d(user: AuthContext) {
    if (user.vendorId) throw new ForbiddenException("Vendors cannot open the design render list.");
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const fieldIds = await this.renderFieldIds(tx, user.organizationId);
      if (!fieldIds.length) return { data: [], unreadCount: 0, standCount: 0 };

      const found = await tx.document.findMany({
        where: {
          organizationId: user.organizationId,
          deletedAt: null,
          // Only current uploads — Download / View must not surface replaced files.
          status: "AVAILABLE",
          fieldId: { in: fieldIds },
          vendor: ACTIVE_CONTRACTOR,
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
          assignment: {
            select: {
              id: true,
              status: true,
              vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            },
          },
          versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true, mimeType: true, sizeBytes: true, createdAt: true, checksum: true } },
        },
        orderBy: [{ createdAt: "desc" }, { updatedAt: "desc" }],
        take: 2000,
      });
      const documents = onlyCurrentUploads(found);

      const reads = documents.length
        ? await tx.documentRead.findMany({
            where: {
              organizationId: user.organizationId,
              userId: user.id,
              documentId: { in: documents.map((row) => row.id) },
            },
            select: { documentId: true, readAt: true },
          })
        : [];
      const readAt = new Map(reads.map((row) => [row.documentId, row.readAt.getTime()] as const));

      const removedVerified = await assignmentsWithRemovedVerifiedDesign(tx, user.organizationId, fieldIds);
      const approvedByAssignment = new Map<string, boolean>();
      for (const row of documents) {
        const key = row.assignmentId && row.fieldId ? `${row.assignmentId}:${row.fieldId}` : `${row.vendorId}:${row.fieldId || row.id}`;
        const approved = Boolean(row.designApprovedAt) || Boolean(row.assignmentId && removedVerified.has(row.assignmentId));
        approvedByAssignment.set(key, (approvedByAssignment.get(key) ?? true) && approved);
      }

      // Keep the latest upload set. The admin list shows one row per stand and lists the files on it.
      const data = documents.map((row) => {
        const seen = readAt.get(row.id);
        const unread = seen === undefined || seen < row.updatedAt.getTime();
        const stands = this.designStands(row);
        const stand = stands[0] ?? { standNumber: "", sponsorCompanyName: "" };
        const key = row.assignmentId && row.fieldId ? `${row.assignmentId}:${row.fieldId}` : `${row.vendorId}:${row.fieldId || row.id}`;
        return {
          id: row.id,
          unread,
          previous: false,
          status: row.assignment?.status || row.status,
          filename: row.versions[0]?.filename || "design-file",
          mimeType: row.versions[0]?.mimeType || "",
          sizeBytes: row.versions[0]?.sizeBytes ?? 0,
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
          uploadedAt: row.versions[0]?.createdAt ?? row.createdAt,
          designApproved: approvedByAssignment.get(key) ?? Boolean(row.designApprovedAt),
          designApprovedAt: row.designApprovedAt,
          vendor: {
            id: row.vendor.id,
            companyName: row.vendor.companyName,
            contactName: row.vendor.contactName,
            email: row.vendor.email,
            phone: row.vendor.phone,
          },
          stand,
          stands,
          assignmentId: row.assignmentId,
        };
      });
      const currentAssignments = new Set(documents.map((row) => row.assignmentId).filter((id): id is string => Boolean(id)));
      const past = await tx.document.findMany({
        where: {
          organizationId: user.organizationId,
          deletedAt: null,
          status: { in: ["ARCHIVED", "REPLACED"] },
          fieldId: { in: fieldIds },
          vendor: ACTIVE_CONTRACTOR,
          NOT: { category: { startsWith: RETIRED_FILE_PREFIX } },
          ...(currentAssignments.size ? { assignmentId: { notIn: [...currentAssignments] } } : {}),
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
          assignment: {
            select: {
              id: true,
              status: true,
              vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            },
          },
          versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true, mimeType: true, sizeBytes: true, createdAt: true, checksum: true } },
        },
        orderBy: [{ createdAt: "desc" }, { updatedAt: "desc" }],
        take: 2000,
      });
      const previousGroups = new Map<string, typeof past>();
      for (const row of past) {
        if (!row.assignmentId || !row.fieldId || currentAssignments.has(row.assignmentId)) continue;
        const key = `${row.assignmentId}:${row.fieldId}`;
        const group = previousGroups.get(key);
        if (group) group.push(row);
        else previousGroups.set(key, [row]);
      }
      for (const group of previousGroups.values()) {
        for (const row of previousUploadSet(group)) {
          const stands = this.designStands(row);
          const stand = stands[0] ?? { standNumber: "", sponsorCompanyName: "" };
          data.push({
            id: row.id,
            unread: false,
            previous: true,
            status: row.assignment?.status || row.status,
            filename: row.versions[0]?.filename || "design-file",
            mimeType: row.versions[0]?.mimeType || "",
            sizeBytes: row.versions[0]?.sizeBytes ?? 0,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            uploadedAt: row.versions[0]?.createdAt ?? row.createdAt,
            designApproved: Boolean(row.designApprovedAt),
            designApprovedAt: row.designApprovedAt,
            vendor: {
              id: row.vendor.id,
              companyName: row.vendor.companyName,
              contactName: row.vendor.contactName,
              email: row.vendor.email,
              phone: row.vendor.phone,
            },
            stand,
            stands,
            assignmentId: row.assignmentId,
          });
        }
      }
      data.sort((left, right) => right.uploadedAt.getTime() - left.uploadedAt.getTime());
      const standKeys = new Set(
        data.filter((row) => !row.previous).map((row) => normalizeStandKey(row.stand.standNumber)).filter(Boolean),
      );
      return { data, unreadCount: data.filter((row) => row.unread).length, standCount: standKeys.size };
    }, { timeout: 25_000, maxWait: 10_000 });
  }

  /** Current 3D / design files an admin has approved, without approving the rest of the form. */
  async listApprovedDesigns(user: AuthContext) {
    if (user.vendorId) throw new ForbiddenException("Vendors cannot open the approved design list.");
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const fieldIds = await this.renderFieldIds(tx, user.organizationId);
      if (!fieldIds.length) return { data: [] };
      const verified = await verifiedDesignDocuments(tx, user.organizationId, fieldIds);
      const currentAssignmentIds = new Set(
        (
          await tx.document.findMany({
            where: {
              organizationId: user.organizationId,
              deletedAt: null,
              status: "AVAILABLE",
              fieldId: { in: fieldIds },
              vendor: ACTIVE_CONTRACTOR,
            },
            select: { assignmentId: true },
          })
        )
          .map((row) => row.assignmentId)
          .filter((id): id is string => Boolean(id)),
      );
      const removedVerified = new Set(
        verified.filter((row) => row.status === "ARCHIVED" && row.assignmentId).map((row) => row.assignmentId as string),
      );
      const replacementIds = removedVerified.size
        ? (
            await tx.document.findMany({
              where: {
                organizationId: user.organizationId,
                deletedAt: null,
                status: "AVAILABLE",
                fieldId: { in: fieldIds },
                assignmentId: { in: [...removedVerified] },
                vendor: ACTIVE_CONTRACTOR,
              },
              select: { id: true },
            })
          ).map((row) => row.id)
        : [];
      const listedIds = [
        ...verified
          .filter((row) => row.status === "AVAILABLE" || !row.assignmentId || !currentAssignmentIds.has(row.assignmentId))
          .map((row) => row.id),
        ...replacementIds,
      ];
      const found = await tx.document.findMany({
        where: {
          organizationId: user.organizationId,
          id: { in: listedIds.length ? listedIds : ["00000000-0000-0000-0000-000000000000"] },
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
          assignment: {
            select: {
              id: true,
              status: true,
              vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            },
          },
          versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true, mimeType: true, sizeBytes: true, createdAt: true, checksum: true } },
        },
        orderBy: [{ designApprovedAt: "desc" }, { updatedAt: "desc" }],
        take: 1000,
      });
      const documents = onlyCurrentUploads(found);
      return {
        data: documents.map((row) => {
          const stands = this.designStands(row);
          return {
            id: row.id,
            status: row.assignment?.status || row.status,
            filename: row.versions[0]?.filename || "design-file",
            fileRemoved: row.status === "ARCHIVED",
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            designApproved: true,
            designApprovedAt: row.designApprovedAt,
            vendor: {
              id: row.vendor.id,
              companyName: row.vendor.companyName,
              contactName: row.vendor.contactName,
              email: row.vendor.email,
              phone: row.vendor.phone,
            },
            stand: stands[0] ?? { standNumber: "", sponsorCompanyName: "" },
            stands,
            assignmentId: row.assignmentId,
          };
        }),
      };
    }, { timeout: 25_000, maxWait: 10_000 });
  }

  async approveDesign(user: AuthContext, id: string) {
    return this.setDesignApproval(user, id, true);
  }

  async unapproveDesign(user: AuthContext, id: string) {
    return this.setDesignApproval(user, id, false);
  }

  async renders3dUnreadCount(user: AuthContext) {
    if (user.vendorId) return { data: { unreadCount: 0 } };
    const listed = await this.listRenders3d(user);
    return { data: { unreadCount: listed.unreadCount, standCount: listed.standCount } };
  }

  /** Form fields an admin can switch to on the Render design page. */
  async listFormFields(user: AuthContext) {
    if (user.vendorId) throw new ForbiddenException("Vendors cannot open the design render list.");
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const catalog = await this.formFieldCatalog(tx, user.organizationId);
      const retired = new Set(
        (
          await tx.document.groupBy({
            by: ["category"],
            where: { organizationId: user.organizationId, deletedAt: null, status: "ARCHIVED", category: { startsWith: RETIRED_FILE_PREFIX } },
          })
        ).map((row) => row.category),
      );
      return {
        data: catalog.fields.flatMap((field) => {
          const option = {
            key: field.key,
            label: field.label,
            type: field.type,
            file: FILE_FIELD_TYPES.has(field.type),
          };
          const hasOld = option.file && retired.has(retiredFileCategory(field.key));
          return hasOld
            ? [option, { ...option, key: `${field.key}${RETIRED_SUFFIX}`, label: `${field.label} (Old)` }]
            : [option];
        }),
      };
    });
  }

  private async notifyAddressPdfReceived(
    tx: Tx,
    organizationId: string,
    input: { vendorId: string; assignmentId: string; documentId: string; filename: string },
  ) {
    const vendor = await tx.vendor.findFirst({
      where: { id: input.vendorId, organizationId, ...ACTIVE_CONTRACTOR },
      select: {
        companyName: true,
        contactName: true,
        email: true,
        phone: true,
        standNumber: true,
        sponsorCompanyName: true,
        stands: { orderBy: { sortOrder: "asc" }, select: { standNumber: true, sponsorCompanyName: true } },
      },
    });
    if (!vendor) return;
    const assignment = await tx.formAssignment.findFirst({
      where: { id: input.assignmentId, organizationId, vendorId: input.vendorId },
      select: { vendorStand: { select: { standNumber: true, sponsorCompanyName: true } } },
    });
    const { stand } = this.standFor({ vendor, assignment });
    const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
    const linkPath = "/admin/national-address-pdf";
    const origin = env().WEB_ORIGIN.replace(/\/$/, "");
    const publicOrigin = /localhost|127\.0\.0\.1/i.test(origin) ? "https://iktva.raa-controldeck.com" : origin;
    const vars = {
      companyName: vendor.companyName,
      contactName: vendor.contactName,
      email: vendor.email,
      phone: vendor.phone || "Not provided",
      standNumber: stand.standNumber || "Not provided",
      sponsorCompanyName: stand.sponsorCompanyName || "Not provided",
      filename: input.filename,
      exhibitionName: "iktva 2027",
      link: `${publicOrigin}${linkPath}`,
    };
    const copy = composeEmailTemplate("national-address-pdf-received-admin", vars, parseStored(organization?.settings).emailTemplates);
    const recipients = env()
      .SUBMISSION_NOTIFY_EMAILS.split(",")
      .map((address) => address.trim().toLowerCase())
      .filter(Boolean);
    const addresses = recipients.length ? recipients : ["saadbhati1002@gmail.com"];
    for (const address of addresses) {
      const key = `national-address-pdf-received:${input.documentId}:${address}`;
      await this.outbox.enqueue(tx, {
        organizationId,
        type: "email.national-address-pdf",
        idempotencyKey: key,
        payload: {
          to: address,
          template: "national-address-pdf-received-admin",
          audience: "admin",
          subject: copy.subject,
          title: copy.title,
          text: `${copy.body}\n\n${publicOrigin}${linkPath}`,
          actionLabel: copy.actionLabel,
          vars,
          link: linkPath,
          actionUrl: `${publicOrigin}${linkPath}`,
          idempotencyKey: key,
        },
      });
    }
  }

  /** Every active stand, with the National Address PDF when the contractor has uploaded one. */
  async listAddressPdfs(user: AuthContext) {
    if (user.vendorId) throw new ForbiddenException("Vendors cannot open the national address PDF list.");
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const catalog = await this.formFieldCatalog(tx, user.organizationId);
      const fieldIds = catalog.idsByKey.get(ADDRESS_PDF_KEY) ?? [];
      const uploads = fieldIds.length ? await this.listFieldFiles(tx, user, fieldIds) : [];
      const uploadByAssignment = new Map<string, (typeof uploads)[number]>();
      for (const upload of uploads) {
        if (upload.assignmentId && !uploadByAssignment.has(upload.assignmentId)) uploadByAssignment.set(upload.assignmentId, upload);
      }
      const assignments = await tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          status: { not: "REVOKED" },
          vendor: ACTIVE_CONTRACTOR,
        },
        select: {
          id: true,
          status: true,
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
        },
        take: 5000,
      });
      const data = assignments.map((assignment) => {
        const { stand, stands } = this.standFor({ vendor: assignment.vendor, assignment: { vendorStand: assignment.vendorStand } });
        const upload = uploadByAssignment.get(assignment.id);
        const required = addressPdfRequiredForStands(stands.map((item) => item.standNumber));
        return {
          id: upload?.id ?? assignment.id,
          assignmentId: assignment.id,
          status: assignment.status,
          uploaded: Boolean(upload),
          required,
          unread: Boolean(upload?.unread),
          filename: upload?.filename ?? "",
          uploadedAt: upload?.uploadedAt ?? null,
          vendor: {
            id: assignment.vendor.id,
            companyName: assignment.vendor.companyName,
            contactName: assignment.vendor.contactName,
            email: assignment.vendor.email,
            phone: assignment.vendor.phone,
          },
          stand,
          stands,
        };
      }).sort((left, right) => {
        if (left.uploaded !== right.uploaded) return left.uploaded ? -1 : 1;
        if (left.uploaded && right.uploaded) {
          const leftAt = left.uploadedAt ? new Date(left.uploadedAt).getTime() : 0;
          const rightAt = right.uploadedAt ? new Date(right.uploadedAt).getTime() : 0;
          if (leftAt !== rightAt) return rightAt - leftAt;
        }
        if (left.required !== right.required) return left.required ? -1 : 1;
        return (left.stand.standNumber || "").localeCompare(right.stand.standNumber || "");
      });
      return {
        data,
        unreadCount: data.filter((row) => row.unread).length,
        uploadedCount: data.filter((row) => row.uploaded).length,
        missingRequiredCount: data.filter((row) => row.required && !row.uploaded).length,
      };
    }, { timeout: 30_000, maxWait: 10_000 });
  }

  /** Rows for one form field. File fields return current uploads; other fields return saved answers. */
  async listFormField(user: AuthContext, fieldKey: string) {
    if (user.vendorId) throw new ForbiddenException("Vendors cannot open the design render list.");
    if (!FIELD_KEY.test(fieldKey)) throw new NotFoundException();
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const catalog = await this.formFieldCatalog(tx, user.organizationId);
      if (fieldKey.endsWith(RETIRED_SUFFIX) && !catalog.fields.some((item) => item.key === fieldKey)) {
        const sourceKey = fieldKey.slice(0, -RETIRED_SUFFIX.length);
        const source = catalog.fields.find((item) => item.key === sourceKey);
        if (!source || !FILE_FIELD_TYPES.has(source.type)) throw new NotFoundException();
        const data = await this.listFieldFiles(tx, user, catalog.idsByKey.get(sourceKey) ?? [], retiredFileCategory(sourceKey));
        return { data, field: { key: fieldKey, label: `${source.label} (Old)`, type: source.type, file: true } };
      }
      const field = catalog.fields.find((item) => item.key === fieldKey);
      if (!field) throw new NotFoundException();
      const fieldIds = catalog.idsByKey.get(fieldKey) ?? [];
      if (FILE_FIELD_TYPES.has(field.type)) {
        const data = await this.listFieldFiles(tx, user, fieldIds);
        return { data, field: { key: field.key, label: field.label, type: field.type, file: true } };
      }
      const data = await this.listFieldAnswers(tx, user.organizationId, fieldKey, fieldIds);
      return { data, field: { key: field.key, label: field.label, type: field.type, file: false } };
    });
  }

  async markDocumentRead(user: AuthContext, id: string) {
    if (user.vendorId) return { data: { ok: true } };
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const document = await tx.document.findFirst({
        where: { id, organizationId: user.organizationId, deletedAt: null },
        select: { id: true, updatedAt: true },
      });
      if (!document) throw new NotFoundException();
      const readAt = document.updatedAt.getTime() > Date.now() ? document.updatedAt : new Date();
      await tx.documentRead.upsert({
        where: { documentId_userId: { documentId: id, userId: user.id } },
        create: {
          organizationId: user.organizationId,
          documentId: id,
          userId: user.id,
          readAt,
        },
        update: { readAt },
      });
    });
    return { data: { ok: true } };
  }

  async read(user: AuthContext, id: string, disposition?: string, naming?: { stand?: string }) {
    const document = await this.tenant.transaction(user.organizationId, async (tx) => {
      const found = await tx.document.findFirst({
        where: { id, organizationId: user.organizationId, deletedAt: null, ...(user.vendorId ? { vendorId: user.vendorId } : {}) },
        include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
      });
      if (!found || !found.versions[0]) throw new NotFoundException();
      const vendorReadable = found.status === "AVAILABLE" || found.status === "REPLACED";
      if (!vendorReadable && !user.permissions.includes("documents.read")) {
        throw new ConflictException("This file is not available.");
      }
      if (found.status === "QUARANTINED" || found.status === "REJECTED") {
        throw new ConflictException("This file is not available for download.");
      }

      // Serve the field's current upload, even when an older link is opened.
      const retired = !user.vendorId && found.status === "ARCHIVED" && found.category.startsWith(RETIRED_FILE_PREFIX);
      const latestId = retired ? found.id : await resolveLatestDocumentId(tx, user.organizationId, {
        id: found.id,
        status: found.status,
        assignmentId: found.assignmentId,
        fieldId: found.fieldId,
        vendorId: found.vendorId,
      });
      const current =
        latestId === found.id
          ? found
          : await tx.document.findFirst({
              where: {
                id: latestId,
                organizationId: user.organizationId,
                deletedAt: null,
                ...(user.vendorId ? { vendorId: user.vendorId } : {}),
              },
              include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
            });
      if (!current?.versions[0]) throw new NotFoundException();

      if (!user.vendorId) {
        const readAt = current.updatedAt.getTime() > Date.now() ? current.updatedAt : new Date();
        await tx.documentRead.upsert({
          where: { documentId_userId: { documentId: current.id, userId: user.id } },
          create: {
            organizationId: user.organizationId,
            documentId: current.id,
            userId: user.id,
            readAt,
          },
          update: { readAt },
        });
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "document.downloaded",
        resourceType: "document",
        resourceId: current.id,
        vendorId: current.vendorId,
        previousValue: latestId === found.id ? undefined : { requestedDocumentId: found.id },
        newValue: { servedDocumentId: current.id, filename: current.versions[0].filename },
      });
      let stand: { standNumber: string; sponsorCompanyName: string } | null = null;
      if (naming && !user.vendorId) {
        const owner = await tx.document.findFirst({
          where: { id: current.id, organizationId: user.organizationId },
          select: {
            vendor: {
              select: {
                standNumber: true,
                sponsorCompanyName: true,
                stands: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { standNumber: true, sponsorCompanyName: true } },
              },
            },
            assignment: { select: { vendorStand: { select: { standNumber: true, sponsorCompanyName: true } } } },
          },
        });
        const stands = owner ? this.designStands(owner) : [];
        const wanted = normalizeStandKey(naming.stand || "");
        stand = (wanted && stands.find((item) => normalizeStandKey(item.standNumber) === wanted)) || stands[0] || { standNumber: "", sponsorCompanyName: "" };
      }
      return { ...current, stand };
    });
    const version = document.versions[0];
    const bytes = await this.storage.get(user.organizationId, version.storageKey);
    const mimeType = version.mimeType === "application/octet-stream" ? mimeForFilename(version.filename, version.mimeType) : version.mimeType;
    const safeMime = mimeType === "image/svg+xml" ? "application/octet-stream" : mimeType;
    const inline = disposition !== "attachment" && isPreviewableMime(safeMime);
    const filename = document.stand
      ? standFileDownloadFilename({
          sponsor: document.stand.sponsorCompanyName,
          stand: document.stand.standNumber,
          filename: version.filename,
          fallbackExtension: extensionForMime(mimeType),
        })
      : version.filename.replace(/["\r\n]/g, "");
    return { bytes, mimeType: inline ? safeMime : "application/octet-stream", filename, inline };
  }

  private async formFieldCatalog(tx: Tx, organizationId: string) {
    const grouped = await tx.formAssignment.groupBy({
      by: ["formVersionId"],
      where: { organizationId, status: { not: "REVOKED" } },
      _count: { _all: true },
    });
    const assigned = grouped.length
      ? await tx.formVersion.findMany({
          where: { organizationId, id: { in: grouped.map((row) => row.formVersionId) } },
          select: { id: true, templateId: true },
        })
      : [];
    const templateOf = new Map(assigned.map((version) => [version.id, version.templateId]));
    const totals = new Map<string, number>();
    for (const row of grouped) {
      const templateId = templateOf.get(row.formVersionId);
      if (templateId) totals.set(templateId, (totals.get(templateId) ?? 0) + row._count._all);
    }
    const templateId = [...totals.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
    const versions = await tx.formVersion.findMany({
      where: { organizationId, ...(templateId ? { templateId } : {}) },
      select: { schema: true, versionNumber: true, publishedAt: true },
      orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }],
    });
    const fields: { key: string; label: string; type: string }[] = [];
    const seen = new Set<string>();
    const idsByKey = new Map<string, string[]>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        const ids = idsByKey.get(field.key) ?? [];
        ids.push(field.id);
        idsByKey.set(field.key, ids);
        if (seen.has(field.key) || field.type === "heading" || field.type === "info") continue;
        seen.add(field.key);
        fields.push({ key: field.key, label: field.label, type: field.type });
      }
    }
    return { fields, idsByKey };
  }

  private standFor(row: {
    vendor: {
      standNumber: string;
      sponsorCompanyName: string;
      stands: { standNumber: string; sponsorCompanyName: string }[];
    };
    assignment?: { vendorStand: { standNumber: string; sponsorCompanyName: string } | null } | null;
  }) {
    const stands = row.assignment?.vendorStand
      ? [
          {
            standNumber: row.assignment.vendorStand.standNumber || "",
            sponsorCompanyName: row.assignment.vendorStand.sponsorCompanyName || "",
          },
        ]
      : row.vendor.stands.length > 0
        ? row.vendor.stands.map((stand) => ({
            standNumber: stand.standNumber || "",
            sponsorCompanyName: stand.sponsorCompanyName || "",
          }))
        : [
            {
              standNumber: row.vendor.standNumber || "",
              sponsorCompanyName: row.vendor.sponsorCompanyName || "",
            },
          ];
    return { stand: stands[0] ?? { standNumber: "", sponsorCompanyName: "" }, stands };
  }

  private async listFieldFiles(
    tx: Tx,
    user: AuthContext,
    fieldIds: string[],
    retiredCategory?: string,
  ) {
    if (!fieldIds.length) return [];
    const found = await tx.document.findMany({
      where: {
        organizationId: user.organizationId,
        deletedAt: null,
        ...(retiredCategory
          ? { status: "ARCHIVED" as const, category: retiredCategory }
          : { status: "AVAILABLE" as const, fieldId: { in: fieldIds } }),
        vendor: ACTIVE_CONTRACTOR,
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
        assignment: {
          select: {
            id: true,
            status: true,
            vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          },
        },
        versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true, createdAt: true, checksum: true } },
      },
      orderBy: [{ createdAt: "desc" }, { updatedAt: "desc" }],
      take: 2000,
    });
    const documents = onlyCurrentUploads(found);
    const reads = documents.length
      ? await tx.documentRead.findMany({
          where: {
            organizationId: user.organizationId,
            userId: user.id,
            documentId: { in: documents.map((row) => row.id) },
          },
          select: { documentId: true, readAt: true },
        })
      : [];
    const readAt = new Map(reads.map((row) => [row.documentId, row.readAt.getTime()] as const));
    return documents.map((row) => {
      const seen = readAt.get(row.id);
      const { stand, stands } = this.standFor(row);
      const filename = row.versions[0]?.filename || "upload";
      return {
        id: row.id,
        kind: "file" as const,
        unread: seen === undefined || seen < row.updatedAt.getTime(),
        status: row.assignment?.status || row.status,
        filename,
        value: filename,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        uploadedAt: row.versions[0]?.createdAt ?? row.createdAt,
        vendor: {
          id: row.vendor.id,
          companyName: row.vendor.companyName,
          contactName: row.vendor.contactName,
          email: row.vendor.email,
          phone: row.vendor.phone,
        },
        stand,
        stands,
        assignmentId: row.assignmentId,
      };
    }).sort((left, right) => right.uploadedAt.getTime() - left.uploadedAt.getTime());
  }

  private async listFieldAnswers(tx: Tx, organizationId: string, fieldKey: string, fieldIds: string[]) {
    const assignments = await tx.formAssignment.findMany({
      where: {
        organizationId,
        status: { not: "REVOKED" },
        vendor: ACTIVE_CONTRACTOR,
      },
      select: {
        id: true,
        status: true,
        updatedAt: true,
        createdAt: true,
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
        formVersion: { select: { schema: true } },
        submission: {
          select: {
            revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true, createdAt: true } },
          },
        },
      },
      take: 5000,
    });
    const idSet = new Set(fieldIds);
    const rows = [];
    for (const assignment of assignments) {
      const revision = assignment.submission?.revisions[0];
      const raw = revision?.data;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const values = raw as Record<string, unknown>;
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const ownId = parsed.success ? parsed.data.fields.find((field) => field.key === fieldKey)?.id : undefined;
      const value =
        (ownId && ownId in values ? values[ownId] : undefined) ??
        [...idSet].map((id) => values[id]).find((item) => item !== undefined) ??
        values[fieldKey];
      const text = cellText(value, new Map());
      if (!text) continue;
      const { stand, stands } = this.standFor({ vendor: assignment.vendor, assignment: { vendorStand: assignment.vendorStand } });
      rows.push({
        id: assignment.id,
        kind: "answer" as const,
        unread: false,
        status: assignment.status,
        filename: "",
        value: text,
        createdAt: revision?.createdAt ?? assignment.createdAt,
        updatedAt: assignment.updatedAt,
        uploadedAt: revision?.createdAt ?? assignment.createdAt,
        vendor: {
          id: assignment.vendor.id,
          companyName: assignment.vendor.companyName,
          contactName: assignment.vendor.contactName,
          email: assignment.vendor.email,
          phone: assignment.vendor.phone,
        },
        stand,
        stands,
        assignmentId: assignment.id,
      });
    }
    return rows.sort((left, right) => new Date(right.uploadedAt).getTime() - new Date(left.uploadedAt).getTime());
  }

  private designStands(row: {
    vendor: {
      standNumber: string;
      sponsorCompanyName: string;
      stands: { standNumber: string; sponsorCompanyName: string }[];
    };
    assignment: { vendorStand: { standNumber: string; sponsorCompanyName: string } | null } | null;
  }) {
    if (row.assignment?.vendorStand) {
      return [
        {
          standNumber: row.assignment.vendorStand.standNumber || "",
          sponsorCompanyName: row.assignment.vendorStand.sponsorCompanyName || "",
        },
      ];
    }
    if (row.vendor.stands.length > 0) {
      return row.vendor.stands.map((stand) => ({
        standNumber: stand.standNumber || "",
        sponsorCompanyName: stand.sponsorCompanyName || "",
      }));
    }
    return [
      {
        standNumber: row.vendor.standNumber || "",
        sponsorCompanyName: row.vendor.sponsorCompanyName || "",
      },
    ];
  }

  private async setDesignApproval(user: AuthContext, id: string, approved: boolean) {
    if (user.vendorId) throw new ForbiddenException("Vendors cannot approve designs.");
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const fieldIds = await this.renderFieldIds(tx, user.organizationId);
      const document = await tx.document.findFirst({
        where: {
          id,
          organizationId: user.organizationId,
          deletedAt: null,
          status: { in: ["AVAILABLE", "ARCHIVED"] },
          fieldId: { in: fieldIds },
          vendor: ACTIVE_CONTRACTOR,
        },
        select: { id: true, vendorId: true, assignmentId: true, fieldId: true },
      });
      if (!document?.fieldId) throw new NotFoundException("That design file was not found.");
      const approvedAt = approved ? new Date() : null;
      const updated = await tx.document.updateMany({
        where: {
          organizationId: user.organizationId,
          vendorId: document.vendorId,
          deletedAt: null,
          status: { in: approved ? ["AVAILABLE"] : ["AVAILABLE", "ARCHIVED"] },
          fieldId: document.fieldId,
          ...(document.assignmentId ? { assignmentId: document.assignmentId } : { id: document.id }),
        },
        data: {
          designApprovedAt: approvedAt,
          designApprovedById: approved ? user.id : null,
        },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: approved ? "design.approved" : "design.unapproved",
        resourceType: "document",
        resourceId: document.id,
        vendorId: document.vendorId,
        newValue: { approved, files: updated.count, assignmentId: document.assignmentId },
      });
      // Design approval is admin-only. Do not email the contractor or change the form status.
      return { data: { id: document.id, designApproved: approved, designApprovedAt: approvedAt, files: updated.count } };
    });
  }

  private async renderFieldIds(tx: Tx, organizationId: string) {
    const versions = await tx.formVersion.findMany({
      where: { organizationId },
      select: { schema: true },
    });
    const ids = new Set<string>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        if (field.key === "renders_3d") ids.add(field.id);
      }
    }
    return [...ids];
  }

  async presign(user: AuthContext, requestedId: string) {
    const document = await this.tenant.transaction(user.organizationId, async (tx) => {
      const found = await tx.document.findFirst({
        where: {
          id: requestedId,
          organizationId: user.organizationId,
          status: { in: ["AVAILABLE", "REPLACED"] },
          deletedAt: null,
          ...(user.vendorId ? { vendorId: user.vendorId } : {}),
        },
        include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
      });
      if (!found) return null;
      const latestId = await resolveLatestDocumentId(tx, user.organizationId, found);
      if (latestId === found.id) return found.status === "AVAILABLE" ? found : null;
      return tx.document.findFirst({
        where: { id: latestId, organizationId: user.organizationId, status: "AVAILABLE", deletedAt: null },
        include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
      });
    });
    if (!document?.versions[0]) throw new NotFoundException();
    const url = await this.storage.presign(user.organizationId, document.versions[0].storageKey, 60);
    await this.tenant.transaction(user.organizationId, (tx) =>
      this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "document.presigned",
        resourceType: "document",
        resourceId: document.id,
        vendorId: document.vendorId,
      }),
    );
    return { data: { url, expiresInSeconds: url ? 60 : 0 } };
  }

  async archive(user: AuthContext, id: string) {
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const document = await tx.document.findFirst({ where: { id, organizationId: user.organizationId, ...(user.vendorId ? { vendorId: user.vendorId } : {}) } });
      if (!document) throw new NotFoundException();
      if (user.vendorId && document.submissionRevisionId) {
        throw new ConflictException("This file was submitted with a form and is kept on record. It cannot be removed.");
      }
      await tx.document.update({ where: { id }, data: { status: "ARCHIVED", archivedAt: new Date() } });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "document.archived",
        resourceType: "document",
        resourceId: id,
        vendorId: document.vendorId,
      });
    });
    return { data: { archived: true } };
  }
}

export const uploadFields = z.object({
  vendorId: z.string().uuid().optional(),
  assignmentId: z.string().uuid().optional(),
  fieldId: z.string().uuid().optional(),
  category: z.string().max(80).optional(),
  append: z.enum(["true", "false"]).optional(),
});
