import { formSchemaDefinition, type FormSchemaDefinition } from "@vmp/shared";
import type { Tx } from "../prisma/prisma.service";

/**
 * Stand number and sponsor / exhibitor company are saved on the vendor (asked at registration, or from
 * a dashboard popup for older accounts). When the vendor already gave them, the matching form fields
 * are hidden and the saved answer is used; otherwise the fields stay on the form.
 */
export const STAND_KEY = "stand_number";
export const SPONSOR_KEY = "sponsor_exhibitor_company_name";

export type VendorDetails = { standNumber: string; sponsorCompanyName: string };

const LINKS = [
  { key: STAND_KEY, prop: "standNumber" },
  { key: SPONSOR_KEY, prop: "sponsorCompanyName" },
] as const;

export function hasText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function detailsComplete(vendor: VendorDetails) {
  return hasText(vendor.standNumber) && hasText(vendor.sponsorCompanyName);
}

/** Form fields the vendor has already answered through their profile. */
export function providedDetailFields(schema: FormSchemaDefinition, vendor: VendorDetails) {
  return schema.fields.filter((field) => LINKS.some((link) => link.key === field.key && hasText(vendor[link.prop])));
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
    merged[field.id] = hasText(previous[field.id]) ? previous[field.id] : vendor[link.prop];
  }
  return merged;
}

/** Answers the vendor typed into the form, to be remembered on their profile. */
export function detailsFromValues(schema: FormSchemaDefinition, values: Record<string, unknown>): Partial<VendorDetails> {
  const found: Partial<VendorDetails> = {};
  for (const link of LINKS) {
    const field = schema.fields.find((candidate) => candidate.key === link.key);
    const value = field ? values[field.id] : undefined;
    if (hasText(value)) found[link.prop] = value.trim();
  }
  return found;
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