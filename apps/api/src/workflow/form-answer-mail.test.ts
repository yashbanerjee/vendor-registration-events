import assert from "node:assert/strict";
import test from "node:test";
import type { FormField, FormSchemaDefinition } from "@vmp/shared";
import { formAnswerUpdateMail, isRemovableTextField, submissionChanges, submissionDetailsForMail, textAnswerForMail } from "./form-answer-mail";

function field(id: string, type: FormField["type"], label: string, order: number): FormField {
  return { id, key: id, type, label, required: false, sectionId: "s", order };
}

const schema = {
  sections: [{ id: "s", title: "Main", order: 0 }],
  fields: [
    field("address", "text", "National Address", 2),
    field("pass", "reupload", "Vehicle Access Pass Form", 1),
    field("renders", "files", "3D Renders", 0),
    field("locked", "file", "Insurance", 3),
    field("confirm", "checkbox", "Confirmation", 4),
    field("note", "info", "Note", 5),
  ],
} as FormSchemaDefinition;

test("submission changes list only the documents and details the contractor updated", () => {
  const file = (documentId: string, filename: string) => ({ documentId, filename });
  const changes = submissionChanges({
    schema,
    previous: { renders: [file("r1", "front.png")], locked: file("i1", "old.pdf") },
    next: {
      renders: [file("r2", "side.png"), file("r1", "front.png")],
      pass: file("p1", "pass.pdf"),
      address: "Riyadh\n1234",
      locked: file("i2", "new.pdf"),
      confirm: false,
    },
    fieldIds: new Set(["address", "pass", "renders", "confirm", "note"]),
  });
  assert.deepEqual(changes, {
    documents: [
      { label: "3D Renders", files: ["side.png"] },
      { label: "Vehicle Access Pass Form", files: ["pass.pdf"] },
    ],
    details: [{ label: "National Address", text: "Riyadh 1234" }],
  });
  const body = submissionDetailsForMail({ companyName: "Acme", email: "acme@example.com", standNumber: "H5-D03", changes });
  assert.match(body, /Email: acme@example\.com/);
  assert.match(body, /Stand number: H5-D03/);
  assert.match(body, /Updated documents:\n• 3D Renders: side\.png\n• Vehicle Access Pass Form: pass\.pdf/);
  assert.match(body, /Updated details:\n• National Address: Riyadh 1234/);
});

test("first submission mail includes contractor email and stand without a change list", () => {
  const body = submissionDetailsForMail({ companyName: "Acme", email: "acme@example.com", standNumber: "H5-D03" });
  assert.equal(body, "Contractor: Acme\nEmail: acme@example.com\nStand number: H5-D03");
});

test("stand and sponsor stay locked when the stand already has those details", () => {
  const stand = { standNumber: "H3-P04", sponsorCompanyName: "IBM" };
  assert.equal(isRemovableTextField({ type: "text", key: "national_address" }, stand), true);
  assert.equal(isRemovableTextField({ type: "text", key: "sponsor_exhibitor_company_name" }, stand), false);
  assert.equal(isRemovableTextField({ type: "text", key: "stand_number" }, stand), false);
  assert.equal(isRemovableTextField({ type: "file", key: "vat_certificate" }, stand), false);
});

test("removed text-field mail includes the previous answer", () => {
  const mail = formAnswerUpdateMail({
    companyName: "IBM",
    formName: "Stand form",
    exhibitionName: "IKTVA 2027",
    standLabel: "stand H3-P04 (IBM)",
    standNumber: "H3-P04",
    removedFiles: [],
    uploadedFiles: [],
    removedAnswers: [{ label: "National Address", text: "الرياض - حي صحافة" }],
  });
  assert.match(mail.vendorBodyText, /National Address/);
  assert.match(mail.vendorBodyText, /Removed text: الرياض - حي صحافة/);
  assert.match(mail.vendorBodyText, /fill any missing answers/);
  assert.match(mail.bodyText, /Removed text: الرياض - حي صحافة/);
  assert.equal(textAnswerForMail({ type: "select", options: [{ value: "yes", label: "Yes" }] }, "yes"), "Yes");
});
