import assert from "node:assert/strict";
import test from "node:test";
import { servedDocumentId } from "./latest-files";

test("a current multi-file upload is served as itself", () => {
  assert.equal(
    servedDocumentId({ id: "render", status: "AVAILABLE" }, ["materials", "render"]),
    "render",
  );
});

test("a stale single-file link is rewritten onto the one current upload", () => {
  assert.equal(
    servedDocumentId({ id: "old", status: "REPLACED" }, ["new"]),
    "new",
  );
});

test("an older file on a multi-file field is not rewritten onto a sibling", () => {
  assert.equal(
    servedDocumentId({ id: "archived-render", status: "ARCHIVED" }, ["materials", "render"]),
    "archived-render",
  );
});

test("with no current upload, the requested file is served", () => {
  assert.equal(
    servedDocumentId({ id: "archived-render", status: "ARCHIVED" }, []),
    "archived-render",
  );
});
