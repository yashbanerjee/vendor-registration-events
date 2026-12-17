import { formSchemaDefinition, normalizeStandKey, type FormSchemaDefinition } from "@vmp/shared";
import type { Tx } from "../prisma/prisma.service";

/**
 * Stand number and sponsor / exhibitor company are saved on the vendor (asked at registration, or from
 * a dashboard popup for older accounts). A contractor may have several stands, each with its own sponsor.
 * When the vendor already gave them, the matching form fields are hidden and the saved answer is used.
 */
export const STAND_KEY = "stand_number";
export const SPONSOR_KEY = "sponsor_exhibitor_company_name";

export type StandSponsor = { standNumber: string; sponsorCompanyName: string };
export type VendorStandRow = StandSponsor & { id: string };
export type VendorDetails = { stands: StandSponsor[] };

const LINKS = [
  { key: STAND_KEY, from: (details: VendorDetails) => joinStands(details, "standNumber") },
  { key: SPONSOR_KEY, from: (details: VendorDetails) => joinStands(details, "sponsorCompanyName") },
] as const;

export function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function joinStands(details: VendorDetails, field: keyof StandSponsor) {
  return details.stands.map((stand) => stand[field].trim()).filter(Boolean).join("; ");
}

/** Display strings kept on the vendor row for lists and exports. */
export function flattenedDetails(details: VendorDetails) {
  return {
    standNumber: joinStands(details, "standNumber"),
    sponsorCompanyName: joinStands(details, "sponsorCompanyName"),
  };
}

export function standComplete(stand: StandSponsor) {
  return hasText(stand.standNumber) && hasText(stand.sponsorCompanyName) && stand.sponsorCompanyName.trim().length >= 2;
}

export function detailsComplete(vendor: VendorDetails) {
  return vendor.stands.length > 0 && vendor.stands.every(standComplete);
}

/** Clean and drop empty rows. */
export function normalizeStands(stands: StandSponsor[]): StandSponsor[] {
  const seen = new Set<string>();
  const out: StandSponsor[] = [];
  for (const stand of stands) {
    const standNumber = stand.standNumber.trim();
    const sponsorCompanyName = stand.sponsorCompanyName.trim();
    if (!standNumber && !sponsorCompanyName) continue;
    const key = standNumber.toLowerCase();
    if (standNumber && seen.has(key)) continue;
    if (standNumber) seen.add(key);
    out.push({ standNumber, sponsorCompanyName });
  }
  return out;
}

export type StandConflict = {
  standNumber: string;
  existingStandNumber: string;
  vendorId: string;
  companyName: string;
  contactName: string;
  email: string;
};

/**
 * Find contractors who already hold any of these stand numbers (same org).
 * Matching is case/spacing insensitive (`TE-P04` ≡ `TE P04`).
 */
export async function findStandConflicts(
  tx: Tx,
  organizationId: string,
  standNumbers: string[],
  excludeVendorId?: string,
): Promise<StandConflict[]> {
  const wanted = new Map<string, string>();
  for (const standNumber of standNumbers) {
    const key = normalizeStandKey(standNumber);
    if (!key) continue;
    if (!wanted.has(key)) wanted.set(key, standNumber.trim());
  }
  if (!wanted.size) return [];

  const conflicts: StandConflict[] = [];
  const claimed = new Set<string>();

  const rows = await tx.vendorStand.findMany({
    where: {
      organizationId,
      ...(excludeVendorId ? { vendorId: { not: excludeVendorId } } : {}),
      vendor: { archivedAt: null, hidden: false },
    },
    select: {
      standNumber: true,
      vendor: { select: { id: true, companyName: true, contactName: true, email: true } },
    },
  });
  for (const row of rows) {
    const key = normalizeStandKey(row.standNumber);
    const display = wanted.get(key);
    if (!display || claimed.has(key)) continue;
    claimed.add(key);
    conflicts.push({
      standNumber: display,
      existingStandNumber: row.standNumber,
      vendorId: row.vendor.id,
      companyName: row.vendor.companyName,
      contactName: row.vendor.contactName,
      email: row.vendor.email,
    });
  }

  // Older accounts may only have joined values on the vendor row.
  const legacy = await tx.vendor.findMany({
    where: {
      organizationId,
      archivedAt: null,
      hidden: false,
      ...(excludeVendorId ? { id: { not: excludeVendorId } } : {}),
      stands: { none: {} },
      standNumber: { not: "" },
    },
    select: { id: true, standNumber: true, companyName: true, contactName: true, email: true },
  });
  for (const vendor of legacy) {
    for (const stand of standsFromLegacy(vendor.standNumber, "")) {
      const key = normalizeStandKey(stand.standNumber);
      const display = wanted.get(key);
      if (!display || claimed.has(key)) continue;
      claimed.add(key);
      conflicts.push({
        standNumber: display,
        existingStandNumber: stand.standNumber,
        vendorId: vendor.id,
        companyName: vendor.companyName,
        contactName: vendor.contactName,
        email: vendor.email,
      });
    }
  }

  return conflicts;
}

