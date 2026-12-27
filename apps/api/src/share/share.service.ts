import { ConflictException, GoneException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { formSchemaDefinition } from "@vmp/shared";
import { z } from "zod";
import { AuditService } from "../audit/audit.service";
import type { AuthContext } from "../common/auth";
import { decryptString, encryptString, randomToken, sha256 } from "../common/crypto";
import { assertRateLimit } from "../common/http";
import { latestDocumentsByAssignmentField, parseSchema, withLatestFileAnswers } from "../common/latest-files";
import { env } from "../config/env";
import { isPreviewableMime, mimeForFilename } from "../documents/scan";
import { fileRefs } from "../platform/review-export";
import { TenantService, type Tx } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";

const createSchema = z.object({
  days: z.number().int().min(1).max(90).default(7),
  label: z.string().trim().max(120).default(""),
});

const SHAREABLE = ["AVAILABLE"] as const;

/** The name of a shared link: "Sponsor_Stand number_Contractor name". */
export function shareLinkName(vendor: {
  sponsorCompanyName: string;
  standNumber: string;
  contactName: string;
  companyName: string;
}) {
  const parts = [vendor.sponsorCompanyName, vendor.standNumber, vendor.contactName || vendor.companyName]
    .map((part) => part.replace(/[\\/\r\n]+/g, " ").replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return parts.join("_");
}

/**
 * Read-only links to one submitted form for people who have no account (clients, partners, managers).
 * The link shows the latest submitted answers and the uploaded files, and nothing else.
 */
@Injectable()
export class ShareService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {}

  private url(token: string) {
    return `${env().WEB_ORIGIN.replace(/\/$/, "")}/shared/${token}`;
  }

  private present(link: { id: string; label: string; expiresAt: Date; revokedAt: Date | null; createdAt: Date; lastViewedAt: Date | null; viewCount: number; tokenCipher: string }, name: string) {
    const expired = link.expiresAt.getTime() <= Date.now();
    const status = link.revokedAt ? "REVOKED" : expired ? "EXPIRED" : "ACTIVE";
    let url = "";
    if (status === "ACTIVE") {
      try {
        url = this.url(decryptString(link.tokenCipher));
      } catch {
        url = "";
      }
    }
    return {
      id: link.id,
      name,
      label: link.label,
      status,
      url,
      expiresAt: link.expiresAt,
      createdAt: link.createdAt,
      lastViewedAt: link.lastViewedAt,
      viewCount: link.viewCount,
    };
  }

  async create(user: AuthContext, assignmentId: string, body: unknown) {
    const id = z.string().uuid().parse(assignmentId);
    const input = createSchema.parse(body ?? {});
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const assignment = await tx.formAssignment.findFirst({
        where: { id, organizationId: user.organizationId, status: { not: "REVOKED" }, vendor: { archivedAt: null, hidden: false, status: { not: "ARCHIVED" } } },
        select: {
          id: true,
          vendorId: true,
          vendor: { select: { companyName: true, contactName: true, standNumber: true, sponsorCompanyName: true } },
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          submission: { select: { revisions: { take: 1, select: { id: true } } } },
        },
      });
      if (!assignment) throw new NotFoundException("That form was not found.");
      if (!assignment.submission?.revisions.length) {
        throw new ConflictException("This contractor has not submitted the form yet, so there is nothing to share.");
      }
      const token = randomToken(32);
      const link = await tx.shareLink.create({
        data: {
          organizationId: user.organizationId,
          assignmentId: assignment.id,
          tokenHash: sha256(token),
          tokenCipher: encryptString(token),
          label: input.label,
          expiresAt: new Date(Date.now() + input.days * 24 * 60 * 60 * 1000),
          createdById: user.id,
        },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "share_link.created",
        resourceType: "share_link",
        resourceId: link.id,
        vendorId: assignment.vendorId,
        newValue: { assignmentId: assignment.id, days: input.days, label: input.label },
      });
      return { data: this.present(link, shareLinkName(this.namedVendor(assignment))) };
    });
  }

  async list(user: AuthContext, assignmentId: string) {
    const id = z.string().uuid().parse(assignmentId);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const [links, assignment] = await Promise.all([
        tx.shareLink.findMany({
          where: { organizationId: user.organizationId, assignmentId: id },
          orderBy: { createdAt: "desc" },
          take: 25,
        }),
        tx.formAssignment.findFirst({
          where: { id, organizationId: user.organizationId },
          select: {
            vendor: { select: { companyName: true, contactName: true, standNumber: true, sponsorCompanyName: true } },
            vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          },
        }),
      ]);
      const name = assignment ? shareLinkName(this.namedVendor(assignment)) : "";
      return { data: links.map((link) => this.present(link, name)) };
    });
  }

  async revoke(user: AuthContext, linkId: string) {
    const id = z.string().uuid().parse(linkId);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const link = await tx.shareLink.findFirst({
        where: { id, organizationId: user.organizationId },
        include: {
          assignment: {
            select: {
              vendorId: true,
              vendor: { select: { companyName: true, contactName: true, standNumber: true, sponsorCompanyName: true } },
              vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            },
          },
        },
      });
      if (!link) throw new NotFoundException("That link was not found.");
      const updated = link.revokedAt ? link : await tx.shareLink.update({ where: { id }, data: { revokedAt: new Date() } });
      if (!link.revokedAt) {
        await this.audit.record(tx, {
          organizationId: user.organizationId,
          actorId: user.id,
          actorRole: user.roles.join(","),
          action: "share_link.revoked",
          resourceType: "share_link",
          resourceId: id,
          vendorId: link.assignment.vendorId,
        });
      }
      return { data: this.present(updated, shareLinkName(this.namedVendor(link.assignment))) };
    });
  }

  /** Prefer the stand linked to this form copy; fall back to the joined vendor profile strings. */
  private namedVendor(assignment: {
    vendor: { companyName: string; contactName: string; standNumber: string; sponsorCompanyName: string };
    vendorStand: { standNumber: string; sponsorCompanyName: string } | null;
  }) {
    return {
      companyName: assignment.vendor.companyName,
      contactName: assignment.vendor.contactName,
      standNumber: assignment.vendorStand?.standNumber || assignment.vendor.standNumber,
      sponsorCompanyName: assignment.vendorStand?.sponsorCompanyName || assignment.vendor.sponsorCompanyName,
    };
  }

  /** Finds a link that still works. Anything else gets a plain message that gives nothing away. */
  private async findActive(tx: Tx, token: string, ip: string) {
    assertRateLimit(`share:${ip}`, 600, 10 * 60 * 1000);
    const link = await tx.shareLink.findUnique({ where: { tokenHash: sha256(token) } });
    if (!link) {
      assertRateLimit(`share-miss:${ip}`, 25, 15 * 60 * 1000);
      throw new NotFoundException("This link is not valid. Please ask the sender for a new one.");
    }
    if (link.revokedAt || link.expiresAt.getTime() <= Date.now()) {
      throw new GoneException("This link has expired or was turned off. Please ask the sender for a new one.");
    }
    return link;
  }

  private async latest(tx: Tx, organizationId: string, assignmentId: string) {
    const assignment = await tx.formAssignment.findFirst({
      where: { id: assignmentId, organizationId, status: { not: "REVOKED" } },
      include: {
        vendor: { select: { companyName: true, contactName: true, email: true, phone: true, reference: true, standNumber: true, sponsorCompanyName: true } },
        vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        exhibition: { select: { name: true, venue: true } },
        formVersion: { select: { versionNumber: true, schema: true, template: { select: { name: true } } } },
        submission: { select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true, createdAt: true, revisionNumber: true } } } },
      },
    });
    const revision = assignment?.submission?.revisions[0];
    if (!assignment || !revision) throw new GoneException("This form is no longer available. Please ask the sender for a new link.");
    const raw = revision.data && typeof revision.data === "object" && !Array.isArray(revision.data) ? (revision.data as Record<string, unknown>) : {};
    const schema = parseSchema(assignment.formVersion.schema);
    const values = schema
      ? withLatestFileAnswers(schema, raw, await latestDocumentsByAssignmentField(tx, organizationId, [assignment.id]), assignment.id)
      : raw;
    return { assignment, revision, values };
  }

  /** What a visitor sees: the contractor, the form, every answer and the details of each uploaded file. */
  async view(token: string, ip: string) {
    return this.tenant.unscoped(async (tx) => {
      const link = await this.findActive(tx, token, ip);
      const { assignment, revision, values } = await this.latest(tx, link.organizationId, link.assignmentId);
      const schema = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      if (!schema.success) throw new ConflictException("This form could not be shown.");

      const ids = [...new Set(fileRefs(values).map((ref) => ref.documentId))];
      const documents = ids.length
        ? await tx.document.findMany({
            where: { organizationId: link.organizationId, id: { in: ids }, deletedAt: null, status: { in: [...SHAREABLE] } },
            select: { id: true, versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true, mimeType: true, sizeBytes: true } } },
          })
        : [];
      const files: Record<string, { filename: string; mimeType: string; sizeBytes: number }> = {};
      for (const document of documents) {
        const version = document.versions[0];
        if (version) files[document.id] = { filename: version.filename, mimeType: mimeForFilename(version.filename, version.mimeType), sizeBytes: version.sizeBytes };
      }

      await tx.shareLink.update({ where: { id: link.id }, data: { viewCount: { increment: 1 }, lastViewedAt: new Date() } });
      const named = this.namedVendor(assignment);
      return {
        data: {
          expiresAt: link.expiresAt,
          name: shareLinkName(named),
          note: link.label,
          status: assignment.status,
          submittedAt: assignment.submittedAt ?? revision.createdAt,
          contractor: {
            companyName: assignment.vendor.companyName,
            contactName: assignment.vendor.contactName,
            email: assignment.vendor.email,
            phone: assignment.vendor.phone,
            reference: assignment.vendor.reference,
            standNumber: named.standNumber,
            sponsorCompanyName: named.sponsorCompanyName,
          },
          event: { name: assignment.exhibition.name, venue: assignment.exhibition.venue },
          form: { name: assignment.formVersion.template.name, versionNumber: assignment.formVersion.versionNumber, schema: schema.data },
          values,
          files,
        },
      };
    });
  }

  /** One uploaded file, only if it belongs to the answers on this shared form. */
  async file(token: string, documentId: string, disposition: string | undefined, ip: string) {
    const id = z.string().uuid().safeParse(documentId);
    if (!id.success) throw new NotFoundException();
    const found = await this.tenant.unscoped(async (tx) => {
      const link = await this.findActive(tx, token, ip);
      const { values } = await this.latest(tx, link.organizationId, link.assignmentId);
      if (!fileRefs(values).some((ref) => ref.documentId === id.data)) throw new NotFoundException();
      const document = await tx.document.findFirst({
        where: { id: id.data, organizationId: link.organizationId, deletedAt: null, status: { in: [...SHAREABLE] } },
        include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
      });
      if (!document?.versions[0]) throw new NotFoundException();
      return { organizationId: link.organizationId, version: document.versions[0] };
    });
    const bytes = await this.storage.get(found.organizationId, found.version.storageKey);
    const mime = mimeForFilename(found.version.filename, found.version.mimeType);
    const safeMime = mime === "image/svg+xml" ? "application/octet-stream" : mime;
    const inline = disposition !== "attachment" && isPreviewableMime(safeMime);
    return {
      bytes,
      mimeType: inline ? safeMime : "application/octet-stream",
      filename: found.version.filename.replace(/["\r\n]/g, ""),
      inline,
    };
  }
}
