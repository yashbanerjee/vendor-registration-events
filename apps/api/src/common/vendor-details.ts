import { formSchemaDefinition, type FormSchemaDefinition } from "@vmp/shared";
import type { Tx } from "../prisma/prisma.service";

/**
 * Stand number and sponsor / exhibitor company are saved on the vendor (asked at registration, or from
 * a dashboard popup for older accounts). A contractor may have several stands, each with its own sponsor.
 * When the vendor already gave them, the matching form fields are hidden and the saved answer is used.
 */
export const STAND_KEY = "stand_number";
export const SPONSOR_KEY = "sponsor_exhibitor_company_name";

export type StandSponsor = { standNumber: string; sponsorCompanyName: string };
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

/** Build stands from the old single-field shape (or from joined display strings). */
export function standsFromLegacy(standNumber: string, sponsorCompanyName: string): StandSponsor[] {
  const stands = standNumber.split(";").map((part) => part.trim()).filter(Boolean);
  const sponsors = sponsorCompanyName.split(";").map((part) => part.trim()).filter(Boolean);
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

/** Replace every stand row for a vendor and refresh the joined display columns. */
export async function replaceVendorStands(
  tx: Tx,
  organizationId: string,
  vendorId: string,
  stands: StandSponsor[],
) {
  const normalized = normalizeStands(stands);
  await tx.vendorStand.deleteMany({ where: { organizationId, vendorId } });
  if (normalized.length) {
    await tx.vendorStand.createMany({
      data: normalized.map((stand, index) => ({
        organizationId,
        vendorId,
        standNumber: stand.standNumber,
        sponsorCompanyName: stand.sponsorCompanyName,
        sortOrder: index,
      })),
    });
  }
  const flat = flattenedDetails({ stands: normalized });
  await tx.vendor.update({
    where: { id: vendorId },
    data: { standNumber: flat.standNumber, sponsorCompanyName: flat.sponsorCompanyName },
  });
  return normalized;
}
