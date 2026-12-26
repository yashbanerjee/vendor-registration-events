import assert from "node:assert/strict";
import test from "node:test";
import { uniqueStandSponsorRows, uniqueStandSponsorTitleRows } from "./stand-export";

const columns = [
  { key: "stand", title: "Stand number" },
  { key: "sponsor", title: "Sponsor name" },
  { key: "file", title: "File" },
  { key: "company", title: "Contractor company name" },
];

test("one approved stand keeps a single row and lists every file", () => {
  const rows = uniqueStandSponsorRows(
    [
      { stand: "H5-D03", sponsor: "C2 International", file: "front.pdf", company: "C2" },
      { stand: "H5-D03", sponsor: "C2 International", file: "side.pdf", company: "C2" },
      { stand: "H3-P04", sponsor: "Ultimate Metac company", file: "booth.pdf", company: "Ultimate Metac company" },
    ],
    columns,
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.file, "front.pdf; side.pdf");
  assert.equal(rows[1]?.stand, "H3-P04");
});

test("the same stand number with a different sponsor stays on its own row", () => {
  const rows = uniqueStandSponsorRows(
    [
      { stand: "H1-G02", sponsor: "Sponsor A", file: "a.pdf", company: "One" },
      { stand: "H1-G02", sponsor: "Sponsor B", file: "b.pdf", company: "Two" },
    ],
    columns,
  );
  assert.equal(rows.length, 2);
});

test("title-keyed report rows also keep each stand and sponsor once", () => {
  const rows = uniqueStandSponsorTitleRows(
    [
      { "Stand number": "TE-P10", "Sponsor name": "Acme", File: "one.pdf" },
      { "Stand number": "TE P10", "Sponsor name": "Acme", File: "two.pdf" },
    ],
    ["Stand number", "Sponsor name", "File"],
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.File, "one.pdf; two.pdf");
});
