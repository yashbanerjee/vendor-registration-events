import { readFileSync, writeFileSync } from "node:fs";
import ExcelJS from "exceljs";

type SheetRow = {
  contractorName: string;
  email: string;
  companyName: string;
  sponsorName: string;
  standNumber: string;
};

type Spec = {
  id: string;
  email: string;
  submittedAt: string | null;
  uploadedAt: string | null;
  filename: string;
  standNumber: string;
  sponsorName: string;
  contractorName: string;
  companyName: string;
};

const csv = readFileSync("C:/Users/DELL/Downloads/Material Specification Sheet - Sheet1.csv", "utf8");
const specs = JSON.parse(readFileSync("storage/power-order-exports/material-specs.json", "utf8")).rows as Spec[];
const origin = "https://iktva.raa-controldeck.com";

function parseCsv(text: string): SheetRow[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell.replace(/\r$/, ""));
    rows.push(row);
  }
  return rows.slice(1).filter((cols) => cols.some((value) => value.trim())).map((cols) => ({
    contractorName: cols[0] ?? "",
    email: (cols[1] ?? "").trim(),
    companyName: (cols[2] ?? "").replace(/\r/g, "").trim(),
    sponsorName: cols[3] ?? "",
    standNumber: (cols[4] ?? "").trim(),
  }));
}

function normalizeEmail(value: string) {
  return value
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
}

function formatRiyadh(iso: string) {
  const date = new Date(iso);
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Riyadh",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("day")} ${get("month")} ${get("year")} ${get("hour")}:${get("minute")} ${get("dayPeriod").toUpperCase()}`;
}

function findSpec(row: SheetRow) {
  const emails = normalizeEmail(row.email);
  return specs.find((spec) => emails.includes(spec.email.trim().toLowerCase()));
}

const existing = parseCsv(csv);
const used = new Set<string>();
const output = existing.map((row) => {
  const spec = findSpec(row);
  if (spec) used.add(spec.id);
  const submitted = spec?.submittedAt || spec?.uploadedAt || "";
  return {
    ...row,
    submittedAt: submitted ? formatRiyadh(submitted) : "",
    link: spec ? `${origin}/api/v1/material-specifications/${spec.id}/file` : "",
    filename: spec?.filename ?? "",
    status: spec ? "Submitted" : "Not submitted",
  };
});

for (const spec of specs) {
  if (used.has(spec.id)) continue;
  const stands = spec.standNumber.split(",").map((part) => part.trim()).filter(Boolean);
  const sponsors = spec.sponsorName.split(";").map((part) => part.trim());
  const list = stands.length ? stands : [""];
  list.forEach((stand, index) => {
    output.push({
      contractorName: spec.contractorName,
      email: spec.email,
      companyName: spec.companyName,
      sponsorName: sponsors[index] || sponsors[0] || "",
      standNumber: stand,
      submittedAt: spec.submittedAt || spec.uploadedAt ? formatRiyadh(spec.submittedAt || spec.uploadedAt || "") : "",
      link: `${origin}/api/v1/material-specifications/${spec.id}/file`,
      filename: spec.filename,
      status: "Submitted",
    });
  });
}

const header = ["Contractor name", "Email", "Company name", "Sponsor name", "Stand number", "Date of submission", "Link"];
const tsv = [
  header.join("\t"),
  ...output.map((row) =>
    [
      row.contractorName,
      row.email,
      row.companyName,
      row.sponsorName,
      row.standNumber,
      row.submittedAt,
      row.link ? `=HYPERLINK("${row.link}","Open file ↗")` : "",
    ].join("\t"),
  ),
].join("\n");
writeFileSync("storage/material-spec-exports/sheet-paste.tsv", tsv);
writeFileSync(
  "storage/material-spec-exports/sheet-rows.json",
  JSON.stringify({ count: output.length, submitted: output.filter((row) => row.link).length, rows: output }, null, 2),
);

const workbook = new ExcelJS.Workbook();
const sheet = workbook.addWorksheet("Material Specifications", {
  views: [{ state: "frozen", ySplit: 1 }],
  properties: { tabColor: { argb: "FF009EF0" } },
});
sheet.columns = [
  { header: header[0], key: "contractorName", width: 28 },
  { header: header[1], key: "email", width: 38 },
  { header: header[2], key: "companyName", width: 42 },
  { header: header[3], key: "sponsorName", width: 42 },
  { header: header[4], key: "standNumber", width: 16 },
  { header: header[5], key: "submittedAt", width: 26 },
  { header: header[6], key: "link", width: 18 },
];
const headerRow = sheet.getRow(1);
headerRow.height = 32;
headerRow.eachCell((cell, col) => {
  cell.font = { name: "Arial", bold: true, color: { argb: "FFFFFFFF" }, size: 10 };
  cell.alignment = { vertical: "middle", horizontal: col >= 5 ? "center" : "left", wrapText: true };
  cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: col >= 6 ? "FF1F6F6A" : "FF16324F" } };
  cell.border = { bottom: { style: "thin", color: { argb: "FF0E2438" } } };
});
output.forEach((row, index) => {
  const excelRow = sheet.addRow({
    contractorName: row.contractorName,
    email: row.email,
    companyName: row.companyName,
    sponsorName: row.sponsorName,
    standNumber: row.standNumber,
    submittedAt: row.submittedAt,
    link: row.link ? { text: "Open file ↗", hyperlink: row.link } : "",
  });
  excelRow.height = 22;
  const fill = index % 2 === 0 ? "FFFFFFFF" : "FFE8EEF4";
  excelRow.eachCell((cell, col) => {
    cell.font = {
      name: "Arial",
      size: 10,
      bold: col === 5,
      color: { argb: col === 5 ? "FF16324F" : col === 7 && row.link ? "FF1155CC" : "FF1F2933" },
      underline: col === 7 && Boolean(row.link),
    };
    cell.alignment = { vertical: "middle", horizontal: col >= 5 ? "center" : "left", wrapText: true };
    cell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: row.submittedAt && (col === 6 || col === 7) ? "FFD9F2E6" : fill },
    };
  });
});
sheet.autoFilter = { from: "A1", to: "G1" };
workbook.xlsx.writeFile("storage/material-spec-exports/Material Specification Sheet.xlsx").then(() => {
  console.log(JSON.stringify({ rows: output.length, withLink: output.filter((row) => row.link).length, added: output.length - existing.length }, null, 2));
});
