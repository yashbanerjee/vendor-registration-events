import assert from "node:assert/strict";
import test from "node:test";
import { contractorZipDownloadFilename, looksLikePowerOrderFilename, matchStandFromFilename, materialSpecificationDownloadFilename, powerOrderDownloadFilename, standFileDownloadFilename } from "./filenames";

test("stand file download names follow sponsor_stand_file.extension", () => {
  assert.equal(
    standFileDownloadFilename({ sponsor: "Saudi Aramco", stand: "TE-G04", filename: "Booth design v2.xlsx" }),
    "Saudi Aramco_TE-G04_Booth design v2.xlsx",
  );
  assert.equal(standFileDownloadFilename({ sponsor: "", stand: "A/12", filename: "scan", fallbackExtension: "pdf" }), "A 12_scan.pdf");
  const long = standFileDownloadFilename({ sponsor: "S", stand: "H1-D01", filename: `${"x".repeat(150)}.dwg` });
  assert.ok(long.endsWith(".dwg"));
});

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

test("looksLikePowerOrderFilename accepts power orders and rejects grids and certificates", () => {
  assert.equal(looksLikePowerOrderFilename("Electrical_Power_Order_Form _1_ _1_ _1_.pdf"), true);
  assert.equal(looksLikePowerOrderFilename("SeAH Power Order.pdf"), true);
  assert.equal(looksLikePowerOrderFilename("_ H5 - S04 _ - Power supply order form - Salesforc.pdf"), true);
  assert.equal(looksLikePowerOrderFilename("Electrical_Grid_Plan_iktva_2027_H5.S01_Rev01.pdf"), false);
  assert.equal(looksLikePowerOrderFilename("LUBEREF_20H-S002_8x5m_Electrical.pdf"), false);
  assert.equal(looksLikePowerOrderFilename("3E_2026 Luberef _8M x 5M booth for Iktva2027_rev02 _1_.pdf"), false);
  assert.equal(looksLikePowerOrderFilename("Commercial Registration Certificate.pdf"), false);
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
