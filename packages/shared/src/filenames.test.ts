import assert from "node:assert/strict";
import test from "node:test";
import { powerOrderDownloadFilename } from "./filenames";

test("power order download names follow sponsor_stand_contractor_file.pdf", () => {
  assert.equal(
    powerOrderDownloadFilename({
      sponsor: "Saudi Aramco",
      stand: "TE-G04",
      contractor: "La Gloire",
      filename: "Electrical Power Supply Order Form.pdf",
    }),
    "Saudi Aramco_TE-G04_La Gloire_Electrical Power Supply Order Form.pdf",
  );
});

test("power order download names skip empty parts and strip unsafe characters", () => {
  assert.equal(
    powerOrderDownloadFilename({
      sponsor: "",
      stand: "A/12",
      contractor: 'Acme "LLC"',
      filename: "order.pdf",
    }),
    "A 12_Acme LLC_order.pdf",
  );
});
