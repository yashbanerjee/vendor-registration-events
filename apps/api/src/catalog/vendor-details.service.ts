import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { formSchemaDefinition } from "@vmp/shared";
import { AuditService } from "../audit/audit.service";
import type { AuthContext } from "../common/auth";
import {
  detailsComplete,
  detailsFromValues,
  findStandConflicts,
  loadStandOptions,
  normalizeStands,
  replaceVendorStands,
  standComplete,
  standOptionsFrom,
  standTakenMessage,
  standsFromLegacy,
  syncStandAssignments,
  type StandSponsor,
  type VendorDetails,
} from "../common/vendor-details";
import { TenantService, type Tx } from "../prisma/prisma.service";

const standSchema = z.object({
  standNumber: z.string().trim().min(1, "Choose your stand number.").max(100),
  sponsorCompanyName: z.string().trim().min(2, "Enter the sponsor / exhibitor company name.").max(200),
});

const saveSchema = z
  .object({
    stands: z.array(standSchema).min(1, "Add at least one stand.").max(20).optional(),
    // Older clients still send a single pair.
    standNumber: z.string().trim().max(100).optional(),
    sponsorCompanyName: z.string().trim().max(200).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.stands?.length) return;
    if (!value.standNumber?.trim()) {
      ctx.addIssue({ code: "custom", path: ["standNumber"], message: "Choose your stand number." });
    }
    if (!value.sponsorCompanyName || value.sponsorCompanyName.trim().length < 2) {
      ctx.addIssue({ code: "custom", path: ["sponsorCompanyName"], message: "Enter the sponsor / exhibitor company name." });
    }
  });

/** Stand number and sponsor / exhibitor company — one or more stands per contractor. */
@Injectable()
export class VendorDetailsService {
  constructor(
    @Inject(TenantService) private readonly tenant: TenantService,
    @Inject(AuditService) private readonly audit: AuditService,
  ) {}

  private vendorId(user: AuthContext) {
    if (!user.vendorId) throw new ForbiddenException("Only contractors have these details.");
    return user.vendorId;
  }

  private async readStands(tx: Tx, organizationId: string, vendorId: string): Promise<StandSponsor[]> {
    const rows = await tx.vendorStand.findMany({
      where: { organizationId, vendorId },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { standNumber: true, sponsorCompanyName: true },
    });
    if (rows.length) return rows;
    const vendor = await tx.vendor.findFirst({
      where: { id: vendorId, organizationId },
      select: { standNumber: true, sponsorCompanyName: true },
    });
    if (!vendor) return [];
    return standsFromLegacy(vendor.standNumber, vendor.sponsorCompanyName);
  }

  /**
   * Returns what the contractor has given so far. Older accounts may already have typed these answers into
   * a form (even as a draft), so those are copied to the profile here instead of being asked for again.
   */
  private async load(tx: Tx, user: AuthContext) {
    const vendorId = this.vendorId(user);
    const vendor = await tx.vendor.findFirst({
      where: { id: vendorId, organizationId: user.organizationId },
      select: { id: true },
    });
    if (!vendor) throw new NotFoundException();
    let stands = await this.readStands(tx, user.organizationId, vendorId);
    const assignments = await tx.formAssignment.findMany({
      where: { vendorId, organizationId: user.organizationId },
      orderBy: { createdAt: "desc" },
      include: {
        formVersion: { select: { schema: true } },
        submission: {
          include: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, include: { formVersion: { select: { schema: true } } } } },
        },
      },
    });
    let options: string[] = [];
    for (const assignment of assignments) {
      const current = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      if (current.success && !options.length) options = standOptionsFrom(current.data);
      const revision = assignment.submission?.revisions[0];
      if (!revision || detailsComplete({ stands })) continue;
      const revisionSchema = formSchemaDefinition.safeParse(revision.formVersion.schema);
      const data = revision.data && typeof revision.data === "object" && !Array.isArray(revision.data) ? (revision.data as Record<string, unknown>) : {};
      if (!revisionSchema.success) continue;
      const typed = detailsFromValues(revisionSchema.data, data);
      if (typed.stands?.length && !stands.length) {
        stands = typed.stands;
        await replaceVendorStands(tx, user.organizationId, vendorId, stands);
      }
    }
    if (!options.length) options = await loadStandOptions(tx, user.organizationId);
    return { details: { stands } satisfies VendorDetails, options };
  }

  private view(details: VendorDetails, options: string[]) {
    const flat = details.stands[0] ?? { standNumber: "", sponsorCompanyName: "" };
    return {
      data: {
        stands: details.stands,
        // Kept for older UI that still reads a single pair.
        standNumber: flat.standNumber,
        sponsorCompanyName: flat.sponsorCompanyName,
        complete: detailsComplete(details),
        standOptions: options,
      },
    };
  }

  async get(user: AuthContext) {
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const { details, options } = await this.load(tx, user);
      return this.view(details, options);
    });
  }

  async save(user: AuthContext, body: unknown) {
    const input = saveSchema.parse(body);
    const stands = normalizeStands(
      input.stands?.length
        ? input.stands
        : [{ standNumber: input.standNumber ?? "", sponsorCompanyName: input.sponsorCompanyName ?? "" }],
    );
    if (!stands.length || !stands.every(standComplete)) {
      throw new BadRequestException("Add at least one stand with a sponsor / exhibitor company name.");
    }
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const { options } = await this.load(tx, user);
      for (const stand of stands) {
        if (options.length && !options.includes(stand.standNumber)) {
          throw new BadRequestException(`Choose a stand number from the list (${stand.standNumber}).`);
        }
      }
      const vendorId = this.vendorId(user);
      const conflicts = await findStandConflicts(
        tx,
        user.organizationId,
        stands.map((stand) => stand.standNumber),
        vendorId,
      );
      if (conflicts.length) {
        throw new ConflictException({
          message: standTakenMessage(conflicts),
          code: "STAND_TAKEN",
          details: { stands: conflicts.map((row) => row.standNumber) },
        });
      }
      const saved = await replaceVendorStands(tx, user.organizationId, vendorId, stands, {
        actorId: user.id,
      });
      await syncStandAssignments(tx, {
        organizationId: user.organizationId,
        vendorId,
        createdById: user.id,
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "vendor.details_saved",
        resourceType: "vendor",
        resourceId: vendorId,
        vendorId,
        newValue: { stands: saved },
      });
      return this.view({ stands: saved }, options);
    });
  }
}
