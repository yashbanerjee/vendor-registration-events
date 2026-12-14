import { formatAnswerForExport } from "@vmp/shared";

/** Helpers for the "Check answers" export: one Excel file plus every uploaded file, packed in a zip. */

/** A name that is safe as a file or folder name on Windows, macOS and Linux. */
export function safeSegment(name: string, fallback: string, max = 80): string {
  const cleaned = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "")
    .slice(0, max)
    .trim();
  return cleaned || fallback;
}

/** Adds " (2)", " (3)" … before the extension until the name is unused, then marks it used. */
export function uniqueName(name: string, used: Set<string>): string {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  let candidate = name;
  for (let count = 2; used.has(candidate.toLowerCase()); count += 1) candidate = `${base} (${count})${extension}`;
  used.add(candidate.toLowerCase());
  return candidate;
}

/** Excel sheet names: at most 31 characters, none of []:*?/\ and unique ignoring case. */
export function sheetTitle(name: string, used: Set<string>): string {
  const cleaned = name.replace(/[[\]:*?/\\]+/g, " ").replace(/\s+/g, " ").trim().replace(/^'+|'+$/g, "") || "Form";
  let candidate = cleaned.slice(0, 31).trim() || "Form";
  for (let count = 2; used.has(candidate.toLowerCase()); count += 1) {
    const suffix = ` (${count})`;
    candidate = `${cleaned.slice(0, 31 - suffix.length).trim()}${suffix}`;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

export type FileRef = { documentId: string; filename: string };

/** Every uploaded file inside one answer (a single file, a list of files, or files nested in a repeater). */
export function fileRefs(value: unknown, into: FileRef[] = []): FileRef[] {
  if (value === undefined || value === null) return into;
  if (Array.isArray(value)) {
    for (const item of value) fileRefs(item, into);
    return into;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.documentId === "string" && record.documentId) {
      into.push({ documentId: record.documentId, filename: typeof record.filename === "string" ? record.filename.trim() : "" });
      return into;
    }
    for (const nested of Object.values(record)) fileRefs(nested, into);
  }
  return into;
}

/** One spreadsheet cell. Files show the name they have inside the zip; empty answers stay empty. */
export function cellText(value: unknown, names: Map<string, string>): string {
  if (value === undefined || value === null) return "";
  if (Array.isArray(value)) {
    return value.map((item) => cellText(item, names)).filter(Boolean).join("; ");
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.documentId === "string" && record.documentId) {
      return names.get(record.documentId) ?? (typeof record.filename === "string" && record.filename.trim() ? record.filename.trim() : "Uploaded file");
    }
  }
  return formatAnswerForExport(value);
}

/** Column titles for a form: the field label, with the key added when two fields share a label. */
export function columnTitles(fields: { label: string; key: string }[]): string[] {
  const counts = new Map<string, number>();
  for (const field of fields) counts.set(field.label, (counts.get(field.label) ?? 0) + 1);
  const used = new Set<string>();
  return fields.map((field) => {
    const base = counts.get(field.label)! > 1 ? `${field.label} (${field.key})` : field.label;
    let title = base;
    for (let count = 2; used.has(title); count += 1) title = `${base} (${count})`;
    used.add(title);
    return title;
  });
}
