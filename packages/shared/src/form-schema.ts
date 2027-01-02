import { z } from "zod";
import { normalizeStandKey } from "./filenames";

export const FIELD_TYPES = [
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
  "checkbox",
  "toggle",
  "file",
  "files",
  "reupload",
  "image",
  "url",
  "address",
  "country",
  "heading",
  "info",
  "repeater",
] as const;

export type FieldType = (typeof FIELD_TYPES)[number];

export const DISPLAY_ONLY_TYPES: FieldType[] = ["heading", "info"];

const conditionSchema = z.object({
  fieldId: z.string().uuid(),
  operator: z.enum(["eq", "neq", "includes"]),
  value: z.string(),
});

export const fieldSchema: z.ZodType<FormField> = z.lazy(() =>
  z.object({
    id: z.string().uuid(),
    key: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[a-z][a-z0-9_]*$/, "Use a lowercase internal key."),
    type: z.enum(FIELD_TYPES),
    label: z.string().min(1).max(200),
    description: z.string().max(5000).optional(),
    required: z.boolean(),
    placeholder: z.string().max(200).optional(),
    defaultValue: z.unknown().optional(),
    options: z
      .array(
        z.object({
          value: z.string().min(1).max(120),
          label: z.string().min(1).max(200),
        }),
      )
      .max(1000)
      .optional(),
    validation: z
      .object({
        minLength: z.number().int().nonnegative().optional(),
        maxLength: z.number().int().positive().optional(),
        min: z.number().optional(),
        max: z.number().optional(),
        pattern: z.string().max(200).optional(),
      })
      .optional(),
    file: z
      .object({
        accept: z.array(z.string()).max(20).optional(),
        maxSizeBytes: z.number().int().positive().max(1_073_741_824).optional(),
        maxFiles: z.number().int().positive().max(20).optional(),
      })
      .optional(),
    template: z
      .object({
        assetId: z.string().uuid(),
        filename: z.string().min(1).max(180),
      })
      .optional(),
    sectionId: z.string().uuid(),
    order: z.number().int().nonnegative(),
    conditional: conditionSchema.nullable().optional(),
    readOnly: z.boolean().optional(),
    children: z.array(fieldSchema).max(30).optional(),
  }),
);

export type FormField = {
  id: string;
  key: string;
  type: FieldType;
  label: string;
  description?: string;
  required: boolean;
  placeholder?: string;
  defaultValue?: unknown;
  options?: { value: string; label: string }[];
  validation?: {
    minLength?: number;
    maxLength?: number;
    min?: number;
    max?: number;
    pattern?: string;
  };
  file?: {
    accept?: string[];
    maxSizeBytes?: number;
    maxFiles?: number;
  };
  template?: {
    assetId: string;
    filename: string;
  };
  sectionId: string;
  order: number;
  conditional?: {
    fieldId: string;
    operator: "eq" | "neq" | "includes";
    value: string;
  } | null;
  readOnly?: boolean;
  children?: FormField[];
};

export const formSchemaDefinition = z.object({
  sections: z
    .array(
      z.object({
        id: z.string().uuid(),
        title: z.string().min(1).max(200),
        description: z.string().max(5000).optional(),
        order: z.number().int().nonnegative(),
      }),
    )
    .min(1)
    .max(50),
  fields: z.array(fieldSchema).max(300),
});

export type FormSchemaDefinition = z.infer<typeof formSchemaDefinition>;

export class FormValidationError extends Error {
  constructor(
    readonly issues: { fieldId: string; message: string }[],
  ) {
    super(issues.map((issue) => issue.message).join(" "));
    this.name = "FormValidationError";
  }
}

export class LockedFieldError extends Error {
  constructor(readonly fieldId: string) {
    super(`Field ${fieldId} is locked and cannot be changed.`);
    this.name = "LockedFieldError";
  }
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === "string") return value.trim() === "";
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

/** Unchecked consent/checkbox values (boolean false, empty list, or "false"). */
function isUncheckedCheckbox(value: unknown): boolean {
  if (value === false || value === "false") return true;
  return isEmpty(value);
}

export type FieldAnswer = { id: string; label: string; filled: boolean; required: boolean };

/** Answerable (non-display) fields from a schema, in form order, for export pickers. */
export function exportableFields(schema: FormSchemaDefinition): { id: string; key: string; label: string; type: FieldType }[] {
  return schema.fields
    .filter((field) => !DISPLAY_ONLY_TYPES.includes(field.type))
    .slice()
    .sort((left, right) => left.order - right.order)
    .map((field) => ({ id: field.id, key: field.key, label: field.label, type: field.type }));
}

