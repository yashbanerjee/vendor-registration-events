import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { Algorithm, hash as argonHash } from "@node-rs/argon2";
import { assertTransition, fieldAnswers, filenameMentionsStand, formatBrandName, formSchemaDefinition, normalizeStandKey, PERMISSIONS, type FormField, type FormSchemaDefinition } from "@vmp/shared";
import { z } from "zod";
import type { AuthContext } from "../common/auth";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";
import { onlyCurrentUploads } from "../common/latest-files";
import { randomReference, randomToken } from "../common/crypto";
import { decodeCursor, encodeCursor } from "../common/http";
import { env } from "../config/env";
import { AuditService } from "../audit/audit.service";
import { mimeForFilename, prepareUploadFilename, scanBuffer } from "../documents/scan";
import { effectiveSettings, parseStored } from "../platform/org-settings";
import { TenantService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { WorkflowService } from "../workflow/workflow.service";
import {
  findStandConflicts,
  flattenedDetails,
  normalizeStands,
  replaceVendorStands,
  standTakenMessage,
  syncStandAssignments,
} from "../common/vendor-details";
import { assignVendorCategories, assignVendorCategoryNames, refreshCategoryLabels, UnknownCategoryError } from "./categories";

const argonOptions = { algorithm: Algorithm.Argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 };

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

const contactNameSchema = z.string().trim().min(2, "Enter the contact name.").max(200).regex(/^[\p{L}][\p{L}\s.'’-]*$/u, "Use letters, spaces, hyphens, and apostrophes only.");

const phoneSchema = z.string().trim().max(40).optional().transform((value, ctx) => {
  if (value === undefined) return undefined;
  const digits = value.replace(/\D/g, "");
  const normalized = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (normalized.length > 0 && normalized.length !== 10) {
    ctx.addIssue({ code: "custom", message: "Enter a 10-digit phone number." });
    return z.NEVER;
  }
  return normalized;
});

const standInputSchema = z.object({
  standNumber: z.string().trim().min(1).max(100),
  sponsorCompanyName: z.string().trim().min(2).max(200),
});

const vendorFields = z.object({
  reference: z.string().min(2).max(40).regex(/^[A-Za-z0-9_-]+$/).optional(),
  companyName: z.string().min(2).max(200),
  contactName: contactNameSchema,
  email: z.string().email().max(320),
  additionalEmails: z.array(z.string().email()).max(10).optional(),
  phone: phoneSchema,
  addressLine1: z.string().max(200).optional(),
  addressLine2: z.string().max(200).optional(),
  city: z.string().max(120).optional(),
  region: z.string().max(120).optional(),
  postalCode: z.string().max(20).optional(),
  country: z.string().max(2).optional(),
  category: z.string().max(120).optional(),
  categoryIds: z.array(z.string().uuid()).max(20).optional(),
  exhibitionIds: z.array(z.string().uuid()).max(50).optional(),
  exhibitionId: z.string().uuid().optional(),
  formVersionId: z.string().uuid().optional(),
  /** When set, replaces contractor stands and propagates to forms / power orders / files. */
  stands: z.array(standInputSchema).min(1).max(20).optional(),
});

const vendorSchema = vendorFields.superRefine((value, ctx) => {
  if (Boolean(value.exhibitionId) !== Boolean(value.formVersionId)) {
    ctx.addIssue({
      code: "custom",
      path: ["formVersionId"],
      message: "Choose both an exhibition and a published form so the assignment can be created.",
    });
  }
});

const exhibitionSchema = z.object({
  name: z.string().min(2).max(200),
  code: z.string().min(2).max(40).regex(/^[A-Za-z0-9_-]+$/),
  venue: z.string().max(200).optional(),
  description: z.string().max(4000).optional(),
  startsAt: z.string().datetime(),
  endsAt: z.string().datetime(),
  status: z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]).optional(),
});

const vendorPreview = {
  id: true,
  reference: true,
  companyName: true,
  contactName: true,
  email: true,
  phone: true,
  status: true,
  standNumber: true,
  sponsorCompanyName: true,
  createdAt: true,
  updatedAt: true,
} as const;

type VendorPreview = {
  id: string;
  reference: string;
  companyName: string;
  contactName: string;
  email: string;
  phone: string;
  status: string;
  standNumber: string;
  sponsorCompanyName: string;
  createdAt: Date;
  updatedAt: Date;
};

function formProgress(assignment: {
  id: string;
  status: string;
  submittedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  vendorStand: { standNumber: string; sponsorCompanyName: string } | null;
  formVersion: { versionNumber: number; schema: Prisma.JsonValue; template: { name: string } };
  submission: { revisions: { data: Prisma.JsonValue; createdAt: Date }[] } | null;
}) {
  const latest = assignment.submission?.revisions[0]?.data;
  const values = latest && typeof latest === "object" && !Array.isArray(latest) ? (latest as Record<string, unknown>) : {};
  const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
  const fields = parsed.success ? fieldAnswers(parsed.data, values) : [];
  const requiredFields = fields.filter((field) => field.required);
  const revisionAt = assignment.submission?.revisions[0]?.createdAt;
  const activityCandidates = [assignment.updatedAt, assignment.submittedAt, revisionAt, assignment.createdAt].filter(
    (value): value is Date => value instanceof Date,
  );
  const lastActivityAt = activityCandidates.length
    ? new Date(Math.max(...activityCandidates.map((value) => value.getTime())))
    : assignment.updatedAt;
  return {
    id: assignment.id,
    status: assignment.status,
    submittedAt: assignment.submittedAt,
    createdAt: assignment.createdAt,
    updatedAt: assignment.updatedAt,
    lastActivityAt,
    stand: {
      standNumber: assignment.vendorStand?.standNumber || "",
      sponsorCompanyName: assignment.vendorStand?.sponsorCompanyName || "",
    },
    form: { name: assignment.formVersion.template.name, versionNumber: assignment.formVersion.versionNumber },
    fields,
    filledCount: fields.filter((field) => field.filled).length,
    fieldCount: fields.length,
    requiredFilled: requiredFields.filter((field) => field.filled).length,
    requiredCount: requiredFields.length,
  };
}

const templateSchema = z.object({
  name: z.string().min(2).max(200),
  description: z.string().max(4000).optional(),
  scope: z.enum(["GLOBAL", "EXHIBITION", "VENDOR"]).default("GLOBAL"),
  exhibitionId: z.string().uuid().nullable().optional(),
  vendorId: z.string().uuid().nullable().optional(),
  schema: formSchemaDefinition.optional(),
});

@Injectable()
export class CatalogService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(WorkflowService) private readonly workflow: WorkflowService,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {}

  async listVendors(user: AuthContext, query: { cursor?: string; q?: string; status?: string; source?: string; limit?: string; categoryId?: string }) {
    const limit = boundedLimit(query.limit);
    const cursor = decodeCursor(query.cursor);
    const categoryId = z.string().uuid().safeParse(query.categoryId).success ? query.categoryId : undefined;
    const source = query.source === "MANUAL" || query.source === "SELF_REGISTERED" ? query.source : undefined;
    const archivedOnly = query.status === "ARCHIVED";
    const archiveFilter = archivedOnly
      ? { OR: [{ status: "ARCHIVED" as const }, { archivedAt: { not: null } }] }
      : query.status
        ? { status: query.status as "ACTIVE", archivedAt: null }
        : { archivedAt: null, status: { not: "ARCHIVED" as const } };
    const searchFilter = query.q
      ? {
          OR: [
            { companyName: { contains: query.q, mode: "insensitive" as const } },
            { email: { contains: query.q, mode: "insensitive" as const } },
            { reference: { contains: query.q, mode: "insensitive" as const } },
            { contactName: { contains: query.q, mode: "insensitive" as const } },
            { category: { contains: query.q, mode: "insensitive" as const } },
            { standNumber: { contains: query.q, mode: "insensitive" as const } },
            { sponsorCompanyName: { contains: query.q, mode: "insensitive" as const } },
            { stands: { some: { standNumber: { contains: query.q, mode: "insensitive" as const } } } },
            { stands: { some: { sponsorCompanyName: { contains: query.q, mode: "insensitive" as const } } } },
          ],
        }
      : null;
    const cursorFilter = cursor
      ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] }
      : null;
    const rows = await this.tenant.transaction(user.organizationId, async (tx) => {
      const found = await tx.vendor.findMany({
        where: {
          organizationId: user.organizationId,
          ...(user.vendorId ? { id: user.vendorId } : { hidden: false }),
          ...(source ? { source } : {}),
          ...(categoryId ? { categories: { some: { categoryId } } } : {}),
          AND: [archiveFilter, ...(searchFilter ? [searchFilter] : []), ...(cursorFilter ? [cursorFilter] : [])],
        },
        include: {
          exhibitions: true,
          categories: { include: { category: { select: { id: true, name: true } } } },
          stands: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { standNumber: true, sponsorCompanyName: true },
          },
          assignments: {
            where: { status: { not: "REVOKED" } },
            orderBy: [{ vendorStand: { sortOrder: "asc" } }, { createdAt: "desc" }],
            select: {
              id: true,
              status: true,
              exhibitionId: true,
              invitationSentAt: true,
              vendorStandId: true,
              vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
              formVersion: { select: { id: true, versionNumber: true, template: { select: { name: true } } } },
            },
          },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: limit + 1,
      });
      if (!archivedOnly || !found.length) return found;
      const audits = await tx.auditLog.findMany({
        where: {
          organizationId: user.organizationId,
          action: "vendor.archived",
          vendorId: { in: found.map((vendor) => vendor.id) },
        },
        orderBy: { createdAt: "desc" },
        select: { vendorId: true, newValue: true },
      });
      const originalEmail = new Map<string, string>();
      for (const audit of audits) {
        if (!audit.vendorId || originalEmail.has(audit.vendorId)) continue;
        const value = audit.newValue && typeof audit.newValue === "object" && !Array.isArray(audit.newValue)
          ? (audit.newValue as { email?: unknown }).email
          : null;
        if (typeof value === "string" && value.trim()) originalEmail.set(audit.vendorId, value.trim());
      }
      return found.map((vendor) => ({
        ...vendor,
        email: originalEmail.get(vendor.id) || vendor.email,
      }));
    }, { timeout: 25_000, maxWait: 10_000 });
    return page(rows, limit);
  }

  async getVendor(user: AuthContext, id: string) {
    if (user.vendorId && user.vendorId !== id) throw new NotFoundException();
    const vendor = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.vendor.findFirst({
        where: { id, organizationId: user.organizationId },
        include: {
          exhibitions: { include: { exhibition: true } },
          categories: { include: { category: { select: { id: true, name: true } } } },
          assignments: {
            include: {
              exhibition: true,
              formVersion: { include: { template: true } },
              vendorStand: { select: { id: true, standNumber: true, sponsorCompanyName: true } },
            },
            orderBy: [{ vendorStand: { sortOrder: "asc" } }, { createdAt: "desc" }],
          },
          documents: {
            where: { deletedAt: null, status: "AVAILABLE", OR: [{ assignmentId: null }, { assignment: { status: { not: "REVOKED" } } }] },
            include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
            orderBy: { createdAt: "desc" },
          },
        },
      }),
    );
    if (!vendor) throw new NotFoundException();
    if (vendor.archivedAt || vendor.status === "ARCHIVED") {
      const audit = await this.tenant.transaction(user.organizationId, (tx) =>
        tx.auditLog.findFirst({
          where: { organizationId: user.organizationId, vendorId: vendor.id, action: "vendor.archived" },
          orderBy: { createdAt: "desc" },
          select: { newValue: true },
        }),
      );
      const value = audit?.newValue && typeof audit.newValue === "object" && !Array.isArray(audit.newValue)
        ? (audit.newValue as { email?: unknown }).email
        : null;
      if (typeof value === "string" && value.trim()) vendor.email = value.trim();
    }
    const addresses = [vendor.email, ...vendor.additionalEmails].map((email) => email.toLowerCase());
    const [audits, emails] = user.vendorId
      ? [[], []]
      : await this.tenant.transaction(user.organizationId, async (tx) => {
          const history = await tx.auditLog.findMany({ where: { organizationId: user.organizationId, vendorId: id }, orderBy: { createdAt: "desc" }, take: 50 });
          const messages = await tx.emailMessage.findMany({
            where: { organizationId: user.organizationId, toAddress: { in: addresses, mode: "insensitive" } },
            orderBy: { createdAt: "desc" },
            take: 50,
            select: { id: true, toAddress: true, template: true, subject: true, status: true, createdAt: true },
          });
          return [history, messages] as const;
        });
    return { data: { ...vendor, documents: onlyCurrentUploads(vendor.documents), audits, emails } };
  }

  async createVendor(user: AuthContext, body: unknown) {
    const input = vendorSchema.parse(body);
    const email = input.email.toLowerCase();
    const password = temporaryPassword();
    const passwordHash = await argonHash(password, argonOptions);
    const created = await this.tenant.transaction(user.organizationId, async (tx) => {
      const existingUser = await tx.user.findUnique({ where: { email } });
      if (existingUser) throw new ConflictException("This email already has a portal account.");
      const vendorRole = await tx.role.findUnique({ where: { name: "VENDOR" } });
      if (!vendorRole) throw new ConflictException("Contractor access is not configured.");
      const vendor = await tx.vendor.create({
        data: {
          organizationId: user.organizationId,
          reference: input.reference ?? randomReference(),
          companyName: input.companyName,
          contactName: input.contactName,
          email,
          additionalEmails: (input.additionalEmails ?? []).map((item) => item.toLowerCase()),
          phone: input.phone ?? "",
          addressLine1: input.addressLine1 ?? "",
          addressLine2: input.addressLine2 ?? "",
          city: input.city ?? "",
          region: input.region ?? "",
          postalCode: input.postalCode ?? "",
          country: (input.country ?? "").toUpperCase(),
          category: "",
          source: "MANUAL",
        },
      });
      const account = await tx.user.create({
        data: {
          organizationId: user.organizationId,
          email,
          name: input.contactName,
          passwordHash,
          status: "ACTIVE",
          mustChangePassword: true,
          vendorId: vendor.id,
          roles: { create: { roleId: vendorRole.id } },
        },
      });
      await this.applyCategories(tx, user.organizationId, vendor.id, input);
      if (input.exhibitionIds?.length) {
        const exhibitions = await tx.exhibition.findMany({
          where: { organizationId: user.organizationId, id: { in: input.exhibitionIds } },
        });
        if (exhibitions.length !== input.exhibitionIds.length) throw new NotFoundException("An exhibition was not found.");
        await tx.vendorExhibition.createMany({
          data: exhibitions.map((item) => ({
            organizationId: user.organizationId,
            vendorId: vendor.id,
            exhibitionId: item.id,
          })),
        });
      }
      // Account + submission details are emailed only when an organizer taps Send mail.
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "vendor.created",
        resourceType: "vendor",
        resourceId: vendor.id,
        vendorId: vendor.id,
        newValue: { reference: vendor.reference, email: vendor.email, userId: account.id, credentialsEmailed: false },
      });
      if (input.formVersionId && input.exhibitionId) {
        await this.workflow.createAssignment(tx, user, {
          vendorId: vendor.id,
          exhibitionId: input.exhibitionId,
          formVersionId: input.formVersionId,
        });
      }
      return vendor;
    });
    return { data: created };
  }

  async updateVendor(user: AuthContext, id: string, body: unknown) {
    const input = vendorFields.partial().parse(body);
    const updated = await this.tenant.transaction(user.organizationId, async (tx) => {
      const existing = await tx.vendor.findFirst({ where: { id, organizationId: user.organizationId } });
      if (!existing || existing.archivedAt) throw new NotFoundException();
      const vendor = await tx.vendor.update({
        where: { id },
        data: {
          ...(input.companyName ? { companyName: input.companyName } : {}),
          ...(input.contactName ? { contactName: input.contactName } : {}),
          ...(input.email ? { email: input.email.toLowerCase() } : {}),
          ...(input.additionalEmails ? { additionalEmails: input.additionalEmails.map((email) => email.toLowerCase()) } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
          ...(input.addressLine1 !== undefined ? { addressLine1: input.addressLine1 } : {}),
          ...(input.addressLine2 !== undefined ? { addressLine2: input.addressLine2 } : {}),
          ...(input.city !== undefined ? { city: input.city } : {}),
          ...(input.region !== undefined ? { region: input.region } : {}),
          ...(input.postalCode !== undefined ? { postalCode: input.postalCode } : {}),
          ...(input.country !== undefined ? { country: input.country.toUpperCase() } : {}),
          ...(input.reference ? { reference: input.reference } : {}),
        },
      });
      if (input.stands) {
        const stands = normalizeStands(input.stands);
        const conflicts = await findStandConflicts(
          tx,
          user.organizationId,
          stands.map((stand) => stand.standNumber),
          id,
        );
        if (conflicts.length) {
          throw new ConflictException({
            message: standTakenMessage(conflicts),
            code: "STAND_TAKEN",
            details: { stands: conflicts.map((row) => row.standNumber) },
          });
        }
        await replaceVendorStands(tx, user.organizationId, id, stands, { actorId: user.id });
        await syncStandAssignments(tx, {
          organizationId: user.organizationId,
          vendorId: id,
          createdById: user.id,
        });
      }
      if (input.categoryIds !== undefined || input.category !== undefined) {
        await this.applyCategories(tx, user.organizationId, vendor.id, input);
      }
      if (input.exhibitionIds) {
        await tx.vendorExhibition.deleteMany({ where: { vendorId: id, organizationId: user.organizationId } });
        if (input.exhibitionIds.length) {
          await tx.vendorExhibition.createMany({
            data: input.exhibitionIds.map((exhibitionId) => ({
              organizationId: user.organizationId,
              vendorId: id,
              exhibitionId,
            })),
          });
        }
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "vendor.updated",
        resourceType: "vendor",
        resourceId: id,
        vendorId: id,
        newValue: input.stands ? { stands: input.stands } : undefined,
      });
      return tx.vendor.findFirstOrThrow({
        where: { id, organizationId: user.organizationId },
        include: {
          stands: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { id: true, standNumber: true, sponsorCompanyName: true },
          },
        },
      });
    });
    return { data: updated };
  }

  async archiveVendors(user: AuthContext, body: unknown) {
    const input = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).parse(body);
    const result = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendors = await tx.vendor.findMany({
        where: { organizationId: user.organizationId, id: { in: input.ids }, archivedAt: null },
      });
      for (const vendor of vendors) {
        await tx.invitation.updateMany({
          where: { vendorId: vendor.id, usedAt: null, revokedAt: null },
          data: { revokedAt: new Date() },
        });
        const accounts = await tx.user.findMany({ where: { organizationId: user.organizationId, vendorId: vendor.id } });
        for (const account of accounts) {
          await tx.session.updateMany({ where: { userId: account.id, revokedAt: null }, data: { revokedAt: new Date() } });
          await tx.user.update({
            where: { id: account.id },
            data: {
              email: `archived+${account.id}@invalid.local`,
              status: "DISABLED",
              passwordHash: null,
              mustChangePassword: false,
            },
          });
        }
        await tx.formAssignment.updateMany({
          where: {
            organizationId: user.organizationId,
            vendorId: vendor.id,
            status: {
              in: [
                "INVITED",
                "IN_PROGRESS",
                "SUBMITTED_PENDING_REVIEW",
                "CORRECTION_REQUESTED",
                "RESUBMITTED_PENDING_REVIEW",
              ],
            },
          },
          data: { status: "REVOKED" },
        });
        await tx.vendor.update({
          where: { id: vendor.id },
          data: {
            status: "ARCHIVED",
            archivedAt: new Date(),
            email: `archived+${vendor.id}@invalid.local`,
            reference: `${vendor.reference}-x-${vendor.id.slice(0, 8)}`.slice(0, 80),
          },
        });
        await this.audit.record(tx, {
          organizationId: user.organizationId,
          actorId: user.id,
          actorRole: user.roles.join(","),
          action: "vendor.archived",
          resourceType: "vendor",
          resourceId: vendor.id,
          vendorId: vendor.id,
          newValue: { email: vendor.email, userIds: accounts.map((account) => account.id) },
        });
      }
      return vendors.length;
    });
    return { data: { archived: result } };
  }

  async deleteArchivedVendors(user: AuthContext, body: unknown) {
    const input = z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).parse(body);
    const result = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendors = await tx.vendor.findMany({
        where: {
          organizationId: user.organizationId,
          id: { in: input.ids },
          OR: [{ status: "ARCHIVED" }, { archivedAt: { not: null } }],
        },
        select: { id: true, companyName: true, email: true },
      });
      if (vendors.length !== input.ids.length) {
        throw new ConflictException("Only archived contractors can be permanently deleted.");
      }
      for (const vendor of vendors) {
        await this.permanentlyDeleteVendor(tx, user.organizationId, vendor.id);
        await this.audit.record(tx, {
          organizationId: user.organizationId,
          actorId: user.id,
          actorRole: user.roles.join(","),
          action: "vendor.deleted",
          resourceType: "vendor",
          resourceId: vendor.id,
          vendorId: vendor.id,
          newValue: { companyName: vendor.companyName },
        });
      }
      return vendors.length;
    }, { timeout: 90_000, maxWait: 10_000 });
    return { data: { deleted: result } };
  }

  async deleteVendorStand(user: AuthContext, body: unknown) {
    const input = z.object({
      vendorId: z.string().uuid(),
      standNumber: z.string().trim().min(1).max(80),
    }).parse(body);
    const result = await this.tenant.transaction(user.organizationId, async (tx) => {
      const vendor = await tx.vendor.findFirst({
        where: { id: input.vendorId, organizationId: user.organizationId, archivedAt: null, status: { not: "ARCHIVED" } },
        select: { id: true, companyName: true, standNumber: true },
      });
      if (!vendor) throw new NotFoundException();
      const stands = await tx.vendorStand.findMany({
        where: { organizationId: user.organizationId, vendorId: vendor.id },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        select: { id: true, standNumber: true, sponsorCompanyName: true },
      });
      const wanted = normalizeStandKey(input.standNumber);
      const stand = stands.find((row) => normalizeStandKey(row.standNumber) === wanted);
      if (!stand && !(stands.length === 0 && normalizeStandKey(vendor.standNumber) === wanted)) {
        throw new NotFoundException("That stand was not found.");
      }
      const remaining = stand ? stands.filter((row) => row.id !== stand.id) : [];
      if (!remaining.length) {
        await this.permanentlyDeleteVendor(tx, user.organizationId, vendor.id);
        await this.audit.record(tx, {
          organizationId: user.organizationId,
          actorId: user.id,
          actorRole: user.roles.join(","),
          action: "vendor.stand_deleted",
          resourceType: "vendor",
          resourceId: vendor.id,
          vendorId: vendor.id,
          newValue: { standNumber: input.standNumber, contractorDeleted: true, companyName: vendor.companyName },
        });
        return { standNumber: input.standNumber, contractorDeleted: true };
      }

      const assignments = await tx.formAssignment.findMany({
        where: { organizationId: user.organizationId, vendorId: vendor.id, vendorStandId: stand!.id },
        select: { id: true },
      });
      await this.deleteAssignmentRecords(tx, user.organizationId, assignments.map((row) => row.id));
      await this.deleteStandPowerFiles(tx, user.organizationId, vendor.id, stand!.standNumber);
      await tx.vendorStand.delete({ where: { id: stand!.id } });
      const flat = flattenedDetails({ stands: remaining });
      await tx.vendor.update({
        where: { id: vendor.id },
        data: { standNumber: flat.standNumber, sponsorCompanyName: flat.sponsorCompanyName },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "vendor.stand_deleted",
        resourceType: "vendor_stand",
        resourceId: stand!.id,
        vendorId: vendor.id,
        newValue: { standNumber: stand!.standNumber, contractorDeleted: false },
      });
      return { standNumber: stand!.standNumber, contractorDeleted: false };
    }, { timeout: 90_000, maxWait: 10_000 });
    return { data: result };
  }

  private async deleteAssignmentRecords(tx: Prisma.TransactionClient, organizationId: string, assignmentIds: string[]) {
    if (!assignmentIds.length) return;
    const submissions = await tx.submission.findMany({
      where: { organizationId, assignmentId: { in: assignmentIds } },
      select: { id: true },
    });
    const submissionIds = submissions.map((row) => row.id);
    const documents = await tx.document.findMany({
      where: { organizationId, assignmentId: { in: assignmentIds } },
      select: { id: true },
    });
    const documentIds = documents.map((row) => row.id);
    await tx.correctionAttachment.deleteMany({ where: { organizationId, assignmentId: { in: assignmentIds } } });
    await tx.invitation.deleteMany({ where: { organizationId, assignmentId: { in: assignmentIds } } });
    if (submissionIds.length) {
      await tx.correctionRequestField.deleteMany({
        where: { correctionRequest: { submissionId: { in: submissionIds } } },
      });
      await tx.correctionRequest.deleteMany({ where: { organizationId, submissionId: { in: submissionIds } } });
      await tx.reviewNote.deleteMany({ where: { organizationId, submissionId: { in: submissionIds } } });
      await tx.submission.updateMany({
        where: { id: { in: submissionIds } },
        data: { currentRevisionId: null },
      });
      await tx.submissionRevision.deleteMany({ where: { organizationId, submissionId: { in: submissionIds } } });
      await tx.submission.deleteMany({ where: { id: { in: submissionIds } } });
    }
    if (documentIds.length) {
      await tx.documentRead.deleteMany({ where: { organizationId, documentId: { in: documentIds } } });
      await tx.documentVersion.deleteMany({ where: { organizationId, documentId: { in: documentIds } } });
      await tx.document.deleteMany({ where: { id: { in: documentIds } } });
    }
    await tx.assignmentRead.deleteMany({ where: { organizationId, assignmentId: { in: assignmentIds } } });
    await tx.shareLink.deleteMany({ where: { organizationId, assignmentId: { in: assignmentIds } } });
    await tx.formAssignment.deleteMany({ where: { id: { in: assignmentIds } } });
  }

  private async deleteStandPowerFiles(tx: Prisma.TransactionClient, organizationId: string, vendorId: string, standNumber: string) {
    const returns = await tx.exhibitionFormReturn.findMany({
      where: { organizationId, vendorId },
      select: {
        id: true,
        filename: true,
        files: { select: { id: true, name: true, filename: true } },
      },
    });
    for (const row of returns) {
      const fileIds = row.files
        .filter((file) => filenameMentionsStand(file.filename, standNumber) || filenameMentionsStand(file.name, standNumber))
        .map((file) => file.id);
      if (fileIds.length) {
        await tx.exhibitionFormFile.deleteMany({ where: { organizationId, id: { in: fileIds } } });
      }
      if (row.filename && filenameMentionsStand(row.filename, standNumber)) {
        await tx.exhibitionFormReturn.update({
          where: { id: row.id },
          data: { filename: "", storageKey: "", mimeType: "", sizeBytes: 0, checksum: "", status: "AWAITING", submittedAt: null, uploadedAt: null },
        });
      }
    }
  }

  private async permanentlyDeleteVendor(tx: Prisma.TransactionClient, organizationId: string, vendorId: string) {
    const assignments = await tx.formAssignment.findMany({
      where: { organizationId, vendorId },
      select: { id: true },
    });
    const assignmentIds = assignments.map((row) => row.id);
    const submissions = assignmentIds.length
      ? await tx.submission.findMany({
          where: { organizationId, assignmentId: { in: assignmentIds } },
          select: { id: true },
        })
      : [];
    const submissionIds = submissions.map((row) => row.id);
    const documents = await tx.document.findMany({
      where: { organizationId, vendorId },
      select: { id: true },
    });
    const documentIds = documents.map((row) => row.id);

    if (assignmentIds.length) {
      await tx.correctionAttachment.deleteMany({ where: { organizationId, assignmentId: { in: assignmentIds } } });
      await tx.invitation.deleteMany({ where: { organizationId, OR: [{ vendorId }, { assignmentId: { in: assignmentIds } }] } });
    } else {
      await tx.invitation.deleteMany({ where: { organizationId, vendorId } });
    }
    if (submissionIds.length) {
      await tx.correctionRequestField.deleteMany({
        where: { correctionRequest: { submissionId: { in: submissionIds } } },
      });
      await tx.correctionRequest.deleteMany({ where: { organizationId, submissionId: { in: submissionIds } } });
      await tx.reviewNote.deleteMany({ where: { organizationId, submissionId: { in: submissionIds } } });
      await tx.submission.updateMany({
        where: { id: { in: submissionIds } },
        data: { currentRevisionId: null },
      });
      await tx.submissionRevision.deleteMany({ where: { organizationId, submissionId: { in: submissionIds } } });
      await tx.submission.deleteMany({ where: { id: { in: submissionIds } } });
    }
    if (documentIds.length) {
      await tx.documentRead.deleteMany({ where: { organizationId, documentId: { in: documentIds } } });
      await tx.documentVersion.deleteMany({ where: { organizationId, documentId: { in: documentIds } } });
      await tx.document.deleteMany({ where: { id: { in: documentIds } } });
    }
    if (assignmentIds.length) {
      await tx.assignmentRead.deleteMany({ where: { organizationId, assignmentId: { in: assignmentIds } } });
      await tx.shareLink.deleteMany({ where: { organizationId, assignmentId: { in: assignmentIds } } });
      await tx.formAssignment.deleteMany({ where: { id: { in: assignmentIds } } });
    }
    await tx.formTemplate.updateMany({ where: { organizationId, vendorId }, data: { vendorId: null } });
    await tx.clientErrorEvent.updateMany({ where: { organizationId, vendorId }, data: { vendorId: null } });
    await tx.importJobRow.updateMany({ where: { organizationId, vendorId }, data: { vendorId: null } });

    const vendor = await tx.vendor.findFirst({
      where: { id: vendorId, organizationId },
      select: { archivedAt: true },
    });
    const accounts = await tx.user.findMany({
      where: { organizationId, vendorId },
      select: { id: true },
    });
    const vendorAudits = await tx.auditLog.findMany({
      where: { organizationId, vendorId, action: "vendor.archived" },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, newValue: true },
    });
    const auditedUserIds = vendorAudits.flatMap((audit) => {
      const value = audit.newValue && typeof audit.newValue === "object" && !Array.isArray(audit.newValue)
        ? (audit.newValue as { userIds?: unknown }).userIds
        : null;
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    });
    const archiveTimes = [
      ...vendorAudits.map((audit) => audit.createdAt.getTime()),
      ...(vendor?.archivedAt ? [vendor.archivedAt.getTime()] : []),
    ];
    const historicalAccounts = archiveTimes.length && !auditedUserIds.length
      ? await tx.user.findMany({
          where: {
            organizationId,
            vendorId: null,
            status: "DISABLED",
            email: { endsWith: "@invalid.local" },
          },
          select: { id: true, email: true, updatedAt: true },
        })
      : [];
    const historicalMatches = historicalAccounts
      .filter((account) => account.email === `archived+${account.id}@invalid.local`)
      .filter((account) => archiveTimes.some((time) => Math.abs(account.updatedAt.getTime() - time) <= 5_000));
    const historicalIds = historicalMatches.length === 1 ? historicalMatches.map((account) => account.id) : [];
    const userIds = [...new Set([...accounts.map((account) => account.id), ...auditedUserIds, ...historicalIds])];
    if (userIds.length) {
      await tx.session.deleteMany({ where: { userId: { in: userIds } } });
      await tx.userRole.deleteMany({ where: { userId: { in: userIds } } });
      await tx.notification.deleteMany({ where: { userId: { in: userIds } } });
      await tx.user.deleteMany({ where: { id: { in: userIds } } });
    }
    await tx.vendor.delete({ where: { id: vendorId } });
  }

  async listCategories(user: AuthContext) {
    const rows = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.vendorCategory.findMany({
        where: { organizationId: user.organizationId },
        orderBy: { name: "asc" },
        include: { _count: { select: { vendors: { where: { vendor: ACTIVE_CONTRACTOR } } } } },
      }),
    );
    return { data: rows };
  }

  async createCategory(user: AuthContext, body: unknown) {
    const input = z.object({ name: z.string().trim().min(2).max(80) }).parse(body);
    const name = input.name.replace(/\s+/g, " ");
    const category = await this.tenant.transaction(user.organizationId, async (tx) => {
      const existing = await tx.vendorCategory.findFirst({
        where: { organizationId: user.organizationId, name: { equals: name, mode: "insensitive" } },
      });
      if (existing) throw new ConflictException("That category already exists.");
      const created = await tx.vendorCategory.create({ data: { organizationId: user.organizationId, name } });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "category.created",
        resourceType: "vendor_category",
        resourceId: created.id,
        newValue: { name },
      });
      return created;
    });
    return { data: category };
  }

  async updateCategory(user: AuthContext, id: string, body: unknown) {
    const input = z.object({ name: z.string().trim().min(2).max(80) }).parse(body);
    const name = input.name.replace(/\s+/g, " ");
    const category = await this.tenant.transaction(user.organizationId, async (tx) => {
      const current = await tx.vendorCategory.findFirst({ where: { id, organizationId: user.organizationId } });
      if (!current) throw new NotFoundException();
      const existing = await tx.vendorCategory.findFirst({
        where: { organizationId: user.organizationId, name: { equals: name, mode: "insensitive" }, NOT: { id } },
      });
      if (existing) throw new ConflictException("That category already exists.");
      const updated = await tx.vendorCategory.update({ where: { id }, data: { name } });
      const links = await tx.vendorCategoryLink.findMany({
        where: { organizationId: user.organizationId, categoryId: id },
        select: { vendorId: true },
      });
      await refreshCategoryLabels(tx, user.organizationId, links.map((link) => link.vendorId));
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "category.updated",
        resourceType: "vendor_category",
        resourceId: id,
        previousValue: { name: current.name },
        newValue: { name },
      });
      return updated;
    });
    return { data: category };
  }

  async deleteCategory(user: AuthContext, id: string) {
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const category = await tx.vendorCategory.findFirst({ where: { id, organizationId: user.organizationId } });
      if (!category) throw new NotFoundException();
      const links = await tx.vendorCategoryLink.findMany({ where: { organizationId: user.organizationId, categoryId: id }, select: { vendorId: true } });
      await tx.vendorCategory.delete({ where: { id } });
      await refreshCategoryLabels(tx, user.organizationId, links.map((link) => link.vendorId));
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "category.deleted",
        resourceType: "vendor_category",
        resourceId: id,
        newValue: { name: category.name },
      });
    });
    return { data: { deleted: true } };
  }

  private async applyCategories(
    tx: Prisma.TransactionClient,
    organizationId: string,
    vendorId: string,
    input: { categoryIds?: string[]; category?: string },
  ) {
    try {
      if (input.categoryIds) {
        await assignVendorCategories(tx, organizationId, vendorId, input.categoryIds);
        return;
      }
      await assignVendorCategoryNames(tx, organizationId, vendorId, (input.category ?? "").split(","));
    } catch (error) {
      if (error instanceof UnknownCategoryError) throw new NotFoundException(error.message);
      throw error;
    }
  }

  async listExhibitions(user: AuthContext) {
    const rows = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.exhibition.findMany({
        where: { organizationId: user.organizationId, status: { not: "ARCHIVED" } },
        orderBy: [{ createdAt: "desc" }, { startsAt: "desc" }],
        include: {
          _count: {
            select: {
              vendors: { where: { vendor: ACTIVE_CONTRACTOR } },
              assignments: { where: { vendor: ACTIVE_CONTRACTOR } },
            },
          },
        },
      }),
    );
    return { data: rows };
  }

  async getExhibition(user: AuthContext, id: string) {
    if (!z.string().uuid().safeParse(id).success) throw new NotFoundException();
    const loaded = await this.tenant.transaction(user.organizationId, async (tx) => {
      const exhibition = await tx.exhibition.findFirst({ where: { id, organizationId: user.organizationId } });
      if (!exhibition) return null;
      const [links, assignments] = await Promise.all([
        tx.vendorExhibition.findMany({
          where: { organizationId: user.organizationId, exhibitionId: id, vendor: ACTIVE_CONTRACTOR },
          select: { vendor: { select: vendorPreview } },
        }),
        tx.formAssignment.findMany({
          where: { organizationId: user.organizationId, exhibitionId: id, vendor: ACTIVE_CONTRACTOR, status: { not: "REVOKED" } },
          orderBy: { updatedAt: "desc" },
          select: {
            id: true,
            status: true,
            submittedAt: true,
            createdAt: true,
            updatedAt: true,
            vendor: { select: vendorPreview },
            vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            formVersion: { select: { versionNumber: true, schema: true, template: { select: { name: true } } } },
            submission: {
              select: {
                revisions: {
                  orderBy: { revisionNumber: "desc" },
                  take: 1,
                  select: { data: true, createdAt: true },
                },
              },
            },
          },
        }),
      ]);
      return { exhibition, links, assignments };
    });
    if (!loaded) throw new NotFoundException();

    const vendors = new Map<
      string,
      { vendor: VendorPreview; forms: ReturnType<typeof formProgress>[]; lastActivityAt: number }
    >();
    for (const link of loaded.links) {
      vendors.set(link.vendor.id, {
        vendor: link.vendor,
        forms: [],
        lastActivityAt: link.vendor.updatedAt.getTime(),
      });
    }
    for (const assignment of loaded.assignments) {
      const progress = formProgress(assignment);
      const current = vendors.get(assignment.vendor.id) ?? {
        vendor: assignment.vendor,
        forms: [],
        lastActivityAt: assignment.vendor.updatedAt.getTime(),
      };
      current.forms.push(progress);
      current.lastActivityAt = Math.max(current.lastActivityAt, progress.lastActivityAt.getTime());
      vendors.set(assignment.vendor.id, current);
    }

    return {
      data: {
        id: loaded.exhibition.id,
        name: loaded.exhibition.name,
        code: loaded.exhibition.code,
        venue: loaded.exhibition.venue,
        description: loaded.exhibition.description,
        startsAt: loaded.exhibition.startsAt,
        endsAt: loaded.exhibition.endsAt,
        status: loaded.exhibition.status,
        // Most recently uploaded / updated contractors first (Check Answers–style activity).
        vendors: [...vendors.values()]
          .map((entry) => {
            const primaryStand =
              entry.forms.find((form) => form.stand.standNumber || form.stand.sponsorCompanyName)?.stand ?? null;
            return {
              ...entry.vendor,
              standNumber: primaryStand?.standNumber || entry.vendor.standNumber || "",
              sponsorCompanyName: primaryStand?.sponsorCompanyName || entry.vendor.sponsorCompanyName || "",
              lastActivityAt: new Date(entry.lastActivityAt),
              forms: entry.forms.sort((left, right) => {
                const revoked = Number(left.status === "REVOKED") - Number(right.status === "REVOKED");
                if (revoked) return revoked;
                return right.lastActivityAt.getTime() - left.lastActivityAt.getTime();
              }),
            };
          })
          .sort((left, right) => {
            const byActivity = right.lastActivityAt.getTime() - left.lastActivityAt.getTime();
            if (byActivity) return byActivity;
            return left.companyName.localeCompare(right.companyName);
          }),
      },
    };
  }

  async saveExhibition(user: AuthContext, body: unknown, id?: string) {
    const input = exhibitionSchema.parse(body);
    if (new Date(input.endsAt) < new Date(input.startsAt)) throw new ConflictException("The exhibition end is before the start.");
    const saved = await this.tenant.transaction(user.organizationId, async (tx) => {
      const data = {
        name: formatBrandName(input.name) || input.name,
        code: input.code,
        venue: input.venue ?? "",
        description: formatBrandName(input.description) || input.description || "",
        startsAt: new Date(input.startsAt),
        endsAt: new Date(input.endsAt),
        status: input.status ?? "DRAFT",
      };
      let exhibition;
      if (id) {
        const existing = await tx.exhibition.findFirst({ where: { id, organizationId: user.organizationId, status: { not: "ARCHIVED" } } });
        if (!existing) throw new NotFoundException();
        exhibition = await tx.exhibition.update({ where: { id }, data });
      } else {
        exhibition = await tx.exhibition.create({ data: { ...data, organizationId: user.organizationId } });
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: id ? "exhibition.updated" : "exhibition.created",
        resourceType: "exhibition",
        resourceId: exhibition.id,
      });
      return exhibition;
    });
    return { data: saved };
  }

  async archiveExhibitions(user: AuthContext, body: unknown) {
    const input = z.object({ ids: z.array(z.string().uuid()).min(1).max(50) }).parse(body);
    const archived = await this.tenant.transaction(user.organizationId, async (tx) => {
      const exhibitions = await tx.exhibition.findMany({
        where: { organizationId: user.organizationId, id: { in: input.ids }, status: { not: "ARCHIVED" } },
      });
      for (const exhibition of exhibitions) {
        await tx.formAssignment.updateMany({
          where: {
            organizationId: user.organizationId,
            exhibitionId: exhibition.id,
            status: {
              in: ["INVITED", "IN_PROGRESS", "SUBMITTED_PENDING_REVIEW", "CORRECTION_REQUESTED", "RESUBMITTED_PENDING_REVIEW"],
            },
          },
          data: { status: "REVOKED" },
        });
        await tx.exhibition.update({ where: { id: exhibition.id }, data: { status: "ARCHIVED" } });
        await this.audit.record(tx, {
          organizationId: user.organizationId,
          actorId: user.id,
          actorRole: user.roles.join(","),
          action: "exhibition.archived",
          resourceType: "exhibition",
          resourceId: exhibition.id,
          newValue: { code: exhibition.code, name: exhibition.name },
        });
      }
      return exhibitions.length;
    });
    return { data: { archived } };
  }

  async listForms(user: AuthContext) {
    const rows = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.formTemplate.findMany({
        where: { organizationId: user.organizationId, archivedAt: null },
        include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
        orderBy: { updatedAt: "desc" },
      }),
    );
    return { data: rows };
  }

  async getForm(user: AuthContext, id: string) {
    const form = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.formTemplate.findFirst({
        where: { id, organizationId: user.organizationId },
        include: { versions: { orderBy: { versionNumber: "desc" } } },
      }),
    );
    if (!form || form.archivedAt) throw new NotFoundException();
    return { data: form };
  }

  async archiveForms(user: AuthContext, body: unknown) {
    const input = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) }).parse(body);
    const archived = await this.tenant.transaction(user.organizationId, async (tx) => {
      const forms = await tx.formTemplate.findMany({
        where: { organizationId: user.organizationId, id: { in: input.ids }, archivedAt: null },
      });
      for (const form of forms) {
        const open = await tx.formAssignment.findMany({
          where: {
            organizationId: user.organizationId,
            formVersion: { templateId: form.id },
            status: { in: ["INVITED", "IN_PROGRESS", "CORRECTION_REQUESTED"] },
          },
          select: { id: true, status: true },
        });
        for (const assignment of open) {
          assertTransition(assignment.status, "REVOKED");
          await tx.formAssignment.update({
            where: { id: assignment.id },
            data: { status: "REVOKED", lockVersion: { increment: 1 } },
          });
          await tx.invitation.updateMany({
            where: { assignmentId: assignment.id, usedAt: null, revokedAt: null },
            data: { revokedAt: new Date() },
          });
        }
        await tx.formTemplate.update({ where: { id: form.id }, data: { archivedAt: new Date() } });
        await this.audit.record(tx, {
          organizationId: user.organizationId,
          actorId: user.id,
          actorRole: user.roles.join(","),
          action: "form.archived",
          resourceType: "form_template",
          resourceId: form.id,
          newValue: { name: form.name, closedAssignments: open.length },
        });
      }
      return forms.length;
    });
    return { data: { archived } };
  }

  async createForm(user: AuthContext, body: unknown) {
    const input = templateSchema.parse(body);
    const schema = input.schema ?? emptySchema();
    const created = await this.tenant.transaction(user.organizationId, async (tx) => {
      const form = await tx.formTemplate.create({
        data: {
          organizationId: user.organizationId,
          name: input.name,
          description: input.description ?? "",
          scope: input.scope,
          exhibitionId: input.exhibitionId ?? null,
          vendorId: input.vendorId ?? null,
          draftSchema: schema as unknown as Prisma.InputJsonValue,
          createdById: user.id,
        },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "form.created",
        resourceType: "form_template",
        resourceId: form.id,
      });
      return form;
    });
    return { data: created };
  }

  async updateDraft(user: AuthContext, id: string, body: unknown) {
    const input = z.object({
      name: z.string().min(2).max(200).optional(),
      description: z.string().max(4000).optional(),
      scope: z.enum(["GLOBAL", "EXHIBITION", "VENDOR"]).optional(),
      exhibitionId: z.string().uuid().nullable().optional(),
      vendorId: z.string().uuid().nullable().optional(),
      schema: formSchemaDefinition,
    }).parse(body);
    const updated = await this.tenant.transaction(user.organizationId, async (tx) => {
      const existing = await tx.formTemplate.findFirst({ where: { id, organizationId: user.organizationId, archivedAt: null } });
      if (!existing) throw new NotFoundException();
      return tx.formTemplate.update({
        where: { id },
        data: {
          name: input.name ?? existing.name,
          description: input.description ?? existing.description,
          scope: input.scope ?? existing.scope,
          exhibitionId: input.exhibitionId === undefined ? existing.exhibitionId : input.exhibitionId,
          vendorId: input.vendorId === undefined ? existing.vendorId : input.vendorId,
          draftSchema: input.schema as unknown as Prisma.InputJsonValue,
        },
      });
    });
    return { data: updated };
  }

  async publish(user: AuthContext, id: string) {
    const version = await this.tenant.transaction(user.organizationId, async (tx) => {
      const form = await tx.formTemplate.findFirst({ where: { id, organizationId: user.organizationId, archivedAt: null } });
      if (!form) throw new NotFoundException();
      const schema = formSchemaDefinition.parse(form.draftSchema);
      if (!schema.fields.some((field) => field.type !== "heading" && field.type !== "info")) {
        throw new ConflictException("Add at least one input field before publishing.");
      }
      const keys = new Set<string>();
      for (const field of schema.fields) {
        if (keys.has(field.key)) throw new ConflictException(`The internal key ${field.key} is used more than once.`);
        keys.add(field.key);
      }
      const assetIds = reuploadAssetIds(schema.fields);
      if (assetIds.length) {
        const found = await tx.formAsset.findMany({
          where: { organizationId: user.organizationId, id: { in: assetIds } },
          select: { id: true },
        });
        if (found.length !== new Set(assetIds).size) throw new ConflictException("One of the download files is missing. Upload it again.");
      }
      const latest = await tx.formVersion.findFirst({ where: { templateId: id }, orderBy: { versionNumber: "desc" } });
      const created = await tx.formVersion.create({
        data: {
          organizationId: user.organizationId,
          templateId: id,
          versionNumber: (latest?.versionNumber ?? 0) + 1,
          schema: schema as unknown as Prisma.InputJsonValue,
          checksum: createHash("sha256").update(JSON.stringify(schema)).digest("hex"),
          publishedById: user.id,
        },
      });
      await tx.formTemplate.update({ where: { id }, data: { status: "PUBLISHED" } });
      const open = await tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          status: { in: ["INVITED", "IN_PROGRESS"] },
          formVersion: { templateId: id },
          NOT: { formVersionId: created.id },
        },
        select: { id: true, vendorId: true, exhibitionId: true, vendorStandId: true },
      });
      for (const assignment of open) {
        const clash = await tx.formAssignment.findFirst({
          where: {
            organizationId: user.organizationId,
            vendorId: assignment.vendorId,
            exhibitionId: assignment.exhibitionId,
            formVersionId: created.id,
            vendorStandId: assignment.vendorStandId,
            status: { not: "REVOKED" },
            NOT: { id: assignment.id },
          },
          select: { id: true },
        });
        if (clash) continue;
        await tx.formAssignment.update({ where: { id: assignment.id }, data: { formVersionId: created.id } });
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "form.published",
        resourceType: "form_version",
        resourceId: created.id,
        newValue: { templateId: id, versionNumber: created.versionNumber },
      });
      return created;
    });
    return { data: version };
  }

  async duplicate(user: AuthContext, id: string) {
    const copy = await this.tenant.transaction(user.organizationId, async (tx) => {
      const form = await tx.formTemplate.findFirst({ where: { id, organizationId: user.organizationId } });
      if (!form) throw new NotFoundException();
      return tx.formTemplate.create({
        data: {
          organizationId: user.organizationId,
          name: `${form.name} copy`,
          description: form.description,
          scope: form.scope,
          exhibitionId: form.exhibitionId,
          vendorId: form.vendorId,
          draftSchema: form.draftSchema as object,
          createdById: user.id,
        },
      });
    });
    return { data: copy };
  }

  async compare(user: AuthContext, leftId: string, rightId: string) {
    const versions = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.formVersion.findMany({ where: { organizationId: user.organizationId, id: { in: [leftId, rightId] } } }),
    );
    if (versions.length !== 2) throw new NotFoundException();
    const left = versions.find((version) => version.id === leftId);
    const right = versions.find((version) => version.id === rightId);
    return { data: { left, right } };
  }

  async uploadAsset(
    user: AuthContext,
    templateId: string,
    file: { buffer: Buffer; originalname: string; mimetype: string; size: number } | undefined,
  ) {
    if (!file?.buffer?.length) throw new ConflictException("Choose a file to upload.");

    const limit = await this.tenant.transaction(user.organizationId, async (tx) => {
      const organization = await tx.organization.findUnique({ where: { id: user.organizationId }, select: { settings: true } });
      return effectiveSettings(parseStored(organization?.settings)).maxUploadBytes;
    });
    if (file.size > limit) throw new ConflictException("The file is larger than the allowed limit.");
    const filename = prepareUploadFilename(file.originalname, file.buffer, file.mimetype || "");
    const mimeType = mimeForFilename(filename, file.mimetype || "");
    const scan = await scanBuffer(file.buffer, filename, mimeType, { host: env().CLAMAV_HOST, port: env().CLAMAV_PORT });
    if (!scan.clean) throw new ConflictException(scan.details || "This file was rejected.");
    const assetId = randomUUID();
    const storageKey = `org/${user.organizationId}/forms/${templateId}/${assetId}`;
    const saved = await this.tenant.transaction(user.organizationId, async (tx) => {
      const form = await tx.formTemplate.findFirst({ where: { id: templateId, organizationId: user.organizationId, archivedAt: null } });
      if (!form) throw new NotFoundException();
      try {
        await this.storage.put(user.organizationId, storageKey, file.buffer, mimeType);
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Storage failed.";
        throw new ConflictException(`The file could not be stored. ${reason}`);
      }
      const asset = await tx.formAsset.create({
        data: {
          id: assetId,
          organizationId: user.organizationId,
          templateId,
          storageKey,
          filename,
          mimeType,
          sizeBytes: file.size,
          checksum: createHash("sha256").update(file.buffer).digest("hex"),
          uploadedById: user.id,
        },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "form.asset_uploaded",
        resourceType: "form_asset",
        resourceId: asset.id,
        newValue: { templateId, filename, size: file.size },
      });
      return asset;
    });
    return { data: { id: saved.id, filename: saved.filename } };
  }

  async listRegistrationLinks(user: AuthContext) {
    const origin = env().WEB_ORIGIN.replace(/\/$/, "");
    const rows = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.registrationLink.findMany({
        where: { organizationId: user.organizationId },
        include: {
          exhibition: { select: { id: true, name: true, code: true, status: true } },
          formVersion: {
            select: {
              id: true,
              versionNumber: true,
              template: { select: { id: true, name: true, status: true } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
    );
    return {
      data: rows.map((row) => ({
        id: row.id,
        active: row.active,
        expiresAt: row.expiresAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
        exhibition: row.exhibition,
        formVersion: row.formVersion,
        link: `${origin}/register/${row.token}`,
      })),
    };
  }

  async createRegistrationLink(user: AuthContext, body: unknown) {
    const input = z
      .object({
        exhibitionId: z.string().uuid(),
        formVersionId: z.string().uuid(),
        regenerate: z.boolean().optional(),
      })
      .parse(body);
    const origin = env().WEB_ORIGIN.replace(/\/$/, "");
    const created = await this.tenant.transaction(user.organizationId, async (tx) => {
      const [exhibition, version] = await Promise.all([
        tx.exhibition.findFirst({ where: { id: input.exhibitionId, organizationId: user.organizationId } }),
        tx.formVersion.findFirst({
          where: { id: input.formVersionId, organizationId: user.organizationId },
          include: { template: true },
        }),
      ]);
      if (!exhibition) throw new NotFoundException("Exhibition was not found.");
      if (!version || version.template.archivedAt || version.template.status !== "PUBLISHED") {
        throw new ConflictException("Choose a published form version.");
      }
      const existing = await tx.registrationLink.findUnique({
        where: {
          organizationId_exhibitionId_formVersionId: {
            organizationId: user.organizationId,
            exhibitionId: input.exhibitionId,
            formVersionId: input.formVersionId,
          },
        },
      });
      const token = existing && !input.regenerate ? existing.token : randomToken();
      const link = existing
        ? await tx.registrationLink.update({
            where: { id: existing.id },
            data: {
              token,
              active: true,
              createdById: user.id,
              ...(input.regenerate ? { expiresAt: null } : {}),
            },
            include: {
              exhibition: { select: { id: true, name: true, code: true } },
              formVersion: {
                select: { id: true, versionNumber: true, template: { select: { id: true, name: true } } },
              },
            },
          })
        : await tx.registrationLink.create({
            data: {
              organizationId: user.organizationId,
              exhibitionId: input.exhibitionId,
              formVersionId: input.formVersionId,
              token,
              active: true,
              createdById: user.id,
            },
            include: {
              exhibition: { select: { id: true, name: true, code: true } },
              formVersion: {
                select: { id: true, versionNumber: true, template: { select: { id: true, name: true } } },
              },
            },
          });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: existing ? (input.regenerate ? "registration_link.regenerated" : "registration_link.reactivated") : "registration_link.created",
        resourceType: "registration_link",
        resourceId: link.id,
        newValue: { exhibitionId: link.exhibitionId, formVersionId: link.formVersionId },
      });
      return link;
    });
    return {
      data: {
        id: created.id,
        active: created.active,
        exhibition: created.exhibition,
        formVersion: created.formVersion,
        link: `${origin}/register/${created.token}`,
      },
    };
  }

  async setRegistrationLinkActive(user: AuthContext, id: string, body: unknown) {
    const input = z.object({ active: z.boolean() }).parse(body);
    const origin = env().WEB_ORIGIN.replace(/\/$/, "");
    const updated = await this.tenant.transaction(user.organizationId, async (tx) => {
      const existing = await tx.registrationLink.findFirst({ where: { id, organizationId: user.organizationId } });
      if (!existing) throw new NotFoundException();
      const link = await tx.registrationLink.update({
        where: { id },
        data: { active: input.active },
        include: {
          exhibition: { select: { id: true, name: true, code: true } },
          formVersion: {
            select: { id: true, versionNumber: true, template: { select: { id: true, name: true } } },
          },
        },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: input.active ? "registration_link.activated" : "registration_link.deactivated",
        resourceType: "registration_link",
        resourceId: link.id,
      });
      return link;
    });
    return {
      data: {
        id: updated.id,
        active: updated.active,
        exhibition: updated.exhibition,
        formVersion: updated.formVersion,
        link: `${origin}/register/${updated.token}`,
      },
    };
  }

  async deleteRegistrationLink(user: AuthContext, id: string) {
    await this.tenant.transaction(user.organizationId, async (tx) => {
      const existing = await tx.registrationLink.findFirst({ where: { id, organizationId: user.organizationId } });
      if (!existing) throw new NotFoundException();
      await tx.registrationLink.delete({ where: { id } });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "registration_link.deleted",
        resourceType: "registration_link",
        resourceId: id,
        newValue: {
          exhibitionId: existing.exhibitionId,
          formVersionId: existing.formVersionId,
        },
      });
    });
    return { data: { deleted: true } };
  }

  async readAsset(user: AuthContext, id: string) {
    const asset = await this.tenant.transaction(user.organizationId, async (tx) => {
      const found = await tx.formAsset.findFirst({ where: { id, organizationId: user.organizationId } });
      if (!found) throw new NotFoundException();
      if (user.vendorId) {
        const assignments = await tx.formAssignment.findMany({
          where: { organizationId: user.organizationId, vendorId: user.vendorId },
          select: { formVersion: { select: { schema: true } } },
        });
        if (!assignments.some((assignment) => schemaReferencesAsset(assignment.formVersion.schema, id))) throw new NotFoundException();
      } else if (![PERMISSIONS.formsRead, PERMISSIONS.formsWrite, PERMISSIONS.documentsRead].some((permission) => user.permissions.includes(permission))) {
        throw new ForbiddenException("You do not have permission for this action.");
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "form.asset_downloaded",
        resourceType: "form_asset",
        resourceId: id,
      });
      return found;
    });
    const bytes = await this.storage.get(user.organizationId, asset.storageKey);
    const mimeType = asset.mimeType === "image/svg+xml" ? "application/octet-stream" : asset.mimeType || "application/octet-stream";
    return { bytes, filename: asset.filename.replace(/["\r\n]/g, ""), mimeType };
  }
}

function reuploadAssetIds(fields: FormField[]): string[] {
  const ids: string[] = [];
  for (const field of fields) {
    if (field.type === "reupload") {
      if (!field.template?.assetId) throw new ConflictException(`${field.label} needs a file for vendors to download.`);
      ids.push(field.template.assetId);
    }
    if (field.children?.length) ids.push(...reuploadAssetIds(field.children));
  }
  return ids;
}

function schemaReferencesAsset(schema: unknown, assetId: string) {
  const parsed = formSchemaDefinition.safeParse(schema);
  if (!parsed.success) return false;
  const walk = (fields: FormField[]): boolean =>
    fields.some((field) => (field.type === "reupload" && field.template?.assetId === assetId) || (field.children ? walk(field.children) : false));
  return walk(parsed.data.fields);
}

function emptySchema(): FormSchemaDefinition {
  return {
    sections: [{ id: randomUUID(), title: "General", description: "", order: 0 }],
    fields: [],
  };
}

function boundedLimit(value?: string) {
  return Math.min(Number(value ?? 25) || 25, 100);
}

function page<T extends { createdAt: Date; id: string }>(rows: T[], limit: number) {
  const slice = rows.slice(0, limit);
  const last = slice.at(-1);
  return { data: slice, nextCursor: rows.length > limit && last ? encodeCursor(last.createdAt, last.id) : null };
}
