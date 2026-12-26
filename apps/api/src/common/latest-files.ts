import { formSchemaDefinition, type FormSchemaDefinition } from "@vmp/shared";
import type { Tx } from "../prisma/prisma.service";

type LatestDoc = {
  id: string;
  fieldId: string | null;
  assignmentId: string | null;
  filename: string;
  updatedAt: Date;
  createdAt: Date;
};

/**
 * Latest AVAILABLE upload per assignment+field (and assignment-only extras).
 * Used so every download / preview / zip prefers the contractor's newest file.
 */
export async function latestDocumentsByAssignmentField(
  tx: Tx,
  organizationId: string,
  assignmentIds: string[],
): Promise<Map<string, LatestDoc>> {
  const latest = new Map<string, LatestDoc>();
  if (!assignmentIds.length) return latest;

  const rows = await tx.document.findMany({
    where: {
      organizationId,
      assignmentId: { in: assignmentIds },
      deletedAt: null,
      status: "AVAILABLE",
    },
    select: {
      id: true,
      fieldId: true,
      assignmentId: true,
      updatedAt: true,
      createdAt: true,
      versions: {
        orderBy: { versionNumber: "desc" },
        take: 1,
        select: { filename: true },
      },
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
  });

  for (const row of rows) {
    if (!row.assignmentId) continue;
    const key = row.fieldId ? `${row.assignmentId}:${row.fieldId}` : `${row.assignmentId}:`;
    if (latest.has(key)) continue;
    latest.set(key, {
      id: row.id,
      fieldId: row.fieldId,
      assignmentId: row.assignmentId,
      filename: row.versions[0]?.filename || "file",
      updatedAt: row.updatedAt,
      createdAt: row.createdAt,
    });
  }
  return latest;
}

/**
 * A current upload is served as itself, including every file on a multi-file field.
 * A stale single-file link is rewritten only when that field has exactly one current upload.
 */
export function servedDocumentId(
  requested: { id: string; status: string },
  availableNewestFirst: string[],
): string {
  if (requested.status === "AVAILABLE") return requested.id;
  if (availableNewestFirst.length === 1) return availableNewestFirst[0] || requested.id;
  return requested.id;
}

export async function resolveLatestDocumentId(
  tx: Tx,
  organizationId: string,
  document: {
    id: string;
    status: string;
    assignmentId: string | null;
    fieldId: string | null;
    vendorId: string;
  },
): Promise<string> {
  if (!document.assignmentId || !document.fieldId) return document.id;
  if (document.status === "AVAILABLE") return document.id;

  const available = await tx.document.findMany({
    where: {
      organizationId,
      assignmentId: document.assignmentId,
      fieldId: document.fieldId,
      vendorId: document.vendorId,
      deletedAt: null,
      status: "AVAILABLE",
    },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    select: { id: true },
    take: 2,
  });
  return servedDocumentId(document, available.map((row) => row.id));
}

function isFileFieldType(type: string) {
  return type === "file" || type === "files" || type === "image" || type === "reupload";
}

/** Rewrite stored file answers so UI download buttons point at the newest AVAILABLE upload. */
export function withLatestFileAnswers(
  schema: FormSchemaDefinition,
  values: Record<string, unknown>,
  latestByField: Map<string, LatestDoc>,
  assignmentId: string,
): Record<string, unknown> {
  const next = { ...values };
  for (const field of schema.fields) {
    if (!isFileFieldType(field.type)) continue;
    const latest = latestByField.get(`${assignmentId}:${field.id}`);
    if (!latest) continue;
    const entry = { documentId: latest.id, filename: latest.filename };
    if (field.type === "files") {
      const current = next[field.id];
      const list = Array.isArray(current) ? current : current ? [current] : [];
      const others = list.filter((item) => {
        if (!item || typeof item !== "object") return false;
        const id = (item as { documentId?: string }).documentId;
        return Boolean(id) && id !== latest.id;
      });
      // Keep newest first; drop replaced ids for the same single-slot fields are not used here.
      next[field.id] = [entry, ...others];
    } else {
      next[field.id] = entry;
    }
  }
  return next;
}

export function parseSchema(schema: unknown): FormSchemaDefinition | null {
  const parsed = formSchemaDefinition.safeParse(schema);
  return parsed.success ? parsed.data : null;
}
