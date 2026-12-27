import ExcelJS from "exceljs";
import { DISPLAY_ONLY_TYPES, isFieldVisible, normalizeStandKey, type FormField, type FormSchemaDefinition } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";
import { onlyCurrentUploads, parseSchema } from "../common/latest-files";
import { verifiedDesignDocuments } from "../documents/verified-designs";
import type { Tx } from "../prisma/prisma.service";
import { approvedDesignStandKeys, contractorStatusLabel, DESIGN_RECEIVED, render3dFieldIds } from "./contractor-report";
import { cellText, fileRefs, sheetTitle } from "./review-export";

const NAVY = "0F2C59";
const TEAL = "14919B";
const WHITE = "FFFFFF";
const INK = "1A2332";
const MUTED = "5B6B7C";
const ZEBRA = "F4F7FB";
const LINE = "D7DEE8";
const GREEN = "166534";
const GREEN_BG = "DCFCE7";
const RED = "991B1B";
const RED_BG = "FEE2E2";
const LINK = "1D4E89";

const FILE_TYPES = new Set(["file", "files", "image", "reupload"]);
/** Already shown in the fixed contractor columns. */
const DUPLICATE_KEYS = new Set(["stand_number", "sponsor_exhibitor_company_name"]);

export type AnswerFile = { id: string; filename: string; fieldId: string | null; uploadedAt: Date };

export type AnswersAssignment = {
  id: string;
  status: string;
  formId: string;
  versionNumber: number;
  schema: FormSchemaDefinition;
  values: Record<string, unknown>;
  files: AnswerFile[];
  vendor: { companyName: string; contactName: string; email: string; phone: string };
  standNumber: string;
  sponsorCompanyName: string;
  designReceived: boolean;
};

export type AnswerFileGroup = { key: string; label: string; section: string; files: AnswerFile[] };

export function isFileField(field: { type: string }) {
  return FILE_TYPES.has(field.type);
}

/** Answerable fields in the order the form shows them: section by section. */
export function orderedFormFields(schema: FormSchemaDefinition) {
  const sections = [...schema.sections].sort((a, b) => a.order - b.order);
  const rank = new Map(sections.map((section, index) => [section.id, index]));
  const titles = new Map(sections.map((section) => [section.id, section.title]));
  return schema.fields
    .filter((field) => !DISPLAY_ONLY_TYPES.includes(field.type))
    .sort((a, b) => (rank.get(a.sectionId) ?? 999) - (rank.get(b.sectionId) ?? 999) || a.order - b.order)
    .map((field) => ({ field, section: titles.get(field.sectionId) || "Other" }));
}

/** Current uploads for one field, newest first. Single-file fields keep only the newest upload. */
export function filesForField(field: FormField, values: Record<string, unknown>, files: AnswerFile[]) {
  const referenced = new Set(fileRefs(values[field.id] ?? values[field.key]).map((ref) => ref.documentId));
  const found = files
    .filter((file) => file.fieldId === field.id || referenced.has(file.id))
    .sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime());
  return field.type === "files" ? found : found.slice(0, 1);
}

/** Every current file on a form, grouped by field in form order. */
export function groupAnswerFiles(schema: FormSchemaDefinition, values: Record<string, unknown>, files: AnswerFile[]): AnswerFileGroup[] {
  const groups: AnswerFileGroup[] = [];
  const claimed = new Set<string>();
  for (const { field, section } of orderedFormFields(schema)) {
    if (!isFileField(field)) continue;
    const found = filesForField(field, values, files);
    for (const file of found) claimed.add(file.id);
    if (found.length) groups.push({ key: field.key, label: field.label, section, files: found });
  }
  const fieldIds = new Set(schema.fields.filter(isFileField).map((field) => field.id));
  const other = files
    .filter((file) => !claimed.has(file.id) && !(file.fieldId && fieldIds.has(file.fieldId)))
    .sort((a, b) => b.uploadedAt.getTime() - a.uploadedAt.getTime());
  if (other.length) groups.push({ key: "other_files", label: "Other files", section: "Other", files: other });
  return groups;
}

const DOCUMENT_SELECT = {
  id: true,
  fieldId: true,
  vendorId: true,
  assignmentId: true,
  category: true,
  createdAt: true,
  versions: { orderBy: { versionNumber: "desc" as const }, take: 1, select: { filename: true, createdAt: true, checksum: true } },
};

