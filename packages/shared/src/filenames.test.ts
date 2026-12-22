import assert from "node:assert/strict";
import test from "node:test";
import { contractorZipDownloadFilename, matchStandFromFilename, materialSpecificationDownloadFilename, powerOrderDownloadFilename } from "./filenames";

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

test("matchStandFromFilename picks the stand mentioned in the file name", () => {
  const stands = [
    { standNumber: "TE P04", sponsorCompanyName: "C.A.T. International" },
    { standNumber: "TE-P06", sponsorCompanyName: "Delta Corporation" },
    { standNumber: "H3-D01", sponsorCompanyName: "JANA Marine Services" },
  ];
  const matched = matchStandFromFilename("Stand TE P04 - C.A.T. International.pdf", stands);
  assert.equal(matched?.standNumber, "TE P04");
  assert.equal(matched?.sponsorCompanyName, "C.A.T. International");
});

test("matchStandFromFilename falls back to sponsor name when stand code is absent", () => {
  const stands = [
    { standNumber: "H3-D01", sponsorCompanyName: "JANA Marine Services Co. LLC." },
    { standNumber: "TE-P06", sponsorCompanyName: "Delta Corporation" },
  ];
  const matched = matchStandFromFilename("Electrical_PowerSupply_Delta.pdf", stands);
  assert.equal(matched?.standNumber, "TE-P06");
});

test("material specification download names follow first sponsor_stand_company_file.pdf", () => {
  assert.equal(
    materialSpecificationDownloadFilename({
      sponsor: "Tamimi Energy",
      stand: "H1-G01",
      company: "event concept",
      filename: "Material Spec.pdf",
    }),
    "Tamimi Energy_H1-G01_event concept_Material Spec.pdf",
  );
});

test("contractor zip names follow sponsor_stand_contractor.zip", () => {
  assert.equal(
    contractorZipDownloadFilename({
      sponsor: "ITT",
      stand: "TE-G04",
      contractor: "La Gloire",
    }),
    "ITT_TE-G04_La Gloire.zip",
  );
});
