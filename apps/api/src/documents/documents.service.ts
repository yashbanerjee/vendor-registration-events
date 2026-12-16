import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { formSchemaDefinition } from "@vmp/shared";
import { z } from "zod";
import type { AuthContext } from "../common/auth";
import { decodeCursor, encodeCursor } from "../common/http";
import { env } from "../config/env";
import { AuditService } from "../audit/audit.service";
import { OutboxProcessor, OutboxService } from "../jobs/jobs.service";
import { effectiveSettings, parseStored } from "../platform/org-settings";
import { TenantService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { fileMatchesAccept, isPreviewableMime, mimeForFilename, scanBuffer } from "./scan";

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
    fields: { vendorId?: string; assignmentId?: string; fieldId?: string; category?: string },
  ) {
    if (!user.vendorId && !user.permissions.includes("documents.write")) {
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
    const filename = file.originalname.replace(/[^\w.\- ]+/g, "_").slice(0, 180) || "upload";
    const mimeType = mimeForFilename(filename, file.mimetype || "");
    const scan = await scanBuffer(file.buffer, filename, mimeType, { host: env().CLAMAV_HOST, port: env().CLAMAV_PORT });
    if (!scan.clean) throw new ConflictException(scan.details || "This file was rejected.");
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
      let replacesSingleFile = false;
      let draftTarget: { fieldType: string; formVersionId: string } | null = null;
      if (fields.assignmentId) {
        const assignment = await tx.formAssignment.findFirst({
          where: { id: fields.assignmentId, organizationId: user.organizationId, vendorId },
          include: { formVersion: true, submission: { include: { corrections: { where: { status: "OPEN" }, include: { fields: true } } } } },
        });
        if (!assignment) throw new NotFoundException();
        // Past deadline (EXPIRED) must still allow uploads — same rule as draft/submit.
        const openForUpload =
          assignment.status === "INVITED" || assignment.status === "IN_PROGRESS" || assignment.status === "EXPIRED";
        const editable =
          openForUpload
            ? true
            : assignment.status === "CORRECTION_REQUESTED" &&
              !!fields.fieldId &&
              assignment.submission?.corrections[0]?.fields.some((field) => field.fieldId === fields.fieldId);
        if (user.vendorId && !editable) throw new ConflictException("This form is not accepting files.");
        if (fields.fieldId) {
          const schema = formSchemaDefinition.parse(assignment.formVersion.schema);
          const field = schema.fields.find((item) => item.id === fields.fieldId);
          if (!field || !["file", "files", "image", "reupload"].includes(field.type)) throw new ConflictException("That field does not accept files.");
          if (field.type === "image" && !mimeType.startsWith("image/")) throw new ConflictException(`${field.label} must be an image.`);
          if (field.file?.accept?.length && !fileMatchesAccept(field.file.accept, filename, mimeType)) {
            throw new ConflictException(`${field.label} must be uploaded as ${field.file.accept.join(", ")}.`);
          }
          if (field.file?.maxSizeBytes && file.size > field.file.maxSizeBytes) {
            const megabytes = Math.max(1, Math.round(field.file.maxSizeBytes / 1_000_000));
            throw new ConflictException(`${field.label} must be ${megabytes} MB or smaller.`);
          }
          replacesSingleFile = field.type === "file" || field.type === "image" || field.type === "reupload";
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
      if (replacesSingleFile && fields.assignmentId && fields.fieldId) {
        await tx.document.updateMany({
          where: {
            organizationId: user.organizationId,
            vendorId,
            assignmentId: fields.assignmentId,
            fieldId: fields.fieldId,
            status: "AVAILABLE",
            deletedAt: null,
            id: { not: documentId },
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
          category: (fields.category ?? "form-upload").slice(0, 80),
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
              checksum: createHash("sha256").update(file.buffer).digest("hex"),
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
          const current = previous[fields.fieldId];
          const list = Array.isArray(current) ? current : current ? [current] : [];
          nextValue = [...list.filter((item) => !(item && typeof item === "object" && (item as { documentId?: unknown }).documentId === documentId)), entry];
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
    const rows = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.document.findMany({
        where: {
          organizationId: user.organizationId,
          deletedAt: null,
          ...(vendorId ? { vendorId } : {}),
          ...(user.vendorId ? {} : { vendor: { hidden: false } }),
          ...(query.exhibitionId ? { exhibitionId: query.exhibitionId } : {}),
          ...(query.status ? { status: query.status as "AVAILABLE" } : {}),
          ...(query.q ? { versions: { some: { filename: { contains: query.q, mode: "insensitive" } } } } : {}),
          ...(cursor ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] } : {}),
        },
        include: {
          vendor: { select: { id: true, companyName: true, reference: true } },
          exhibition: { select: { id: true, name: true } },
          versions: { orderBy: { versionNumber: "desc" }, take: 5 },
        },
        orderBy: user.vendorId
          ? [{ status: "asc" }, { createdAt: "desc" }, { id: "desc" }]
          : [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      }),
    );
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      data: page.map((row) => ({
        ...row,
        active: row.status === "AVAILABLE",
        replaced: row.status === "REPLACED",
      })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null,
    };
  }

  async archiveTree(user: AuthContext, vendorId: string) {
    if (user.vendorId && user.vendorId !== vendorId) throw new NotFoundException();
    const data = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendor = await tx.vendor.findFirst({ where: { id: vendorId, organizationId: user.organizationId } });
      if (!vendor) throw new NotFoundException();
      const documents = await tx.document.findMany({
        where: { organizationId: user.organizationId, vendorId, deletedAt: null },
        include: {
          exhibition: true,
          assignment: { include: { formVersion: { include: { template: true } } } },
          versions: { orderBy: { versionNumber: "desc" } },
        },
        orderBy: { createdAt: "desc" },
      });
      return { vendor, documents };
    });
    return { data };
  }

  async read(user: AuthContext, id: string, disposition?: string) {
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
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "document.downloaded",
        resourceType: "document",
        resourceId: id,
        vendorId: found.vendorId,
      });
      return found;
    });
    const version = document.versions[0];
    const bytes = await this.storage.get(user.organizationId, version.storageKey);
    const mimeType = version.mimeType === "application/octet-stream" ? mimeForFilename(version.filename, version.mimeType) : version.mimeType;
    const safeMime = mimeType === "image/svg+xml" ? "application/octet-stream" : mimeType;
    const inline = disposition !== "attachment" && isPreviewableMime(safeMime);
    const filename = version.filename.replace(/["\r\n]/g, "");
    return { bytes, mimeType: inline ? safeMime : "application/octet-stream", filename, inline };
  }

  async presign(user: AuthContext, id: string) {
    const document = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.document.findFirst({
        where: {
          id,
          organizationId: user.organizationId,
          status: { in: ["AVAILABLE", "REPLACED"] },
          deletedAt: null,
          ...(user.vendorId ? { vendorId: user.vendorId } : {}),
        },
        include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
      }),
    );
    if (!document?.versions[0]) throw new NotFoundException();
    const url = await this.storage.presign(user.organizationId, document.versions[0].storageKey, 60);
    await this.tenant.transaction(user.organizationId, (tx) =>
      this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "document.presigned",
        resourceType: "document",
        resourceId: id,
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
});