/** Flatten a stored answer into a single spreadsheet cell. */
export function formatAnswerForExport(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (item && typeof item === "object") {
          const record = item as Record<string, unknown>;
          if (typeof record.filename === "string" && record.filename.trim()) return record.filename.trim();
          if (typeof record.documentId === "string" && record.documentId) return "Uploaded file";
          return formatAnswerForExport(item);
        }
        return formatAnswerForExport(item);
      })
      .filter(Boolean)
      .join("; ");
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.filename === "string" && record.filename.trim()) return record.filename.trim();
    if ("documentId" in record) return record.documentId ? "Uploaded file" : "";
    const addressParts = ["line1", "line2", "city", "region", "postalCode", "country"]
      .map((key) => record[key])
      .filter((part): part is string => typeof part === "string" && part.trim() !== "")
      .map((part) => part.trim());
    if (addressParts.length) return addressParts.join(", ");
    return Object.values(record)
      .map((part) => formatAnswerForExport(part))
      .filter(Boolean)
      .join("; ");
  }
  return String(value);
}

function hasAnswer(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (typeof value === "boolean" || typeof value === "number") return true;
  if (Array.isArray(value)) return value.some((item) => hasAnswer(item));
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if ("documentId" in record) return Boolean(record.documentId);
    return Object.values(record).some((item) => hasAnswer(item));
  }
  return false;
}

/** Visible answerable fields that still have no answer. */
export function unfilledFieldIds(schema: FormSchemaDefinition, values: Record<string, unknown>): string[] {
  return fieldAnswers(schema, values).filter((answer) => !answer.filled).map((answer) => answer.id);
}

/**
 * Fields the contractor already submitted, then the organizer cleared.
 * Answers the contractor never submitted stay locked after the form is sent.
 */
export function organizerReopenedFieldIds(
  schema: FormSchemaDefinition,
  submittedValues: Record<string, unknown>,
  currentValues: Record<string, unknown>,
): string[] {
  const filledAtSubmit = new Set(fieldAnswers(schema, submittedValues).filter((answer) => answer.filled).map((answer) => answer.id));
  return unfilledFieldIds(schema, currentValues).filter((fieldId) => filledAtSubmit.has(fieldId));
}

/** Answerable fields on a form, and whether the current answers include a value for each one. */
export function fieldAnswers(schema: FormSchemaDefinition, values: Record<string, unknown>): FieldAnswer[] {
  const byId = new Map<string, FormField>();
  const index = (fields: FormField[]) => {
    for (const field of fields) {
      byId.set(field.id, field);
      if (field.children) index(field.children);
    }
  };
  index(schema.fields);
  const answers: FieldAnswer[] = [];
  for (const field of schema.fields) {
    if (DISPLAY_ONLY_TYPES.includes(field.type)) continue;
    if (!isFieldVisible(field, values, byId)) continue;
    const value = values[field.id];
    const filled = field.type === "checkbox" ? !isUncheckedCheckbox(value) : hasAnswer(value);
    answers.push({ id: field.id, label: field.label, filled, required: field.required });
  }
  return answers;
}

function asText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

export function isFieldVisible(
  field: FormField,
  values: Record<string, unknown>,
  byId: Map<string, FormField>,
): boolean {
  if (!field.conditional) return true;
  const source = byId.get(field.conditional.fieldId);
  if (!source) return false;
  const current = values[field.conditional.fieldId];
  const expected = field.conditional.value;
  if (field.conditional.operator === "eq") return asText(current) === expected;
  if (field.conditional.operator === "neq") return asText(current) !== expected;
  if (Array.isArray(current)) return current.map(asText).includes(expected);
  return asText(current).split(",").includes(expected);
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return Object.keys(record)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = stable(record[key]);
        return acc;
      }, {});
  }
  return value ?? null;
}


/** Drop answers whose field ids are no longer in this form version (schema updates leave stale keys on old revisions). */
export function stripUnknownAnswers(fields: FormField[], values: Record<string, unknown>): Record<string, unknown> {
  const known = new Set<string>();
  const collect = (list: FormField[]) => {
    for (const field of list) {
      known.add(field.id);
      if (field.children) collect(field.children);
    }
  };
  collect(fields);
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (known.has(key)) next[key] = value;
  }
  return next;
}
export function valuesEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(stable(left ?? null)) === JSON.stringify(stable(right ?? null));
}

