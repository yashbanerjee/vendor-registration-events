import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { AuditService } from "../audit/audit.service";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";
import type { AuthContext } from "../common/auth";
import { env } from "../config/env";
import { mimeForFilename, prepareUploadFilename, scanBuffer, sniffAllowed } from "../documents/scan";
import { OutboxProcessor, OutboxService } from "../jobs/jobs.service";
import { TenantService, type Tx } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import {
  CONTRACTOR_MAIL_ACTION,
  CONTRACTOR_MAIL_RESOURCE,
  CONTRACTOR_MAIL_TYPE,
  MAIL_FILE_EXTENSIONS,
  MAX_BODY_LENGTH,
  MAX_CC_ADDRESSES,
  MAX_MAIL_BYTES,
  MAX_MAIL_FILES,
  MAX_SUBJECT_LENGTH,
  contractorCcAddresses,
  contractorMailMessages,
  contractorMailSchema,
  defaultCopyAddress,
  isMailAddress,
  mailFileExtension,
  mailKey,
} from "./contractor-mail";
import {
  DEFAULT_INVOICE_BODY,
  DEFAULT_INVOICE_SUBJECT,
  MAX_INVOICE_FILES,
  MAX_INVOICE_UNCOMPRESSED,
  MAX_INVOICE_ZIP_BYTES,
  invoiceDraftCopy,
  invoiceFileProblem,
  matchInvoiceFile,
  oneInvoiceDraftPerContractor,
  readInvoiceZip,
} from "./invoice-mail";

type Upload = { buffer: Buffer; originalname: string; mimetype: string; size: number };

type SentRecord = {
  companyName: string;
  to: string;
  copyTo: string;
  cc?: string[];
  subject: string;
  body: string;
  attachments: string[];
  keys: { contractor: string; copy: string };
};