/** Current answers and uploads for the Check answers workbook and file viewer, in the order given. */
export async function loadReviewAnswers(tx: Tx, organizationId: string, ids: string[], withDesign = false): Promise<AnswersAssignment[]> {
  const found = await tx.formAssignment.findMany({
    where: { organizationId, id: { in: ids }, status: { not: "REVOKED" }, vendor: ACTIVE_CONTRACTOR },
    select: {
      id: true,
      status: true,
      vendorId: true,
      formVersionId: true,
      vendor: { select: { companyName: true, contactName: true, email: true, phone: true, standNumber: true, sponsorCompanyName: true } },
      vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
      submission: { select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } } },
      documents: { where: { deletedAt: null, status: "AVAILABLE" }, select: DOCUMENT_SELECT },
    },
  });
  if (!found.length) return [];
  const versions = await tx.formVersion.findMany({
    where: { organizationId, id: { in: [...new Set(found.map((row) => row.formVersionId))] } },
    select: { id: true, versionNumber: true, templateId: true, schema: true },
  });
  const byVersion = new Map(versions.map((version) => [version.id, { ...version, parsed: parseSchema(version.schema) }]));

  // A few answers point at an upload stored outside this form copy.
  const outside = [
    ...new Set(
      found.flatMap((row) => {
        const attached = new Set(row.documents.map((doc) => doc.id));
        return fileRefs(row.submission?.revisions[0]?.data).map((ref) => ref.documentId).filter((id) => !attached.has(id));
      }),
    ),
  ].filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id));
  const extras = outside.length
    ? await tx.document.findMany({ where: { organizationId, id: { in: outside }, deletedAt: null, status: "AVAILABLE" }, select: DOCUMENT_SELECT })
    : [];
  const extraById = new Map(extras.map((doc) => [doc.id, doc]));

  let approved = new Set<string>();
  if (withDesign) {
    const all = await tx.formVersion.findMany({ where: { organizationId }, select: { schema: true } });
    const designs = await verifiedDesignDocuments(tx, organizationId, render3dFieldIds(all.map((row) => row.schema)));
    approved = new Set(approvedDesignStandKeys(designs));
  }

  const byId = new Map(found.map((row) => [row.id, row]));
  const rows: AnswersAssignment[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    const version = row ? byVersion.get(row.formVersionId) : undefined;
    if (!row || !version?.parsed) continue;
    const raw = row.submission?.revisions[0]?.data;
    const values = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const schema = version.parsed;
    const typed = (key: string) => {
      const field = schema.fields.find((item) => item.key === key);
      return field ? answerText(field, values[field.id]) : "";
    };
    const standNumber = row.vendorStand?.standNumber || row.vendor.standNumber || typed("stand_number");
    const sponsorCompanyName = row.vendorStand?.sponsorCompanyName || row.vendor.sponsorCompanyName || typed("sponsor_exhibitor_company_name");
    const documents = onlyCurrentUploads(row.documents);
    for (const refId of new Set(fileRefs(values).map((ref) => ref.documentId))) {
      const extra = extraById.get(refId);
      if (extra && extra.vendorId === row.vendorId && !documents.some((doc) => doc.id === refId)) documents.push(extra);
    }
    rows.push({
      id: row.id,
      status: row.status,
      formId: version.templateId,
      versionNumber: version.versionNumber,
      schema,
      values,
      files: documents.flatMap((doc) => {
        const latest = doc.versions[0];
        return latest ? [{ id: doc.id, filename: latest.filename, fieldId: doc.fieldId, uploadedAt: latest.createdAt }] : [];
      }),
      vendor: {
        companyName: row.vendor.companyName,
        contactName: row.vendor.contactName || "",
        email: row.vendor.email || "",
        phone: row.vendor.phone || "",
      },
      standNumber,
      sponsorCompanyName,
      designReceived: DESIGN_RECEIVED.has(row.status) || approved.has(normalizeStandKey(standNumber)),
    });
  }
  return rows;
}

function fill(cell: ExcelJS.Cell, argb: string) {
  cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb } };
}

function header(cell: ExcelJS.Cell, value: string, bg = NAVY) {
  cell.value = value;
  fill(cell, bg);
  cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: WHITE } };
  cell.alignment = { vertical: "middle", horizontal: "center", wrapText: true };
  cell.border = { right: { style: "thin", color: { argb: WHITE } }, bottom: { style: "thin", color: { argb: WHITE } } };
}

function body(cell: ExcelJS.Cell, zebra: boolean) {
  cell.font = { name: "Calibri", size: 10, color: { argb: INK } };
  cell.alignment = { vertical: "middle", wrapText: true };
  cell.border = { bottom: { style: "hair", color: { argb: LINE } }, right: { style: "hair", color: { argb: LINE } } };
  if (zebra) fill(cell, ZEBRA);
}

function link(cell: ExcelJS.Cell, text: string, hyperlink: string, tooltip: string) {
  cell.value = { text, hyperlink, tooltip };
  fill(cell, GREEN_BG);
  cell.font = { name: "Calibri", size: 10, bold: true, underline: true, color: { argb: GREEN } };
  cell.alignment = { vertical: "middle", horizontal: "center" };
}

