import assert from "node:assert/strict";
import test from "node:test";
import { assertTransition, WorkflowError } from "./workflow";
import { ADDRESS_PDF_KEY, assertLockedFieldsUnchanged, collectDocumentIds, fieldAnswers, formSchemaDefinition, LockedFieldError, organizerReopenedFieldIds, stripUnknownAnswers, unfilledFieldIds, validateSubmission, withAddressPdfRequirement } from "./form-schema";
import { escapeSpreadsheetCell, toCsv } from "./csv";

const sectionId = "11111111-1111-4111-8111-111111111111";
const companyId = "22222222-2222-4222-8222-222222222222";
const boothId = "33333333-3333-4333-8333-333333333333";
const notesId = "44444444-4444-4444-8444-444444444444";

const schema = formSchemaDefinition.parse({
  sections: [{ id: sectionId, title: "Company", description: "", order: 0 }],
  fields: [
    {
      id: companyId,
      key: "company",
      type: "text",
      label: "Company",
      required: true,
      sectionId,
      order: 0,
    },
    {
      id: boothId,
      key: "booth",
      type: "text",
      label: "Booth",
      required: true,
      sectionId,
      order: 1,
    },
    {
      id: notesId,
      key: "notes",
      type: "textarea",
      label: "Notes",
      required: false,
      sectionId,
      order: 2,
    },
  ],
});

test("workflow rejects approval before submission", () => {
  assert.throws(() => assertTransition("IN_PROGRESS", "APPROVED"), WorkflowError);
});

test("workflow allows the correction cycle", () => {
  assert.doesNotThrow(() => assertTransition("SUBMITTED_PENDING_REVIEW", "CORRECTION_REQUESTED"));
  assert.doesNotThrow(() => assertTransition("CORRECTION_REQUESTED", "RESUBMITTED_PENDING_REVIEW"));
  assert.doesNotThrow(() => assertTransition("RESUBMITTED_PENDING_REVIEW", "APPROVED"));
});

test("expired deadline still allows reopen and submit", () => {
  assert.doesNotThrow(() => assertTransition("EXPIRED", "IN_PROGRESS"));
  assert.doesNotThrow(() => assertTransition("EXPIRED", "SUBMITTED_PENDING_REVIEW"));
});

test("a submitted form can return to review after missing fields are filled", () => {
  assert.doesNotThrow(() => assertTransition("SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW"));
  assert.doesNotThrow(() => assertTransition("RESUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW"));
  assert.doesNotThrow(() => assertTransition("APPROVED", "RESUBMITTED_PENDING_REVIEW"));
});

test("locked fields reject tampered values and unknown keys", () => {
  const editable = new Set([boothId]);
  assert.throws(
    () =>
      assertLockedFieldsUnchanged({
        fields: schema.fields,
        previous: { [companyId]: "Harbor", [boothId]: "A1", [notesId]: "Keep" },
        next: { [companyId]: "Changed", [boothId]: "B2", [notesId]: "Keep" },
        editableFieldIds: editable,
      }),
    (error: unknown) => error instanceof LockedFieldError && error.fieldId === companyId,
  );
  assert.throws(
    () =>
      assertLockedFieldsUnchanged({
        fields: schema.fields,
        previous: { [companyId]: "Harbor", [boothId]: "A1" },
        next: { [companyId]: "Harbor", [boothId]: "B2", injected: true },
        editableFieldIds: editable,
      }),
    LockedFieldError,
  );
  assert.doesNotThrow(() =>
    assertLockedFieldsUnchanged({
      fields: schema.fields,
      previous: { [companyId]: "Harbor", [boothId]: "A1", [notesId]: "" },
      next: { [companyId]: "Harbor", [boothId]: "B2", [notesId]: "" },
      editableFieldIds: editable,
    }),
  );
});

test("submission validation reports required fields", () => {
  assert.throws(() => validateSubmission({ schema, values: { [companyId]: "Harbor" } }));
  assert.doesNotThrow(() =>
    validateSubmission({ schema, values: { [companyId]: "Harbor", [boothId]: "A1" } }),
  );
});

test("field answers mark filled and empty inputs", () => {
  const answers = fieldAnswers(schema, { [companyId]: "Harbor", [boothId]: "  ", [notesId]: "" });
  assert.deepEqual(answers, [
    { id: companyId, label: "Company", filled: true, required: true },
    { id: boothId, label: "Booth", filled: false, required: true },
    { id: notesId, label: "Notes", filled: false, required: false },
  ]);
  assert.deepEqual(unfilledFieldIds(schema, { [companyId]: "Harbor", [boothId]: "  ", [notesId]: "" }), [boothId, notesId]);
});

test("after submit, only organizer-cleared answers reopen", () => {
  const submitted = { [companyId]: "Harbor", [boothId]: "A1" };
  const afterOrganizerClear = { [companyId]: "Harbor" };
  assert.deepEqual(organizerReopenedFieldIds(schema, submitted, submitted), []);
  assert.deepEqual(organizerReopenedFieldIds(schema, submitted, afterOrganizerClear), [boothId]);
  assert.deepEqual(organizerReopenedFieldIds(schema, submitted, { [companyId]: "Harbor", [boothId]: "A1", [notesId]: "" }), []);
});

