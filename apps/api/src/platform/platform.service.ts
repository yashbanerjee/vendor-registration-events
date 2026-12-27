import { randomUUID } from "node:crypto";
import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException, UnauthorizedException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { contractorZipDownloadFilename, exportableFields, formatAnswerForExport, formatBrandName, formSchemaDefinition, normalizeStandKey, uniqueStandSponsorTitleRows } from "@vmp/shared";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import nodemailer from "nodemailer";
import { z } from "zod";
import { StorageService } from "../storage/storage.service";
import { cellText, columnTitles, fileRefs, safeSegment, sheetTitle, uniqueName } from "./review-export";
import { approvedDesignStandKeys, buildContractorReport, contractorStatusLabel, DESIGN_RECEIVED, render3dFieldIds } from "./contractor-report";
import { verifiedDesignDocuments } from "../documents/verified-designs";
import { buildContractorDocumentsReport } from "./contractor-documents-report";
import { rowsToXlsx } from "./xlsx-export";
import { buildAnswersWorkbook, groupAnswerFiles, loadReviewAnswers } from "./answers-workbook";
import type { AuthContext } from "../common/auth";
import { decryptString, safeEqualText } from "../common/crypto";
import { env } from "../config/env";
import { hiddenAuditFilter } from "../common/hidden-vendors";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";
import { contractorStandCounts, firstRegisteredStandRows, uniqueContractorStands } from "../common/contractor-stands";
import {
  latestDocumentsByAssignmentField,
  parseSchema,
  withLatestFileAnswers,
} from "../common/latest-files";
import { AuditService } from "../audit/audit.service";
import { listEmailTemplates } from "../jobs/email-catalog";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../jobs/email-templates";
import { graphFailureMessage, graphMailFromSettings, sendGraphMail } from "../jobs/graph-mail";
import { lookupMailAuth } from "../jobs/mail-auth";
import { senderIdentity, transactionalHeaders } from "../jobs/mail-route";
import { smtpSettingsProblem, smtpTransportOptions } from "../jobs/smtp-options";
import { OutboxProcessor } from "../jobs/jobs.service";
import { PrismaService, TenantService } from "../prisma/prisma.service";
import { clientErrorBody, ErrorReportsService } from "./error-reports.service";
import { effectiveSettings, emailSendingBody, emailTemplatesBody, nextEmailSending, nextEmailTemplates, nextStored, parseStored, publicSettings, settingsBody } from "./org-settings";

const formAnswersExportBody = z.object({
  formTemplateId: z.string().uuid(),
  fieldIds: z.array(z.string().uuid()).min(1).max(200),
});

