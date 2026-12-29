import type { Prisma } from "@prisma/client";
import { formSchemaDefinition, type FormSchemaDefinition } from "@vmp/shared";
import type { Tx } from "../prisma/prisma.service";

type LatestDoc = {
  id: string;
  fieldId: string | null;
  assignmentId: string | null;
  filename: string;
  updatedAt: Date;
  createdAt: Date;
  /** Every file in the current upload set, newest first. */
  set: { id: string; filename: string }[];
};

/** Category of a file that was added to the current upload set of a multi-file field. */
export const ADDED_FILE_CATEGORY = "form-upload-added";
/** Archived upload from a replaced form template, kept for admins to look back at. */
export const RETIRED_FILE_PREFIX = "retired-template-upload:";

export function retiredFileCategory(fieldKey: string) {
  return `${RETIRED_FILE_PREFIX}${fieldKey}`;
}

/** Earlier uploads made this close together on one field count as one upload set. */
export const UPLOAD_SET_GAP_MS = 30 * 60 * 1000;

type UploadRow = {
  id: string;
  assignmentId: string | null;
  fieldId: string | null;
  category?: string | null;
  createdAt: Date;
  versions: { createdAt?: Date; checksum?: string }[];
};

function uploadedAt(row: UploadRow) {
  return (row.versions[0]?.createdAt ?? row.createdAt).getTime();
}

/**
 * The current upload set of one field, newest first. Files uploaded together stay together;
 * anything from an earlier upload is left out.
 */
export function currentUploadSet<T extends UploadRow>(rows: T[]): T[] {
  const ordered = [...rows].sort((a, b) => uploadedAt(b) - uploadedAt(a) || b.id.localeCompare(a.id));
  const set: T[] = [];
  for (const row of ordered) {
    const newer = set.at(-1);
    if (newer && newer.category !== ADDED_FILE_CATEGORY && uploadedAt(newer) - uploadedAt(row) > UPLOAD_SET_GAP_MS) break;
    set.push(row);
  }
  const seen = new Set<string>();
  return set.filter((row) => {
    const checksum = row.versions[0]?.checksum;
    if (!checksum) return true;
    if (seen.has(checksum)) return false;
    seen.add(checksum);
    return true;
  });
}

/** Keeps only the current upload set of every form field. Files outside a form field pass through. */
export function onlyCurrentUploads<T extends UploadRow>(rows: T[]): T[] {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    if (!row.assignmentId || !row.fieldId) continue;
    const key = `${row.assignmentId}:${row.fieldId}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const keep = new Set<string>();
  for (const group of groups.values()) for (const row of currentUploadSet(group)) keep.add(row.id);
  return rows.filter((row) => !row.assignmentId || !row.fieldId || keep.has(row.id));
}

/**
 * Last designs left after the current 3D render field was emptied.
 * Returns nothing while a current upload is still on the field.
 */
export function previousUploadSet<T extends UploadRow & { status?: string }>(rows: T[]): T[] {
  if (rows.some((row) => row.status === "AVAILABLE")) return [];
  const past = rows.filter((row) => {
    if (row.status && row.status !== "ARCHIVED" && row.status !== "REPLACED") return false;
    return !(row.category || "").startsWith(RETIRED_FILE_PREFIX);
  });
  return currentUploadSet(past);
}

/** Ids of AVAILABLE uploads that an earlier upload set left behind. */
export async function supersededDocumentIds(tx: Tx, where: Prisma.DocumentWhereInput): Promise<string[]> {
  const rows = await tx.document.findMany({
    where: { AND: [where, { deletedAt: null, status: "AVAILABLE", assignmentId: { not: null }, fieldId: { not: null } }] },
    select: {
      id: true,
      assignmentId: true,
      fieldId: true,
      category: true,
      createdAt: true,
      versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { createdAt: true, checksum: true } },
    },
  });
  const keep = new Set(onlyCurrentUploads(rows).map((row) => row.id));
  return rows.filter((row) => !keep.has(row.id)).map((row) => row.id);
}

/**
 * Latest AVAILABLE upload set per assignment+field (and assignment-only extras).
 * Used so every download / preview / zip prefers the contractor's newest files.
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
      category: true,
      updatedAt: true,
      createdAt: true,
      versions: {
        orderBy: { versionNumber: "desc" },
        take: 1,
        select: { filename: true, createdAt: true, checksum: true },
      },
    },
  });

  const groups = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!row.assignmentId) continue;
    const key = row.fieldId ? `${row.assignmentId}:${row.fieldId}` : `${row.assignmentId}:`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  for (const [key, group] of groups) {
    const set = currentUploadSet(group);
    const row = set[0]!;
    latest.set(key, {
      id: row.id,
      fieldId: row.fieldId,
      assignmentId: row.assignmentId,
      filename: row.versions[0]?.filename || "file",
      updatedAt: row.updatedAt,
      createdAt: row.createdAt,
      set: set.map((item) => ({ id: item.id, filename: item.versions[0]?.filename || "file" })),
    });
  }
  return latest;
}

/**
 * A file in the current upload set is served as itself.
 * An older link is rewritten onto the newest file of that field.
 */
export function servedDocumentId(requested: { id: string; status: string }, currentNewestFirst: string[]): string {
  if (currentNewestFirst.includes(requested.id)) return requested.id;
  return currentNewestFirst[0] || requested.id;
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

  const available = await tx.document.findMany({
    where: {
      organizationId,
      assignmentId: document.assignmentId,
      fieldId: document.fieldId,
      vendorId: document.vendorId,
      deletedAt: null,
      status: "AVAILABLE",
    },
    select: {
      id: true,
      assignmentId: true,
      fieldId: true,
      category: true,
      createdAt: true,
      versions: { orderBy: { versionNumber: "desc" }, take: 1, select: { createdAt: true, checksum: true } },
    },
  });
  return servedDocumentId(document, currentUploadSet(available).map((row) => row.id));
}

function isFileFieldType(type: string) {
  return type === "file" || type === "files" || type === "image" || type === "reupload";
}

/** Rewrite stored file answers so UI download buttons point at the newest AVAILABLE uploads. */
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
    next[field.id] =
      field.type === "files"
        ? latest.set.map((file) => ({ documentId: file.id, filename: file.filename }))
        : { documentId: latest.id, filename: latest.filename };
  }
  return next;
}

export function parseSchema(schema: unknown): FormSchemaDefinition | null {
  const parsed = formSchemaDefinition.safeParse(schema);
  return parsed.success ? parsed.data : null;
}
