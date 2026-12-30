/** Electrical Power Order file fields on the contractor registration form. */
export const ELECTRIC_POWER_ORDER_FIELD_KEYS = ["electrical_power_order_form", "electrical_order_form"] as const;

export function isElectricPowerOrderField(field: { key?: string | null }) {
  return field.key === "electrical_power_order_form" || field.key === "electrical_order_form";
}

/** True when a form file answer already has an uploaded document. */
export function powerRequirementFilled(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value)) return value.some((item) => powerRequirementFilled(item));
  if (typeof value === "object") {
    const record = value as { documentId?: unknown; filename?: unknown };
    return Boolean(
      (typeof record.documentId === "string" && record.documentId) ||
        (typeof record.filename === "string" && record.filename.trim()),
    );
  }
  return false;
}

/**
 * Power fields that already have a file stay locked for the contractor.
 * A marked correction for that field can still be replaced. An empty field stays open.
 */
export function lockedUploadedPowerFieldIds(
  fields: { id: string; key?: string | null }[],
  values: Record<string, unknown>,
  correctionFieldIds: Iterable<string> = [],
): Set<string> {
  const unlocked = new Set(correctionFieldIds);
  const locked = new Set<string>();
  for (const field of fields) {
    if (!isElectricPowerOrderField(field) || unlocked.has(field.id)) continue;
    if (powerRequirementFilled(values[field.id])) locked.add(field.id);
  }
  return locked;
}
