import { COUNTRIES, type FormField } from "@vmp/shared";

/** An answer as plain text, the way an admin or a shared-link visitor should read it. Empty means "not answered". */
export function displayAnswer(field: FormField, value: unknown): string {
  if (value == null || value === "") return "";
  if (field.type === "toggle") return value ? "Yes" : "No";
  if (field.type === "country" && typeof value === "string") return COUNTRIES.find((country) => country.code === value)?.name ?? value;
  if ((field.type === "select" || field.type === "radio") && typeof value === "string") {
    return field.options?.find((option) => option.value === value)?.label ?? value;
  }
  if ((field.type === "multiselect" || field.type === "checkbox") && Array.isArray(value)) {
    return value.map((item) => field.options?.find((option) => option.value === String(item))?.label ?? String(item)).join(", ");
  }
  if (Array.isArray(value)) return value.map((item) => (typeof item === "object" ? fileName(item) : String(item))).filter(Boolean).join(", ");
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("filename" in record) return fileName(record);
    return Object.values(record).filter((item) => item != null && item !== "").map(String).join(", ");
  }
  return String(value);
}

export function fileEntries(value: unknown): { documentId: string; filename: string }[] {
  const items = Array.isArray(value) ? value : value ? [value] : [];
  return items.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as { documentId?: unknown; filename?: unknown };
    const filename = typeof record.filename === "string" && record.filename ? record.filename : "Uploaded file";
    const documentId = typeof record.documentId === "string" ? record.documentId : "";
    return [{ documentId, filename }];
  });
}

function fileName(value: unknown) {
  if (!value || typeof value !== "object" || !("filename" in value)) return "";
  const name = (value as { filename?: unknown }).filename;
  return typeof name === "string" ? name : "Uploaded file";
}
