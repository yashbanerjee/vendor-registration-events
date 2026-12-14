import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from "@nestjs/common";
import { z } from "zod";
import { formSchemaDefinition } from "@vmp/shared";
import { AuditService } from "../audit/audit.service";
import type { AuthContext } from "../common/auth";
import { detailsComplete, detailsFromValues, hasText, loadStandOptions, standOptionsFrom, type VendorDetails } from "../common/vendor-details";
import { TenantService, type Tx } from "../prisma/prisma.service";

const saveSchema = z.object({
  standNumber: z.string().trim().min(1, "Choose your stand number.").max(100),
  sponsorCompanyName: z.string().trim().min(2, "Enter the sponsor / exhibitor company name.").max(200),
});

/** The two details every contractor must give once: stand number and sponsor / exhibitor company. */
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

  /**
   * Returns what the contractor has given so far. Older accounts may already have typed these answers into
   * a form (even as a draft), so those are copied to the profile here instead of being asked for again.
   */
  private async load(tx: Tx, user: AuthContext) {
    const vendorId = this.vendorId(user);
    const vendor = await tx.vendor.findFirst({
      where: { id: vendorId, organizationId: user.organizationId },
      select: { standNumber: true, sponsorCompanyName: true },
    });
    if (!vendor) throw new NotFoundException();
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
    const details: VendorDetails = { standNumber: vendor.standNumber, sponsorCompanyName: vendor.sponsorCompanyName };
    let options: string[] = [];
    for (const assignment of assignments) {
      const current = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      if (current.success && !options.length) options = standOptionsFrom(current.data);
      const revision = assignment.submission?.revisions[0];
      if (!revision || detailsComplete(details)) continue;
      const revisionSchema = formSchemaDefinition.safeParse(revision.formVersion.schema);
      const data = revision.data && typeof revision.data === "object" && !Array.isArray(revision.data) ? (revision.data as Record<string, unknown>) : {};
      if (!revisionSchema.success) continue;
      const typed = detailsFromValues(revisionSchema.data, data);
      if (!hasText(details.standNumber) && typed.standNumber) details.standNumber = typed.standNumber;
      if (!hasText(details.sponsorCompanyName) && typed.sponsorCompanyName) details.sponsorCompanyName = typed.sponsorCompanyName;
    }
    if (!options.length) options = await loadStandOptions(tx, user.organizationId);
    if (details.standNumber !== vendor.standNumber || details.sponsorCompanyName !== vendor.sponsorCompanyName) {
      await tx.vendor.update({ where: { id: vendorId }, data: details });
    }
    return { details, options };
  }

  private view(details: VendorDetails, options: string[]) {
    return {
      data: {
        standNumber: details.standNumber,
        sponsorCompanyName: details.sponsorCompanyName,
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
    return this.tenant.transaction(user.organizationId, async (tx) => {
      const { options } = await this.load(tx, user);
      if (options.length && !options.includes(input.standNumber)) throw new BadRequestException("Choose a stand number from the list.");
      await tx.vendor.update({
        where: { id: this.vendorId(user) },
        data: { standNumber: input.standNumber, sponsorCompanyName: input.sponsorCompanyName },
      });
      await this.audit.record(tx, {
        organizationId: user.organizationId,
        actorId: user.id,
        actorRole: user.roles.join(","),
        action: "vendor.details_saved",
        resourceType: "vendor",
        resourceId: this.vendorId(user),
        vendorId: this.vendorId(user),
        newValue: { standNumber: input.standNumber, sponsorCompanyName: input.sponsorCompanyName },
      });
      return this.view(input, options);
    });
  }
}