test("a download and reupload field requires the vendor file", () => {
  const fieldId = "55555555-5555-4555-8555-555555555555";
  const assetId = "66666666-6666-4666-8666-666666666666";
  const documentId = "77777777-7777-4777-8777-777777777777";
  const withReupload = formSchemaDefinition.parse({
    sections: schema.sections,
    fields: [
      ...schema.fields,
      {
        id: fieldId,
        key: "packet",
        type: "reupload",
        label: "Booth plan",
        required: true,
        sectionId,
        order: 3,
        template: { assetId, filename: "booth-plan.pdf" },
      },
    ],
  });
  assert.throws(() => validateSubmission({ schema: withReupload, values: { [companyId]: "Harbor", [boothId]: "A1" } }));
  assert.doesNotThrow(() =>
    validateSubmission({
      schema: withReupload,
      values: { [companyId]: "Harbor", [boothId]: "A1", [fieldId]: { documentId, filename: "booth-plan-filled.pdf" } },
    }),
  );
  assert.deepEqual(collectDocumentIds(withReupload.fields, { [fieldId]: { documentId, filename: "booth-plan-filled.pdf" } }), [documentId]);
});

test("required checkbox rejects unchecked boolean false", () => {
  const confirmId = "88888888-8888-4888-8888-888888888888";
  const withCheckbox = formSchemaDefinition.parse({
    sections: schema.sections,
    fields: [
      ...schema.fields,
      {
        id: confirmId,
        key: "undertaking_confirm",
        type: "checkbox",
        label: "I confirm",
        required: true,
        sectionId,
        order: 3,
        options: [{ value: "yes", label: "I confirm" }],
      },
    ],
  });
  assert.throws(() =>
    validateSubmission({
      schema: withCheckbox,
      values: { [companyId]: "Harbor", [boothId]: "A1", [confirmId]: false },
    }),
  );
  assert.throws(() =>
    validateSubmission({
      schema: withCheckbox,
      values: { [companyId]: "Harbor", [boothId]: "A1", [confirmId]: [] },
    }),
  );
  assert.doesNotThrow(() =>
    validateSubmission({
      schema: withCheckbox,
      values: { [companyId]: "Harbor", [boothId]: "A1", [confirmId]: ["yes"] },
    }),
  );
  assert.equal(fieldAnswers(withCheckbox, { [confirmId]: false }).find((item) => item.id === confirmId)?.filled, false);
  assert.equal(fieldAnswers(withCheckbox, { [confirmId]: ["yes"] }).find((item) => item.id === confirmId)?.filled, true);
});

test("spreadsheet cells neutralize formula injection", () => {
  assert.equal(escapeSpreadsheetCell("=cmd()"), "'=cmd()");
  assert.equal(escapeSpreadsheetCell("+1"), "'+1");
  const csv = toCsv([{ name: "@SUM(A1)" }], ["name"]);
  assert.match(csv, /'@SUM/);
});

test("address PDF stays optional unless the stand is listed", () => {
  const pdfId = "55555555-5555-4555-8555-555555555555";
  const withPdf = formSchemaDefinition.parse({
    sections: schema.sections,
    fields: [
      ...schema.fields,
      {
        id: pdfId,
        key: ADDRESS_PDF_KEY,
        type: "file",
        label: "Address PDF",
        required: false,
        sectionId,
        order: 3,
        file: { accept: [".pdf"], maxFiles: 1 },
      },
    ],
  });
  const optional = withAddressPdfRequirement(withPdf, ["H1-S01"]);
  assert.equal(optional.fields.find((field) => field.key === ADDRESS_PDF_KEY)?.required, false);
  assert.doesNotThrow(() => validateSubmission({ schema: optional, values: { [companyId]: "Harbor", [boothId]: "A1" } }));

  const listed = withAddressPdfRequirement(withPdf, ["H1-G01"]);
  assert.equal(listed.fields.find((field) => field.key === ADDRESS_PDF_KEY)?.required, true);

  const required = withAddressPdfRequirement(withPdf, ["te-p04"], ["TE-P04"]);
  assert.equal(required.fields.find((field) => field.key === ADDRESS_PDF_KEY)?.required, true);
  assert.throws(() => validateSubmission({ schema: required, values: { [companyId]: "Harbor", [boothId]: "A1" } }));
  assert.doesNotThrow(() =>
    validateSubmission({
      schema: required,
      values: { [companyId]: "Harbor", [boothId]: "A1", [pdfId]: { documentId: "doc-1", filename: "address.pdf" } },
    }),
  );

  const otherStand = withAddressPdfRequirement(withPdf, ["H1-G01"], ["TE-P04"]);
  assert.equal(otherStand.fields.find((field) => field.key === ADDRESS_PDF_KEY)?.required, false);
});

test("stale keys from a removed field are ignored when unchanged", () => {
  const editable = new Set([boothId]);
  assert.doesNotThrow(() =>
    assertLockedFieldsUnchanged({
      fields: schema.fields,
      previous: { [companyId]: "Harbor", [boothId]: "A1", removed_power_qty: "2" },
      next: { [companyId]: "Harbor", [boothId]: "B2", removed_power_qty: "2" },
      editableFieldIds: editable,
    }),
  );
  assert.throws(
    () =>
      assertLockedFieldsUnchanged({
        fields: schema.fields,
        previous: { [companyId]: "Harbor", [boothId]: "A1" },
        next: { [companyId]: "Harbor", [boothId]: "B2", injected: true },
        editableFieldIds: editable,
      }),
    LockedFieldError,
  );
  assert.deepEqual(
    stripUnknownAnswers(schema.fields, { [companyId]: "Harbor", removed_power_qty: "2" }),
    { [companyId]: "Harbor" },
  );
});

