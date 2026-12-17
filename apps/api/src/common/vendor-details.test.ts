import assert from "node:assert/strict";
import test from "node:test";
import type { FormSchemaDefinition } from "@vmp/shared";
import {
  detailsComplete,
  detailsFromValues,
  flattenedDetails,
  mergeProvidedDetails,
  normalizeStands,
  standOptionsFrom,
  standTakenMessage,
  standsFromLegacy,
  withoutProvidedDetails,
} from "./vendor-details";

const schema = {
  sections: [{ id: "s1", title: "Undertaking", order: 0 }],
  fields: [
    { id: "f-name", key: "client_name", type: "text", label: "Name", required: true, sectionId: "s1", order: 0 },
    { id: "f-stand", key: "stand_number", type: "select", label: "Stand Number", required: true, sectionId: "s1", order: 1, options: [{ value: "A1", label: "A1" }, { value: "B2", label: "B2" }] },
    { id: "f-sponsor", key: "sponsor_exhibitor_company_name", type: "text", label: "Sponsor", required: true, sectionId: "s1", order: 2 },
  ],
} as unknown as FormSchemaDefinition;

const empty = { stands: [] as { standNumber: string; sponsorCompanyName: string }[] };
const given = { stands: [{ standNumber: "A1", sponsorCompanyName: "Acme" }] };
const two = {
  stands: [
    { standNumber: "A1", sponsorCompanyName: "Acme" },
    { standNumber: "B2", sponsorCompanyName: "Beta" },
  ],
};

test("both questions stay on the form until the contractor has answered them", () => {
  assert.equal(withoutProvidedDetails(schema, empty).fields.length, 3);
  assert.deepEqual(
    withoutProvidedDetails(schema, { stands: [{ standNumber: "A1", sponsorCompanyName: "" }] }).fields.map((field) => field.key),
    ["client_name", "sponsor_exhibitor_company_name"],
  );
});

test("answered questions are hidden from the contractor's form", () => {
  assert.deepEqual(withoutProvidedDetails(schema, given).fields.map((field) => field.key), ["client_name"]);
});

test("saved answers are filled into the stored form, joining every stand and sponsor", () => {
  const merged = mergeProvidedDetails(schema, two, {}, { "f-name": "Sam" });
  assert.equal(merged["f-stand"], "A1; B2");
  assert.equal(merged["f-sponsor"], "Acme; Beta");
  assert.equal(merged["f-name"], "Sam");
  const kept = mergeProvidedDetails(schema, given, { "f-stand": "B2" }, {});
  assert.equal(kept["f-stand"], "B2");
});

test("answers typed into the form are remembered, and stand options come from the form", () => {
  assert.deepEqual(detailsFromValues(schema, { "f-stand": " B2 ", "f-sponsor": "Beta Ltd" }), {
    stands: [{ standNumber: "B2", sponsorCompanyName: "Beta Ltd" }],
  });
  assert.deepEqual(standOptionsFrom(schema), ["A1", "B2"]);
});

test("details are complete only when every stand has a sponsor", () => {
  assert.equal(detailsComplete(empty), false);
  assert.equal(detailsComplete(given), true);
  assert.equal(detailsComplete({ stands: [{ standNumber: "A1", sponsorCompanyName: "" }] }), false);
  assert.equal(detailsComplete(two), true);
});

test("normalizeStands drops blanks and duplicate stand numbers", () => {
  assert.deepEqual(
    normalizeStands([
      { standNumber: " A1 ", sponsorCompanyName: " Acme " },
      { standNumber: "A1", sponsorCompanyName: "Other" },
      { standNumber: "", sponsorCompanyName: "" },
      { standNumber: "B2", sponsorCompanyName: "Beta" },
    ]),
    [
      { standNumber: "A1", sponsorCompanyName: "Acme" },
      { standNumber: "B2", sponsorCompanyName: "Beta" },
    ],
  );
});

test("legacy single fields become stand rows, and flatten joins them for lists", () => {
  assert.deepEqual(standsFromLegacy("A1; B2", "Acme; Beta"), two.stands);
  assert.deepEqual(standsFromLegacy("A1, B2", "Acme, Beta"), two.stands);
  assert.deepEqual(flattenedDetails(two), { standNumber: "A1; B2", sponsorCompanyName: "Acme; Beta" });
});

test("standTakenMessage names one or many stands", () => {
  assert.equal(
    standTakenMessage([
      {
        standNumber: "TE-G01",
        existingStandNumber: "TE-G01",
        vendorId: "v1",
        companyName: "Acme",
        contactName: "Ann",
        email: "a@example.com",
      },
    ]),
    "A contractor is already registered with stand number TE-G01.",
  );
  assert.equal(
    standTakenMessage([
      {
        standNumber: "A1",
        existingStandNumber: "A1",
        vendorId: "v1",
        companyName: "Acme",
        contactName: "Ann",
        email: "a@example.com",
      },
      {
        standNumber: "B2",
        existingStandNumber: "B2",
        vendorId: "v2",
        companyName: "Beta",
        contactName: "Bob",
        email: "b@example.com",
      },
    ]),
    "A contractor is already registered with stand numbers A1, B2.",
  );
});