@Injectable()
export class PlatformService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(OutboxProcessor) private readonly processor: OutboxProcessor,
    @Inject(AuditService) private readonly audit: AuditService,
    @Inject(ErrorReportsService) private readonly errors: ErrorReportsService,
    @Inject(StorageService) private readonly storage: StorageService,
  ) {}

  async dashboard(user: AuthContext) {
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const organizationId = user.organizationId;
      const vendorScope = ACTIVE_CONTRACTOR;

      const [
        organization,
        vendorStandRows,
        powerFormsSubmitted,
        formVersions,
        recent,
        deadlines,
        activity,
        grouped,
      ] = await Promise.all([
        tx.organization.findUnique({ where: { id: organizationId }, select: { settings: true } }),
        // Same shape as Contractors list: expand stands, then unique by stand (first-registered wins).
        tx.vendor.findMany({
          where: { organizationId, ...vendorScope },
          select: {
            id: true,
            createdAt: true,
            standNumber: true,
            sponsorCompanyName: true,
            stands: {
              orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
              select: { standNumber: true, sponsorCompanyName: true, createdAt: true },
            },
            assignments: {
              where: { status: { not: "REVOKED" } },
              orderBy: [{ vendorStand: { sortOrder: "asc" } }, { createdAt: "desc" }],
              select: {
                status: true,
                vendorStandId: true,
                vendorStand: { select: { standNumber: true } },
              },
            },
          },
        }),
        tx.exhibitionFormReturn.count({
          where: {
            organizationId,
            status: "SUBMITTED",
            form: { name: { contains: "Power", mode: "insensitive" } },
            vendor: vendorScope,
          },
        }),
        tx.formVersion.findMany({
          where: { organizationId },
          select: { schema: true },
        }),
        tx.formAssignment.findMany({
          where: {
            organizationId,
            submittedAt: { not: null },
            status: {
              in: ["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "CORRECTION_REQUESTED", "APPROVED", "REJECTED"],
            },
            vendor: vendorScope,
          },
          include: {
            vendor: true,
            vendorStand: true,
            formVersion: { include: { template: true } },
          },
          orderBy: { submittedAt: "desc" },
          take: 30,
        }),
        tx.formAssignment.findMany({
          where: {
            organizationId,
            status: { in: ["INVITED", "IN_PROGRESS"] },
            vendor: vendorScope,
            exhibition: { status: { not: "ARCHIVED" } },
          },
          include: {
            vendor: true,
            vendorStand: true,
            exhibition: true,
            formVersion: { include: { template: true } },
          },
          orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
          take: 50,
        }),
        tx.auditLog.findMany({ where: { organizationId, ...(await hiddenAuditFilter(tx, organizationId)) }, orderBy: { createdAt: "desc" }, take: 12 }),
        tx.formAssignment.groupBy({ by: ["status"], where: { organizationId, vendor: vendorScope }, _count: { _all: true } }),
      ]);

      const uniqueStands = uniqueContractorStands(vendorStandRows);
      const standCounts = contractorStandCounts(uniqueStands);
      const contractorsRegistered = standCounts.contractorsRegistered;
      const listedVendorIds = new Set(uniqueStands.map((row) => row.vendorId));

      const renderFieldIds = new Set<string>();
      for (const version of formVersions) {
        const parsed = formSchemaDefinition.safeParse(version.schema);
        if (!parsed.success) continue;
        for (const field of parsed.data.fields) {
          if (field.key === "renders_3d") renderFieldIds.add(field.id);
        }
      }
      const renderDocs =
        renderFieldIds.size === 0
          ? []
          : await tx.document.findMany({
              where: {
                organizationId,
                deletedAt: null,
                status: "AVAILABLE",
                fieldId: { in: [...renderFieldIds] },
                vendor: vendorScope,
              },
              select: {
                vendorId: true,
                vendor: {
                  select: {
                    standNumber: true,
                    stands: { select: { standNumber: true } },
                  },
                },
                assignment: { select: { vendorStand: { select: { standNumber: true } } } },
              },
            });
      const listedRenderDocs = renderDocs.filter((row) => listedVendorIds.has(row.vendorId));
      const renderStandCount = approvedDesignStandKeys(listedRenderDocs).length;

      const actorIds = [...new Set(activity.flatMap((row) => (row.actorId ? [row.actorId] : [])))];
      const actors = actorIds.length
        ? await tx.user.findMany({ where: { id: { in: actorIds } }, select: { id: true, name: true } })
        : [];
      const actorNames = new Map(actors.map((actor) => [actor.id, actor.name]));
      const settings = effectiveSettings(parseStored(organization?.settings));
      const count = (status: string) => grouped.find((row) => row.status === status)?._count._all ?? 0;

      return {
        data: {
          counts: {
            totalSponsors: settings.totalSponsors,
            contractorsRegistered,
            verifiedContractors: standCounts.approved,
            waitingForReview: standCounts.waitingForReview,
            rerequested: standCounts.rerequested,
            formNotStarted: standCounts.notSubmitted,
            powerFormsSubmitted,
            renders3dUploaded: renderStandCount,
            // Kept for older clients / cards.
            vendors: contractorsRegistered,
            invited: count("INVITED"),
            incomplete: count("INVITED") + count("IN_PROGRESS") + count("CORRECTION_REQUESTED"),
            pendingReview: count("SUBMITTED_PENDING_REVIEW") + count("RESUBMITTED_PENDING_REVIEW"),
            corrections: count("CORRECTION_REQUESTED"),
            resubmissions: count("RESUBMITTED_PENDING_REVIEW"),
            approved: count("APPROVED"),
          },
          byStatus: grouped.map((row) => ({ status: row.status, count: row._count._all })),
          recentSubmissions: await (async () => {
            const reviewStatuses = new Set(["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "CORRECTION_REQUESTED"]);
            const listedRecent = recent.filter((row) => listedVendorIds.has(row.vendorId));
            const readable = listedRecent.filter((row) => reviewStatuses.has(row.status));
            const reads = readable.length
              ? await tx.assignmentRead.findMany({
                  where: {
                    organizationId,
                    userId: user.id,
                    assignmentId: { in: readable.map((row) => row.id) },
                  },
                  select: { assignmentId: true, readAt: true },
                })
              : [];
            const readAt = new Map(reads.map((row) => [row.assignmentId, row.readAt.getTime()] as const));
            return listedRecent.map((row) => {
              const seen = readAt.get(row.id);
              const unread = reviewStatuses.has(row.status) && (seen === undefined || seen < row.updatedAt.getTime());
              return {
                id: row.id,
                vendorId: row.vendorId,
                // Prefer this stand copy only — never join every stand into one home-page cell.
                sponsorCompanyName: row.vendorStand?.sponsorCompanyName || "",
                standNumber: row.vendorStand?.standNumber || "",
                contactName: row.vendor.contactName || "",
                companyName: row.vendor.companyName,
                email: row.vendor.email || "",
                phone: row.vendor.phone || "",
                vendor: row.vendor.companyName,
                form: row.formVersion.template.name,
                status: row.status,
                submittedAt: row.submittedAt,
                createdAt: row.createdAt,
                updatedAt: row.updatedAt,
                unread,
              };
            });
          })(),
          deadlines: deadlines.filter((row) => listedVendorIds.has(row.vendorId)).map((row) => ({
            id: row.id,
            vendorId: row.vendorId,
            sponsorCompanyName: row.vendorStand?.sponsorCompanyName || "",
            standNumber: row.vendorStand?.standNumber || "",
            contactName: row.vendor.contactName || "",
            companyName: row.vendor.companyName,
            email: row.vendor.email || "",
            phone: row.vendor.phone || "",
            vendor: row.vendor.companyName,
            exhibition: row.exhibition.name,
            form: row.formVersion.template.name,
            deadline: row.deadline,
            status: row.status,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
          })),
          activity: activity.map((row) => ({
            id: row.id,
            action: row.action,
            resourceType: row.resourceType,
            createdAt: row.createdAt,
            actorName: row.actorId ? (actorNames.get(row.actorId) ?? "Unknown user") : "System",
          })),
        },
      };
    }, { timeout: 40_000, maxWait: 10_000 });
  }

  async search(user: AuthContext, q: string) {
    const query = q.trim();
    if (query.length < 2) return { data: [] };
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const [vendors, exhibitions, forms] = await Promise.all([
        tx.vendor.findMany({
          where: {
            organizationId: user.organizationId,
            ...(user.vendorId ? { id: user.vendorId } : ACTIVE_CONTRACTOR),
            OR: [
              { companyName: { contains: query, mode: "insensitive" } },
              { email: { contains: query, mode: "insensitive" } },
              { reference: { contains: query, mode: "insensitive" } },
              { contactName: { contains: query, mode: "insensitive" } },
              { standNumber: { contains: query, mode: "insensitive" } },
              { sponsorCompanyName: { contains: query, mode: "insensitive" } },
              { stands: { some: { standNumber: { contains: query, mode: "insensitive" } } } },
              { stands: { some: { sponsorCompanyName: { contains: query, mode: "insensitive" } } } },
            ],
          },
          take: 8,
          select: {
            id: true,
            companyName: true,
            reference: true,
            standNumber: true,
            stands: { orderBy: { sortOrder: "asc" }, take: 3, select: { standNumber: true } },
          },
        }),
        user.vendorId
          ? Promise.resolve([])
          : tx.exhibition.findMany({
              where: { organizationId: user.organizationId, name: { contains: query, mode: "insensitive" } },
              take: 5,
            }),
        user.vendorId
          ? Promise.resolve([])
          : tx.formTemplate.findMany({
              where: { organizationId: user.organizationId, name: { contains: query, mode: "insensitive" }, archivedAt: null },
              take: 5,
            }),
      ]);
      return {
        data: [
          ...vendors.map((vendor) => {
            const stands =
              vendor.stands.map((stand) => stand.standNumber).filter(Boolean).join(", ") || vendor.standNumber || "";
            return {
              type: "vendor",
              id: vendor.id,
              label: vendor.companyName,
              hint: [vendor.reference, stands ? `Stand ${stands}` : ""].filter(Boolean).join(" · "),
            };
          }),
          ...exhibitions.map((exhibition) => ({ type: "exhibition", id: exhibition.id, label: exhibition.name, hint: exhibition.code })),
          ...forms.map((form) => ({ type: "form", id: form.id, label: form.name, hint: form.scope })),
        ],
      };
    });
  }

  async notifications(user: AuthContext) {
    const rows = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.notification.findMany({ where: { userId: user.id, organizationId: user.organizationId }, orderBy: { createdAt: "desc" }, take: 30 }),
    );
    return { data: rows };
  }

  async markRead(user: AuthContext, id: string) {
    const result = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.notification.updateMany({ where: { id, userId: user.id, organizationId: user.organizationId }, data: { readAt: new Date() } }),
    );
    if (!result.count) throw new NotFoundException();
    return { data: { read: true } };
  }

  async audits(user: AuthContext, cursor?: string) {
    const rows = await this.tenant.transaction(user.organizationId, async (tx) =>
      tx.auditLog.findMany({
        where: { organizationId: user.organizationId, ...(await hiddenAuditFilter(tx, user.organizationId)) },
        orderBy: { createdAt: "desc" },
        take: 50,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      }),
    );
    return { data: rows, nextCursor: rows.length === 50 ? rows.at(-1)?.id ?? null : null };
  }

  async contractorDocumentsReport(user: AuthContext) {
    return this.tenant.transaction(
      user.organizationId,
      (tx) => buildContractorDocumentsReport(tx, user.organizationId),
      { timeout: 120_000 },
    );
  }

  async report(user: AuthContext, kind: "contractors" | "vendors" | "submissions" | "corrections" | "emails" | "documents") {
    return this.tenant.transaction(user.organizationId, async (tx) => {
      if (kind === "contractors") {
        const org = await tx.organization.findFirst({
          where: { id: user.organizationId },
          select: { name: true },
        });
        const vendors = await tx.vendor.findMany({
          where: { organizationId: user.organizationId, ...ACTIVE_CONTRACTOR },
          orderBy: [{ companyName: "asc" }, { contactName: "asc" }],
          take: 10_000,
          select: {
            contactName: true,
            companyName: true,
            email: true,
            phone: true,
            standNumber: true,
            sponsorCompanyName: true,
            createdAt: true,
            stands: {
              orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
              select: { standNumber: true, sponsorCompanyName: true },
            },
            materialSpecification: {
              select: { id: true, status: true, filename: true, uploadedAt: true, storageKey: true },
            },
          },
        });
        const formVersions = await tx.formVersion.findMany({
          where: { organizationId: user.organizationId },
          select: { schema: true },
        });
        const renderFieldIds = render3dFieldIds(formVersions.map((row) => row.schema));
        const submittedDesigns = renderFieldIds.length
          ? await tx.document.findMany({
              where: {
                organizationId: user.organizationId,
                deletedAt: null,
                status: "AVAILABLE",
                fieldId: { in: renderFieldIds },
                vendor: ACTIVE_CONTRACTOR,
              },
              select: {
                vendor: {
                  select: {
                    standNumber: true,
                    stands: { select: { standNumber: true } },
                  },
                },
                assignment: { select: { vendorStand: { select: { standNumber: true } } } },
              },
            })
          : [];
        const approvedDesigns = await verifiedDesignDocuments(tx, user.organizationId, renderFieldIds);
        const origin = env().WEB_ORIGIN.replace(/\/$/, "");
        const downloadOrigin = /localhost|127\.0\.0\.1/i.test(origin) ? "https://iktva.raa-controldeck.com" : origin;
        const report = await buildContractorReport({
          orgName: org?.name || "Contractor portal",
          vendors,
          submittedStandKeys: approvedDesignStandKeys(submittedDesigns),
          approvedStandKeys: approvedDesignStandKeys(approvedDesigns),
          downloadOrigin,
        });
        return report.buffer;
      }
      if (kind === "vendors") {
        const rows = await tx.vendor.findMany({
          where: { organizationId: user.organizationId, ...ACTIVE_CONTRACTOR },
          orderBy: [{ createdAt: "asc" }, { companyName: "asc" }],
          take: 5000,
          include: {
            stands: {
              orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
              select: { standNumber: true, sponsorCompanyName: true },
            },
          },
        });
        const columns = ["Contractor company name", "Contractor name", "Email", "Mobile number", "Stand number", "Sponsor name", "Status", "Reference", "Country"];
        const expanded = rows.flatMap((row) => {
          const stands =
            row.stands.length > 0
              ? row.stands
              : [{ standNumber: row.standNumber, sponsorCompanyName: row.sponsorCompanyName }];
          return stands.map((stand) => ({
            "Contractor company name": row.companyName,
            "Contractor name": row.contactName,
            Email: row.email,
            "Mobile number": row.phone,
            "Stand number": stand.standNumber || "",
            "Sponsor name": stand.sponsorCompanyName || "",
            Status: row.status,
            Reference: row.reference,
            Country: row.country,
          }));
        });
        const seen = new Set<string>();
        const unique = expanded.filter((row) => {
          const key = normalizeStandKey(String(row["Stand number"] || ""));
          if (!key) return true;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        return rowsToXlsx(unique, columns, "Vendors");
      }
      if (kind === "submissions") {
        const rows = await tx.formAssignment.findMany({
          where: { organizationId: user.organizationId, vendor: ACTIVE_CONTRACTOR },
          include: {
            vendor: {
              include: {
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
        const columns = [
          "Contractor company name",
          "Contractor name",
          "Email",
          "Mobile number",
          "Stand number",
          "Sponsor name",
          "Design received",
          "Status",
          "Deadline",
          "Approved",
        ];
        return rowsToXlsx(
          rows.flatMap((row) => {
            const stands = row.vendorStand
              ? [
                  {
                    standNumber: row.vendorStand.standNumber || "",
                    sponsorCompanyName: row.vendorStand.sponsorCompanyName || "",
                  },
                ]
              : row.vendor.stands.length > 0
                ? row.vendor.stands
                : [
                    {
                      standNumber: row.vendor.standNumber || "",
                      sponsorCompanyName: row.vendor.sponsorCompanyName || "",
                    },
                  ];
            return stands.map((stand) => ({
              "Contractor company name": row.vendor.companyName,
              "Contractor name": row.vendor.contactName,
              Email: row.vendor.email,
              "Mobile number": row.vendor.phone,
              "Stand number": stand.standNumber || "",
              "Sponsor name": stand.sponsorCompanyName || "",
              "Design received": DESIGN_RECEIVED.has(row.status) ? "YES" : "",
              Status: row.status,
              Deadline: row.deadline?.toISOString() ?? "",
              Approved: row.approvedAt?.toISOString() ?? "",
            }));
          }),
          columns,
          "Submissions",
        );
      }
      if (kind === "corrections") {
        const rows = await tx.correctionRequest.findMany({
          where: { organizationId: user.organizationId, submission: { assignment: { vendor: ACTIVE_CONTRACTOR } } },
          include: { fields: true, submission: { include: { assignment: { include: { vendor: true } } } } },
          take: 5000,
        });
        const columns = ["vendor", "status", "fieldId", "note", "createdAt"];
        return rowsToXlsx(
          rows.flatMap((row) =>
            row.fields.map((field) => ({
              vendor: row.submission.assignment.vendor.companyName,
              status: row.status,
              fieldId: field.fieldId,
              note: field.note,
              createdAt: row.createdAt.toISOString(),
            })),
          ),
          columns,
          "Corrections",
        );
      }
      if (kind === "emails") {
        const rows = await tx.emailMessage.findMany({ where: { organizationId: user.organizationId }, orderBy: { createdAt: "desc" }, take: 5000 });
        const columns = ["to", "template", "subject", "status", "attempts", "lastError", "createdAt"];
        return rowsToXlsx(
          rows.map((row) => ({
            to: row.toAddress,
            template: row.template,
            subject: row.subject,
            status: row.status,
            attempts: row.attemptCount,
            lastError: row.lastError,
            createdAt: row.createdAt.toISOString(),
          })),
          columns,
          "Emails",
        );
      }
      const rows = await tx.document.findMany({
        where: { organizationId: user.organizationId, deletedAt: null, vendor: ACTIVE_CONTRACTOR },
        include: { vendor: true, versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
        take: 5000,
      });
      const columns = ["vendor", "filename", "status", "size", "createdAt"];
      return rowsToXlsx(
        rows.map((row) => ({
          vendor: row.vendor.companyName,
          filename: row.versions[0]?.filename ?? "",
          status: row.status,
          size: row.versions[0]?.sizeBytes ?? 0,
          createdAt: row.createdAt.toISOString(),
        })),
        columns,
        "Documents",
      );
    }, { timeout: 60_000, maxWait: 10_000 });
  }

  /** Fields available for a form export picker (latest published version, else latest draft). */
  async formExportFields(user: AuthContext, formTemplateId: string) {
    const id = z.string().uuid().parse(formTemplateId);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const template = await tx.formTemplate.findFirst({
        where: { id, organizationId: user.organizationId, archivedAt: null },
        include: {
          versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 8 },
        },
      });
      if (!template) throw new NotFoundException("Form was not found.");
      const version = template.versions.find((item) => item.publishedAt) ?? template.versions[0];
      if (!version) throw new ConflictException("This form has no versions to export.");
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) throw new ConflictException("This form schema could not be read for export.");
      return {
        data: {
          formTemplateId: template.id,
          formName: template.name,
          formVersionId: version.id,
          versionNumber: version.versionNumber,
          fields: exportableFields(parsed.data),
        },
      };
    });
  }

  /**
   * Excel of vendors assigned to a form: basic contractor details first, then one column per selected field.
   */
  async formAnswersExport(user: AuthContext, body: unknown) {
    const input = formAnswersExportBody.parse(body);
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const template = await tx.formTemplate.findFirst({
        where: { id: input.formTemplateId, organizationId: user.organizationId, archivedAt: null },
        include: {
          versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 20 },
        },
      });
      if (!template) throw new NotFoundException("Form was not found.");
      const version = template.versions.find((item) => item.publishedAt) ?? template.versions[0];
      if (!version) throw new ConflictException("This form has no versions to export.");
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) throw new ConflictException("This form schema could not be read for export.");
      const available = exportableFields(parsed.data);
      const byId = new Map(available.map((field) => [field.id, field]));
      const selected = input.fieldIds
        .map((fieldId) => byId.get(fieldId))
        .filter((field): field is NonNullable<typeof field> => Boolean(field));
      if (!selected.length) throw new BadRequestException("Select at least one field from this form.");

      const labelCounts = new Map<string, number>();
      for (const field of selected) labelCounts.set(field.label, (labelCounts.get(field.label) ?? 0) + 1);
      const detailColumns = [
        "Contractor company name",
        "Contractor name",
        "Email",
        "Mobile number",
        "Stand number",
        "Sponsor name",
        "Design received",
        "Status",
        "Reference",
      ] as const;
      const fieldColumns = selected.map((field) => (labelCounts.get(field.label)! > 1 ? `${field.label} (${field.key})` : field.label));
      const columns = [...detailColumns, ...fieldColumns];

      const assignments = await tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          vendor: ACTIVE_CONTRACTOR,
          formVersion: { templateId: template.id },
        },
        include: {
          vendor: {
            select: {
              companyName: true,
              contactName: true,
              email: true,
              phone: true,
              reference: true,
              standNumber: true,
              sponsorCompanyName: true,
              stands: {
                orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
                select: { standNumber: true, sponsorCompanyName: true },
              },
            },
          },
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          submission: {
            select: {
              revisions: {
                orderBy: { revisionNumber: "desc" },
                take: 1,
                select: { data: true },
              },
            },
          },
        },
        orderBy: [{ vendor: { sponsorCompanyName: "asc" } }, { vendor: { companyName: "asc" } }],
        take: 10_000,
      });

      const latestFiles = await latestDocumentsByAssignmentField(
        tx,
        user.organizationId,
        assignments.map((row) => row.id),
      );
      const schema = parseSchema(version.schema);

      const answerRows = assignments.flatMap((assignment) => {
        const raw = assignment.submission?.revisions[0]?.data;
        const baseValues = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        const values = schema
          ? withLatestFileAnswers(schema, baseValues, latestFiles, assignment.id)
          : baseValues;
        const stands = assignment.vendorStand
          ? [
              {
                standNumber: assignment.vendorStand.standNumber || "",
                sponsorCompanyName: assignment.vendorStand.sponsorCompanyName || "",
              },
            ]
          : assignment.vendor.stands.length > 0
            ? assignment.vendor.stands
            : [
                {
                  standNumber: assignment.vendor.standNumber || "",
                  sponsorCompanyName: assignment.vendor.sponsorCompanyName || "",
                },
              ];
        return stands.map((stand) => ({
          vendor: {
            companyName: assignment.vendor.companyName,
            contactName: assignment.vendor.contactName,
            email: assignment.vendor.email,
            phone: assignment.vendor.phone,
            reference: assignment.vendor.reference,
            standNumber: stand.standNumber,
            sponsorCompanyName: stand.sponsorCompanyName,
          },
          status: assignment.status,
          values,
        }));
      });

      const documentIds = new Set<string>();
      for (const row of answerRows) {
        for (const field of selected) {
          collectDocumentIdsFromAnswer(field.id in row.values ? row.values[field.id] : row.values[field.key], documentIds);
        }
      }

      const fileMeta = new Map<string, { filename: string; storageKey: string }>();
      if (documentIds.size) {
        const documents = await tx.document.findMany({
          where: {
            organizationId: user.organizationId,
            id: { in: [...documentIds] },
            deletedAt: null,
          },
          include: {
            versions: {
              orderBy: { versionNumber: "desc" },
              take: 1,
              select: { filename: true, storageKey: true },
            },
          },
        });
        for (const document of documents) {
          const latest = document.versions[0];
          if (!latest) continue;
          fileMeta.set(document.id, { filename: latest.filename, storageKey: latest.storageKey });
        }
      }

      const origin = env().WEB_ORIGIN.replace(/\/$/, "");
      const rows = answerRows.map((assignment) => {
        const row: Record<string, unknown> = {
          "Contractor company name": assignment.vendor.companyName,
          "Contractor name": assignment.vendor.contactName,
          Email: assignment.vendor.email,
          "Mobile number": assignment.vendor.phone,
          "Stand number": assignment.vendor.standNumber,
          "Sponsor name": assignment.vendor.sponsorCompanyName,
          "Design received": DESIGN_RECEIVED.has(assignment.status) ? "YES" : "",
          Status: assignment.status,
          Reference: assignment.vendor.reference,
        };
        selected.forEach((field, index) => {
          const column = fieldColumns[index]!;
          const value = field.id in assignment.values ? assignment.values[field.id] : assignment.values[field.key];
          row[column] = formatExportAnswer(value, origin, fileMeta);
        });
        return row;
      });

      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "report.form_answers_exported",
        resourceType: "form_template",
        resourceId: template.id,
        newValue: { formName: template.name, fieldCount: selected.length, rowCount: rows.length },
      });

      return rowsToXlsx(rows, columns, "Answers");
    });
  }

  /**
   * One big table for the "Contractor data" page: every contractor, then every field of one form.
   * Answers the contractor has given are filled in; everything else stays empty.
   */
  async contractorTable(user: AuthContext, requestedFormId?: string) {
    const requested = z.string().uuid().safeParse(requestedFormId).success ? requestedFormId : undefined;
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const templates = await tx.formTemplate.findMany({
        where: { organizationId: user.organizationId, archivedAt: null, versions: { some: {} } },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      });
      const forms = templates.map((template) => ({ id: template.id, name: template.name }));
      const vendorRows = await tx.vendor.findMany({
        where: { organizationId: user.organizationId, ...ACTIVE_CONTRACTOR },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 5000,
        select: {
          id: true,
          reference: true,
          companyName: true,
          contactName: true,
          email: true,
          phone: true,
          standNumber: true,
          sponsorCompanyName: true,
          status: true,
          createdAt: true,
          stands: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { standNumber: true, sponsorCompanyName: true },
          },
        },
      });
      if (!templates.length) return { data: { forms, formId: "", formName: "", columns: [], rows: [] as never[] } };

      let formId = requested && templates.some((template) => template.id === requested) ? requested : "";
      if (!formId) {
        // Default to the form most contractors were given.
        const grouped = await tx.formAssignment.groupBy({ by: ["formVersionId"], where: { organizationId: user.organizationId, status: { not: "REVOKED" } }, _count: { _all: true } });
        const versions = grouped.length
          ? await tx.formVersion.findMany({ where: { id: { in: grouped.map((item) => item.formVersionId) } }, select: { id: true, templateId: true } })
          : [];
        const templateOf = new Map(versions.map((version) => [version.id, version.templateId]));
        const totals = new Map<string, number>();
        for (const item of grouped) {
          const templateId = templateOf.get(item.formVersionId);
          if (templateId) totals.set(templateId, (totals.get(templateId) ?? 0) + item._count._all);
        }
        formId = [...totals.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ?? templates[0]!.id;
      }

      const template = await tx.formTemplate.findFirst({
        where: { id: formId, organizationId: user.organizationId },
        include: { versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 20 } },
      });
      const version = template?.versions.find((item) => item.publishedAt) ?? template?.versions[0];
      const parsed = version ? formSchemaDefinition.safeParse(version.schema) : null;
      if (!template || !parsed?.success) throw new ConflictException("This form could not be read.");
      // Stand number and sponsor are shown as the first columns, so they are not repeated as form columns.
      const fields = exportableFields(parsed.data).filter((field) => field.key !== "stand_number" && field.key !== "sponsor_exhibitor_company_name");
      const titles = columnTitles(fields);

      const assignments = await tx.formAssignment.findMany({
        where: {
          organizationId: user.organizationId,
          vendor: ACTIVE_CONTRACTOR,
          status: { not: "REVOKED" },
          formVersion: { templateId: template.id },
        },
        orderBy: { createdAt: "desc" },
        select: {
          vendorId: true,
          status: true,
          formVersion: { select: { schema: true } },
          submission: { select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } } },
        },
        take: 10_000,
      });
      const latest = new Map<string, (typeof assignments)[number]>();
      for (const assignment of assignments) if (!latest.has(assignment.vendorId)) latest.set(assignment.vendorId, assignment);

      const documentIds = new Set<string>();
      for (const assignment of latest.values()) for (const ref of fileRefs(assignment.submission?.revisions[0]?.data)) documentIds.add(ref.documentId);
      const names = new Map<string, string>();
      if (documentIds.size) {
        const documents = await tx.document.findMany({
          where: { organizationId: user.organizationId, id: { in: [...documentIds] }, deletedAt: null },
          select: { id: true, versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true } } },
        });
        for (const document of documents) if (document.versions[0]) names.set(document.id, document.versions[0].filename);
      }

      const rows = vendorRows.flatMap((vendor) => {
        const assignment = latest.get(vendor.id);
        const raw = assignment?.submission?.revisions[0]?.data;
        const values = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        const own = assignment ? formSchemaDefinition.safeParse(assignment.formVersion.schema) : null;
        const idByKey = new Map(own?.success ? own.data.fields.map((field) => [field.key, field.id]) : []);
        const valueOf = (field: { id: string; key: string }) => {
          const ownId = idByKey.get(field.key);
          return field.id in values ? values[field.id] : ownId && ownId in values ? values[ownId] : values[field.key];
        };
        const answers: Record<string, string> = {};
        for (const field of fields) {
          const text = cellText(valueOf(field), names);
          if (text) answers[field.id] = text;
        }
        // The saved profile wins; an answer typed into the form fills a gap for older accounts.
        const typed = (key: string) => {
          const field = parsed.data.fields.find((candidate) => candidate.key === key);
          return field ? cellText(valueOf(field), names) : "";
        };
        const standList =
          vendor.stands.length > 0
            ? vendor.stands.map((stand) => ({
                standNumber: stand.standNumber,
                sponsorCompanyName: stand.sponsorCompanyName,
              }))
            : (() => {
                const stands = (vendor.standNumber || "")
                  .split(/[;,]/)
                  .map((part) => part.trim())
                  .filter(Boolean);
                const sponsors = (vendor.sponsorCompanyName || "")
                  .split(/[;,]/)
                  .map((part) => part.trim())
                  .filter(Boolean);
                if (!stands.length) {
                  return [{ standNumber: "", sponsorCompanyName: sponsors[0] || typed("sponsor_exhibitor_company_name") }];
                }
                return stands.map((standNumber, index) => ({
                  standNumber,
                  sponsorCompanyName: sponsors[index] ?? sponsors[0] ?? typed("sponsor_exhibitor_company_name"),
                }));
              })();
        return standList.map((stand) => ({
          vendorId: vendor.id,
          reference: vendor.reference,
          status: vendor.status,
          formStatus: assignment?.status ?? "",
          sponsor: stand.sponsorCompanyName || typed("sponsor_exhibitor_company_name"),
          standNumber: stand.standNumber || typed("stand_number"),
          contractorName: vendor.contactName,
          companyName: vendor.companyName,
          email: vendor.email,
          phone: vendor.phone,
          createdAt: vendor.createdAt,
          answers,
        }));
      });
      const uniqueRows = firstRegisteredStandRows(rows).map(({ createdAt: _createdAt, ...row }) => row);

      return {
        data: {
          forms,
          formId: template.id,
          formName: template.name,
          columns: fields.map((field, index) => ({ id: field.id, key: field.key, title: titles[index]!, type: field.type })),
          rows: uniqueRows,
        },
      };
    }, { timeout: 30_000, maxWait: 10_000 });
  }

  /**
   * Everything waiting on the "Check answers" screen as one zip:
   *  - answers.xlsx: one sheet per form, field names in the first row, one row per vendor below it
   *    (file fields show the uploaded file name; unanswered fields stay empty)
   *  - files/<vendor>/<file>: every file the vendors uploaded
   * With an assignment id, only that one contractor's form is exported.
   */
  async reviewQueueExport(
    user: AuthContext,
    assignmentId?: string,
    assignmentIds?: string[],
  ): Promise<{ filename: string; bytes: Buffer }> {
    const single = assignmentId === undefined ? undefined : z.string().uuid().parse(assignmentId);
    const selectedIds =
      assignmentIds === undefined
        ? undefined
        : z.array(z.string().uuid()).min(1).max(500).parse(assignmentIds);
    const data = await this.tenant.transaction(user.organizationId, async (tx) => {
      const assignments = await tx.formAssignment.findMany({
        where: single
          ? { organizationId: user.organizationId, id: single, status: { not: "REVOKED" }, vendor: ACTIVE_CONTRACTOR }
          : selectedIds
            ? {
                organizationId: user.organizationId,
                id: { in: selectedIds },
                status: { not: "REVOKED" },
                vendor: ACTIVE_CONTRACTOR,
              }
            : {
                organizationId: user.organizationId,
                status: { in: ["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "CORRECTION_REQUESTED"] },
                vendor: ACTIVE_CONTRACTOR,
              },
        include: {
          vendor: {
            select: {
              companyName: true,
              contactName: true,
              email: true,
              phone: true,
              reference: true,
              standNumber: true,
              sponsorCompanyName: true,
            },
          },
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          formVersion: { select: { versionNumber: true, schema: true, template: { select: { id: true, name: true } } } },
          submission: { select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } } },
        },
        orderBy: [{ formVersion: { template: { name: "asc" } } }, { vendor: { companyName: "asc" } }],
        take: selectedIds ? Math.min(500, selectedIds.length) : 500,
      });
      if (single && !assignments.length) throw new NotFoundException("That form was not found.");
      if (selectedIds && !assignments.length) throw new NotFoundException("None of those forms could be exported.");
      // Prefer the order of the Check Answers list when exporting a selection.
      const ordered = selectedIds
        ? selectedIds
            .map((id) => assignments.find((row) => row.id === id))
            .filter((row): row is (typeof assignments)[number] => Boolean(row))
        : assignments;
      const documentIds = new Set<string>();
      for (const assignment of ordered) {
        const raw = assignment.submission?.revisions[0]?.data;
        for (const ref of fileRefs(raw)) documentIds.add(ref.documentId);
      }
      // Prefer CURRENT uploads only — replaced/older files stay out of zip downloads.
      const linkedDocs = ordered.length
        ? await tx.document.findMany({
            where: {
              organizationId: user.organizationId,
              assignmentId: { in: ordered.map((row) => row.id) },
              deletedAt: null,
              status: "AVAILABLE",
            },
            select: {
              id: true,
              assignmentId: true,
              fieldId: true,
              updatedAt: true,
              versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true, storageKey: true } },
            },
            orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
          })
        : [];
      // One file per assignment+field (latest wins), plus any AVAILABLE extras.
      const latestByField = new Map<string, (typeof linkedDocs)[number]>();
      for (const document of linkedDocs) {
        if (!document.assignmentId) continue;
        const key = `${document.assignmentId}:${document.fieldId || ""}`;
        if (!latestByField.has(key)) latestByField.set(key, document);
        documentIds.add(document.id);
      }
      // Remap answer refs that still point at replaced ids onto the latest AVAILABLE file.
      for (const assignment of ordered) {
        const raw = assignment.submission?.revisions[0]?.data;
        for (const ref of fileRefs(raw)) {
          if (documentIds.has(ref.documentId)) continue;
          const match = linkedDocs.find(
            (doc) => doc.assignmentId === assignment.id && doc.fieldId && latestByField.get(`${assignment.id}:${doc.fieldId}`)?.id === doc.id,
          );
          if (match) documentIds.add(match.id);
        }
      }
      const documents = documentIds.size
        ? await tx.document.findMany({
            where: { organizationId: user.organizationId, id: { in: [...documentIds] }, deletedAt: null, status: "AVAILABLE" },
            select: {
              id: true,
              assignmentId: true,
              versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { filename: true, storageKey: true } },
            },
          })
        : [];
      const latestFiles = await latestDocumentsByAssignmentField(
        tx,
        user.organizationId,
        ordered.map((row) => row.id),
      );
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: single ? "report.contractor_exported" : "report.review_queue_exported",
        resourceType: "form_assignment",
        resourceId: single ?? user.organizationId,
        ...(single ? { vendorId: ordered[0]?.vendorId } : {}),
        newValue: { submissionCount: ordered.length, fileCount: documents.length, filtered: Boolean(selectedIds) },
      });
      return { assignments: ordered, documents, latestFiles };
    });

    // Name every file once, inside a folder per vendor, so the spreadsheet and the zip always agree.
    const stored = new Map(data.documents.map((document) => [document.id, document.versions[0]]));
    const docsByAssignment = new Map<string, string[]>();
    for (const document of data.documents) {
      if (!document.assignmentId) continue;
      const list = docsByAssignment.get(document.assignmentId) ?? [];
      list.push(document.id);
      docsByAssignment.set(document.assignmentId, list);
    }
    const zipPath = new Map<string, string>();
    const cellNames = new Map<string, string>();
    const usedByVendor = new Map<string, Set<string>>();
    const vendorFolders = new Map<string, string>();
    const usedFolders = new Set<string>();
    for (const assignment of data.assignments) {
      const folder = uniqueName(safeSegment(assignment.vendor.companyName, assignment.vendor.reference), usedFolders);
      vendorFolders.set(assignment.id, folder);
      const used = usedByVendor.get(folder) ?? new Set<string>();
      usedByVendor.set(folder, used);
      const raw = assignment.submission?.revisions[0]?.data;
      const refs = fileRefs(raw);
      for (const ref of refs) {
        const file = stored.get(ref.documentId);
        if (!file || zipPath.has(ref.documentId)) continue;
        const name = uniqueName(safeSegment(file.filename || ref.filename, "file", 120), used);
        zipPath.set(ref.documentId, `files/${folder}/${name}`);
        cellNames.set(ref.documentId, name);
      }
      // Pack any other uploads on this form that are not referenced in a field value.
      for (const documentId of docsByAssignment.get(assignment.id) ?? []) {
        if (zipPath.has(documentId)) continue;
        const file = stored.get(documentId);
        if (!file) continue;
        const name = uniqueName(safeSegment(file.filename || "file", "file", 120), used);
        zipPath.set(documentId, `files/${folder}/${name}`);
        cellNames.set(documentId, name);
      }
    }

    const workbook = new ExcelJS.Workbook();
    workbook.creator = "Contractor portal";
    workbook.created = new Date();
    const usedSheets = new Set<string>();
    const byForm = new Map<string, typeof data.assignments>();
    for (const assignment of data.assignments) {
      const group = byForm.get(assignment.formVersion.template.id) ?? [];
      group.push(assignment);
      byForm.set(assignment.formVersion.template.id, group);
    }
    for (const group of byForm.values()) {
      const newest = group.reduce((best, item) => (item.formVersion.versionNumber > best.formVersion.versionNumber ? item : best));
      const parsed = formSchemaDefinition.safeParse(newest.formVersion.schema);
      const fields = parsed.success ? exportableFields(parsed.data) : [];
      const titles = columnTitles(fields);
      // Keep sheet titles generic — never expose form name / version / exhibition in downloads.
      const sheet = workbook.addWorksheet(sheetTitle("Answers", usedSheets));
      const answerColumns = [
        "Contractor company name",
        "Contractor name",
        "Email",
        "Mobile number",
        "Stand number",
        "Sponsor name",
        "Design received",
        "Status",
        ...titles,
      ];
      sheet.addRow(answerColumns);
      const answerSheetRows: Record<string, unknown>[] = [];
      for (const assignment of group) {
        const raw = assignment.submission?.revisions[0]?.data;
        const baseValues = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
        const ownSchema = parseSchema(assignment.formVersion.schema);
        const values = ownSchema
          ? withLatestFileAnswers(ownSchema, baseValues, data.latestFiles, assignment.id)
          : baseValues;
        // An older form version may use different field ids, so match on the field key too.
        const own = formSchemaDefinition.safeParse(assignment.formVersion.schema);
        const idByKey = new Map(own.success ? own.data.fields.map((field) => [field.key, field.id]) : []);
        const row = fields.map((field) => {
          const ownId = idByKey.get(field.key);
          const value = field.id in values ? values[field.id] : ownId && ownId in values ? values[ownId] : values[field.key];
          return cellText(value, cellNames);
        });
        const valuesByColumn: Record<string, unknown> = {
          "Contractor company name": assignment.vendor.companyName,
          "Contractor name": assignment.vendor.contactName || "",
          Email: assignment.vendor.email,
          "Mobile number": assignment.vendor.phone || "",
          "Stand number": assignment.vendorStand?.standNumber || assignment.vendor.standNumber || "",
          "Sponsor name": assignment.vendorStand?.sponsorCompanyName || assignment.vendor.sponsorCompanyName || "",
          "Design received": DESIGN_RECEIVED.has(assignment.status) ? "YES" : "",
          Status: contractorStatusLabel(assignment.status),
        };
        titles.forEach((title, index) => {
          valuesByColumn[title] = row[index] ?? "";
        });
        answerSheetRows.push(valuesByColumn);
      }
      for (const answerRow of uniqueStandSponsorTitleRows(answerSheetRows, answerColumns)) {
        sheet.addRow(answerColumns.map((column) => answerRow[column] ?? ""));
      }
      const header = sheet.getRow(1);
      header.font = { name: "Calibri", size: 11, bold: true, color: { argb: "FFFFFFFF" } };
      header.alignment = { vertical: "middle", wrapText: true };
      header.height = 24;
      header.eachCell((cell) => {
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F2C59" } };
      });
      sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: 8 + titles.length } };
      sheet.columns.forEach((column, index) => {
        let longest = String(sheet.getRow(1).getCell(index + 1).value ?? "").length;
        sheet.eachRow((row, rowNumber) => {
          if (rowNumber > 1) longest = Math.max(longest, String(row.getCell(index + 1).value ?? "").length);
        });
        column.width = Math.min(48, Math.max(14, longest + 2));
      });
      sheet.views = [{ state: "frozen", xSplit: 1, ySplit: 1 }];
    }
    if (!byForm.size) {
      workbook.addWorksheet("Check answers").addRow(["No contractors matched this export."]);
    }

    const zip = new JSZip();
    zip.file("answers.xlsx", Buffer.from(await workbook.xlsx.writeBuffer()));
    const missing: string[] = [];
    const queue = [...zipPath.entries()];
    const workers = Array.from({ length: Math.min(6, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [documentId, path] = next;
        const file = stored.get(documentId);
        if (!file) continue;
        try {
          zip.file(path, await this.storage.get(user.organizationId, file.storageKey));
        } catch {
          missing.push(path);
        }
      }
    });
    await Promise.all(workers);
    if (missing.length) {
      zip.file("missing-files.txt", `These files could not be read from storage and are not in this zip:\r\n\r\n${missing.sort().join("\r\n")}\r\n`);
    }
    const bytes = await zip.generateAsync({ type: "nodebuffer", compression: "STORE" });
    const stamp = new Date().toISOString().slice(0, 10);
    if (single && data.assignments[0]) {
      const assignment = data.assignments[0];
      const filename = contractorZipDownloadFilename({
        sponsor: assignment.vendorStand?.sponsorCompanyName || assignment.vendor.sponsorCompanyName,
        stand: assignment.vendorStand?.standNumber || assignment.vendor.standNumber,
        contractor: assignment.vendor.contactName || assignment.vendor.companyName,
      });
      return { filename: filename.replace(/"/g, ""), bytes };
    }
    return { filename: `check-answers-${stamp}.zip`.replace(/"/g, ""), bytes };
  }

  /** One Excel workbook for Check answers. Every file is a link that opens in the browser. */
  async reviewAnswersExport(user: AuthContext, assignmentIds: unknown): Promise<{ filename: string; bytes: Buffer }> {
    const selectedIds = [...new Set(z.array(z.string().uuid()).min(1).max(500).parse(assignmentIds))];
    const assignments = await this.tenant.transaction(user.organizationId, async (tx) => {
      const rows = await loadReviewAnswers(tx, user.organizationId, selectedIds, true);
      if (!rows.length) throw new NotFoundException("None of those forms could be exported.");
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "report.review_queue_exported",
        resourceType: "form_assignment",
        resourceId: user.organizationId,
        newValue: { submissionCount: rows.length, format: "xlsx", filtered: true },
      });
      return rows;
    }, { timeout: 60_000, maxWait: 10_000 });
    const bytes = await buildAnswersWorkbook(assignments, env().WEB_ORIGIN.replace(/\/$/, ""));
    return { filename: `check-answers-${new Date().toISOString().slice(0, 10)}.xlsx`, bytes };
  }

  /** The files behind a Check answers workbook link. */
  async reviewFiles(user: AuthContext, assignmentId: string) {
    if (user.vendorId) throw new ForbiddenException("Only staff can open these files.");
    const id = z.string().uuid().parse(assignmentId);
    const [row] = await this.tenant.transaction(user.organizationId, (tx) => loadReviewAnswers(tx, user.organizationId, [id]));
    if (!row) throw new NotFoundException("That form was not found.");
    return {
      data: {
        id: row.id,
        status: row.status,
        companyName: row.vendor.companyName,
        standNumber: row.standNumber,
        sponsorCompanyName: row.sponsorCompanyName,
        groups: groupAnswerFiles(row.schema, row.values, row.files).map((group) => ({
          key: group.key,
          label: group.label,
          section: group.section,
          files: group.files.map((file) => ({ id: file.id, filename: file.filename, uploadedAt: file.uploadedAt })),
        })),
      },
    };
  }

  async jobs(user: AuthContext) {
    const [outbox, emails] = await this.tenant.transaction(user.organizationId, (tx) =>
      Promise.all([
        tx.outboxEvent.findMany({
          where: { organizationId: user.organizationId },
          orderBy: { createdAt: "desc" },
          take: 50,
          select: { id: true, type: true, status: true, attempts: true, lastError: true, createdAt: true, publishedAt: true },
        }),
        tx.emailMessage.findMany({
          where: { organizationId: user.organizationId },
          orderBy: { createdAt: "desc" },
          take: 50,
          select: { id: true, toAddress: true, template: true, subject: true, status: true, attemptCount: true, lastError: true, createdAt: true },
        }),
      ]),
    );
    return { data: { outbox, emails } };
  }

  async retryJob(user: AuthContext, id: string) {
    const updated = await this.processor.retry(user.organizationId, id);
    if (!updated) throw new NotFoundException("That failed job was not found.");
    return { data: { id: updated.id, status: updated.status } };
  }

  async clientErrors(user: AuthContext) {
    const rows = await this.errors.list(user.organizationId);
    return {
      data: rows.map((row) => ({
        id: row.id,
        source: row.source,
        method: row.method,
        path: row.path,
        statusCode: row.statusCode,
        code: row.code,
        message: row.message,
        details: row.details,
        userEmail: row.userEmail,
        userName: row.userName,
        companyName: row.companyName,
        vendorId: row.vendorId,
        correlationId: row.correlationId,
        userAgent: row.userAgent,
        alertedAt: row.alertedAt?.toISOString() ?? null,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  async reportClientError(user: AuthContext, body: unknown, userAgent?: string) {
    const input = clientErrorBody.parse(body);
    const saved = await this.errors.record({
      organizationId: user.organizationId,
      user,
      source: /documents|imports|packets|upload/i.test(input.path) ? "upload" : "client",
      method: input.method,
      path: input.path,
      statusCode: input.statusCode,
      code: input.code,
      message: input.message,
      details: input.details,
      correlationId: input.correlationId,
      userAgent: input.userAgent || userAgent,
    });
    return { data: { id: saved?.id ?? null } };
  }

  async organization(user: AuthContext) {
    const organization = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: user.organizationId } }),
    );
    if (!organization) throw new NotFoundException();
    return { data: await this.presentOrganization(organization) };
  }

  /** The SMTP login saved in the database, for administrators who manage settings. Never includes env defaults. */
  async smtpCredentials(user: AuthContext) {
    const result = await this.tenant.transaction(user.organizationId, async (tx) => {
      const organization = await tx.organization.findUnique({ where: { id: user.organizationId } });
      if (!organization) throw new NotFoundException();
      const stored = parseStored(organization.settings);
      let password = "";
      let unreadable = false;
      if (stored.smtpPasswordEnc) {
        try {
          password = decryptString(stored.smtpPasswordEnc);
        } catch {
          unreadable = true;
        }
      }
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "organization.smtp_credentials_viewed",
        resourceType: "organization",
        resourceId: user.organizationId,
        newValue: { smtpUser: stored.smtpUser ?? "", passwordSaved: Boolean(stored.smtpPasswordEnc) },
      });
      return { smtpUser: stored.smtpUser ?? "", smtpPassword: password, passwordSaved: Boolean(stored.smtpPasswordEnc), unreadable };
    });
    return { data: result };
  }

  async updateOrganization(user: AuthContext, body: unknown) {
    const input = settingsBody.parse(body);
    const uploadCeilingMb = Math.max(1, Math.floor(env().MAX_UPLOAD_BYTES / (1024 * 1024)));
    if (input.maxUploadMb > uploadCeilingMb) {
      throw new ConflictException(`Upload size cannot exceed the server limit of ${uploadCeilingMb} MB.`);
    }
    if (input.importMaxRows > env().IMPORT_MAX_ROWS) {
      throw new ConflictException(`Import rows cannot exceed the server limit of ${env().IMPORT_MAX_ROWS}.`);
    }
    if (input.mailMethod === "smtp") {
      const smtpProblem = smtpSettingsProblem({ host: input.smtpHost, port: input.smtpPort });
      if (smtpProblem) throw new ConflictException(smtpProblem);
    }
    if (input.mailMethod === "microsoft_graph") {
      if (!input.graphTenantId.trim() || !input.graphClientId.trim()) {
        throw new ConflictException("Tenant ID and Client ID are required for Microsoft 365 (Graph).");
      }
      const existing = await this.tenant.transaction(user.organizationId, (tx) =>
        tx.organization.findUnique({ where: { id: user.organizationId }, select: { settings: true } }),
      );
      const stored = parseStored(existing?.settings);
      const secretReady = Boolean(input.graphClientSecret) || Boolean(stored.graphClientSecretEnc && !input.clearGraphClientSecret);
      if (!secretReady) {
        throw new ConflictException("Client secret is required for Microsoft 365 (Graph).");
      }
    }
    const organization = await this.tenant.transaction(user.organizationId, async (tx) => {
      const existing = await tx.organization.findUnique({ where: { id: user.organizationId } });
      if (!existing) throw new NotFoundException();
      const settings = nextStored(parseStored(existing.settings), input);
      const updated = await tx.organization.update({
        where: { id: user.organizationId },
        data: { name: formatBrandName(input.name) || input.name, settings },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "organization.settings_updated",
        resourceType: "organization",
        resourceId: user.organizationId,
        newValue: (({ storageAccessKey, ...safe }) => {
          void storageAccessKey;
          return safe;
        })(publicSettings(parseStored(updated.settings))),
      });
      return updated;
    });
    return { data: await this.presentOrganization(organization) };
  }

  async updateEmailSending(user: AuthContext, body: unknown) {
    const input = emailSendingBody.parse(body);
    const result = await this.tenant.transaction(user.organizationId, async (tx) => {
      const existing = await tx.organization.findUnique({ where: { id: user.organizationId } });
      if (!existing) throw new NotFoundException();
      const current = parseStored(existing.settings);
      const wasEnabled = current.emailSendEnabled ?? true;
      const settings = nextEmailSending(current, input.enabled);
      const updated = await tx.organization.update({
        where: { id: user.organizationId },
        data: { settings },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: input.enabled ? "organization.email_sending_enabled" : "organization.email_sending_disabled",
        resourceType: "organization",
        resourceId: user.organizationId,
        newValue: { emailSendEnabled: input.enabled },
      });
      return { updated, wasEnabled };
    });
    let released = 0;
    if (input.enabled && !result.wasEnabled) {
      released = (await this.processor.releaseHeldEmails(user.organizationId)).released;
    }
    const held = await this.processor.countHeldEmails(user.organizationId);
    return {
      data: {
        emailSendEnabled: input.enabled,
        released,
        held,
        organization: await this.presentOrganization(result.updated),
      },
    };
  }

  async emailSendingStatus(user: AuthContext) {
    const organization = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: user.organizationId }, select: { settings: true } }),
    );
    if (!organization) throw new NotFoundException();
    const settings = effectiveSettings(parseStored(organization.settings));
    const held = await this.processor.countHeldEmails(user.organizationId);
    return { data: { emailSendEnabled: settings.emailSendEnabled, held } };
  }

  async emailTemplates(user: AuthContext) {
    const organization = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: user.organizationId }, select: { settings: true } }),
    );
    if (!organization) throw new NotFoundException();
    return { data: { templates: listEmailTemplates(parseStored(organization.settings).emailTemplates) } };
  }

  async updateEmailTemplates(user: AuthContext, body: unknown) {
    const input = emailTemplatesBody.parse(body);
    const organization = await this.tenant.transaction(user.organizationId, async (tx) => {
      const existing = await tx.organization.findUnique({ where: { id: user.organizationId } });
      if (!existing) throw new NotFoundException();
      const settings = nextEmailTemplates(parseStored(existing.settings), input);
      const updated = await tx.organization.update({
        where: { id: user.organizationId },
        data: { settings },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "organization.email_templates_updated",
        resourceType: "organization",
        resourceId: user.organizationId,
        newValue: { keys: Object.keys(input.templates) },
      });
      return updated;
    });
    return { data: { templates: listEmailTemplates(parseStored(organization.settings).emailTemplates) } };
  }

  async sendTestEmail(user: AuthContext, body: unknown) {
    const input = z.object({ to: z.string().trim().email().max(320) }).parse(body);
    const organization = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.organization.findUnique({ where: { id: user.organizationId } }),
    );
    if (!organization) throw new NotFoundException();
    const mail = effectiveSettings(parseStored(organization.settings));
    const graph = graphMailFromSettings(mail);
    if (mail.mailMethod === "microsoft_graph" && !graph) {
      throw new BadRequestException("Microsoft 365 (Graph) is selected. Save tenant ID, client ID, and client secret first.");
    }
    if (mail.mailMethod === "smtp" && !mail.smtpHost) {
      throw new BadRequestException("Normal SMTP is selected. Save an SMTP host before sending a test email.");
    }
    const subject = `Test email from ${organization.name}`;
    const bodyText = "This is a test message from iktva. The saved email settings accepted this message.";
    const identity = senderIdentity({
      fromName: mail.emailFromName,
      fromAddress: mail.emailFromAddress,
      smtpUser: graph?.sender || mail.smtpUser,
    });
    const webOrigin = env().WEB_ORIGIN;
    const rendered = renderEmail({
      template: "test",
      audience: "admin",
      organizationName: organization.name,
      title: "Test email",
      body: bodyText,
      actionUrl: webOrigin,
      fromAddress: identity.replyTo,
      logoUrl: publicAssetUrl(webOrigin, EMAIL_LOGO_PATH),
    });
    const idempotencyKey = `test:${organization.id}:${randomUUID()}`;
    const record = await this.tenant.transaction(user.organizationId, (tx) =>
      tx.emailMessage.create({
        data: {
          organizationId: user.organizationId,
          toAddress: input.to,
          template: "test",
          subject,
          status: "QUEUED",
          idempotencyKey,
        },
      }),
    );
    try {
      let providerMessageId: string | null = null;
      if (graph) {
        const info = await sendGraphMail(graph, {
          to: input.to,
          subject,
          text: rendered.text,
          html: rendered.html,
          fromName: mail.emailFromName,
          replyTo: mail.emailFromAddress,
        });
        providerMessageId = info.providerMessageId;
      } else {
        const transport = mail.smtpHost === "json"
          ? nodemailer.createTransport({ jsonTransport: true })
          : nodemailer.createTransport(
              smtpTransportOptions({
                host: mail.smtpHost,
                port: mail.smtpPort,
                secure: mail.smtpSecure,
                user: mail.smtpUser,
                password: mail.smtpPassword,
                name: identity.domain,
              }),
            );
        await this.processor.reserveMailSlot(mail.smtpHost);
        const info = await transport.sendMail({
          from: identity.from,
          replyTo: identity.replyTo,
          envelope: { from: identity.envelopeFrom, to: input.to },
          messageId: identity.messageId,
          to: input.to,
          subject,
          text: rendered.text,
          html: rendered.html,
          headers: transactionalHeaders(),
        });
        providerMessageId = info.messageId ?? null;
      }
      await this.tenant.transaction(user.organizationId, async (tx) => {
        await tx.emailMessage.update({
          where: { id: record.id },
          data: { status: "SENT", providerMessageId, attemptCount: { increment: 1 }, lastError: "" },
        });
        await this.audit.record(tx, {
          organizationId: user.organizationId,
          actorId: user.id,
          actorRole: user.roles.join(","),
          action: "organization.test_email_sent",
          resourceType: "email_message",
          resourceId: record.id,
          newValue: { to: input.to, via: graph ? "graph" : "smtp" },
        });
      });
    } catch (error) {
      const message = error instanceof Error ? error.message.slice(0, 300) : "Mail send failed.";
      await this.tenant.transaction(user.organizationId, (tx) =>
        tx.emailMessage.update({
          where: { id: record.id },
          data: { status: "FAILED", attemptCount: { increment: 1 }, lastError: message },
        }),
      );
      throw new BadRequestException(graph ? graphFailureMessage(error) : smtpFailureMessage(error));
    }
    return { data: { to: input.to, status: "SENT" as const } };
  }

  private async presentOrganization(organization: { id: string; name: string; slug: string; settings: Prisma.JsonValue }) {
    const config = env();
    const settings = publicSettings(parseStored(organization.settings));
    const mailAuth = await lookupMailAuth(settings.emailFromAddress).catch(() => null);
    return {
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      settings,
      mailAuth,
      limits: {
        maxUploadMb: Math.max(1, Math.floor(config.MAX_UPLOAD_BYTES / (1024 * 1024))),
        importMaxRows: config.IMPORT_MAX_ROWS,
      },
    };
  }

  async providerEvent(header: string | undefined, body: unknown) {
    const secret = env().EMAIL_WEBHOOK_SECRET;
    if (!secret || !header || !safeEqualText(header, secret)) throw new UnauthorizedException("Invalid webhook secret.");
    const input = z.object({
      idempotencyKey: z.string().min(3),
      status: z.enum(["DELIVERED", "BOUNCED", "FAILED"]),
    }).parse(body);
    const message = await this.tenant.unscoped(async (tx) => {
      const existing = await tx.emailMessage.findUnique({ where: { idempotencyKey: input.idempotencyKey } });
      if (!existing) throw new NotFoundException();
      if (existing.status === "DELIVERED" && input.status !== "BOUNCED") return existing;
      await tx.emailMessage.update({ where: { id: existing.id }, data: { status: input.status } });
      await tx.emailDeliveryEvent.create({
        data: {
          organizationId: existing.organizationId,
          emailMessageId: existing.id,
          status: input.status,
          source: "provider_webhook",
          payload: { status: input.status },
        },
      });
      return existing;
    });
    return { data: { id: message.id, status: input.status } };
  }

  async ready() {
    await this.prisma.$queryRaw`SELECT 1`;
    const roles = await this.prisma.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user
    `;
    const role = roles[0];
    return {
      data: {
        status: "ok",
        database: "up",
        role: role?.rolsuper || role?.rolbypassrls ? "privileged" : "restricted",
      },
    };
  }
}

/** Short, admin-readable SMTP failure text (the web client hides long or technical messages). */
function smtpFailureMessage(error: unknown) {
  const e = (error ?? {}) as { message?: string; code?: string; responseCode?: number };
  const raw = e.message ?? "";
  if (/5\.7\.139|SmtpClientAuthentication is disabled|basic authentication is disabled/i.test(raw)) {
    return "Microsoft 365 blocked SMTP Basic Auth. Configure Microsoft Graph (tenant ID, client ID, client secret) with Mail.Send instead.";
  }
  if (e.code === "EAUTH" || e.responseCode === 535) {
    return "The mail server refused the SMTP username or password. Check both and save again.";
  }
  if (/wrong version number|ssl3_get_record|tls_validate_record_header/i.test(raw)) {
    return "TLS setting does not match the port. Use port 587 with TLS unticked, or port 465 with TLS ticked.";
  }
  if (e.code === "ETIMEDOUT" || e.code === "ESOCKET" || e.code === "ECONNECTION" || e.code === "EDNS") {
    return "Could not connect to the SMTP host. Check the host name and port.";
  }
  if (e.responseCode && e.responseCode >= 500) {
    return `The mail server rejected the message (code ${e.responseCode}). Check the From address is allowed for this mailbox.`;
  }
  return "The test email was not accepted by the mail server. Check the SMTP settings and try again.";
}

function collectDocumentIdsFromAnswer(value: unknown, into: Set<string>) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    for (const item of value) collectDocumentIdsFromAnswer(item, into);
    return;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.documentId === "string" && record.documentId) into.add(record.documentId);
    for (const nested of Object.values(record)) collectDocumentIdsFromAnswer(nested, into);
  }
}

/** File cells include filename, portal download URL, and storage key so admins can open/download them. */
function formatExportAnswer(
  value: unknown,
  origin: string,
  fileMeta: Map<string, { filename: string; storageKey: string }>,
): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    return value
      .map((item) => formatExportAnswer(item, origin, fileMeta))
      .filter(Boolean)
      .join(" | ");
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const documentId = typeof record.documentId === "string" ? record.documentId : "";
    if (documentId) {
      const meta = fileMeta.get(documentId);
      const filename =
        (typeof record.filename === "string" && record.filename.trim())
        || meta?.filename
        || "Uploaded file";
      const downloadUrl = `${origin}/api/v1/documents/${documentId}/content?disposition=attachment`;
      const storageKey = meta?.storageKey ?? "";
      return [filename, downloadUrl, storageKey].filter(Boolean).join(" — ");
    }
    return formatAnswerForExport(value);
  }
  return formatAnswerForExport(value);
}
