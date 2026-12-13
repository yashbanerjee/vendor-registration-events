import type { Prisma } from "@prisma/client";
import type { Tx } from "../prisma/prisma.service";

/** Audit-log filter that leaves out events about hidden demo contractors. */
export async function hiddenAuditFilter(tx: Tx, organizationId: string): Promise<Prisma.AuditLogWhereInput> {
  const hidden = await tx.vendor.findMany({ where: { organizationId, hidden: true }, select: { id: true } });
  if (!hidden.length) return {};
  return { OR: [{ vendorId: null }, { vendorId: { notIn: hidden.map((vendor) => vendor.id) } }] };
}
