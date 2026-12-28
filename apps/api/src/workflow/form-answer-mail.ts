import { COUNTRIES, DISPLAY_ONLY_TYPES, formatAnswerForExport, valuesEqual, type FormField, type FormSchemaDefinition } from "@vmp/shared";
import { fileEntries } from "../common/form-baseline";

/** Typed and chosen answers an organizer can clear on the review page. Files use their own remove control. */
export const REMOVABLE_TEXT_FIELD_TYPES = new Set([
  "text",
  "textarea",
  "email",
  "tel",
  "number",
  "currency",
  "date",
  "time",
  "datetime",
  "select",
  "multiselect",
  "radio",
  "url",
  "address",
  "country",
]);

export function isRemovableTextField(
  field: Pick<FormField, "type" | "key">,
  stand: { standNumber: string; sponsorCompanyName: string } | null,
) {
  if (!REMOVABLE_TEXT_FIELD_TYPES.has(field.type)) return false;
  // Stand and sponsor come from registration. The contractor form hides them, so clearing them would not stay cleared.
  if (field.key === "stand_number" && stand?.standNumber.trim()) return false;
  if (field.key === "sponsor_exhibitor_company_name" && stand?.sponsorCompanyName.trim()) return false;
  return true;
}

export function hasRemovableTextAnswer(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "number" || typeof value === "boolean") return true;
  if (Array.isArray(value)) return value.some((item) => hasRemovableTextAnswer(item));
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).some((item) => hasRemovableTextAnswer(item));
  return false;
}

/** Readable answer text for the contractor email and the review team copy. */
export function textAnswerForMail(field: Pick<FormField, "type" | "options">, value: unknown): string {
  if (value == null || value === "") return "";
  if (field.type === "country" && typeof value === "string") {
    return COUNTRIES.find((country) => country.code === value)?.name ?? value;
  }
  if ((field.type === "select" || field.type === "radio") && typeof value === "string") {
    return field.options?.find((option) => option.value === value)?.label ?? value;
  }
  if (field.type === "multiselect" && Array.isArray(value)) {
    return value
      .map((item) => field.options?.find((option) => option.value === String(item))?.label ?? String(item))
      .join(", ");
  }
  return formatAnswerForExport(value);
}

export function formAnswerUpdateMail(input: {
  companyName: string;
  formName: string;
  exhibitionName: string;
  standLabel: string;
  standNumber?: string;
  removedFiles: string[];
  uploadedFiles: string[];
  removedAnswers: { label: string; text: string }[];
}) {
  const standBit = input.standNumber ? ` · ${input.standNumber}` : "";
  const where = `${input.formName}${input.standLabel ? ` (${input.standLabel})` : ""}`;
  const removedFiles = [...new Set(input.removedFiles)];
  const uploadedFiles = [...new Set(input.uploadedFiles)];
  const answerBlock = input.removedAnswers
    .map((answer, index) => `${index + 1}. ${answer.label}\nRemoved text: ${answer.text}`)
    .join("\n\n");

  const adminParts = [
    `${input.companyName} form was updated on ${input.formName} for ${input.exhibitionName}${input.standLabel ? ` · ${input.standLabel}` : ""}.`,
  ];
  if (input.removedAnswers.length) {
    adminParts.push(`Removed text fields:\n${answerBlock}`);
  }
  if (removedFiles.length) adminParts.push(`Removed files: ${removedFiles.join(", ")}.`);
  if (uploadedFiles.length) adminParts.push(`Uploaded files: ${uploadedFiles.join(", ")}.`);

  const vendorParts = [`Dear ${input.companyName},`, "", `The organizer updated ${where}.`];
  if (input.removedAnswers.length) {
    vendorParts.push("", "These text fields were removed and need to be filled again:", "", answerBlock);
  }
  if (removedFiles.length) {
    vendorParts.push("", `These files were removed and need to be uploaded again: ${removedFiles.join(", ")}.`);
  }
  if (uploadedFiles.length) {
    vendorParts.push("", `These files were uploaded for you: ${uploadedFiles.join(", ")}.`);
  }
  if (input.removedAnswers.length || removedFiles.length) {
    vendorParts.push("", "Open your contractor portal, fill any missing answers, upload any missing files, and submit the form again.");
  } else {
    vendorParts.push("", "You can review the uploaded files in your contractor portal.");
  }

  const needsAction = input.removedAnswers.length > 0 || removedFiles.length > 0;
  return {
    subjectLine: `Form updated for ${input.companyName}${standBit}`,
    bodyText: adminParts.join("\n\n"),
    vendorSubjectLine: needsAction
      ? `Please update your form – ${input.exhibitionName}${standBit}`
      : `Form files updated – ${input.exhibitionName}${standBit}`,
    vendorBodyText: vendorParts.join("\n"),
  };
}

