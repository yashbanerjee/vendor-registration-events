import assert from "node:assert/strict";
import test from "node:test";
import { isElectricPowerOrderField, lockedUploadedPowerFieldIds, powerRequirementFilled } from "./power-order";

const powerId = "56f685e1-55f8-495b-82f3-f13ea473928d";
const otherId = "11111111-1111-4111-8111-111111111111";

test("electric power order fields are recognized by key", () => {
  assert.equal(isElectricPowerOrderField({ key: "electrical_power_order_form" }), true);
  assert.equal(isElectricPowerOrderField({ key: "electrical_order_form" }), true);
  assert.equal(isElectricPowerOrderField({ key: "renders_3d" }), false);
});

test("an uploaded power requirement is filled", () => {
  assert.equal(powerRequirementFilled({ documentId: "doc-1", filename: "TE-P01.pdf" }), true);
  assert.equal(powerRequirementFilled([{ documentId: "doc-1", filename: "TE-P01.pdf" }]), true);
  assert.equal(powerRequirementFilled({}), false);
  assert.equal(powerRequirementFilled(null), false);
});

test("an uploaded power field stays locked unless a correction marks it", () => {
  const fields = [
    { id: powerId, key: "electrical_power_order_form" },
    { id: otherId, key: "company" },
  ];
  const values = { [powerId]: { documentId: "doc-1", filename: "order.pdf" } };
  assert.deepEqual([...lockedUploadedPowerFieldIds(fields, values)], [powerId]);
  assert.deepEqual([...lockedUploadedPowerFieldIds(fields, values, [powerId])], []);
  assert.deepEqual([...lockedUploadedPowerFieldIds(fields, {})], []);
});
