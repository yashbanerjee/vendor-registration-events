import assert from "node:assert/strict";
import test from "node:test";
import type { FormSchemaDefinition } from "@vmp/shared";
import { detailsFromValues, mergeProvidedDetails, standOptionsFrom, withoutProvidedDetails } from "./vendor-details";

const schema = {
  sections: [{ id: "s1", title: "Undertaking", order: 0 }],
  fields: [
    { id: "f-name", key: "client_name", type: "text", label: "Name", required: true, sectionId: "s1", order: 0 },
    { id: "f-stand", key: "stand_number", type: "select", label: "Stand Number", required: true, sectionId: "s1", order: 1, options: [{ value: "A1", label: "A1" }, { value: "B2", label: "B2" }] },
    { id: "f-sponsor", key: "sponsor_exhibitor_company_name", type: "text", label: "Sponsor", required: true, sectionId: "s1", order: 2 },
  ],
} as unknown as FormSchemaDefinition;

const empty = { standNumber: "", sponsorCompanyName: "" };
const given = { standNumber: "A1", sponsorCompanyName: "Acme" };

test("both questions stay on the form until the contractor has answered them", () => {
  assert.equal(withoutProvidedDetails(schema, empty).fields.length, 3);
  assert.deepEqual(withoutProvidedDetails(schema, { standNumber: "A1", sponsorCompanyName: "" }).fields.map((field) => field.key), ["client_name", "sponsor_exhibitor_company_name"]);
});

test("answered questions are hidden from the contractor's form", () => {
  assert.deepEqual(withoutProvidedDetails(schema, given).fields.map((field) => field.key), ["client_name"]);
});

test("saved answers are filled into the stored form, keeping an earlier stored answer", () => {
  const merged = mergeProvidedDetails(schema, given, {}, { "f-name": "Sam" });
  assert.equal(merged["f-stand"], "A1");
  assert.equal(merged["f-sponsor"], "Acme");
  assert.equal(merged["f-name"], "Sam");
  const kept = mergeProvidedDetails(schema, given, { "f-stand": "B2" }, {});
  assert.equal(kept["f-stand"], "B2");
});

test("answers typed into the form are remembered, and stand options come from the form", () => {
  assert.deepEqual(detailsFromValues(schema, { "f-stand": " B2 ", "f-sponsor": "Beta Ltd" }), { standNumber: "B2", sponsorCompanyName: "Beta Ltd" });
  assert.deepEqual(standOptionsFrom(schema), ["A1", "B2"]);
});
