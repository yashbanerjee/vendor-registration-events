import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import {
  filenameMentionsStand,
  formSchemaDefinition,
  looksLikePowerOrderFilename,
  matchStandFromFilename,
  normalizeStandKey,
  powerOrderDownloadFilename,
} from "@vmp/shared";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthContext } from "../common/auth";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";
import { env } from "../config/env";
import { AuditService } from "../audit/audit.service";
import { mimeForFilename, prepareUploadFilename, scanBuffer } from "../documents/scan";
import { composeEmailTemplate, type EmailTemplateKey } from "../jobs/email-catalog";
import { OutboxProcessor, OutboxService } from "../jobs/jobs.service";
import { effectiveSettings, parseStored } from "../platform/org-settings";
import { TenantService, type Tx } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { powerUploadHistory, type FormUpload, type UploadHistory } from "./power-upload-history";

type Upload = { buffer: Buffer; originalname: string; mimetype: string; size: number };

const noteSchema = z.object({ note: z.string().trim().min(1).max(2000) });
/** Matches the in-form Electrical Power Order / Power Supply Order file field. */
const ELECTRIC_ORDER_FIELD_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);
/** Electrical Grid Plan upload on Mandatory design documents. */
const ELECTRICAL_GRID_FIELD_KEYS = new Set(["electrical_layout"]);
const POWER_ORDER_PACKET_NAME = /electric(al)?\s+power(\s+supply)?\s+order/i;

/** Smoke-test and archived PDF packets must not appear in the contractor portal. */
const HIDDEN_PACKET_FORM = {
  OR: [
    { name: { startsWith: "[ARCHIVED]" } },
    { name: { startsWith: "Smoke PDF", mode: "insensitive" as const } },
  ],
};

function packetHiddenFromVendors(name: string) {
  const label = name.trim();
  return label.startsWith("[ARCHIVED]") || /^smoke pdf\b/i.test(label);
}

/** A contractor with one stand should see that stand number, even if an extra file was labeled with another stand. */
function packetFileLabel(name: string, standNumbers: string[]) {
  const stands = standNumbers.map((stand) => stand.trim()).filter(Boolean);
  if (stands.length !== 1) return name;
  const stand = stands[0]!;
  const nameKey = normalizeStandKey(name);
  if (/^[A-Z0-9]+(?:-[A-Z0-9]+)+$/.test(nameKey) && nameKey !== normalizeStandKey(stand)) return stand;
  return name;
}