const SLIDE_MIME: Record<string, string> = {
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

@Injectable()
export class ContractorMailService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OutboxProcessor) private readonly processor: OutboxProcessor,
  ) {}

  async overview(user: AuthContext) {
    this.requireStaff(user);
    const data = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendors = await tx.vendor.findMany({
        where: { organizationId: user.organizationId, ...ACTIVE_CONTRACTOR },
        orderBy: { companyName: "asc" },
        select: {
          id: true,
          reference: true,
          companyName: true,
          contactName: true,
          email: true,
          standNumber: true,
          stands: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { standNumber: true, sponsorCompanyName: true } },
        },
      });
      const history = await this.history(tx, user.organizationId);
      return {
        contractors: vendors
          .filter((vendor) => isMailAddress(vendor.email))
          .map((vendor) => ({
            id: vendor.id,
            reference: vendor.reference,
            companyName: vendor.companyName || vendor.reference,
            contactName: vendor.contactName,
            email: vendor.email.trim(),
            stands: vendor.stands.length
              ? vendor.stands.map((stand) => stand.standNumber).filter(Boolean)
              : vendor.standNumber.split(/[;,]/).map((part) => part.trim()).filter(Boolean),
            sponsors: vendor.stands.map((stand) => stand.sponsorCompanyName).filter(Boolean),
          })),
        history,
      };
    }, { timeout: 20_000 });
    return {
      data: {
        ...data,
        copyTo: defaultCopyAddress(env().SUBMISSION_NOTIFY_EMAILS, user.email),
        limits: {
          maxFiles: MAX_MAIL_FILES,
          maxBytes: MAX_MAIL_BYTES,
          maxSubject: MAX_SUBJECT_LENGTH,
          maxBody: MAX_BODY_LENGTH,
          maxCc: MAX_CC_ADDRESSES,
          maxInvoiceZipBytes: MAX_INVOICE_ZIP_BYTES,
          maxInvoiceFiles: MAX_INVOICE_FILES,
          maxInvoiceBytes: MAX_INVOICE_UNCOMPRESSED,
          extensions: MAIL_FILE_EXTENSIONS,
        },
      },
    };
  }

  async draftInvoices(user: AuthContext, file: Upload | undefined, raw: { subject?: unknown; body?: unknown }) {
    this.requireStaff(user);
    if (!file?.buffer?.length) throw new ConflictException("Upload a ZIP file of invoices.");
    if (file.buffer.length > MAX_INVOICE_ZIP_BYTES) throw new ConflictException(`The ZIP can be up to ${MAX_INVOICE_ZIP_BYTES / 1024 / 1024} MB.`);
    const zipName = prepareUploadFilename(file.originalname, file.buffer, file.mimetype || "", "invoices.zip");
    if (mailFileExtension(zipName) !== "zip") throw new ConflictException("Upload a ZIP file of invoices.");
    const zipScan = sniffAllowed(file.buffer, zipName.endsWith(".zip") ? zipName : `${zipName}.zip`, file.mimetype || "application/zip");
    if (!zipScan.clean) throw new ConflictException(zipScan.details || "This ZIP file was rejected.");

    const subject = typeof raw.subject === "string" && raw.subject.trim() ? raw.subject.trim() : DEFAULT_INVOICE_SUBJECT;
    const body = typeof raw.body === "string" && raw.body.trim() ? raw.body : DEFAULT_INVOICE_BODY;
    if (subject.length > MAX_SUBJECT_LENGTH) throw new ConflictException(`The subject can be up to ${MAX_SUBJECT_LENGTH} characters.`);
    if (body.length > MAX_BODY_LENGTH) throw new ConflictException(`The email content can be up to ${MAX_BODY_LENGTH} characters.`);

    let extracted: { filename: string; path: string; buffer: Buffer }[];
    try {
      extracted = await readInvoiceZip(file.buffer);
    } catch (error) {
      throw new ConflictException(error instanceof Error ? error.message : "This ZIP file could not be opened.");
    }

    const contractors = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendors = await tx.vendor.findMany({
        where: { organizationId: user.organizationId, ...ACTIVE_CONTRACTOR },
        orderBy: { companyName: "asc" },
        select: {
          id: true,
          reference: true,
          companyName: true,
          contactName: true,
          email: true,
          standNumber: true,
          stands: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { standNumber: true } },
        },
      });
      return vendors
        .filter((vendor) => isMailAddress(vendor.email))
        .map((vendor) => ({
          id: vendor.id,
          companyName: vendor.companyName || vendor.reference,
          contactName: vendor.contactName,
          email: vendor.email.trim(),
          stands: vendor.stands.length
            ? vendor.stands.map((stand) => stand.standNumber).filter(Boolean)
            : vendor.standNumber.split(/[;,]/).map((part) => part.trim()).filter(Boolean),
        }));
    });

    const drafts = extracted.map((entry, index) => {
      const filename = prepareUploadFilename(entry.filename, entry.buffer, "", `invoice-${index + 1}`);
      const problem = invoiceFileProblem(filename, entry.buffer);
      const sniff = problem ? null : sniffAllowed(entry.buffer, filename, "");
      const match = matchInvoiceFile(filename, entry.path, contractors);
      const contractor = match.status === "matched" ? contractors.find((row) => row.id === match.vendorId) ?? null : null;
      const copy = invoiceDraftCopy({
        subject,
        body,
        standNumber: match.standNumber,
        companyName: contractor?.companyName ?? "",
        contactName: contractor?.contactName ?? "",
      });
      const note = problem || (sniff && !sniff.clean ? `${filename}: ${sniff.details}` : "")
        || (match.status === "ambiguous" ? "More than one contractor matches this file. Select the contractor." : "")
        || (match.status === "unmatched" ? "No stand number in this file name or folder matched a contractor. Select the contractor." : "");
      const fileBase64 = problem || (sniff && !sniff.clean) ? "" : entry.buffer.toString("base64");
      const mimeType = mimeForFilename(filename, "");
      return {
        id: randomUUID(),
        filename,
        standNumber: match.standNumber,
        vendorId: contractor?.id ?? "",
        companyName: contractor?.companyName ?? "",
        match: match.status,
        note,
        subject: copy.subject,
        body: copy.body,
        mimeType,
        size: entry.buffer.length,
        fileBase64,
        files: fileBase64 ? [{ filename, mimeType, fileBase64, size: entry.buffer.length }] : [],
      };
    });

    return { data: { drafts: oneInvoiceDraftPerContractor(drafts, contractors, { subject, body }), subject, body } };
  }

  async send(user: AuthContext, raw: unknown, files: Upload[]) {
    this.requireStaff(user);
    const mail = contractorMailSchema.parse(raw);
    if (files.length > MAX_MAIL_FILES) throw new ConflictException(`Attach up to ${MAX_MAIL_FILES} files.`);
    const totalBytes = files.reduce((sum, file) => sum + file.buffer.length, 0);
    if (totalBytes > MAX_MAIL_BYTES) throw new ConflictException(`Attachments can be up to ${MAX_MAIL_BYTES / 1024 / 1024} MB in total.`);

    const prepared = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendor = await tx.vendor.findFirst({
        where: { id: mail.vendorId, organizationId: user.organizationId, ...ACTIVE_CONTRACTOR },
        select: { id: true, companyName: true, reference: true, email: true },
      });
      const existing = await tx.outboxEvent.findUnique({
        where: { idempotencyKey: mailKey(user.organizationId, mail.requestId, "contractor") },
        select: { id: true },
      });
      return { vendor, existing };
    });
    const vendor = prepared.vendor;
    if (!vendor) throw new NotFoundException("This contractor is no longer available.");
    if (!isMailAddress(vendor.email)) throw new ConflictException("This contractor has no valid email address.");
    const cc = contractorCcAddresses(mail.cc, vendor.email, mail.copyTo);
    if (prepared.existing) return { data: { ok: true, to: vendor.email.trim(), copyTo: mail.copyTo, cc } };

    const checked: { buffer: Buffer; filename: string; mimeType: string }[] = [];
    for (const file of files) {
      if (!file.buffer?.length) throw new ConflictException("One of the attached files is empty.");
      const filename = prepareUploadFilename(file.originalname, file.buffer, file.mimetype || "");
      const extension = mailFileExtension(filename);
      if (!MAIL_FILE_EXTENSIONS.includes(extension)) throw new ConflictException(`${filename} is not a supported file type.`);
      const mimeType = SLIDE_MIME[extension] ?? mimeForFilename(filename, file.mimetype || "");
      const scan = await scanBuffer(file.buffer, filename, mimeType, { host: env().CLAMAV_HOST, port: env().CLAMAV_PORT });
      if (!scan.clean) throw new ConflictException(`${filename}: ${scan.details || "This file was rejected."}`);
      checked.push({ buffer: file.buffer, filename, mimeType });
    }

    const attachments: { storageKey: string; filename: string; mimeType: string }[] = [];
    for (const file of checked) {
      const storageKey = `org/${user.organizationId}/contractor-email/${mail.requestId}/${randomUUID()}`;
      try {
        await this.storage.put(user.organizationId, storageKey, file.buffer, file.mimeType);
      } catch {
        throw new ConflictException("The attached files could not be stored. Please try again.");
      }
      attachments.push({ storageKey, filename: file.filename, mimeType: file.mimeType });
    }

    const messages = contractorMailMessages({ organizationId: user.organizationId, mail, contractorEmail: vendor.email, attachments });
    const record: SentRecord = {
      companyName: vendor.companyName || vendor.reference,
      to: vendor.email.trim().toLowerCase(),
      copyTo: mail.copyTo,
      cc,
      subject: mail.subject,
      body: mail.body,
      attachments: attachments.map((file) => file.filename),
      keys: {
        contractor: mailKey(user.organizationId, mail.requestId, "contractor"),
        copy: messages.find((message) => message.kind === "copy")?.idempotencyKey ?? "",
      },
    };

    await this.tenant.transaction(user.organizationId, async (tx) => {
      const duplicate = await tx.outboxEvent.findUnique({ where: { idempotencyKey: record.keys.contractor }, select: { id: true } });
      if (duplicate) return;
      for (const message of messages) {
        await this.outbox.enqueue(tx, {
          organizationId: user.organizationId,
          type: CONTRACTOR_MAIL_TYPE,
          idempotencyKey: message.idempotencyKey,
          payload: message.payload,
        });
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: CONTRACTOR_MAIL_ACTION,
        resourceType: CONTRACTOR_MAIL_RESOURCE,
        resourceId: mail.requestId,
        vendorId: vendor.id,
        newValue: record,
      });
    }, { timeout: 20_000 });

    if (env().JOBS_MODE === "inline") void this.processor.flush(20);
    return { data: { ok: true, to: record.to, copyTo: record.copyTo, cc: record.cc ?? [] } };
  }

  private async history(tx: Tx, organizationId: string) {
    const rows = await tx.auditLog.findMany({
      where: { organizationId, resourceType: CONTRACTOR_MAIL_RESOURCE, action: CONTRACTOR_MAIL_ACTION },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: { id: true, vendorId: true, createdAt: true, newValue: true },
    });
    if (!rows.length) return [];
    const visible = new Set(
      (await tx.vendor.findMany({
        where: { organizationId, id: { in: rows.flatMap((row) => (row.vendorId ? [row.vendorId] : [])) }, hidden: false },
        select: { id: true },
      })).map((vendor) => vendor.id),
    );
    const records = rows
      .filter((row) => row.vendorId && visible.has(row.vendorId) && row.newValue && typeof row.newValue === "object")
      .map((row) => ({ id: row.id, createdAt: row.createdAt, record: row.newValue as unknown as SentRecord }));
    const keys = records.flatMap(({ record }) => [record.keys?.contractor, record.keys?.copy]).filter((key): key is string => Boolean(key));
    const [messages, events] = await Promise.all([
      tx.emailMessage.findMany({ where: { organizationId, idempotencyKey: { in: keys } }, select: { idempotencyKey: true, status: true } }),
      tx.outboxEvent.findMany({ where: { organizationId, idempotencyKey: { in: keys } }, select: { idempotencyKey: true, status: true } }),
    ]);
    const statusOf = (key: string) => {
      const message = messages.find((row) => row.idempotencyKey === key)?.status;
      if (message && message !== "QUEUED") return message;
      const event = events.find((row) => row.idempotencyKey === key)?.status;
      if (event === "FAILED") return "FAILED";
      if (event === "PUBLISHED") return "SENT";
      return "QUEUED";
    };
    return records.map(({ id, createdAt, record }) => ({
      id,
      createdAt,
      companyName: record.companyName,
      to: record.to,
      copyTo: record.copyTo,
      cc: record.cc ?? [],
      subject: record.subject,
      body: record.body,
      attachments: record.attachments ?? [],
      status: statusOf(record.keys.contractor),
      copyStatus: record.keys.copy ? statusOf(record.keys.copy) : statusOf(record.keys.contractor),
    }));
  }

  private requireStaff(user: AuthContext) {
    if (user.vendorId) throw new ForbiddenException("You do not have permission for this action.");
  }
}
