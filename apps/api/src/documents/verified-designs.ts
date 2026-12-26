import type { Prisma } from "@prisma/client";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";

type Db = Prisma.TransactionClient;

const designSelect = {
  vendor: {
    select: {
      standNumber: true,
      stands: { select: { standNumber: true } },
    },
  },
  assignment: { select: { vendorStand: { select: { standNumber: true } } } },
} as const;

/** Approved design files, including a design that stayed verified after the file was removed. */
export async function verifiedDesignDocuments(tx: Db, organizationId: string, fieldIds: string[]) {
  if (!fieldIds.length) return [];
  const [approved, unapprovals] = await Promise.all([
    tx.document.findMany({
      where: {
        organizationId,
        deletedAt: null,
        fieldId: { in: fieldIds },
        designApprovedAt: { not: null },
        status: { in: ["AVAILABLE", "ARCHIVED"] },
        vendor: ACTIVE_CONTRACTOR,
      },
      select: {
        id: true,
        status: true,
        vendorId: true,
        assignmentId: true,
        designApprovedAt: true,
        designApprovedById: true,
        ...designSelect,
      },
    }),
    tx.auditLog.findMany({
      where: { organizationId, action: "design.unapproved" },
      select: { vendorId: true, createdAt: true, newValue: true },
    }),
  ]);

  return approved.filter((row) => {
    if (!row.designApprovedAt) return false;
    if (row.status === "AVAILABLE") return true;
    return !unapprovals.some((entry) => {
      if (entry.createdAt <= row.designApprovedAt!) return false;
      const assignmentId =
        entry.newValue && typeof entry.newValue === "object" && !Array.isArray(entry.newValue)
          ? (entry.newValue as { assignmentId?: unknown }).assignmentId
          : null;
      if (typeof assignmentId === "string" && row.assignmentId) return assignmentId === row.assignmentId;
      return Boolean(entry.vendorId) && entry.vendorId === row.vendorId;
    });
  });
}

/** Assignment ids whose approved design was removed and not later unapproved. */
export async function assignmentsWithRemovedVerifiedDesign(tx: Db, organizationId: string, fieldIds: string[]) {
  const verified = await verifiedDesignDocuments(tx, organizationId, fieldIds);
  const ids = new Set<string>();
  for (const row of verified) {
    if (row.status === "ARCHIVED" && row.assignmentId) ids.add(row.assignmentId);
  }
  return ids;
}