/** Human message when a stand is already taken. */
export function standTakenMessage(conflicts: StandConflict[]) {
  const stands = [...new Set(conflicts.map((row) => row.standNumber).filter(Boolean))];
  if (stands.length === 1) {
    return `A contractor is already registered with stand number ${stands[0]}.`;
  }
  return `A contractor is already registered with stand number${stands.length ? `s ${stands.join(", ")}` : ""}.`;
}

/** Build stands from the old single-field shape (or from joined display strings). */
export function standsFromLegacy(standNumber: string, sponsorCompanyName: string): StandSponsor[] {
  const stands = standNumber
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const sponsors = sponsorCompanyName
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!stands.length && !sponsors.length) return [];
  if (!stands.length) return sponsors.map((sponsor) => ({ standNumber: "", sponsorCompanyName: sponsor }));
  return stands.map((stand, index) => ({
    standNumber: stand,
    sponsorCompanyName: sponsors[index] ?? sponsors[0] ?? "",
  }));
}

/** Form fields the vendor has already answered through their profile. */
export function providedDetailFields(schema: FormSchemaDefinition, vendor: VendorDetails) {
  return schema.fields.filter((field) => LINKS.some((link) => link.key === field.key && hasText(link.from(vendor))));
}

/** The form as the vendor sees it: questions they already answered are left out. */
export function withoutProvidedDetails(schema: FormSchemaDefinition, vendor: VendorDetails): FormSchemaDefinition {
  const hidden = new Set(providedDetailFields(schema, vendor).map((field) => field.id));
  if (!hidden.size) return schema;
  return { ...schema, fields: schema.fields.filter((field) => !hidden.has(field.id)) };
}

/** Puts the saved answers back into the values so the stored form is always complete. */
export function mergeProvidedDetails(
  schema: FormSchemaDefinition,
  vendor: VendorDetails,
  previous: Record<string, unknown>,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const merged = { ...input };
  for (const field of providedDetailFields(schema, vendor)) {
    const link = LINKS.find((entry) => entry.key === field.key)!;
    // Keep an answer that was already stored on an earlier revision, so locked answers never change.
    merged[field.id] = hasText(previous[field.id]) ? previous[field.id] : link.from(vendor);
  }
  return merged;
}

/** Answers the vendor typed into the form, to be remembered on their profile (one stand pair). */
export function detailsFromValues(schema: FormSchemaDefinition, values: Record<string, unknown>): Partial<VendorDetails> {
  const standField = schema.fields.find((candidate) => candidate.key === STAND_KEY);
  const sponsorField = schema.fields.find((candidate) => candidate.key === SPONSOR_KEY);
  const standNumber = standField && hasText(values[standField.id]) ? String(values[standField.id]).trim() : "";
  const sponsorCompanyName = sponsorField && hasText(values[sponsorField.id]) ? String(values[sponsorField.id]).trim() : "";
  if (!standNumber && !sponsorCompanyName) return {};
  return { stands: [{ standNumber, sponsorCompanyName }] };
}

/** Stand numbers a form offers, used for the dropdown at registration and in the popup. */
export function standOptionsFrom(schema: FormSchemaDefinition): string[] {
  const field = schema.fields.find((candidate) => candidate.key === STAND_KEY);
  return (field?.options ?? []).map((option) => option.value);
}

/**
 * The stand list shown in the contractor form. Registration and the dashboard popup use the same list,
 * taken from the newest published form that has a Stand Number dropdown.
 */
export async function loadStandOptions(tx: Tx, organizationId: string, preferred?: FormSchemaDefinition): Promise<string[]> {
  const first = preferred ? standOptionsFrom(preferred) : [];
  if (first.length) return first;
  const versions = await tx.formVersion.findMany({
    where: { organizationId, template: { archivedAt: null } },
    orderBy: { publishedAt: "desc" },
    select: { schema: true },
    take: 30,
  });
  for (const version of versions) {
    const parsed = formSchemaDefinition.safeParse(version.schema);
    if (!parsed.success) continue;
    const options = standOptionsFrom(parsed.data);
    if (options.length) return options;
  }
  return [];
}