function answerText(field: FormField, value: unknown) {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  const label = (item: unknown) => field.options?.find((option) => option.value === item)?.label ?? cellText(item, new Map());
  if (field.options?.length) return Array.isArray(value) ? value.map(label).filter(Boolean).join("; ") : label(value);
  return cellText(value, new Map());
}

export function viewerUrl(origin: string, assignmentId: string, options: { field?: string; file?: string } = {}) {
  const params = new URLSearchParams();
  if (options.field) params.set("field", options.field);
  if (options.file) params.set("file", options.file);
  const query = params.toString();
  return `${origin}/admin/files/${assignmentId}${query ? `?${query}` : ""}`;
}

/** Check answers workbook: one row per stand, with every uploaded file opening in the browser. */
export async function buildAnswersWorkbook(assignments: AnswersAssignment[], origin: string, generatedAt = new Date()) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = "iktva Contractor Portal";
  workbook.created = generatedAt;
  const used = new Set<string>();
  const fileRows: { assignment: AnswersAssignment; section: string; label: string; fieldKey: string; file: AnswerFile }[] = [];

  const groups = new Map<string, AnswersAssignment[]>();
  for (const assignment of assignments) {
    const group = groups.get(assignment.formId) ?? [];
    group.push(assignment);
    groups.set(assignment.formId, group);
  }

  for (const group of groups.values()) {
    const newest = group.reduce((best, item) => (item.versionNumber > best.versionNumber ? item : best));
    const fields = orderedFormFields(newest.schema).filter(({ field }) => !DUPLICATE_KEYS.has(field.key));

    const seen = new Set<string>();
    const rows = group.filter((assignment) => {
      const stand = normalizeStandKey(assignment.standNumber);
      const sponsor = assignment.sponsorCompanyName.trim().toLowerCase();
      if (!stand && !sponsor) return true;
      const key = `${stand}|${sponsor}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    const fixed = [
      { title: "Sponsor name", width: 26 },
      { title: "Stand number", width: 12 },
      { title: "Contractor company name", width: 26 },
      { title: "All files", width: 14 },
      { title: "Missing required", width: 11 },
      { title: "Design received", width: 11 },
      { title: "Status", width: 18 },
      { title: "Contractor name", width: 18 },
      { title: "Email", width: 26 },
      { title: "Mobile number", width: 16 },
    ];
    const total = fixed.length + fields.length;
    const sheet = workbook.addWorksheet(sheetTitle("Answers", used), {
      views: [{ state: "frozen", xSplit: 2, ySplit: 3, showGridLines: false }],
      properties: { tabColor: { argb: NAVY } },
    });

    sheet.mergeCells(1, 3, 1, fixed.length);
    sheet.mergeCells(1, 1, 1, 2);
    const title = sheet.getCell(1, 1);
    title.value = `Check answers (${rows.length})`;
    title.font = { name: "Calibri", size: 12, bold: true, color: { argb: NAVY } };
    title.alignment = { vertical: "middle" };
    const intro = sheet.getCell(1, 3);
    intro.value = "Click a green View cell to open that file in your browser. The All files tab lists every file by name.";
    intro.font = { name: "Calibri", size: 11, color: { argb: MUTED } };
    intro.alignment = { vertical: "middle" };
    sheet.getRow(1).height = 26;

    sheet.mergeCells(2, 1, 2, fixed.length);
    header(sheet.getCell(2, 1), "Contractor", TEAL);
    let start = 0;
    while (start < fields.length) {
      let end = start;
      while (end + 1 < fields.length && fields[end + 1]!.section === fields[start]!.section) end += 1;
      const from = fixed.length + start + 1;
      const to = fixed.length + end + 1;
      if (to > from) sheet.mergeCells(2, from, 2, to);
      header(sheet.getCell(2, from), fields[start]!.section, TEAL);
      start = end + 1;
    }
    sheet.getRow(2).height = 22;

    fixed.forEach((column, index) => {
      header(sheet.getCell(3, index + 1), column.title);
      sheet.getColumn(index + 1).width = column.width;
    });
    fields.forEach(({ field }, index) => {
      const col = fixed.length + index + 1;
      header(sheet.getCell(3, col), field.label);
      sheet.getColumn(col).width = isFileField(field) ? 16 : 22;
    });
    sheet.getRow(3).height = 58;
    sheet.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: total } };

    rows.forEach((assignment, index) => {
      const row = sheet.getRow(4 + index);
      row.height = 30;
      for (let col = 1; col <= total; col += 1) body(row.getCell(col), index % 2 === 1);
      const own = new Map(assignment.schema.fields.map((field) => [field.key, field]));
      const byId = new Map(assignment.schema.fields.map((field) => [field.id, field]));
      let missing = 0;
      const fileGroups = groupAnswerFiles(assignment.schema, assignment.values, assignment.files);
      const byKey = new Map(fileGroups.map((item) => [item.key, item.files]));
      let fileCount = 0;
      for (const item of fileGroups) {
        fileCount += item.files.length;
        for (const file of item.files) fileRows.push({ assignment, section: item.section, label: item.label, fieldKey: item.key, file });
      }

      fields.forEach(({ field }, offset) => {
        const cell = row.getCell(fixed.length + offset + 1);
        const ownField = own.get(field.key);
        if (!ownField) return;
        const value = assignment.values[ownField.id] ?? assignment.values[ownField.key];
        const required = ownField.required && !ownField.readOnly && isFieldVisible(ownField, assignment.values, byId);
        if (isFileField(ownField)) {
          const files = byKey.get(ownField.key) ?? [];
          if (files.length) {
            const url = viewerUrl(origin, assignment.id, files.length === 1 ? { field: field.key, file: files[0]!.id } : { field: field.key });
            link(cell, files.length === 1 ? "View" : `View ${files.length} files`, url, files.map((file) => file.filename).join(", ").slice(0, 250));
          } else if (required) {
            missing += 1;
            cell.value = "Missing";
            fill(cell, RED_BG);
            cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: RED } };
            cell.alignment = { vertical: "middle", horizontal: "center" };
          }
          return;
        }
        const text = answerText(ownField, value);
        cell.value = text;
        const unchecked = ownField.type === "checkbox" && (value === false || value === "false");
        if (required && (!text || unchecked)) {
          missing += 1;
          cell.value = "Missing";
          fill(cell, RED_BG);
          cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: RED } };
          cell.alignment = { vertical: "middle", horizontal: "center" };
        }
      });

      row.getCell(1).value = assignment.sponsorCompanyName;
      row.getCell(2).value = assignment.standNumber;
      row.getCell(3).value = assignment.vendor.companyName;
      if (fileCount) link(row.getCell(4), `Open ${fileCount} file${fileCount === 1 ? "" : "s"}`, viewerUrl(origin, assignment.id), "Open every file for this stand");
      else row.getCell(4).value = "No files";
      const missingCell = row.getCell(5);
      missingCell.value = missing;
      missingCell.alignment = { vertical: "middle", horizontal: "center" };
      fill(missingCell, missing ? RED_BG : GREEN_BG);
      missingCell.font = { name: "Calibri", size: 10, bold: true, color: { argb: missing ? RED : GREEN } };
      row.getCell(6).value = assignment.designReceived ? "YES" : "";
      row.getCell(6).alignment = { vertical: "middle", horizontal: "center" };
      row.getCell(7).value = contractorStatusLabel(assignment.status);
      row.getCell(8).value = assignment.vendor.contactName;
      row.getCell(9).value = assignment.vendor.email;
      row.getCell(10).value = assignment.vendor.phone;
    });
  }

  if (!groups.size) {
    workbook.addWorksheet("Answers").addRow(["No contractors matched this export."]);
  }

  const list = workbook.addWorksheet(sheetTitle("All files", used), {
    views: [{ state: "frozen", ySplit: 1, showGridLines: false }],
    properties: { tabColor: { argb: TEAL } },
  });
  const columns = [
    { title: "Sponsor name", width: 28 },
    { title: "Stand number", width: 12 },
    { title: "Contractor company name", width: 28 },
    { title: "Section", width: 20 },
    { title: "Document", width: 34 },
    { title: "File name", width: 44 },
    { title: "Uploaded", width: 18 },
    { title: "Open", width: 12 },
  ];
  columns.forEach((column, index) => {
    header(list.getCell(1, index + 1), column.title);
    list.getColumn(index + 1).width = column.width;
  });
  list.getRow(1).height = 26;
  list.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  fileRows.forEach(({ assignment, section, label, fieldKey, file }, index) => {
    const row = list.getRow(index + 2);
    row.values = [
      assignment.sponsorCompanyName,
      assignment.standNumber,
      assignment.vendor.companyName,
      section,
      label,
      file.filename,
      file.uploadedAt.toLocaleString("en-GB", { timeZone: "Asia/Riyadh", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }),
    ];
    row.height = 22;
    for (let col = 1; col <= columns.length; col += 1) body(row.getCell(col), index % 2 === 1);
    const open = row.getCell(8);
    link(open, "View", viewerUrl(origin, assignment.id, { field: fieldKey, file: file.id }), file.filename.slice(0, 250));
    open.font = { name: "Calibri", size: 10, bold: true, underline: true, color: { argb: LINK } };
  });
  if (!fileRows.length) {
    list.getCell(2, 1).value = "No uploaded files.";
    list.getCell(2, 1).font = { color: { argb: MUTED } };
  }

  return Buffer.from(await workbook.xlsx.writeBuffer());
}
