import assert from "node:assert/strict";
import test from "node:test";
import { ADDED_FILE_CATEGORY, currentUploadSet, onlyCurrentUploads, previousUploadSet, servedDocumentId } from "./latest-files";

const upload = (id: string, minutes: number, extra: { category?: string; checksum?: string; fieldId?: string } = {}) => {
  const createdAt = new Date(Date.UTC(2026, 11, 20) + minutes * 60_000);
  return {
    id,
    assignmentId: "a1",
    fieldId: extra.fieldId ?? "f1",
    category: extra.category ?? "form-upload",
    createdAt,
    versions: [{ createdAt, checksum: extra.checksum ?? id }],
  };
};
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

test("files uploaded together stay together and older uploads are left out", () => {
  const rows = [upload("old-pdf", 0), upload("old-dwg", 1), upload("new-pdf", 600), upload("new-dwg", 605)];
  assert.deepEqual(ids(currentUploadSet(rows)), ["new-dwg", "new-pdf"]);
});

test("a file added to the current set keeps that set", () => {
  const rows = [upload("old", 0), upload("pdf", 600), upload("dwg", 900, { category: ADDED_FILE_CATEGORY })];
  assert.deepEqual(ids(currentUploadSet(rows)), ["dwg", "pdf"]);
});

test("the same file uploaded twice is shown once", () => {
  assert.deepEqual(ids(currentUploadSet([upload("a", 0, { checksum: "x" }), upload("b", 1, { checksum: "x" })])), ["b"]);
});

test("each field keeps its own current set", () => {
  const rows = [upload("a", 0), upload("b", 500), upload("c", 0, { fieldId: "f2" })];
  assert.deepEqual(ids(onlyCurrentUploads(rows)), ["b", "c"]);
});

test("a current multi-file upload is served as itself", () => {
  assert.equal(servedDocumentId({ id: "render", status: "AVAILABLE" }, ["materials", "render"]), "render");
});

test("an older link is rewritten onto the newest upload", () => {
  assert.equal(servedDocumentId({ id: "old", status: "REPLACED" }, ["new"]), "new");
  assert.equal(servedDocumentId({ id: "old", status: "AVAILABLE" }, ["new", "sibling"]), "new");
});

test("with no current upload, the requested file is served", () => {
  assert.equal(servedDocumentId({ id: "archived-render", status: "ARCHIVED" }, []), "archived-render");
});

test("an empty render field shows the last removed designs", () => {
  const rows = [
    { ...upload("older", 0), status: "REPLACED" },
    { ...upload("removed-a", 600), status: "ARCHIVED" },
    { ...upload("removed-b", 605), status: "ARCHIVED" },
  ];
  assert.deepEqual(ids(previousUploadSet(rows)), ["removed-b", "removed-a"]);
});

test("a filled render field does not show previous designs", () => {
  const rows = [
    { ...upload("removed", 0), status: "ARCHIVED" },
    { ...upload("current", 600), status: "AVAILABLE" },
  ];
  assert.deepEqual(ids(previousUploadSet(rows)), []);
});