/** Upsert stand rows (keep ids so form assignments stay linked) and refresh joined display columns. */
export async function replaceVendorStands(
  tx: Tx,
  organizationId: string,
  vendorId: string,
  stands: StandSponsor[],
): Promise<VendorStandRow[]> {
  const normalized = normalizeStands(stands);
  const existing = await tx.vendorStand.findMany({ where: { organizationId, vendorId } });
  const kept = new Set<string>();
  const saved: VendorStandRow[] = [];

  for (let index = 0; index < normalized.length; index += 1) {
    const stand = normalized[index]!;
    const match = existing.find(
      (row) => !kept.has(row.id) && row.standNumber.trim().toLowerCase() === stand.standNumber.toLowerCase(),
    );
    if (match) {
      const updated = await tx.vendorStand.update({
        where: { id: match.id },
        data: {
          standNumber: stand.standNumber,
          sponsorCompanyName: stand.sponsorCompanyName,
          sortOrder: index,
        },
      });
      kept.add(updated.id);
      saved.push({
        id: updated.id,
        standNumber: updated.standNumber,
        sponsorCompanyName: updated.sponsorCompanyName,
      });
      continue;
    }
    const created = await tx.vendorStand.create({
      data: {
        organizationId,
        vendorId,
        standNumber: stand.standNumber,
        sponsorCompanyName: stand.sponsorCompanyName,
        sortOrder: index,
      },
    });
    kept.add(created.id);
    saved.push({
      id: created.id,
      standNumber: created.standNumber,
      sponsorCompanyName: created.sponsorCompanyName,
    });
  }

  const removed = existing.filter((row) => !kept.has(row.id));
  if (removed.length) {
    const removedIds = removed.map((row) => row.id);
    // Closing forms for stands that were removed — fresh stands get a new blank form via sync.
    await tx.formAssignment.updateMany({
      where: { organizationId, vendorId, vendorStandId: { in: removedIds }, status: { not: "REVOKED" } },
      data: { status: "REVOKED", lockVersion: { increment: 1 } },
    });
    await tx.vendorStand.deleteMany({ where: { id: { in: removedIds } } });
  }

  const flat = flattenedDetails({ stands: normalized });
  await tx.vendor.update({
    where: { id: vendorId },
    data: { standNumber: flat.standNumber, sponsorCompanyName: flat.sponsorCompanyName },
  });
  return saved;
}

/**
 * Ensure the contractor has one open form copy per registered stand for every exhibition/form
 * they already have. New stands get a blank INVITED form (reset); removed stands were revoked above.
 */
export async function syncStandAssignments(
  tx: Tx,
  params: { organizationId: string; vendorId: string; createdById: string },
) {
  const stands = await tx.vendorStand.findMany({
    where: { organizationId: params.organizationId, vendorId: params.vendorId },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    select: { id: true },
  });
  if (!stands.length) return;

  const open = await tx.formAssignment.findMany({
    where: {
      organizationId: params.organizationId,
      vendorId: params.vendorId,
      status: { not: "REVOKED" },
    },
    select: {
      id: true,
      exhibitionId: true,
      formVersionId: true,
      vendorStandId: true,
      deadline: true,
      invitationSentAt: true,
      createdById: true,
    },
  });
  if (!open.length) return;

  const groups = new Map<string, typeof open>();
  for (const assignment of open) {
    const key = `${assignment.exhibitionId}:${assignment.formVersionId}`;
    const list = groups.get(key) ?? [];
    list.push(assignment);
    groups.set(key, list);
  }

  for (const group of groups.values()) {
    const byStand = new Map(group.filter((row) => row.vendorStandId).map((row) => [row.vendorStandId!, row]));
    const unscoped = group.filter((row) => !row.vendorStandId);
    const prototype = group[0]!;

    for (const stand of stands) {
      if (byStand.has(stand.id)) continue;
      const free = unscoped.shift();
      if (free) {
        await tx.formAssignment.update({
          where: { id: free.id },
          data: { vendorStandId: stand.id },
        });
        byStand.set(stand.id, free);
        continue;
      }
      await tx.formAssignment.create({
        data: {
          organizationId: params.organizationId,
          vendorId: params.vendorId,
          exhibitionId: prototype.exhibitionId,
          formVersionId: prototype.formVersionId,
          vendorStandId: stand.id,
          deadline: prototype.deadline,
          invitationSentAt: prototype.invitationSentAt,
          createdById: params.createdById || prototype.createdById,
          status: "INVITED",
        },
      });
    }
  }
}
