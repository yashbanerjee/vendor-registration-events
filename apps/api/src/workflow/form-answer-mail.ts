import { COUNTRIES, formatAnswerForExport, type FormField } from "@vmp/shared";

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
