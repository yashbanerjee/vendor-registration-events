import assert from "node:assert/strict";
import { test } from "node:test";
import ExcelJS from "exceljs";
import type { FormField, FormSchemaDefinition } from "@vmp/shared";
import { buildAnswersWorkbook, groupAnswerFiles, orderedFormFields, type AnswersAssignment } from "./answers-workbook";

const field = (id: string, key: string, type: FormField["type"], sectionId: string, order: number, required = true): FormField => ({
  id, key, type, sectionId, order, required, label: key,
});

const schema: FormSchemaDefinition = {
  sections: [
    { id: "s2", title: "Second", order: 1 },
    { id: "s1", title: "First", order: 0 },
  ],
  fields: [
    field("f3", "notes", "text", "s2", 0, false),
    field("f2", "renders", "files", "s1", 1),
    field("f1", "license", "file", "s1", 0),
    field("f4", "bond", "file", "s2", 1),
  ],
};

const assignment: AnswersAssignment = {
  id: "a1",
  status: "SUBMITTED_PENDING_REVIEW",
  formId: "t1",
  versionNumber: 1,
  schema,
  values: { f3: "hello" },
  files: [
    { id: "old", filename: "old.pdf", fieldId: "f1", uploadedAt: new Date("2026-01-01") },
    { id: "new", filename: "new.pdf", fieldId: "f1", uploadedAt: new Date("2026-01-02") },
    { id: "r1", filename: "r1.pdf", fieldId: "f2", uploadedAt: new Date("2026-01-01") },
    { id: "r2", filename: "r2.pdf", fieldId: "f2", uploadedAt: new Date("2026-01-02") },
  ],
  vendor: { companyName: "Co", contactName: "Ann", email: "a@b.c", phone: "1" },
  standNumber: "H1-D01",
  sponsorCompanyName: "Sponsor",
  designReceived: true,
};

test("fields follow section order", () => {
  assert.deepEqual(orderedFormFields(schema).map((item) => item.field.key), ["license", "renders", "notes", "bond"]);
});

test("single-file fields keep the newest upload and multi-file fields keep all", () => {
  const groups = groupAnswerFiles(schema, assignment.values, assignment.files);
  assert.deepEqual(groups.map((group) => group.files.map((file) => file.id)), [["new"], ["r2", "r1"]]);
});

test("workbook links every file to the browser viewer", async () => {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await buildAnswersWorkbook([assignment], "https://portal.test")) as unknown as ArrayBuffer);
  const sheet = workbook.getWorksheet("Answers")!;
  assert.equal(sheet.getCell(2, 11).value, "First");
  assert.equal(sheet.getCell(2, 13).value, "Second");
  const link = (col: number) => sheet.getCell(4, col).value as ExcelJS.CellHyperlinkValue;
  assert.equal(link(4).hyperlink, "https://portal.test/admin/files/a1");
  assert.equal(link(11).hyperlink, "https://portal.test/admin/files/a1?field=license&file=new");
  assert.equal(link(12).text, "View 2 files");
  assert.equal(link(12).hyperlink, "https://portal.test/admin/files/a1?field=renders");
  assert.equal(sheet.getCell(4, 13).value, "hello");
  assert.equal(sheet.getCell(4, 14).value, "Missing");
  assert.equal(sheet.getCell(4, 5).value, 1);
  assert.equal(workbook.getWorksheet("All files")!.rowCount, 4);
});
