import assert from "node:assert/strict";
import { test } from "node:test";
import { cellText, columnTitles, fileRefs, safeSegment, sheetTitle, uniqueName } from "./review-export";

test("safeSegment removes characters that are not allowed in file names", () => {
  assert.equal(safeSegment('A/B: "Co." *', "x"), "A B Co");
  assert.equal(safeSegment("...", "fallback"), "fallback");
});

test("uniqueName keeps the extension and numbers repeats", () => {
  const used = new Set<string>();
  assert.equal(uniqueName("plan.pdf", used), "plan.pdf");
  assert.equal(uniqueName("Plan.pdf", used), "Plan (2).pdf");
  assert.equal(uniqueName("plan.pdf", used), "plan (3).pdf");
});

test("sheetTitle respects the Excel limits and stays unique", () => {
  const used = new Set<string>();
  const first = sheetTitle("Mandatory design documents / very long form name [v5]", used);
  assert.ok(first.length <= 31);
  assert.ok(!/[[\]:*?/\\]/.test(first));
  const second = sheetTitle("Mandatory design documents / very long form name [v5]", used);
  assert.notEqual(first.toLowerCase(), second.toLowerCase());
  assert.ok(second.length <= 31);
});

test("fileRefs finds files in single, list and nested answers", () => {
  assert.deepEqual(fileRefs({ documentId: "a", filename: "one.pdf" }), [{ documentId: "a", filename: "one.pdf" }]);
  assert.deepEqual(fileRefs([{ documentId: "a" }, { documentId: "b", filename: "b.png" }]).map((ref) => ref.documentId), ["a", "b"]);
  assert.deepEqual(fileRefs([{ rows: { upload: { documentId: "c" } } }]).map((ref) => ref.documentId), ["c"]);
  assert.deepEqual(fileRefs("text"), []);
});

test("cellText uses zip names for files and leaves empty answers empty", () => {
  const names = new Map([["a", "one (2).pdf"]]);
  assert.equal(cellText({ documentId: "a", filename: "one.pdf" }, names), "one (2).pdf");
  assert.equal(cellText([{ documentId: "a" }, { documentId: "z", filename: "z.pdf" }], names), "one (2).pdf; z.pdf");
  assert.equal(cellText(undefined, names), "");
  assert.equal(cellText("", names), "");
  assert.equal(cellText(["x", "y"], names), "x; y");
});

test("columnTitles keeps labels and separates repeated ones", () => {
  assert.deepEqual(columnTitles([{ label: "Date", key: "a" }, { label: "Date", key: "b" }, { label: "Name", key: "c" }]), ["Date (a)", "Date (b)", "Name"]);
});