const FILE_FIELD_TYPES = new Set(["file", "files", "image", "reupload"]);

export type SubmissionChanges = {
  documents: { label: string; files: string[] }[];
  details: { label: string; text: string }[];
};

function oneLine(value: string, max = 200) {
  const text = value.replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Documents and answers a contractor changed since the form was last submitted. */
export function submissionChanges(input: {
  schema: FormSchemaDefinition;
  previous: Record<string, unknown>;
  next: Record<string, unknown>;
  fieldIds?: ReadonlySet<string>;
  skipFieldIds?: ReadonlySet<string>;
}): SubmissionChanges {
  const changes: SubmissionChanges = { documents: [], details: [] };
  const fields = [...input.schema.fields].sort((left, right) => {
    const section = (field: FormField) => input.schema.sections.find((item) => item.id === field.sectionId)?.order ?? 0;
    return section(left) - section(right) || left.order - right.order;
  });
  for (const field of fields) {
    if (DISPLAY_ONLY_TYPES.includes(field.type)) continue;
    if (input.fieldIds && !input.fieldIds.has(field.id)) continue;
    if (input.skipFieldIds?.has(field.id)) continue;
    const before = input.previous[field.id];
    const after = input.next[field.id];
    if (FILE_FIELD_TYPES.has(field.type)) {
      const old = new Set(fileEntries(before).map((file) => file.documentId));
      const current = fileEntries(after);
      const added = current.filter((file) => !old.has(file.documentId));
      if (added.length) changes.documents.push({ label: field.label, files: added.map((file) => file.filename) });
      else if (old.size && current.length < old.size) changes.documents.push({ label: field.label, files: [] });
      continue;
    }
    const oldText = textAnswerForMail(field, before);
    const newText = textAnswerForMail(field, after);
    if (valuesEqual(before, after) || oldText === newText) continue;
    if (field.type === "checkbox" && !oldText && newText === "false") continue;
    changes.details.push({
      label: field.label,
      text: field.type === "checkbox" ? (after === true || after === "true" ? "Yes" : oneLine(newText)) : oneLine(newText),
    });
  }
  return changes;
}

/** Contractor identity and changed items appended to the admin submission email. */
export function submissionDetailsForMail(input: {
  companyName: string;
  contactName?: string;
  email: string;
  standNumber?: string;
  sponsorCompanyName?: string;
  changes?: SubmissionChanges;
}) {
  const identity = [
    `Contractor: ${input.companyName}`,
    input.contactName?.trim() ? `Contact: ${input.contactName.trim()}` : "",
    `Email: ${input.email}`,
    `Stand number: ${input.standNumber?.trim() || "Not provided"}`,
    input.sponsorCompanyName?.trim() ? `Sponsor / exhibitor: ${input.sponsorCompanyName.trim()}` : "",
  ].filter(Boolean).join("\n");
  const parts = [identity];
  if (input.changes) {
    const { documents, details } = input.changes;
    if (documents.length) {
      parts.push(["Updated documents:", ...documents.map((item) => `• ${item.label}: ${item.files.length ? item.files.join(", ") : "Removed"}`)].join("\n"));
    }
    if (details.length) {
      parts.push(["Updated details:", ...details.map((item) => `• ${item.label}: ${item.text || "Cleared"}`)].join("\n"));
    }
    if (!documents.length && !details.length) parts.push("No documents or details were changed.");
  }
  return parts.join("\n\n");
}
