import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { materialSpecificationDownloadFilename, normalizeStandKey } from "@vmp/shared";
import type { AuthContext } from "../common/auth";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";
import { AuditService } from "../audit/audit.service";
import { env } from "../config/env";
import { mimeForFilename, prepareUploadFilename, scanBuffer } from "../documents/scan";
import { composeEmailTemplate } from "../jobs/email-catalog";
import { OutboxProcessor, OutboxService } from "../jobs/jobs.service";
import { effectiveSettings, parseStored } from "../platform/org-settings";
import { TenantService, type Tx } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";

type Upload = { buffer: Buffer; originalname: string; mimetype: string; size: number };

const SHEET_EXTENSIONS = new Set(["pdf"]);
const REFERENCE_EXTENSIONS = new Set(["pdf", "png", "jpg", "jpeg", "webp", "gif", "mp4", "webm", "mov", "doc", "docx", "xls", "xlsx"]);
const PORTAL_PATH = "/vendor?material=1";

const noteSchema = z.object({ note: z.string().trim().min(1).max(2000) });

@Injectable()
export class MaterialsService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OutboxProcessor) private readonly processor: OutboxProcessor,
  ) {}

  async list(user: AuthContext) {
    if (user.vendorId) throw new ForbiddenException("You do not have permission for this action.");
    const rows = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendors = await tx.vendor.findMany({
        where: {
          organizationId: user.organizationId,
          ...ACTIVE_CONTRACTOR,
          materialSpecification: {
            storageKey: { not: "" },
            status: { in: ["SUBMITTED", "REUPLOAD"] },
          },
        },
        orderBy: [{ materialSpecification: { uploadedAt: "desc" } }, { materialSpecification: { submittedAt: "desc" } }, { companyName: "asc" }],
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
          materialSpecification: {
            include: {
              attachments: { orderBy: { createdAt: "asc" }, select: { id: true, filename: true, mimeType: true } },
              reads: { where: { userId: user.id }, select: { readAt: true } },
            },
          },
        },
      });
      return vendors.map((vendor) => this.presentAdmin(vendor));
    }, { timeout: 20_000 });
    const unreadCount = rows.filter((row) => row.unread).length;
    return { data: rows, unreadCount };
  }

  async unreadCount(user: AuthContext) {
    if (user.vendorId) return { data: { unreadCount: 0 } };
    const listed = await this.list(user);
    return { data: { unreadCount: listed.unreadCount } };
  }

  async mine(user: AuthContext) {
    const vendorId = this.requireVendor(user);
    const row = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendor = await tx.vendor.findFirst({
        where: { id: vendorId, organizationId: user.organizationId, archivedAt: null },
        select: { id: true },
      });
      if (!vendor) throw new NotFoundException();
      return this.ensureRow(tx, user.organizationId, vendorId);
    });
    return { data: await this.presentVendorDownload(user, row) };
  }

  async uploadMine(user: AuthContext, file: Upload | undefined) {
    const vendorId = this.requireVendor(user);
    const stored = await this.store(user, file, SHEET_EXTENSIONS, `org/${user.organizationId}/vendor/${vendorId}/material-specification`);
    const row = await this.tenant.transaction(user.organizationId, async (tx) => {
      const current = await this.ensureRow(tx, user.organizationId, vendorId);
      const now = new Date();
      const updated = await tx.materialSpecification.update({
        where: { id: current.id },
        data: {
          status: "SUBMITTED",
          storageKey: stored.storageKey,
          filename: stored.filename,
          mimeType: stored.mimeType,
          sizeBytes: stored.sizeBytes,
          checksum: stored.checksum,
          uploadedAt: now,
          submittedAt: now,
        },
        include: { attachments: { orderBy: { createdAt: "asc" } } },
      });
      await tx.materialSpecificationRead.deleteMany({ where: { specificationId: updated.id } });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "material_specification.uploaded",
        resourceType: "material_specification",
        resourceId: updated.id,
        vendorId,
        newValue: { filename: stored.filename },
      });
      await this.notifySubmission(tx, user.organizationId, vendorId, updated.id, stored.filename, now);
      return updated;
    });
    await this.flush();
    return { data: await this.presentVendorDownload(user, row) };
  }

  async requestReupload(user: AuthContext, id: string, note: string, files: Upload[]) {
    if (user.vendorId) throw new ForbiddenException("You do not have permission for this action.");
    const input = noteSchema.parse({ note });
    if (files.length > 8) throw new ConflictException("Attach up to 8 reference files.");
    const storedFiles: Array<{
      storageKey: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      checksum: string;
    }> = [];
    for (const file of files) {
      storedFiles.push(await this.store(user, file, REFERENCE_EXTENSIONS, `org/${user.organizationId}/material-specification/${id}/reference`));
    }

    const prepared = await this.tenant.transaction(user.organizationId, async (tx) => {
      const row = await tx.materialSpecification.findFirst({
        where: { id, organizationId: user.organizationId },
        include: {
          vendor: { select: { id: true, email: true, contactName: true, companyName: true, users: { select: { id: true }, take: 1 } } },
          attachments: true,
        },
      });
      if (!row) throw new NotFoundException();
      if (!row.storageKey || (row.status !== "SUBMITTED" && row.status !== "REUPLOAD")) {
        throw new ConflictException("The contractor has not uploaded a material specification sheet yet.");
      }
      const requestedAt = new Date();
      await tx.materialSpecificationAttachment.deleteMany({ where: { specificationId: row.id } });
      if (storedFiles.length) {
        await tx.materialSpecificationAttachment.createMany({
          data: storedFiles.map((file) => ({
            organizationId: user.organizationId,
            specificationId: row.id,
            storageKey: file.storageKey,
            filename: file.filename,
            mimeType: file.mimeType,
            sizeBytes: file.sizeBytes,
            checksum: file.checksum,
            uploadedById: user.id,
          })),
        });
      }
      await tx.materialSpecification.update({
        where: { id: row.id },
        data: { status: "REUPLOAD", adminNote: input.note, requestedAt },
      });
      const organization = await tx.organization.findUnique({ where: { id: user.organizationId }, select: { settings: true } });
      const link = this.portalLink();
      const vars = {
        contactName: row.vendor.contactName || row.vendor.companyName,
        note: input.note,
        exhibitionName: "iktva 2027",
        link,
      };
      const copy = composeEmailTemplate("material-specification-reupload", vars, parseStored(organization?.settings).emailTemplates);
      const idempotencyKey = `material-specification-reupload:${row.id}:${requestedAt.getTime()}`;
      await this.outbox.enqueue(tx, {
        organizationId: user.organizationId,
        type: "email.material-specification",
        idempotencyKey,
        payload: {
          to: row.vendor.email,
          userId: row.vendor.users[0]?.id,
          template: "material-specification-reupload",
          audience: "vendor",
          subject: copy.subject,
          title: copy.title,
          text: copy.body,
          actionLabel: copy.actionLabel,
          vars,
          link: PORTAL_PATH,
          actionUrl: link,
          attachments: storedFiles.map((file) => ({ storageKey: file.storageKey, filename: file.filename, mimeType: file.mimeType })),
          idempotencyKey,
        },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "material_specification.reupload_requested",
        resourceType: "material_specification",
        resourceId: row.id,
        vendorId: row.vendorId,
        newValue: { note: input.note, references: storedFiles.map((file) => file.filename) },
      });
      return { email: row.vendor.email };
    }, { timeout: 20_000 });
    await this.flush();
    return { data: { ok: true, email: prepared.email } };
  }

  async markOpened(user: AuthContext, id: string) {
    if (user.vendorId) return { data: { ok: true } };
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const row = await tx.materialSpecification.findFirst({
        where: { id, organizationId: user.organizationId },
        select: { id: true, uploadedAt: true, updatedAt: true },
      });
      if (!row) throw new NotFoundException();
      const readAt = (row.uploadedAt || row.updatedAt).getTime() > Date.now() ? row.uploadedAt || row.updatedAt : new Date();
      await tx.materialSpecificationRead.upsert({
        where: { specificationId_userId: { specificationId: row.id, userId: user.id } },
        create: { organizationId: user.organizationId, specificationId: row.id, userId: user.id, readAt },
        update: { readAt },
      });
    });
    return { data: { ok: true } };
  }

  async downloadSheet(user: AuthContext, id: string, standNumber?: string) {
    const row = await this.tenant.transaction(user.organizationId, async (tx) => {
      const found = await tx.materialSpecification.findFirst({
        where: {
          id,
          organizationId: user.organizationId,
          ...(user.vendorId ? { vendorId: user.vendorId } : {}),
        },
        include: {
          vendor: {
            select: {
              companyName: true,
              standNumber: true,
              sponsorCompanyName: true,
              stands: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { standNumber: true, sponsorCompanyName: true } },
            },
          },
        },
      });
      if (!found?.storageKey) throw new NotFoundException("This material specification sheet is not available.");
      return found;
    });
    if (!user.vendorId) await this.markOpened(user, row.id);
    return this.readStored(user.organizationId, row.storageKey, this.sheetDownloadName(row.vendor, row.filename, standNumber), row.mimeType);
  }

  async downloadMine(user: AuthContext) {
    const vendorId = this.requireVendor(user);
    const row = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.materialSpecification.findFirst({
        where: { organizationId: user.organizationId, vendorId },
        include: {
          vendor: {
            select: {
              companyName: true,
              standNumber: true,
              sponsorCompanyName: true,
              stands: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { standNumber: true, sponsorCompanyName: true } },
            },
          },
        },
      }),
    );
    if (!row?.storageKey) throw new NotFoundException("This material specification sheet is not available.");
    return this.readStored(user.organizationId, row.storageKey, this.sheetDownloadName(row.vendor, row.filename), row.mimeType);
  }

  async downloadAttachment(user: AuthContext, id: string) {
    const row = await this.tenant.transaction(user.organizationId, async (tx) => {
      const found = await tx.materialSpecificationAttachment.findFirst({
        where: { id, organizationId: user.organizationId },
        include: { specification: { select: { vendorId: true } } },
      });
      if (!found) throw new NotFoundException();
      if (user.vendorId && found.specification.vendorId !== user.vendorId) throw new NotFoundException();
      if (!user.vendorId && !user.permissions.includes("submissions.review") && !user.permissions.includes("submissions.read")) {
        throw new ForbiddenException("You do not have permission for this action.");
      }
      return found;
    });
    return this.readStored(user.organizationId, row.storageKey, row.filename, row.mimeType);
  }

  private presentAdmin(vendor: {
    id: string;
    companyName: string;
    contactName: string;
    email: string;
    phone: string;
    standNumber: string;
    sponsorCompanyName: string;
    stands: { standNumber: string; sponsorCompanyName: string }[];
    materialSpecification: {
      id: string;
      status: string;
      storageKey: string;
      filename: string;
      mimeType: string;
      adminNote: string;
      uploadedAt: Date | null;
      submittedAt: Date | null;
      updatedAt: Date;
      createdAt: Date;
      attachments: { id: string; filename: string; mimeType: string }[];
      reads: { readAt: Date }[];
    } | null;
  }) {
    const spec = vendor.materialSpecification;
    const uploadedAt = spec?.uploadedAt ?? null;
    const readAt = spec?.reads[0]?.readAt ?? null;
    const unread = Boolean(spec?.storageKey && uploadedAt && (!readAt || readAt.getTime() < uploadedAt.getTime()));
    return {
      id: spec?.id ?? null,
      vendorId: vendor.id,
      unread,
      status: spec?.status ?? "AWAITING",
      filename: spec?.filename ?? "",
      mimeType: spec?.mimeType ?? "",
      adminNote: spec?.adminNote ?? "",
      uploadedAt: uploadedAt?.toISOString() ?? null,
      submittedAt: spec?.submittedAt?.toISOString() ?? null,
      createdAt: (spec?.createdAt ?? new Date(0)).toISOString(),
      updatedAt: (uploadedAt ?? spec?.updatedAt ?? new Date(0)).toISOString(),
      attachments: spec?.attachments ?? [],
      vendor: {
        id: vendor.id,
        companyName: vendor.companyName,
        contactName: vendor.contactName,
        email: vendor.email,
        phone: vendor.phone,
        standNumber: vendor.standNumber,
        sponsorCompanyName: vendor.sponsorCompanyName,
        stands: vendor.stands,
      },
    };
  }

  private presentVendor(row: {
    id: string;
    status: string;
    filename: string;
    mimeType: string;
    adminNote: string;
    uploadedAt: Date | null;
    attachments: { id: string; filename: string; mimeType: string }[];
  }, downloadFilename = row.filename) {
    return {
      id: row.id,
      status: row.status,
      filename: row.filename,
      downloadFilename,
      mimeType: row.mimeType,
      adminNote: row.adminNote,
      uploadedAt: row.uploadedAt?.toISOString() ?? null,
      needsUpload: row.status !== "SUBMITTED",
      attachments: row.attachments.map((file) => ({ id: file.id, filename: file.filename, mimeType: file.mimeType })),
    };
  }

  private async presentVendorDownload(
    user: AuthContext,
    row: {
      id: string;
      vendorId: string;
      status: string;
      filename: string;
      mimeType: string;
      adminNote: string;
      uploadedAt: Date | null;
      attachments: { id: string; filename: string; mimeType: string }[];
    },
  ) {
    const vendor = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.vendor.findFirst({
        where: { id: row.vendorId, organizationId: user.organizationId },
        select: {
          companyName: true,
          standNumber: true,
          sponsorCompanyName: true,
          stands: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { standNumber: true, sponsorCompanyName: true } },
        },
      }),
    );
    const downloadFilename = vendor && row.filename ? this.sheetDownloadName(vendor, row.filename) : row.filename;
    return this.presentVendor(row, downloadFilename);
  }

  private async ensureRow(tx: Tx, organizationId: string, vendorId: string) {
    const existing = await tx.materialSpecification.findFirst({
      where: { organizationId, vendorId },
      include: { attachments: { orderBy: { createdAt: "asc" } } },
    });
    if (existing) return existing;
    return tx.materialSpecification.create({
      data: { organizationId, vendorId },
      include: { attachments: { orderBy: { createdAt: "asc" } } },
    });
  }

  private async store(user: AuthContext, file: Upload | undefined, allowed: Set<string>, keyPrefix: string) {
    if (!file?.buffer?.length) throw new ConflictException("Choose a file to upload.");
    const limit = await this.tenant.transaction(user.organizationId, async (tx) => {
      const organization = await tx.organization.findUnique({ where: { id: user.organizationId }, select: { settings: true } });
      return effectiveSettings(parseStored(organization?.settings)).maxUploadBytes;
    });
    if (file.size > limit) throw new ConflictException("The file is larger than the allowed limit.");
    const filename = prepareUploadFilename(file.originalname, file.buffer, file.mimetype || "");
    const extension = filename.toLowerCase().split(".").pop() ?? "";
    if (!allowed.has(extension)) {
      throw new ConflictException(
        allowed === SHEET_EXTENSIONS
          ? "Upload a PDF file."
          : "Reference files must be an image, video, PDF, Word file, or Excel sheet.",
      );
    }
    const mimeType = mimeForFilename(filename, file.mimetype || "");
    const scan = await scanBuffer(file.buffer, filename, mimeType, { host: env().CLAMAV_HOST, port: env().CLAMAV_PORT });
    if (!scan.clean) throw new ConflictException(scan.details || "This file was rejected.");
    const storageKey = `${keyPrefix}/${randomUUID()}`;
    try {
      await this.storage.put(user.organizationId, storageKey, file.buffer, mimeType);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Storage failed.";
      throw new ConflictException(`The file could not be stored. ${reason}`);
    }
    return {
      storageKey,
      filename,
      mimeType,
      sizeBytes: file.size,
      checksum: createHash("sha256").update(file.buffer).digest("hex"),
    };
  }

  private sheetDownloadName(
    vendor: {
      companyName: string;
      standNumber: string;
      sponsorCompanyName: string;
      stands: { standNumber: string; sponsorCompanyName: string }[];
    },
    filename: string,
    standNumber?: string,
  ) {
    const wanted = normalizeStandKey(standNumber || "");
    const matched = wanted
      ? vendor.stands.find((stand) => normalizeStandKey(stand.standNumber) === wanted)
      : undefined;
    const chosen = matched ?? vendor.stands[0];
    return materialSpecificationDownloadFilename({
      sponsor: chosen?.sponsorCompanyName || vendor.sponsorCompanyName,
      stand: chosen?.standNumber || vendor.standNumber,
      company: vendor.companyName,
      filename,
    });
  }

  private async readStored(organizationId: string, storageKey: string, filename: string, mimeType: string) {
    const bytes = await this.storage.get(organizationId, storageKey);
    return { bytes, filename: filename.replace(/["\r\n]/g, ""), mimeType: mimeType || "application/octet-stream" };
  }

  private async notifySubmission(
    tx: Tx,
    organizationId: string,
    vendorId: string,
    specificationId: string,
    filename: string,
    submittedAt: Date,
  ) {
    const vendor = await tx.vendor.findFirst({
      where: { id: vendorId, organizationId },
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
    const standNumber = vendor.stands.map((stand) => stand.standNumber).filter(Boolean).join(", ") || vendor.standNumber;
    const sponsorCompanyName = vendor.stands.map((stand) => stand.sponsorCompanyName).filter(Boolean).join(", ") || vendor.sponsorCompanyName;
    const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
    const linkPath = "/admin/material-specification";
    const origin = env().WEB_ORIGIN.replace(/\/$/, "");
    const publicOrigin = /localhost|127\.0\.0\.1/i.test(origin) ? "https://iktva.raa-controldeck.com" : origin;
    const vars = {
      companyName: vendor.companyName,
      contactName: vendor.contactName,
      email: vendor.email,
      phone: vendor.phone || "Not provided",
      standNumber: standNumber || "Not provided",
      sponsorCompanyName: sponsorCompanyName || "Not provided",
      filename,
      exhibitionName: "iktva 2027",
      link: `${publicOrigin}${linkPath}`,
    };
    const copy = composeEmailTemplate("material-specification-submitted-admin", vars, parseStored(organization?.settings).emailTemplates);
    const recipients = env()
      .SUBMISSION_NOTIFY_EMAILS.split(",")
      .map((address) => address.trim().toLowerCase())
      .filter(Boolean);
    const addresses = recipients.length ? recipients : ["saadbhati1002@gmail.com"];
    for (const address of addresses) {
      const key = `material-specification-submitted:${specificationId}:${submittedAt.getTime()}:${address}`;
      await this.outbox.enqueue(tx, {
        organizationId,
        type: "email.material-specification",
        idempotencyKey: key,
        payload: {
          to: address,
          template: "material-specification-submitted-admin",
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

  private portalLink() {
    const origin = env().WEB_ORIGIN.replace(/\/$/, "");
    const publicOrigin = /localhost|127\.0\.0\.1/i.test(origin) ? "https://iktva.raa-controldeck.com" : origin;
    return `${publicOrigin}${PORTAL_PATH}`;
  }

  private requireVendor(user: AuthContext) {
    if (!user.vendorId) throw new ForbiddenException("This action is only for contractors.");
    return user.vendorId;
  }

  private async flush() {
    if (env().JOBS_MODE === "inline") await this.processor.flush(20);
  }
}