@Injectable()
export class PacketsService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(StorageService) private readonly storage: StorageService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(OutboxProcessor) private readonly processor: OutboxProcessor,
  ) {}

  async addForm(user: AuthContext, exhibitionId: string, name: string, file: Upload | undefined) {
    const label = z.string().trim().min(2).max(160).parse(name);
    const stored = await this.store(user, file, { pdfOnly: true, keyPrefix: `org/${user.organizationId}/exhibitions/${exhibitionId}/forms` });
    const created = await this.tenant.transaction(user.organizationId, async (tx) => {
      const exhibition = await tx.exhibition.findFirst({ where: { id: exhibitionId, organizationId: user.organizationId } });
      if (!exhibition) throw new NotFoundException();
      const form = await tx.exhibitionForm.create({
        data: {
          organizationId: user.organizationId,
          exhibitionId,
          name: label,
          ...stored,
          createdById: user.id,
        },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "exhibition_form.created",
        resourceType: "exhibition_form",
        resourceId: form.id,
        newValue: { name: label, exhibitionId },
      });
      await this.mailVendors(tx, user.organizationId, exhibitionId, {
        template: "packet",
        vars: { exhibitionName: exhibition.name, formName: label },
      });
      return form;
    });
    await this.flush();
    return { data: { id: created.id, name: created.name, filename: created.filename } };
  }

  async assignVendors(user: AuthContext, exhibitionId: string, body: unknown) {
    const input = z.object({ vendorIds: z.array(z.string().uuid()).min(1).max(100) }).parse(body);
    const assigned = await this.tenant.transaction(user.organizationId, async (tx) => {
      const exhibition = await tx.exhibition.findFirst({ where: { id: exhibitionId, organizationId: user.organizationId } });
      if (!exhibition) throw new NotFoundException();
      const forms = await tx.exhibitionForm.findMany({
        where: { organizationId: user.organizationId, exhibitionId, NOT: HIDDEN_PACKET_FORM },
        select: { name: true },
        orderBy: { createdAt: "asc" },
      });
      const vendors = await tx.vendor.findMany({
        where: { id: { in: input.vendorIds }, organizationId: user.organizationId, ...ACTIVE_CONTRACTOR },
        select: { id: true, email: true, users: { select: { id: true }, take: 1 } },
      });
      if (vendors.length !== input.vendorIds.length) throw new NotFoundException("A selected vendor was not found.");
      const already = await tx.vendorExhibition.findMany({
        where: { organizationId: user.organizationId, exhibitionId, vendorId: { in: vendors.map((vendor) => vendor.id) } },
        select: { vendorId: true },
      });
      const linked = new Set(already.map((row) => row.vendorId));
      const fresh = vendors.filter((vendor) => !linked.has(vendor.id));
      if (fresh.length) {
        await tx.vendorExhibition.createMany({
          data: fresh.map((vendor) => ({ organizationId: user.organizationId, vendorId: vendor.id, exhibitionId })),
        });
      }
      const names = forms.map((form) => form.name).join(", ");
      const bodyText = names
        ? `You are invited to ${exhibition.name}. Download these forms from your dashboard, fill them in, and upload the completed PDFs: ${names}. You can also attach extra documents with a name.`
        : `You are invited to ${exhibition.name}. Sign in to your dashboard. PDF forms for this exhibition will appear there.`;
      for (const vendor of fresh) {
        await this.mailOne(tx, user.organizationId, vendor, {
          template: "packet-assign",
          vars: { exhibitionName: exhibition.name, formNames: names, bodyText },
          idempotencyKey: `packet-assign:${exhibitionId}:${vendor.id}:${randomUUID()}`,
        });
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "exhibition_form.vendors_assigned",
        resourceType: "exhibition",
        resourceId: exhibitionId,
        newValue: { vendorIds: fresh.map((vendor) => vendor.id) },
      });
      return fresh.length;
    });
    await this.flush();
    return { data: { assigned } };
  }

  async exhibitionPackets(user: AuthContext, exhibitionId: string) {
    const data = await this.tenant.transaction(user.organizationId, async (tx) => {
      const exhibition = await tx.exhibition.findFirst({ where: { id: exhibitionId, organizationId: user.organizationId } });
      if (!exhibition) throw new NotFoundException();
      const forms = await tx.exhibitionForm.findMany({
        where: { organizationId: user.organizationId, exhibitionId, NOT: HIDDEN_PACKET_FORM },
        orderBy: { createdAt: "asc" },
        include: {
          returns: {
            include: {
              vendor: { select: { id: true, companyName: true, email: true, reference: true } },
              files: { orderBy: { createdAt: "asc" } },
            },
          },
        },
      });
      const links = await tx.vendorExhibition.findMany({
        where: { organizationId: user.organizationId, exhibitionId, vendor: ACTIVE_CONTRACTOR },
        select: { vendor: { select: { id: true, companyName: true, email: true, reference: true } } },
        orderBy: { vendor: { companyName: "asc" } },
      });
      return { forms, links };
    });
    const vendors = new Map(data.links.map((link) => [link.vendor.id, link.vendor]));
    for (const form of data.forms) {
      for (const row of form.returns) vendors.set(row.vendor.id, row.vendor);
    }
    return {
      data: {
        forms: data.forms.map((form) => ({ id: form.id, name: form.name, filename: form.filename, createdAt: form.createdAt })),
        vendors: [...vendors.values()]
          .sort((left, right) => left.companyName.localeCompare(right.companyName))
          .map((vendor) => ({
            ...vendor,
            forms: data.forms.map((form) => {
              const row = form.returns.find((item) => item.vendorId === vendor.id);
              return {
                formId: form.id,
                formName: form.name,
                returnId: row?.id ?? null,
                status: viewStatus(row?.status ?? "AWAITING", row?.uploadedAt, row?.requestedAt, Boolean(row?.filename)),
                filename: row?.filename || "",
                submittedAt: row?.submittedAt ?? null,
                adminNote: row?.adminNote ?? "",
                files: (row?.files ?? []).map((file) => ({
                  id: file.id,
                  name: file.name,
                  filename: file.filename,
                  status: viewStatus(file.status, file.uploadedAt, file.requestedAt, Boolean(file.filename)),
                  adminNote: file.adminNote,
                })),
              };
            }),
          })),
      },
    };
  }

  async mine(user: AuthContext) {
    if (!user.vendorId) throw new ForbiddenException("Only a vendor can open these forms.");
    const vendorId = user.vendorId;
    const { forms, standNumbers } = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendor = await tx.vendor.findFirst({
        where: { id: vendorId, organizationId: user.organizationId },
        select: {
          standNumber: true,
          stands: { orderBy: { sortOrder: "asc" }, select: { standNumber: true } },
        },
      });
      const standNumbers = vendor?.stands.length
        ? vendor.stands.map((stand) => stand.standNumber)
        : [vendor?.standNumber || ""];
      // Keep this contractor's power packet in step with a file uploaded on the stand form.
      await this.syncVendorPowerPacket(tx, user.organizationId, vendorId);
      const forms = await tx.exhibitionForm.findMany({
        where: {
          organizationId: user.organizationId,
          exhibition: { vendors: { some: { vendorId } } },
          // Hide archived / smoke test packets so vendors only see real forms.
          NOT: HIDDEN_PACKET_FORM,
        },
        orderBy: { createdAt: "asc" },
        include: {
          exhibition: { select: { id: true, name: true, venue: true } },
          returns: { where: { vendorId }, include: { files: { orderBy: { createdAt: "asc" } } } },
        },
      });
      return { forms, standNumbers };
    });
    return {
      data: forms.map((form) => {
        const row = form.returns[0];
        return {
          id: form.id,
          name: form.name,
          filename: form.filename,
          exhibition: form.exhibition,
          returnId: row?.id ?? null,
          status: viewStatus(row?.status ?? "AWAITING", row?.uploadedAt, row?.requestedAt, Boolean(row?.filename)),
          filledName: row?.filename || "",
          submittedAt: row?.submittedAt ?? null,
          adminNote: row?.adminNote ?? "",
          files: (row?.files ?? []).map((file) => ({
            id: file.id,
            name: packetFileLabel(file.name, standNumbers),
            filename: file.filename,
            status: viewStatus(file.status, file.uploadedAt, file.requestedAt, Boolean(file.filename)),
            adminNote: file.adminNote,
          })),
        };
      }),
    };
  }

  async downloadBlank(user: AuthContext, formId: string) {
    const form = await this.tenant.transaction(user.organizationId, async (tx) => {
      const found = await tx.exhibitionForm.findFirst({ where: { id: formId, organizationId: user.organizationId } });
      if (!found) throw new NotFoundException();
      if (user.vendorId) {
        if (packetHiddenFromVendors(found.name)) throw new NotFoundException();
        const link = await tx.vendorExhibition.findFirst({ where: { vendorId: user.vendorId, exhibitionId: found.exhibitionId } });
        if (!link) throw new NotFoundException();
      }
      return found;
    });
    return this.readStored(user.organizationId, form.storageKey, form.filename, form.mimeType);
  }

  async downloadReturn(user: AuthContext, returnId: string, exact = false) {
    const row = await this.tenant.transaction(user.organizationId, async (tx) => {
      const found = await tx.exhibitionFormReturn.findFirst({
        where: { id: returnId, organizationId: user.organizationId },
        include: {
          vendor: {
            select: {
              contactName: true,
              companyName: true,
              standNumber: true,
              sponsorCompanyName: true,
              stands: {
                orderBy: { sortOrder: "asc" },
                select: { standNumber: true, sponsorCompanyName: true },
              },
            },
          },
          form: { select: { name: true } },
          files: {
            where: { storageKey: { not: "" }, filename: { not: "" } },
            orderBy: [{ uploadedAt: "desc" }, { updatedAt: "desc" }, { createdAt: "desc" }],
            select: {
              id: true,
              name: true,
              filename: true,
              storageKey: true,
              mimeType: true,
              uploadedAt: true,
              updatedAt: true,
              createdAt: true,
            },
          },
        },
      });
      if (!found || !found.storageKey) throw new NotFoundException();
      if (user.vendorId && found.vendorId !== user.vendorId) throw new NotFoundException();
      if (!user.vendorId) {
        await this.markPacketReturnRead(tx, user, found.id, found.uploadedAt || found.updatedAt);
      }
      return found;
    });

    // Prefer the newest per-stand extra file when it is newer than the return-level PDF.
    const newestFile = row.files[0];
    const returnUploaded = (row.uploadedAt || row.updatedAt || row.createdAt)?.getTime?.() ?? 0;
    const fileUploaded = (newestFile?.uploadedAt || newestFile?.updatedAt || newestFile?.createdAt)?.getTime?.() ?? 0;
    const useFile = !exact && Boolean(newestFile?.storageKey) && fileUploaded >= returnUploaded;

    const standOptions =
      row.vendor.stands.length > 0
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
    const matched = useFile
      ? matchStandFromFilename(newestFile!.filename, standOptions) ||
        matchStandFromFilename(newestFile!.name || "", standOptions)
      : matchStandFromFilename(row.filename, standOptions);
    const stand =
      matched?.standNumber ||
      row.vendor.stands.map((item) => item.standNumber).filter(Boolean).join(", ") ||
      row.vendor.standNumber ||
      "";
    const sponsor =
      matched?.sponsorCompanyName ||
      row.vendor.stands.map((item) => item.sponsorCompanyName).filter(Boolean).join("; ") ||
      row.vendor.sponsorCompanyName ||
      "";
    const contractor = row.vendor.contactName || row.vendor.companyName || "";
    const sourceFilename = useFile ? newestFile!.filename : row.filename;
    const storageKey = useFile ? newestFile!.storageKey : row.storageKey;
    const mimeType = useFile ? newestFile!.mimeType : row.mimeType;
    // Power-requirement downloads: sponsor_stand_contractor_original.pdf
    const filename = POWER_ORDER_PACKET_NAME.test(row.form.name)
      ? powerOrderDownloadFilename({
          sponsor,
          stand,
          contractor,
          filename: sourceFilename,
        })
      : sourceFilename;
    return this.readStored(user.organizationId, storageKey, filename, mimeType);
  }

  async downloadFile(user: AuthContext, fileId: string) {
    const row = await this.tenant.transaction(user.organizationId, async (tx) => {
      const found = await tx.exhibitionFormFile.findFirst({
        where: { id: fileId, organizationId: user.organizationId },
        include: {
          formReturn: {
            include: {
              form: { select: { name: true } },
              vendor: {
                select: {
                  companyName: true,
                  contactName: true,
                  standNumber: true,
                  sponsorCompanyName: true,
                  stands: {
                    orderBy: { sortOrder: "asc" },
                    select: { standNumber: true, sponsorCompanyName: true },
                  },
                },
              },
            },
          },
        },
      });
      if (!found || !found.storageKey) throw new NotFoundException();
      if (user.vendorId && found.formReturn.vendorId !== user.vendorId) throw new NotFoundException();
      if (!user.vendorId) {
        await this.markPacketReturnRead(
          tx,
          user,
          found.formReturn.id,
          found.uploadedAt || found.formReturn.uploadedAt || found.updatedAt,
        );
      }
      return found;
    });
    const standOptions =
      row.formReturn.vendor.stands.length > 0
        ? row.formReturn.vendor.stands.map((stand) => ({
            standNumber: stand.standNumber || "",
            sponsorCompanyName: stand.sponsorCompanyName || "",
          }))
        : [
            {
              standNumber: row.formReturn.vendor.standNumber || "",
              sponsorCompanyName: row.formReturn.vendor.sponsorCompanyName || "",
            },
          ];
    const matched =
      matchStandFromFilename(row.filename, standOptions) ||
      matchStandFromFilename(row.name, standOptions);
    const stand = matched?.standNumber || "";
    const sponsor = matched?.sponsorCompanyName || "";
    const contractor = row.formReturn.vendor.contactName || row.formReturn.vendor.companyName || "";
    const filename = POWER_ORDER_PACKET_NAME.test(row.formReturn.form.name)
      ? powerOrderDownloadFilename({
          sponsor,
          stand,
          contractor,
          filename: row.filename,
        })
      : row.filename;
    return this.readStored(user.organizationId, row.storageKey, filename, row.mimeType);
  }

  async uploadFilled(user: AuthContext, formId: string, file: Upload | undefined) {
    const vendorId = this.requireVendor(user);
    const stored = await this.store(user, file, { pdfOnly: true, keyPrefix: `org/${user.organizationId}/vendor/${vendorId}/packets/${formId}` });
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const form = await this.vendorForm(tx, user.organizationId, vendorId, formId);
      const current = await this.ensureReturn(tx, user.organizationId, form.id, vendorId);
      if (current.status === "SUBMITTED") throw new ConflictException("This form is already with the reviewer.");
      if (POWER_ORDER_PACKET_NAME.test(form.name) && current.status !== "REUPLOAD" && current.filename && current.storageKey) {
        throw new ConflictException("This electric power requirement was already uploaded and cannot be replaced.");
      }
      if (POWER_ORDER_PACKET_NAME.test(form.name)) {
        const vendor = await tx.vendor.findFirst({
          where: { id: vendorId, organizationId: user.organizationId },
          select: {
            companyName: true,
            standNumber: true,
            sponsorCompanyName: true,
            stands: {
              orderBy: { sortOrder: "asc" },
              select: { standNumber: true, sponsorCompanyName: true },
            },
          },
        });
        const standOptions =
          vendor?.stands.length
            ? vendor.stands.map((stand) => ({
                standNumber: stand.standNumber || "",
                sponsorCompanyName: stand.sponsorCompanyName || "",
              }))
            : [
                {
                  standNumber: vendor?.standNumber || "",
                  sponsorCompanyName: vendor?.sponsorCompanyName || "",
                },
              ];
        const matchedStand = matchStandFromFilename(stored.filename, standOptions);
        if (standOptions.length > 1 && !matchedStand) {
          throw new ConflictException(
            `Name the Power Order PDF with the stand number (for example: ${standOptions[0]?.standNumber || "TE-P04"}_Electrical_Power_Supply_Order.pdf) so it matches the correct stand.`,
          );
        }
        const standKey = normalizeStandKey(matchedStand?.standNumber || standOptions[0]?.standNumber || "");
        const existing = await tx.exhibitionFormReturn.findMany({
          where: {
            organizationId: user.organizationId,
            id: { not: current.id },
            filename: { not: "" },
            storageKey: { not: "" },
            form: { name: { contains: "Power", mode: "insensitive" } },
          },
          select: {
            id: true,
            filename: true,
            checksum: true,
            vendor: {
              select: {
                companyName: true,
                standNumber: true,
                sponsorCompanyName: true,
                stands: { select: { standNumber: true, sponsorCompanyName: true } },
              },
            },
          },
        });
        for (const row of existing) {
          if (stored.checksum && row.checksum === stored.checksum) {
            throw new ConflictException(
              `This Power Order PDF was already uploaded${row.vendor.companyName ? ` by ${row.vendor.companyName}` : ""}. Upload a different filled form.`,
            );
          }
          if (!standKey) continue;
          const otherStands =
            row.vendor.stands.length > 0
              ? row.vendor.stands
              : [{ standNumber: row.vendor.standNumber, sponsorCompanyName: row.vendor.sponsorCompanyName }];
          const otherMatch = matchStandFromFilename(row.filename, otherStands);
          const otherKey = normalizeStandKey(otherMatch?.standNumber || "");
          const sameStand =
            otherKey === standKey ||
            filenameMentionsStand(row.filename, standKey) ||
            filenameMentionsStand(stored.filename, otherKey);
          if (sameStand) {
            throw new ConflictException(
              `A Power Order for stand ${matchedStand?.standNumber || standKey} was already uploaded${row.vendor.companyName ? ` by ${row.vendor.companyName}` : ""}. Duplicate stand uploads are not allowed.`,
            );
          }
        }
        if (current.status !== "REUPLOAD") {
          await this.assertStandPowerStillOpen(tx, user.organizationId, vendorId, form.exhibitionId, matchedStand?.standNumber || standOptions[0]?.standNumber || "");
        }
      }
      await tx.exhibitionFormReturn.update({
        where: { id: current.id },
        data: { ...stored, uploadedAt: new Date() },
      });
      if (POWER_ORDER_PACKET_NAME.test(form.name)) {
        await this.linkFilledToElectricOrderFields(tx, user, vendorId, form.exhibitionId, stored);
      }
    });
    return this.mine(user);
  }

  async uploadExtra(user: AuthContext, formId: string, name: string, file: Upload | undefined) {
    const vendorId = this.requireVendor(user);
    const label = z.string().trim().min(2).max(160).parse(name);
    const stored = await this.store(user, file, { pdfOnly: false, keyPrefix: `org/${user.organizationId}/vendor/${vendorId}/packets/${formId}/files` });
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const form = await this.vendorForm(tx, user.organizationId, vendorId, formId);
      const current = await this.ensureReturn(tx, user.organizationId, form.id, vendorId);
      if (current.status === "SUBMITTED") throw new ConflictException("This form is already with the reviewer.");
      if (POWER_ORDER_PACKET_NAME.test(form.name) && current.status !== "REUPLOAD") {
        await this.assertStandPowerStillOpen(tx, user.organizationId, vendorId, form.exhibitionId, label);
        const standKey = normalizeStandKey(label);
        const extras = await tx.exhibitionFormFile.findMany({
          where: { organizationId: user.organizationId, returnId: current.id },
          select: { name: true, filename: true },
        });
        const alreadyListed = Boolean(
          standKey &&
            ((current.filename && filenameMentionsStand(current.filename, standKey)) ||
              extras.some((file) => filenameMentionsStand(file.filename, standKey) || filenameMentionsStand(file.name, standKey))),
        );
        if (alreadyListed) {
          throw new ConflictException("This electric power requirement was already uploaded and cannot be replaced.");
        }
      }
      await tx.exhibitionFormFile.create({
        data: {
          organizationId: user.organizationId,
          returnId: current.id,
          name: label,
          status: "AWAITING",
          ...stored,
          uploadedAt: new Date(),
        },
      });
    });
    return this.mine(user);
  }

  async replaceExtra(user: AuthContext, fileId: string, file: Upload | undefined) {
    const vendorId = this.requireVendor(user);
    const stored = await this.store(user, file, { pdfOnly: false, keyPrefix: `org/${user.organizationId}/vendor/${vendorId}/packets/files/${fileId}` });
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const existing = await tx.exhibitionFormFile.findFirst({
        where: { id: fileId, organizationId: user.organizationId },
        include: { formReturn: true },
      });
      if (!existing || existing.formReturn.vendorId !== vendorId) throw new NotFoundException();
      if (existing.status !== "REUPLOAD") throw new ConflictException("This document was not sent back for a new upload.");
      await tx.exhibitionFormFile.update({ where: { id: existing.id }, data: { ...stored, uploadedAt: new Date() } });
    });
    return this.mine(user);
  }

  async submit(user: AuthContext, formId: string) {
    const vendorId = this.requireVendor(user);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const form = await this.vendorForm(tx, user.organizationId, vendorId, formId);
      const current = await tx.exhibitionFormReturn.findFirst({
        where: { exhibitionFormId: form.id, vendorId, organizationId: user.organizationId },
        include: {
          files: true,
          vendor: {
            select: {
              companyName: true,
              email: true,
              standNumber: true,
              sponsorCompanyName: true,
              stands: { select: { standNumber: true } },
            },
          },
          form: { include: { exhibition: { select: { name: true } } } },
        },
      });
      if (!current?.storageKey) throw new ConflictException("Upload the filled PDF before submitting.");
      if (current.status === "SUBMITTED") throw new ConflictException("This form is already with the reviewer.");
      if (current.requestedAt && !replacedAfter(current.uploadedAt, current.requestedAt)) {
        throw new ConflictException("Upload a new copy of the form before submitting.");
      }
      const waiting = current.files.find((file) => file.status === "REUPLOAD" && !replacedAfter(file.uploadedAt, file.requestedAt));
      if (waiting) {
        const standNumbers = current.vendor.stands.length
          ? current.vendor.stands.map((stand) => stand.standNumber)
          : [current.vendor.standNumber || ""];
        throw new ConflictException(`Upload a new copy of ${packetFileLabel(waiting.name, standNumbers)} before submitting.`);
      }
      await tx.exhibitionFormReturn.update({
        where: { id: current.id },
        data: { status: "SUBMITTED", submittedAt: new Date(), adminNote: "", requestedAt: null },
      });
      await tx.exhibitionFormFile.updateMany({
        where: { returnId: current.id, status: { in: ["AWAITING", "REUPLOAD"] } },
        data: { status: "SUBMITTED", adminNote: "", requestedAt: null },
      });
      if (POWER_ORDER_PACKET_NAME.test(form.name)) {
        await this.linkFilledToElectricOrderFields(tx, user, vendorId, form.exhibitionId, {
          storageKey: current.storageKey,
          filename: current.filename,
          mimeType: current.mimeType,
          sizeBytes: current.sizeBytes,
          checksum: current.checksum,
        });
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "exhibition_form.submitted",
        resourceType: "exhibition_form_return",
        resourceId: current.id,
        vendorId,
      });
      await this.notifyAdminsOfSubmit(tx, user.organizationId, {
        returnId: current.id,
        formName: form.name,
        exhibitionName: current.form.exhibition.name,
        companyName: current.vendor.companyName,
        email: current.vendor.email,
        standNumber: current.vendor.standNumber || "—",
        sponsorCompanyName: current.vendor.sponsorCompanyName || "—",
      });
    });
    await this.flush();
    return this.mine(user);
  }

  /** Admin list of uploaded / pending exhibition PDF returns (power-order style packets). */
  async listReturns(user: AuthContext, formId?: string, withHistory = true) {
    return this.tenant.transaction(user.organizationId, async (tx) => {
      // Pull Electrical Power Order files from the main contractor form into Power Orders
      // when the contractor uploaded there but not via the separate PDF packet flow.
      await this.syncMainFormPowerUploads(tx, user.organizationId);

      const forms = await tx.exhibitionForm.findMany({
        where: {
          organizationId: user.organizationId,
          ...(formId ? { id: formId } : {}),
          NOT: HIDDEN_PACKET_FORM,
        },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          name: true,
          filename: true,
          createdAt: true,
          exhibition: { select: { id: true, name: true } },
          returns: {
            where: {
              vendor: ACTIVE_CONTRACTOR,
            },
            include: {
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
                    orderBy: { sortOrder: "asc" },
                    select: { standNumber: true, sponsorCompanyName: true },
                  },
                },
              },
              // Per-stand power PDFs (extra uploads) — needed so TE-S01 / TE-D05 etc. show as their own rows.
              files: {
                where: { storageKey: { not: "" }, filename: { not: "" } },
                orderBy: [{ uploadedAt: "desc" }, { createdAt: "desc" }],
                select: {
                  id: true,
                  name: true,
                  filename: true,
                  status: true,
                  requestedAt: true,
                  uploadedAt: true,
                  updatedAt: true,
                  createdAt: true,
                  checksum: true,
                  storageKey: true,
                },
              },
            },
            orderBy: [{ submittedAt: "desc" }, { updatedAt: "desc" }],
          },
        },
      });

      const returnIds = forms.flatMap((form) => form.returns.map((row) => row.id));
      const reads = !user.vendorId && returnIds.length
        ? await tx.packetReturnRead.findMany({
            where: {
              organizationId: user.organizationId,
              userId: user.id,
              returnId: { in: returnIds },
            },
            select: { returnId: true, readAt: true },
          })
        : [];
      const readAt = new Map(reads.map((row) => [row.returnId, row.readAt.getTime()] as const));

      // Latest Electrical Grid Plan document per contractor (from the main form upload).
      const gridFieldIds = await this.electricalGridFieldIds(tx, user.organizationId);
      const gridDocs = gridFieldIds.length
        ? await tx.document.findMany({
            where: {
              organizationId: user.organizationId,
              deletedAt: null,
              status: "AVAILABLE",
              fieldId: { in: gridFieldIds },
              vendor: ACTIVE_CONTRACTOR,
            },
            select: {
              id: true,
              vendorId: true,
              updatedAt: true,
              createdAt: true,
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
              versions: {
                orderBy: { versionNumber: "desc" },
                take: 1,
                select: { filename: true, createdAt: true },
              },
            },
            orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
            take: 500,
          })
        : [];
      const gridByVendor = new Map<
        string,
        { id: string; filename: string; uploadedAt: Date; vendor: (typeof gridDocs)[number]["vendor"] }
      >();
      for (const doc of gridDocs) {
        if (gridByVendor.has(doc.vendorId)) continue;
        const filename = doc.versions[0]?.filename || "Electrical_Grid_Plan.pdf";
        gridByVendor.set(doc.vendorId, {
          id: doc.id,
          filename,
          uploadedAt: doc.versions[0]?.createdAt || doc.updatedAt || doc.createdAt,
          vendor: doc.vendor,
        });
      }

      const powerReturns = withHistory
        ? forms.filter((form) => POWER_ORDER_PACKET_NAME.test(form.name)).flatMap((form) => form.returns)
        : [];
      const history = await this.powerUploadSources(tx, user.organizationId, powerReturns);

      let unreadCount = 0;
      let powerUnreadCount = 0;
      const mapped = forms.map((form) => {
        const isPowerOrder = POWER_ORDER_PACKET_NAME.test(form.name);
        const returns = form.returns
          .filter((row) => {
            // Power Orders: show every contractor who uploaded a filled PDF (Send optional).
            if (!isPowerOrder) return true;
            return Boolean(row.filename && row.storageKey);
          })
          .map((row) => {
            const rawStands =
              row.vendor.stands.length > 0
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
            const seen = new Set<string>();
            const stands = rawStands.filter((stand) => {
              const key = stand.standNumber.trim().toLowerCase() || stand.sponsorCompanyName.trim().toLowerCase();
              if (!key || seen.has(key)) return false;
              seen.add(key);
              return true;
            });
            const activityAt = Math.max(
              row.uploadedAt?.getTime() ?? 0,
              row.updatedAt?.getTime() ?? 0,
              row.createdAt?.getTime() ?? 0,
              ...(row.files ?? []).flatMap((file) => [file.uploadedAt?.getTime() ?? 0, file.updatedAt?.getTime() ?? 0]),
            );
            const seenAt = readAt.get(row.id);
            const unread = Boolean(row.filename) && !user.vendorId && (seenAt === undefined || seenAt < activityAt);
            if (unread) {
              unreadCount += 1;
              if (isPowerOrder) powerUnreadCount += 1;
            }
            const grid = gridByVendor.get(row.vendor.id) ?? null;
            const uploads =
              isPowerOrder && withHistory
                ? powerUploadHistory(
                    stands,
                    [
                      {
                        id: row.id,
                        filename: row.filename,
                        checksum: row.checksum,
                        storageKey: row.storageKey,
                        uploadedAt: row.uploadedAt,
                        createdAt: row.createdAt,
                        extra: false,
                        reuploadRequests: history.requests.get(row.id),
                      },
                      ...row.files.map((file) => ({
                        ...file,
                        extra: true,
                        reuploadRequests: history.requests.get(file.id),
                      })),
                    ],
                    history.forms.get(row.vendor.id) ?? [],
                  )
                : new Map<string, UploadHistory>();
            return {
              id: row.id,
              unread,
              upload: uploads.get(row.id) ?? null,
              status: viewStatus(row.status, row.uploadedAt, row.requestedAt, Boolean(row.filename)),
              filename: row.filename || "",
              uploadedAt: row.uploadedAt,
              submittedAt: row.submittedAt,
              updatedAt: row.updatedAt,
              powerGrid: grid
                ? { id: grid.id, filename: grid.filename, uploadedAt: grid.uploadedAt }
                : null,
              files: (row.files ?? []).map((file) => ({
                id: file.id,
                name: file.name || "",
                filename: file.filename || "",
                status: viewStatus(file.status, file.uploadedAt, file.requestedAt, Boolean(file.filename)),
                uploadedAt: file.uploadedAt,
                updatedAt: file.updatedAt,
                upload: uploads.get(file.id) ?? null,
              })),
              vendor: {
                id: row.vendor.id,
                reference: row.vendor.reference,
                companyName: row.vendor.companyName,
                contactName: row.vendor.contactName,
                email: row.vendor.email,
                // Keep a single primary stand here — the UI expands `stands` / `files` to one row each.
                standNumber: stands[0]?.standNumber || "",
                sponsorCompanyName: stands[0]?.sponsorCompanyName || "",
                stands,
              },
            };
          });

        // Power Orders: also list contractors who only uploaded an Electrical Grid Plan.
        if (isPowerOrder) {
          const withPower = new Set(returns.map((row) => row.vendor.id));
          for (const [vendorId, grid] of gridByVendor) {
            if (withPower.has(vendorId)) continue;
            const rawStands =
              grid.vendor.stands.length > 0
                ? grid.vendor.stands.map((stand) => ({
                    standNumber: stand.standNumber || "",
                    sponsorCompanyName: stand.sponsorCompanyName || "",
                  }))
                : [
                    {
                      standNumber: grid.vendor.standNumber || "",
                      sponsorCompanyName: grid.vendor.sponsorCompanyName || "",
                    },
                  ];
            const seen = new Set<string>();
            const stands = rawStands.filter((stand) => {
              const key = stand.standNumber.trim().toLowerCase() || stand.sponsorCompanyName.trim().toLowerCase();
              if (!key || seen.has(key)) return false;
              seen.add(key);
              return true;
            });
            returns.push({
              id: `grid-only:${grid.id}`,
              unread: false,
              upload: null,
              status: "SUBMITTED",
              filename: "",
              uploadedAt: grid.uploadedAt,
              submittedAt: grid.uploadedAt,
              updatedAt: grid.uploadedAt,
              powerGrid: { id: grid.id, filename: grid.filename, uploadedAt: grid.uploadedAt },
              files: [],
              vendor: {
                id: grid.vendor.id,
                reference: grid.vendor.reference,
                companyName: grid.vendor.companyName,
                contactName: grid.vendor.contactName,
                email: grid.vendor.email,
                standNumber: stands[0]?.standNumber || "",
                sponsorCompanyName: stands[0]?.sponsorCompanyName || "",
                stands,
              },
            });
          }
        }

        return {
          id: form.id,
          name: form.name,
          filename: form.filename,
          createdAt: form.createdAt,
          exhibition: form.exhibition,
          returns,
        };
      });

      return {
        data: {
          forms: mapped,
          unreadCount,
          powerUnreadCount,
        },
      };
    }, { timeout: 45_000, maxWait: 10_000 });
  }

  /** Every Electrical Power Order upload on the stand forms, including replaced ones. */
  private async powerUploadSources(tx: Tx, organizationId: string, returns: { id: string; vendorId: string; files: { id: string }[] }[]) {
    const forms = new Map<string, FormUpload[]>();
    const requests = new Map<string, Date[]>();
    if (!returns.length) return { forms, requests };

    const versions = await tx.formVersion.findMany({
      where: { organizationId },
      select: { schema: true },
      take: 50,
      orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }],
    });
    const fieldIds = new Set<string>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        if (ELECTRIC_ORDER_FIELD_KEYS.has(field.key)) fieldIds.add(field.id);
      }
    }

    const documents = fieldIds.size
      ? await tx.document.findMany({
          where: {
            organizationId,
            vendorId: { in: returns.map((row) => row.vendorId) },
            fieldId: { in: [...fieldIds] },
            deletedAt: null,
            status: { in: ["AVAILABLE", "REPLACED", "ARCHIVED"] },
          },
          select: {
            vendorId: true,
            status: true,
            category: true,
            assignment: { select: { status: true, vendorStand: { select: { standNumber: true } } } },
            versions: { select: { filename: true, checksum: true, storageKey: true, createdAt: true } },
          },
        })
      : [];
    for (const document of documents) {
      const list = forms.get(document.vendorId) ?? [];
      for (const version of document.versions) {
        list.push({
          standNumber: document.assignment?.vendorStand?.standNumber || "",
          revoked: document.assignment?.status === "REVOKED",
          available: document.status === "AVAILABLE",
          fromPacket: document.category === "power-order-packet",
          filename: version.filename,
          checksum: version.checksum,
          storageKey: version.storageKey,
          uploadedAt: version.createdAt,
        });
      }
      forms.set(document.vendorId, list);
    }

    const audits = await tx.auditLog.findMany({
      where: {
        organizationId,
        OR: [
          {
            resourceType: "exhibition_form_return",
            resourceId: { in: returns.map((row) => row.id) },
            action: "exhibition_form.reupload_requested",
          },
          {
            resourceType: "exhibition_form_file",
            resourceId: { in: returns.flatMap((row) => row.files.map((file) => file.id)) },
            action: "exhibition_form_file.reupload_requested",
          },
        ],
      },
      select: { resourceId: true, createdAt: true },
    });
    for (const audit of audits) {
      requests.set(audit.resourceId, [...(requests.get(audit.resourceId) ?? []), audit.createdAt]);
    }
    return { forms, requests };
  }

  private async electricalGridFieldIds(tx: Tx, organizationId: string) {
    const versions = await tx.formVersion.findMany({
      where: { organizationId },
      select: { schema: true },
      take: 50,
      orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }],
    });
    const ids = new Set<string>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        if (ELECTRICAL_GRID_FIELD_KEYS.has(field.key)) ids.add(field.id);
      }
    }
    return [...ids];
  }

  async markReturnOpened(user: AuthContext, returnId: string) {
    if (user.vendorId) return { data: { ok: true } };
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const row = await tx.exhibitionFormReturn.findFirst({
        where: { id: returnId, organizationId: user.organizationId },
        select: { id: true, uploadedAt: true, updatedAt: true },
      });
      if (!row) throw new NotFoundException();
      const openedAt = new Date(Math.max(row.uploadedAt?.getTime() ?? 0, row.updatedAt.getTime()));
      await this.markPacketReturnRead(tx, user, row.id, openedAt);
    });
    return { data: { ok: true } };
  }

  async powerOrdersUnreadCount(user: AuthContext) {
    if (user.vendorId) return { data: { unreadCount: 0 } };
    const listed = await this.listReturns(user, undefined, false);
    return { data: { unreadCount: listed.data.powerUnreadCount ?? listed.data.unreadCount ?? 0 } };
  }

  private async markPacketReturnRead(tx: Tx, user: AuthContext, returnId: string, activityAt: Date) {
    const readAt = activityAt.getTime() > Date.now() ? activityAt : new Date();
    await tx.packetReturnRead.upsert({
      where: { returnId_userId: { returnId, userId: user.id } },
      create: {
        organizationId: user.organizationId,
        returnId,
        userId: user.id,
        readAt,
      },
      update: { readAt },
    });
  }

  async requestFormReupload(user: AuthContext, returnId: string, body: unknown) {
    const input = noteSchema.parse(body);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const row = await tx.exhibitionFormReturn.findFirst({
        where: { id: returnId, organizationId: user.organizationId },
        include: { form: { include: { exhibition: true } }, vendor: { include: { users: { select: { id: true }, take: 1 } } } },
      });
      if (!row) throw new NotFoundException();
      if (row.status !== "SUBMITTED" && row.status !== "REUPLOAD") throw new ConflictException("The vendor has not submitted this form yet.");
      const requestedAt = new Date();
      await tx.exhibitionFormReturn.update({
        where: { id: row.id },
        data: { status: "REUPLOAD", adminNote: input.note, requestedAt },
      });
      await this.mailOne(tx, user.organizationId, row.vendor, {
        template: "packet-reupload",
        vars: {
          itemName: row.form.name,
          exhibitionName: row.form.exhibition.name,
          note: input.note,
          bodyText: `${row.form.name} for ${row.form.exhibition.name} needs a new upload.\n\n${input.note}\n\nSign in, replace the file, and submit it again.`,
        },
        idempotencyKey: `packet-reupload:${row.id}:${requestedAt.getTime()}`,
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "exhibition_form.reupload_requested",
        resourceType: "exhibition_form_return",
        resourceId: row.id,
        vendorId: row.vendorId,
        newValue: { note: input.note },
      });
    });
    await this.flush();
    return { data: { ok: true } };
  }

  async requestFileReupload(user: AuthContext, fileId: string, body: unknown) {
    const input = noteSchema.parse(body);
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const file = await tx.exhibitionFormFile.findFirst({
        where: { id: fileId, organizationId: user.organizationId },
        include: { formReturn: { include: { form: { include: { exhibition: true } }, vendor: { include: { users: { select: { id: true }, take: 1 } } } } } },
      });
      if (!file) throw new NotFoundException();
      if (file.formReturn.status === "AWAITING") throw new ConflictException("The vendor has not submitted this form yet.");
      const requestedAt = new Date();
      await tx.exhibitionFormFile.update({
        where: { id: file.id },
        data: { status: "REUPLOAD", adminNote: input.note, requestedAt },
      });
      await tx.exhibitionFormReturn.update({
        where: { id: file.returnId },
        data: { status: "REUPLOAD" },
      });
      await this.mailOne(tx, user.organizationId, file.formReturn.vendor, {
        template: "packet-reupload",
        vars: {
          itemName: file.name,
          exhibitionName: file.formReturn.form.exhibition.name,
          note: input.note,
          bodyText: `${file.name} on ${file.formReturn.form.name} for ${file.formReturn.form.exhibition.name} needs a new upload.\n\n${input.note}\n\nSign in, replace that document, and submit the form again.`,
        },
        idempotencyKey: `packet-file-reupload:${file.id}:${requestedAt.getTime()}`,
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "exhibition_form_file.reupload_requested",
        resourceType: "exhibition_form_file",
        resourceId: file.id,
        vendorId: file.formReturn.vendorId,
        newValue: { note: input.note, name: file.name },
      });
    });
    await this.flush();
    return { data: { ok: true } };
  }

  /**
   * Mirror a Power Supply Order packet PDF onto each stand form's Electrical Power Order file field
   * so admin submissions / review see the same upload.
   */
  private async linkFilledToElectricOrderFields(
    tx: Tx,
    user: AuthContext,
    vendorId: string,
    exhibitionId: string,
    file: { storageKey: string; filename: string; mimeType: string; sizeBytes: number; checksum: string },
  ) {
    const assignments = await tx.formAssignment.findMany({
      where: {
        organizationId: user.organizationId,
        vendorId,
        exhibitionId,
        status: { not: "REVOKED" },
      },
      select: { id: true, vendorStandId: true, formVersionId: true, formVersion: true },
    });

    const vendor = await tx.vendor.findFirst({
      where: { id: vendorId, organizationId: user.organizationId },
      select: {
        standNumber: true,
        sponsorCompanyName: true,
        stands: { select: { id: true, standNumber: true, sponsorCompanyName: true } },
      },
    });
    const standOptions = vendor?.stands.length
      ? vendor.stands
      : [{ id: "", standNumber: vendor?.standNumber || "", sponsorCompanyName: vendor?.sponsorCompanyName || "" }];
    const matchedStand = matchStandFromFilename(file.filename, standOptions);
    const assignmentStandIds = new Set(assignments.map((assignment) => assignment.vendorStandId).filter(Boolean));
    const multiStand = standOptions.filter((stand) => stand.standNumber.trim() || stand.sponsorCompanyName.trim()).length > 1
      || assignmentStandIds.size > 1;

    for (const assignment of assignments) {
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      if (!parsed.success) continue;
      const field = parsed.data.fields.find(
        (item) => ELECTRIC_ORDER_FIELD_KEYS.has(item.key) && ["file", "files", "reupload", "image"].includes(item.type),
      );
      if (!field) continue;
      // A packet PDF belongs to one stand. Copying it onto every stand form hides later per-stand updates.
      if (multiStand) {
        if (!matchedStand?.id || assignment.vendorStandId !== matchedStand.id) continue;
      }

      await tx.document.updateMany({
        where: {
          organizationId: user.organizationId,
          vendorId,
          assignmentId: assignment.id,
          fieldId: field.id,
          status: "AVAILABLE",
          deletedAt: null,
        },
        data: { status: "REPLACED", archivedAt: new Date() },
      });

      const documentId = randomUUID();
      const versionId = randomUUID();
      await tx.document.create({
        data: {
          id: documentId,
          organizationId: user.organizationId,
          vendorId,
          exhibitionId,
          assignmentId: assignment.id,
          fieldId: field.id,
          category: "power-order-packet",
          status: "AVAILABLE",
          versions: {
            create: {
              id: versionId,
              organizationId: user.organizationId,
              versionNumber: 1,
              storageKey: file.storageKey,
              filename: file.filename,
              mimeType: file.mimeType || "application/pdf",
              sizeBytes: file.sizeBytes,
              checksum: file.checksum,
              uploadedById: user.id,
              scanStatus: "clean",
              scanDetails: "Linked from power supply order packet",
            },
          },
        },
      });

      const submission =
        (await tx.submission.findUnique({ where: { assignmentId: assignment.id } })) ??
        (await tx.submission.create({ data: { organizationId: user.organizationId, assignmentId: assignment.id } }));
      const last = await tx.submissionRevision.findFirst({
        where: { submissionId: submission.id },
        orderBy: { revisionNumber: "desc" },
      });
      const previous =
        last?.data && typeof last.data === "object" && !Array.isArray(last.data) ? (last.data as Record<string, unknown>) : {};
      const entry = { documentId, filename: file.filename };
      // Always replace the electrical power-order answer — never append duplicates on re-upload.
      const nextValue: unknown = field.type === "files" ? [entry] : entry;
      const revision = await tx.submissionRevision.create({
        data: {
          organizationId: user.organizationId,
          submissionId: submission.id,
          formVersionId: assignment.formVersionId,
          revisionNumber: (last?.revisionNumber ?? 0) + 1,
          data: { ...previous, [field.id]: nextValue } as object,
          createdById: user.id,
        },
      });
      await tx.submission.update({ where: { id: submission.id }, data: { currentRevisionId: revision.id } });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "document.linked_from_packet",
        resourceType: "document",
        resourceId: documentId,
        vendorId,
        fieldId: field.id,
        newValue: { filename: file.filename, assignmentId: assignment.id, source: "power-order-packet" },
      });
    }
  }

  /** Copy this contractor's stand-form power upload onto an empty power packet so the card stays locked. */
  private async syncVendorPowerPacket(tx: Tx, organizationId: string, vendorId: string) {
    const forms = await tx.exhibitionForm.findMany({
      where: {
        organizationId,
        exhibition: { vendors: { some: { vendorId } } },
        NOT: HIDDEN_PACKET_FORM,
      },
      select: { id: true, name: true, exhibitionId: true },
    });
    const powerForms = forms.filter((form) => POWER_ORDER_PACKET_NAME.test(form.name));
    if (!powerForms.length) return;

    const assignments = await tx.formAssignment.findMany({
      where: { organizationId, vendorId, status: { not: "REVOKED" } },
      select: {
        id: true,
        exhibitionId: true,
        formVersion: { select: { schema: true } },
        documents: {
          where: { deletedAt: null, status: "AVAILABLE" },
          orderBy: { updatedAt: "desc" },
          select: {
            fieldId: true,
            updatedAt: true,
            versions: {
              orderBy: { versionNumber: "desc" },
              take: 1,
              select: { filename: true, storageKey: true, mimeType: true, sizeBytes: true, checksum: true, createdAt: true },
            },
          },
        },
      },
    });

    for (const powerForm of powerForms) {
      const current = await tx.exhibitionFormReturn.findFirst({
        where: { organizationId, exhibitionFormId: powerForm.id, vendorId },
        select: { id: true, filename: true, storageKey: true },
      });
      if (current?.filename && current.storageKey) continue;

      const upload = assignments
        .filter((assignment) => assignment.exhibitionId === powerForm.exhibitionId)
        .flatMap((assignment) => {
          const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
          if (!parsed.success) return [];
          const fieldIds = new Set(parsed.data.fields.filter((field) => ELECTRIC_ORDER_FIELD_KEYS.has(field.key)).map((field) => field.id));
          return assignment.documents
            .filter((document) => document.fieldId && fieldIds.has(document.fieldId) && document.versions[0]?.storageKey)
            .map((document) => ({ file: document.versions[0]!, updatedAt: document.versions[0]!.createdAt || document.updatedAt }));
        })
        .sort((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime())[0];
      if (!upload?.file.storageKey || !upload.file.filename) continue;

      const data = {
        storageKey: upload.file.storageKey,
        filename: upload.file.filename,
        mimeType: upload.file.mimeType || "application/pdf",
        sizeBytes: upload.file.sizeBytes,
        checksum: upload.file.checksum,
        uploadedAt: upload.updatedAt,
        submittedAt: upload.updatedAt,
        status: "SUBMITTED" as const,
      };
      if (current) await tx.exhibitionFormReturn.update({ where: { id: current.id }, data });
      else {
        await tx.exhibitionFormReturn.create({
          data: { organizationId, exhibitionFormId: powerForm.id, vendorId, ...data },
        });
      }
    }
  }

  /**
   * After an organizer removes a stand's electric power requirement, clear that packet file
   * and reopen the packet so the contractor can upload again. No mail is sent here.
   */
  async reopenPowerOrdersAfterRemoval(
    tx: Tx,
    input: {
      organizationId: string;
      vendorId: string;
      exhibitionId: string;
      standNumber: string;
      storageKeys: string[];
    },
  ) {
    const forms = await tx.exhibitionForm.findMany({
      where: {
        organizationId: input.organizationId,
        exhibitionId: input.exhibitionId,
        NOT: HIDDEN_PACKET_FORM,
      },
      select: { id: true, name: true },
    });
    const powerFormIds = forms.filter((form) => POWER_ORDER_PACKET_NAME.test(form.name)).map((form) => form.id);
    if (!powerFormIds.length) return;

    const returns = await tx.exhibitionFormReturn.findMany({
      where: {
        organizationId: input.organizationId,
        vendorId: input.vendorId,
        exhibitionFormId: { in: powerFormIds },
      },
      include: {
        files: true,
        vendor: {
          select: {
            standNumber: true,
            sponsorCompanyName: true,
            stands: { select: { standNumber: true, sponsorCompanyName: true } },
          },
        },
      },
    });
    const removedKeys = new Set(input.storageKeys.filter(Boolean));
    const standKey = normalizeStandKey(input.standNumber);

    for (const row of returns) {
      const stands = row.vendor.stands.length
        ? row.vendor.stands
        : [{ standNumber: row.vendor.standNumber || input.standNumber, sponsorCompanyName: row.vendor.sponsorCompanyName || "" }];
      const primaryMatch = row.filename ? matchStandFromFilename(row.filename, stands) : null;
      const primaryCoversStand = Boolean(
        row.storageKey &&
          row.filename &&
          ((standKey && primaryMatch && normalizeStandKey(primaryMatch.standNumber) === standKey) ||
            (standKey && filenameMentionsStand(row.filename, standKey)) ||
            (!primaryMatch && stands.length <= 1) ||
            removedKeys.has(row.storageKey)),
      );
      const extraIds = row.files
        .filter((file) => {
          if (removedKeys.has(file.storageKey)) return true;
          if (!standKey) return false;
          const matched = matchStandFromFilename(file.filename, stands) || matchStandFromFilename(file.name, stands);
          return Boolean(
            (matched && normalizeStandKey(matched.standNumber) === standKey) ||
              filenameMentionsStand(file.filename, standKey) ||
              filenameMentionsStand(file.name, standKey),
          );
        })
        .map((file) => file.id);

      if (!primaryCoversStand && !extraIds.length) continue;

      if (extraIds.length) {
        await tx.exhibitionFormFile.deleteMany({
          where: { organizationId: input.organizationId, id: { in: extraIds } },
        });
      }
      await tx.exhibitionFormReturn.update({
        where: { id: row.id },
        data: {
          status: "AWAITING",
          submittedAt: null,
          requestedAt: null,
          adminNote: "",
          ...(primaryCoversStand
            ? {
                storageKey: "",
                filename: "",
                mimeType: "",
                sizeBytes: 0,
                checksum: "",
                uploadedAt: null,
              }
            : {}),
        },
      });
    }
  }

  private async assertStandPowerStillOpen(
    tx: Tx,
    organizationId: string,
    vendorId: string,
    exhibitionId: string,
    standNumber: string,
  ) {
    const assignments = await tx.formAssignment.findMany({
      where: {
        organizationId,
        vendorId,
        exhibitionId,
        status: { not: "REVOKED" },
      },
      select: {
        id: true,
        vendorStand: { select: { standNumber: true } },
        vendor: { select: { standNumber: true } },
        formVersion: { select: { schema: true } },
      },
    });
    const standKey = normalizeStandKey(standNumber);
    const matching = assignments.filter((assignment) => {
      const assignmentStand = assignment.vendorStand?.standNumber || assignment.vendor.standNumber || "";
      if (!standKey) return assignments.length <= 1;
      return normalizeStandKey(assignmentStand) === standKey || (!assignment.vendorStand && assignments.length <= 1);
    });
    for (const assignment of matching) {
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      if (!parsed.success) continue;
      const fieldIds = parsed.data.fields.filter((field) => ELECTRIC_ORDER_FIELD_KEYS.has(field.key)).map((field) => field.id);
      if (!fieldIds.length) continue;
      const existing = await tx.document.findFirst({
        where: {
          organizationId,
          assignmentId: assignment.id,
          fieldId: { in: fieldIds },
          status: "AVAILABLE",
          deletedAt: null,
        },
        select: { id: true },
      });
      if (existing) {
        throw new ConflictException("This electric power requirement was already uploaded and cannot be replaced.");
      }
    }
  }

  private requireVendor(user: AuthContext) {
    if (!user.vendorId) throw new ForbiddenException("Only a vendor can upload these forms.");
    return user.vendorId;
  }

  private async vendorForm(tx: Tx, organizationId: string, vendorId: string, formId: string) {
    const form = await tx.exhibitionForm.findFirst({ where: { id: formId, organizationId } });
    if (!form || packetHiddenFromVendors(form.name)) throw new NotFoundException();
    const link = await tx.vendorExhibition.findFirst({ where: { vendorId, exhibitionId: form.exhibitionId, organizationId } });
    if (!link) throw new NotFoundException();
    return form;
  }

  private async ensureReturn(tx: Tx, organizationId: string, exhibitionFormId: string, vendorId: string) {
    const existing = await tx.exhibitionFormReturn.findFirst({ where: { exhibitionFormId, vendorId, organizationId } });
    if (existing) return existing;
    return tx.exhibitionFormReturn.create({ data: { organizationId, exhibitionFormId, vendorId } });
  }

  /**
   * Copy Electrical Power Order uploads from the contractor form onto Power Orders.
   * A later replacement on the stand form must replace the file already shown for that stand.
   */
  private async syncMainFormPowerUploads(tx: Tx, organizationId: string) {
    const powerForm = await tx.exhibitionForm.findFirst({
      where: {
        organizationId,
        name: { contains: "Power", mode: "insensitive" },
        exhibition: { status: { not: "ARCHIVED" } },
      },
      select: { id: true, exhibitionId: true },
      orderBy: { createdAt: "desc" },
    });
    if (!powerForm) return;

    const versions = await tx.formVersion.findMany({
      where: { organizationId },
      select: { schema: true },
      take: 50,
      orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }],
    });
    const fieldIds = new Set<string>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        if (ELECTRIC_ORDER_FIELD_KEYS.has(field.key)) fieldIds.add(field.id);
      }
    }
    if (!fieldIds.size) return;

    const documents = await tx.document.findMany({
      where: {
        organizationId,
        deletedAt: null,
        status: "AVAILABLE",
        fieldId: { in: [...fieldIds] },
              vendor: ACTIVE_CONTRACTOR,
      },
      select: {
        vendorId: true,
        updatedAt: true,
        versions: {
          orderBy: { versionNumber: "desc" },
          take: 1,
          select: { filename: true, storageKey: true, mimeType: true, sizeBytes: true, checksum: true, createdAt: true },
        },
      },
      orderBy: { updatedAt: "desc" },
    });

    const latestByVendor = new Map<string, (typeof documents)[number]>();
    for (const document of documents) {
      const version = document.versions[0];
      if (!version?.storageKey) continue;
      const current = latestByVendor.get(document.vendorId);
      const currentAt = current?.versions[0]?.createdAt?.getTime() ?? current?.updatedAt.getTime() ?? 0;
      const nextAt = version.createdAt?.getTime() ?? document.updatedAt.getTime();
      if (!current || nextAt >= currentAt) latestByVendor.set(document.vendorId, document);
    }
    if (!latestByVendor.size) return;

    const existing = await tx.exhibitionFormReturn.findMany({
      where: {
        organizationId,
        exhibitionFormId: powerForm.id,
        vendorId: { in: [...latestByVendor.keys()] },
      },
      select: { id: true, vendorId: true, storageKey: true, filename: true },
    });
    const byVendor = new Map(existing.map((row) => [row.vendorId, row]));

    for (const [vendorId, document] of latestByVendor) {
      const file = document.versions[0];
      if (!file) continue;
      const current = byVendor.get(vendorId);
      if (current?.storageKey && current.filename) continue;

      const uploadedAt = file.createdAt || document.updatedAt;
      if (current) {
        await tx.exhibitionFormReturn.update({
          where: { id: current.id },
          data: {
            storageKey: file.storageKey,
            filename: file.filename,
            mimeType: file.mimeType || "application/pdf",
            sizeBytes: file.sizeBytes,
            checksum: file.checksum,
            uploadedAt,
            submittedAt: uploadedAt,
            status: "SUBMITTED",
          },
        });
      } else {
        await tx.exhibitionFormReturn.create({
          data: {
            organizationId,
            exhibitionFormId: powerForm.id,
            vendorId,
            storageKey: file.storageKey,
            filename: file.filename,
            mimeType: file.mimeType || "application/pdf",
            sizeBytes: file.sizeBytes,
            checksum: file.checksum,
            uploadedAt,
            submittedAt: uploadedAt,
            status: "SUBMITTED",
          },
        });
      }
    }

    await this.syncStandFormPowerFiles(tx, organizationId, powerForm.id, [...fieldIds]);
  }

  /**
   * A contractor with several stands can upload a power PDF on each stand form.
   * The packet return keeps one primary PDF, so each stand file is listed separately.
   * When that stand form is replaced, the listed Power Orders file is replaced too.
   */
  private async syncStandFormPowerFiles(tx: Tx, organizationId: string, powerFormId: string, fieldIds: string[]) {
    if (!fieldIds.length) return;

    const assignments = await tx.formAssignment.findMany({
      where: {
        organizationId,
        status: { not: "REVOKED" },
        vendor: ACTIVE_CONTRACTOR,
      },
      select: {
        vendorId: true,
        vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        vendor: { select: { standNumber: true, sponsorCompanyName: true } },
        documents: {
          where: {
            deletedAt: null,
            status: "AVAILABLE",
            fieldId: { in: fieldIds },
          },
          orderBy: { updatedAt: "desc" },
          take: 1,
          select: {
            category: true,
            updatedAt: true,
            versions: {
              orderBy: { versionNumber: "desc" },
              take: 1,
              select: { filename: true, storageKey: true, mimeType: true, sizeBytes: true, checksum: true, createdAt: true },
            },
          },
        },
      },
    });

    const uploads = assignments.flatMap((assignment) => {
      const stand = assignment.vendorStand?.standNumber
        ? assignment.vendorStand
        : assignment.vendor.standNumber
          ? { standNumber: assignment.vendor.standNumber, sponsorCompanyName: assignment.vendor.sponsorCompanyName || "" }
          : null;
      const document = assignment.documents[0];
      const file = document?.versions[0];
      if (!stand?.standNumber || !file?.storageKey || !file.filename) return [];
      return [{
        vendorId: assignment.vendorId,
        stand,
        file,
        category: document.category,
        updatedAt: file.createdAt || document.updatedAt,
      }];
    });
    if (!uploads.length) return;

    const vendorIds = [...new Set(uploads.map((row) => row.vendorId))];
    const returnSelect = {
      id: true,
      vendorId: true,
      filename: true,
      storageKey: true,
      uploadedAt: true,
      vendor: {
        select: {
          standNumber: true,
          stands: { select: { standNumber: true, sponsorCompanyName: true } },
        },
      },
      files: { select: { id: true, name: true, filename: true, storageKey: true, uploadedAt: true } },
    } as const;
    const returns = await tx.exhibitionFormReturn.findMany({
      where: { organizationId, exhibitionFormId: powerFormId, vendorId: { in: vendorIds } },
      select: returnSelect,
    });
    const byVendor = new Map(returns.map((row) => [row.vendorId, row]));

    for (const upload of uploads) {
      let current = byVendor.get(upload.vendorId);
      const uploadedAt = upload.file.createdAt || upload.updatedAt;
      if (!current) {
        const created = await tx.exhibitionFormReturn.create({
          data: {
            organizationId,
            exhibitionFormId: powerFormId,
            vendorId: upload.vendorId,
            storageKey: upload.file.storageKey,
            filename: upload.file.filename,
            mimeType: upload.file.mimeType || "application/pdf",
            sizeBytes: upload.file.sizeBytes,
            checksum: upload.file.checksum,
            uploadedAt,
            submittedAt: uploadedAt,
            status: "SUBMITTED",
          },
          select: returnSelect,
        });
        byVendor.set(upload.vendorId, created);
        current = created;
      }

      const stands = current.vendor.stands.length
        ? current.vendor.stands
        : [{ standNumber: current.vendor.standNumber || upload.stand.standNumber, sponsorCompanyName: upload.stand.sponsorCompanyName }];
      const standKey = normalizeStandKey(upload.stand.standNumber);
      if (!standKey) continue;

      const standFile = current.files
        .filter((file) => {
          const matched = matchStandFromFilename(file.filename, stands) || matchStandFromFilename(file.name, stands);
          if (!matched || normalizeStandKey(matched.standNumber) !== standKey) return false;
          // A booth drawing or certificate named for the stand is not the power order.
          if (
            looksLikePowerOrderFilename(upload.file.filename) &&
            !looksLikePowerOrderFilename(file.filename) &&
            !looksLikePowerOrderFilename(file.name)
          ) {
            return false;
          }
          return true;
        })
        .sort((left, right) => (right.uploadedAt?.getTime() ?? 0) - (left.uploadedAt?.getTime() ?? 0))[0];
      const returnMatch = current.filename ? matchStandFromFilename(current.filename, stands) : null;
      const returnCoversStand = Boolean(
        current.storageKey &&
          current.filename &&
          ((returnMatch && normalizeStandKey(returnMatch.standNumber) === standKey) ||
            (!returnMatch && stands.length <= 1 && !standFile)),
      );
      const primaryCopy = upload.category === "power-order-packet" && current.storageKey === upload.file.storageKey;
      const fileData = {
        storageKey: upload.file.storageKey,
        filename: upload.file.filename,
        mimeType: upload.file.mimeType || "application/pdf",
        sizeBytes: upload.file.sizeBytes,
        checksum: upload.file.checksum,
        uploadedAt,
      };

      if (standFile) {
        if (standFile.storageKey === upload.file.storageKey) continue;
        // A packet copy of the primary PDF must not replace a different stand file.
        if (primaryCopy) continue;
        if ((standFile.uploadedAt?.getTime() ?? 0) >= uploadedAt.getTime()) continue;
        await tx.exhibitionFormFile.update({ where: { id: standFile.id }, data: fileData });
        standFile.storageKey = upload.file.storageKey;
        standFile.filename = upload.file.filename;
        standFile.uploadedAt = uploadedAt;
        await tx.exhibitionFormReturn.update({ where: { id: current.id }, data: { updatedAt: new Date() } });
        continue;
      }

      if (returnCoversStand) {
        if (current.storageKey === upload.file.storageKey) continue;
        if (primaryCopy) continue;
        if ((current.uploadedAt?.getTime() ?? 0) >= uploadedAt.getTime()) continue;
        await tx.exhibitionFormReturn.update({ where: { id: current.id }, data: fileData });
        current.storageKey = upload.file.storageKey;
        current.filename = upload.file.filename;
        current.uploadedAt = uploadedAt;
        const renamed = matchStandFromFilename(upload.file.filename, stands);
        if (stands.length > 1 && (!renamed || normalizeStandKey(renamed.standNumber) !== standKey)) {
          const name = `${upload.stand.standNumber} — ${upload.stand.sponsorCompanyName}`.slice(0, 160);
          const created = await tx.exhibitionFormFile.create({
            data: { organizationId, returnId: current.id, name, status: "SUBMITTED", ...fileData },
            select: { id: true, name: true, filename: true, storageKey: true, uploadedAt: true },
          });
          current.files.push(created);
        }
        continue;
      }

      if (current.storageKey === upload.file.storageKey) continue;
      if (current.files.some((file) => file.storageKey === upload.file.storageKey)) continue;

      const name = `${upload.stand.standNumber} — ${upload.stand.sponsorCompanyName}`.slice(0, 160);
      const created = await tx.exhibitionFormFile.create({
        data: {
          organizationId,
          returnId: current.id,
          name,
          status: "SUBMITTED",
          ...fileData,
        },
        select: { id: true, name: true, filename: true, storageKey: true, uploadedAt: true },
      });
      current.files.push(created);
    }
  }

  private async store(user: AuthContext, file: Upload | undefined, options: { pdfOnly: boolean; keyPrefix: string }) {
    if (!file?.buffer?.length) throw new ConflictException("Choose a file to upload.");
    const limit = await this.tenant.transaction(user.organizationId, async (tx) => {
      const organization = await tx.organization.findUnique({ where: { id: user.organizationId }, select: { settings: true } });
      return effectiveSettings(parseStored(organization?.settings)).maxUploadBytes;
    });
    if (file.size > limit) throw new ConflictException("The file is larger than the allowed limit.");
    const filename = prepareUploadFilename(file.originalname, file.buffer, file.mimetype || "", "upload.pdf");
    if (options.pdfOnly && !filename.toLowerCase().endsWith(".pdf")) throw new ConflictException("Upload a PDF.");
    const mimeType = options.pdfOnly ? "application/pdf" : mimeForFilename(filename, file.mimetype || "");
    const scan = await scanBuffer(file.buffer, filename, mimeType, { host: env().CLAMAV_HOST, port: env().CLAMAV_PORT });
    if (!scan.clean) throw new ConflictException(scan.details || "This file was rejected.");
    const storageKey = `${options.keyPrefix}/${randomUUID()}`;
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

  private async readStored(organizationId: string, storageKey: string, filename: string, mimeType: string) {
    if (!storageKey) throw new NotFoundException("This PDF is not available for download.");
    try {
      const bytes = await this.storage.get(organizationId, storageKey);
      return { bytes, filename: filename.replace(/["\r\n]/g, ""), mimeType: mimeType || "application/pdf" };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (/specified key does not exist|NoSuchKey|NotFound|404/i.test(reason)) {
        throw new NotFoundException("This PDF file is missing from storage. Please contact the organizer.");
      }
      throw new ConflictException(reason.slice(0, 280) || "The PDF could not be downloaded.");
    }
  }

  private async mailVendors(
    tx: Tx,
    organizationId: string,
    exhibitionId: string,
    message: { template: EmailTemplateKey; vars: Record<string, string | number | undefined | null> },
  ) {
    const links = await tx.vendorExhibition.findMany({
      where: { organizationId, exhibitionId, vendor: ACTIVE_CONTRACTOR },
      select: { vendor: { select: { id: true, email: true, users: { select: { id: true }, take: 1 } } } },
    });
    for (const link of links) {
      await this.mailOne(tx, organizationId, link.vendor, {
        ...message,
        idempotencyKey: `packet-added:${exhibitionId}:${link.vendor.id}:${randomUUID()}`,
      });
    }
  }

  private async mailOne(
    tx: Tx,
    organizationId: string,
    vendor: { email: string; users?: { id: string }[] },
    message: {
      template: EmailTemplateKey;
      vars: Record<string, string | number | undefined | null>;
      idempotencyKey: string;
      linkPath?: string;
      attachments?: { storageKey: string; filename: string; mimeType: string }[];
    },
  ) {
    const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
    const copy = composeEmailTemplate(message.template, message.vars, parseStored(organization?.settings).emailTemplates);
    const linkPath = message.linkPath || "/vendor";
    const link = `${env().WEB_ORIGIN.replace(/\/$/, "")}${linkPath}`;
    await this.outbox.enqueue(tx, {
      organizationId,
      type: "email.packet",
      idempotencyKey: message.idempotencyKey,
      payload: {
        to: vendor.email,
        userId: vendor.users?.[0]?.id,
        template: message.template,
        audience: "vendor",
        subject: copy.subject,
        title: copy.title,
        text: copy.body,
        actionLabel: copy.actionLabel,
        vars: message.vars,
        link: linkPath,
        actionUrl: link,
        attachments: message.attachments,
        idempotencyKey: message.idempotencyKey,
      },
    });
  }

  private async notifyAdminsOfSubmit(
    tx: Tx,
    organizationId: string,
    input: {
      returnId: string;
      formName: string;
      exhibitionName: string;
      companyName: string;
      email: string;
      standNumber: string;
      sponsorCompanyName: string;
    },
  ) {
    const organization = await tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } });
    const copy = composeEmailTemplate(
      "packet-submitted-admin",
      {
        formName: input.formName,
        exhibitionName: input.exhibitionName,
        companyName: input.companyName,
        email: input.email,
        standNumber: input.standNumber,
        sponsorCompanyName: input.sponsorCompanyName,
      },
      parseStored(organization?.settings).emailTemplates,
    );
    const linkPath = "/admin/power-orders";
    const reviewers = await tx.user.findMany({
      where: {
        organizationId,
        status: "ACTIVE",
        vendorId: null,
        roles: { some: { role: { permissions: { some: { permission: { key: "submissions.review" } } } } } },
      },
      select: { id: true, email: true },
    });
    const extras = env()
      .SUBMISSION_NOTIFY_EMAILS.split(",")
      .map((address) => address.trim().toLowerCase())
      .filter(Boolean);
    const recipients = new Map<string, { id?: string; email: string }>();
    for (const reviewer of reviewers) recipients.set(reviewer.email.toLowerCase(), reviewer);
    for (const address of extras) if (!recipients.has(address)) recipients.set(address, { email: address });

    for (const recipient of recipients.values()) {
      const key = `packet-submitted:${input.returnId}:${recipient.email.toLowerCase()}`;
      await this.outbox.enqueue(tx, {
        organizationId,
        type: "email.packet",
        idempotencyKey: key,
        payload: {
          to: recipient.email,
          userId: recipient.id,
          template: "packet-submitted-admin",
          audience: "admin",
          subject: copy.subject,
          title: copy.title,
          text: copy.body,
          actionLabel: copy.actionLabel,
          vars: {
            formName: input.formName,
            exhibitionName: input.exhibitionName,
            companyName: input.companyName,
            email: input.email,
            standNumber: input.standNumber,
            sponsorCompanyName: input.sponsorCompanyName,
          },
          link: linkPath,
          actionUrl: `${env().WEB_ORIGIN.replace(/\/$/, "")}${linkPath}`,
          idempotencyKey: key,
        },
      });
    }
  }

  private async flush() {
    if (env().JOBS_MODE === "inline") await this.processor.flush(20);
  }
}

function viewStatus(status: string, uploadedAt: Date | null | undefined, requestedAt: Date | null | undefined, hasFile: boolean) {
  if (status === "REUPLOAD" && hasFile && replacedAfter(uploadedAt ?? null, requestedAt ?? null)) return "READY";
  return status;
}

function replacedAfter(uploadedAt: Date | null, requestedAt: Date | null) {
  if (!uploadedAt || !requestedAt) return false;
  return uploadedAt.getTime() > requestedAt.getTime();
}
