import { matchStandFromFilename, filenameMentionsStand } from "@vmp/shared";

const flash = [
  { standNumber: "H1-G02", sponsorCompanyName: "Honeywell Technologies" },
  { standNumber: "TE-G08", sponsorCompanyName: "TechnipFMC" },
];
const suhail = [
  { standNumber: "TE-S01", sponsorCompanyName: "NEWAY VALVE INDUSTRIAL COMPANY" },
  { standNumber: "TE-D05", sponsorCompanyName: "BIN QURAYA COMPANY LIMITED" },
  { standNumber: "TE-G03", sponsorCompanyName: "TECNIMONT ARABIA CO. LTD" },
  { standNumber: "TE-G05", sponsorCompanyName: "NOV Saudi Arabia" },
];
const miraj = [
  { standNumber: "H3-S01", sponsorCompanyName: "Yokogawa" },
  { standNumber: "TE-P13", sponsorCompanyName: "ABIS" },
];

console.log("flash", matchStandFromFilename("TE-G08_Electrical_Power_Supply_Order.pdf.pdf", flash));
console.log("flash mentions H1-G02", filenameMentionsStand("TE-G08_Electrical_Power_Supply_Order.pdf.pdf", "H1-G02"));
console.log("suhail G03", matchStandFromFilename("TE-G03 - Electrical Power Order Form.pdf", suhail));
console.log("suhail S01", matchStandFromFilename("TE-S01 - Electrical Power Order Form.pdf", suhail));
console.log("suhail D05", matchStandFromFilename("TE-D05 - Electrical Power Order Form.pdf", suhail));
console.log("suhail G05 mention G03 file", filenameMentionsStand("TE-G03 - Electrical Power Order Form.pdf", "TE-G05"));
console.log("miraj", matchStandFromFilename("YOKOGAWA IKTVA - Electrical_Power_Order_Form.pdf", miraj));
