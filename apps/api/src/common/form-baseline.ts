import type { Tx } from "../prisma/prisma.service";

type BaselineRevision = {
  data: unknown;
  createdAt: Date;
  revisionNumber: number;
  createdById: string;
};

export function fileEntries(value: unknown): { documentId: string; filename: string }[] {
  const items = Array.isArray(value) ? value : value ? [value] : [];
  return items.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as { documentId?: unknown; filename?: unknown };
    const filename = typeof record.filename === "string" && record.filename ? record.filename : "Uploaded file";
    const documentId = typeof record.documentId === "string" ? record.documentId : "";
    return documentId ? [{ documentId, filename }] : [];
  });
}

export function revisionValues(data: unknown): Record<string, unknown> {
  if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  return {};
}

/** Last revision saved at submit time. Later contractor drafts do not move this baseline. */
export function pickSubmitBaseline<T extends { createdAt: Date; revisionNumber: number }>(
  revisions: T[],
  submittedAt: Date | null,
): T | undefined {
  if (!revisions.length) return undefined;
  const ordered = [...revisions].sort((a, b) => a.revisionNumber - b.revisionNumber);
  if (!submittedAt) return ordered.at(-1);
  const cutoff = submittedAt.getTime() + 2000;
  let chosen = ordered[0];
  for (const revision of ordered) {
    if (revision.createdAt.getTime() <= cutoff) chosen = revision;
  }
  return chosen;
}

/**
 * Contractor lock baseline. After an organizer saves file or text-field changes, that save
 * becomes the baseline so a removed answer stays open for the contractor to fill again.
 */
export function chooseLockRevision<T extends BaselineRevision>(
  revisions: T[],
  submittedAt: Date | null,
  staffIds: Set<string>,
): T | undefined {
  if (submittedAt) {
    const adminEdits = revisions
      .filter((revision) => staffIds.has(revision.createdById) && revision.createdAt.getTime() > submittedAt.getTime())
      .sort((a, b) => a.revisionNumber - b.revisionNumber);
    if (adminEdits.length) return adminEdits.at(-1);
  }
  return pickSubmitBaseline(revisions, submittedAt);
}

export async function staffIdsForRevisions(tx: Tx, revisions: { createdById: string }[]) {
  const ids = [...new Set(revisions.map((revision) => revision.createdById))];
  if (!ids.length) return new Set<string>();
  const staff = await tx.user.findMany({
    where: { id: { in: ids }, vendorId: null },
    select: { id: true },
  });
  return new Set(staff.map((user) => user.id));
}

export async function formBaselines(tx: Tx, submissionId: string, submittedAt: Date | null) {
  const revisions = await tx.submissionRevision.findMany({
    where: { submissionId },
    orderBy: { revisionNumber: "asc" },
    select: { data: true, createdAt: true, revisionNumber: true, createdById: true },
  });
  const staffIds = await staffIdsForRevisions(tx, revisions);
  return {
    lock: revisionValues(chooseLockRevision(revisions, submittedAt, staffIds)?.data),
    submitted: revisionValues(pickSubmitBaseline(revisions, submittedAt)?.data),
  };
}

export async function formLockBaseline(tx: Tx, submissionId: string, submittedAt: Date | null) {
  return (await formBaselines(tx, submissionId, submittedAt)).lock;
}

export async function formSubmitBaseline(tx: Tx, submissionId: string, submittedAt: Date | null) {
  return (await formBaselines(tx, submissionId, submittedAt)).submitted;
}