export function assertLockedFieldsUnchanged(input: {
  fields: FormField[];
  previous: Record<string, unknown>;
  next: Record<string, unknown>;
  editableFieldIds: ReadonlySet<string>;
}): void {
  const walk = (fields: FormField[]) => {
    for (const field of fields) {
      if (DISPLAY_ONLY_TYPES.includes(field.type)) continue;
      if (input.editableFieldIds.has(field.id)) {
        if (field.type === "repeater" && field.children?.length) {
          continue;
        }
        continue;
      }
      if (!valuesEqual(input.previous[field.id] ?? null, input.next[field.id] ?? null)) {
        throw new LockedFieldError(field.id);
      }
      if (field.type === "repeater" && field.children?.length) {
        const prevRows = Array.isArray(input.previous[field.id]) ? (input.previous[field.id] as Record<string, unknown>[]) : [];
        const nextRows = Array.isArray(input.next[field.id]) ? (input.next[field.id] as Record<string, unknown>[]) : [];
        if (prevRows.length !== nextRows.length) throw new LockedFieldError(field.id);
      }
    }
  };
  walk(input.fields);
  const known = new Set<string>();
  const collect = (fields: FormField[]) => {
    for (const field of fields) {
      known.add(field.id);
      if (field.children) collect(field.children);
    }
  };
  collect(input.fields);
  for (const key of Object.keys(input.next)) {
    if (known.has(key)) continue;
    // Leftover answers from a removed/renamed field on an older revision — ignore when unchanged.
    if (Object.prototype.hasOwnProperty.call(input.previous, key) && valuesEqual(input.previous[key], input.next[key])) {
      continue;
    }
    throw new LockedFieldError(key);
  }
}

function validateLeaf(field: FormField, value: unknown, issues: { fieldId: string; message: string }[]) {
  if (DISPLAY_ONLY_TYPES.includes(field.type)) return;
  const empty = field.type === "checkbox" ? isUncheckedCheckbox(value) : isEmpty(value);
  if (field.required && empty) {
    issues.push({ fieldId: field.id, message: `${field.label} is required.` });
    return;
  }
  if (empty) return;
  const text = asText(value);
  if (field.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) {
    issues.push({ fieldId: field.id, message: `${field.label} must be an email address.` });
  }
  if (field.type === "url") {
    try {
      const url = new URL(text);
      if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("protocol");
    } catch {
      issues.push({ fieldId: field.id, message: `${field.label} must be an http(s) URL.` });
    }
  }
  if ((field.type === "number" || field.type === "currency") && Number.isNaN(Number(value))) {
    issues.push({ fieldId: field.id, message: `${field.label} must be a number.` });
  }
  if (field.validation?.minLength && text.length < field.validation.minLength) {
    issues.push({ fieldId: field.id, message: `${field.label} is too short.` });
  }
  if (field.validation?.maxLength && text.length > field.validation.maxLength) {
    issues.push({ fieldId: field.id, message: `${field.label} is too long.` });
  }
  if (field.validation?.pattern) {
    const pattern = new RegExp(field.validation.pattern);
    if (!pattern.test(text)) issues.push({ fieldId: field.id, message: `${field.label} is invalid.` });
  }
  if ((field.type === "select" || field.type === "radio") && field.options?.length) {
    if (!field.options.some((option) => option.value === text)) {
      issues.push({ fieldId: field.id, message: `${field.label} has an unknown option.` });
    }
  }
  if ((field.type === "file" || field.type === "image" || field.type === "reupload") && value) {
    const record = value as { documentId?: string };
    if (!record.documentId) issues.push({ fieldId: field.id, message: `${field.label} is missing a document.` });
  }
  if (field.type === "files" && Array.isArray(value)) {
    for (const item of value) {
      if (!item || typeof item !== "object" || !(item as { documentId?: string }).documentId) {
        issues.push({ fieldId: field.id, message: `${field.label} contains an invalid file.` });
      }
    }
  }
}

export function validateSubmission(input: {
  schema: FormSchemaDefinition;
  values: Record<string, unknown>;
  editableFieldIds?: ReadonlySet<string>;
}): void {
  const issues: { fieldId: string; message: string }[] = [];
  const byId = new Map(input.schema.fields.map((field) => [field.id, field]));
  for (const field of input.schema.fields) {
    if (!isFieldVisible(field, input.values, byId)) continue;
    if (input.editableFieldIds && !input.editableFieldIds.has(field.id) && field.type !== "repeater") continue;
    if (field.type === "repeater") {
      const rows = Array.isArray(input.values[field.id]) ? (input.values[field.id] as Record<string, unknown>[]) : [];
      if (field.required && rows.length === 0) {
        issues.push({ fieldId: field.id, message: `${field.label} needs at least one row.` });
      }
      for (const row of rows) {
        for (const child of field.children ?? []) {
          validateLeaf(child, row[child.id], issues);
        }
      }
      continue;
    }
    validateLeaf(field, input.values[field.id], issues);
  }
  if (issues.length) throw new FormValidationError(issues);
}

/** Address PDF upload. Optional on the form unless the stand is listed below. */
export const ADDRESS_PDF_KEY = "address_pdf";

/** Stands that must upload the address PDF. Every other stand can upload it optionally. */
export const ADDRESS_PDF_REQUIRED_STANDS: readonly string[] = [
  "H1-G01",
  "H1-G02",
  "H1-G03",
  "H1-G04",
  "H1-G05",
  "H1-P01",
  "H1-P02",
  "H1-S02",
  "H1-S04",
  "H2-D01",
  "H2-G01",
  "H2-G02",
  "H2-P01",
  "H2-S01",
  "H2-S02",
  "H2-S03",
  "H2-S04",
  "H2-S05",
  "H3-D02",
  "H3-P01",
  "H3-P02",
  "H3-P03",
  "H3-P04",
  "H5-D01",
  "H5-D03",
  "H5-G01",
  "H5-G02",
  "H5-G03",
  "H5-G04",
  "H5-S01",
  "H5-S02",
  "H5-S03",
  "H5-S04",
  "H5-S05",
  "H5-S06",
  "H5-S07",
  "H5-S08",
  "H5-S09",
  "TE-D02",
  "TE-D03",
  "TE-D04",
  "TE-D05",
  "TE-D09",
  "TE-G01",
  "TE-G03",
  "TE-G04",
  "TE-G05",
  "TE-G06",
  "TE-G07",
  "TE-G08",
  "TE-P01",
  "TE-P02",
  "TE-P03",
  "TE-P04",
  "TE-P05",
  "TE-P06",
  "TE-P07",
  "TE-P08",
  "TE-P09",
  "TE-P10",
  "TE-P11",
  "TE-P12",
  "TE-P14",
  "TE-S01",
  "TE-S02",
  "TE-S03",
  "TE-S04",
  "TE-S05",
  "TE-S06",
  "TE-S07",
  "TE-S08",
  "TE-S09",
  "TE-S10",
];

export function addressPdfRequiredForStands(
  standNumbers: readonly string[],
  requiredStands: readonly string[] = ADDRESS_PDF_REQUIRED_STANDS,
): boolean {
  if (!requiredStands.length) return false;
  const required = new Set(requiredStands.map((stand) => normalizeStandKey(stand)).filter(Boolean));
  return standNumbers.some((stand) => required.has(normalizeStandKey(stand)));
}

/** Marks the address PDF required only for the stands that must upload it. */
export function withAddressPdfRequirement(
  schema: FormSchemaDefinition,
  standNumbers: readonly string[],
  requiredStands: readonly string[] = ADDRESS_PDF_REQUIRED_STANDS,
): FormSchemaDefinition {
  const required = addressPdfRequiredForStands(standNumbers, requiredStands);
  let changed = false;
  const fields = schema.fields.map((field) => {
    if (field.key !== ADDRESS_PDF_KEY || field.required === required) return field;
    changed = true;
    return { ...field, required };
  });
  return changed ? { ...schema, fields } : schema;
}

export function collectDocumentIds(fields: FormField[], values: Record<string, unknown>): string[] {
  const ids: string[] = [];
  const take = (value: unknown) => {
    if (!value) return;
    if (Array.isArray(value)) {
      for (const item of value) take(item);
      return;
    }
    if (typeof value === "object" && value && "documentId" in value) {
      const id = (value as { documentId?: unknown }).documentId;
      if (typeof id === "string") ids.push(id);
    }
  };
  for (const field of fields) {
    if (field.type === "file" || field.type === "files" || field.type === "image" || field.type === "reupload") take(values[field.id]);
    if (field.type === "repeater" && Array.isArray(values[field.id])) {
      for (const row of values[field.id] as Record<string, unknown>[]) {
        for (const child of field.children ?? []) take(row[child.id]);
      }
    }
  }
  return ids;
}
