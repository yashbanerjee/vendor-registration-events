import assert from "node:assert/strict";
import test from "node:test";
import { fileMatchesAccept, prepareUploadFilename, sniffAllowed } from "./scan";

test("file rules match the extension or mime type that was asked for", () => {
  assert.equal(fileMatchesAccept([".pdf"], "layout.PDF", "application/pdf"), true);
  assert.equal(fileMatchesAccept([".pdf"], "photo.png", "image/png"), false);
  assert.equal(fileMatchesAccept([".png", ".jpg", ".jpeg"], "view.jpg", "image/jpeg"), true);
  assert.equal(fileMatchesAccept(["image/*"], "stamp.png", "image/png"), true);
  assert.equal(fileMatchesAccept([".pdf"], "layout", "application/pdf"), true);
  assert.equal(fileMatchesAccept([".pdf"], "layout", "image/png"), false);
});

test("accepts a PDF signature and rejects an executable renamed as pdf", () => {
  const pdf = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
  assert.equal(sniffAllowed(pdf, "booth.pdf", "application/pdf").clean, true);
  assert.equal(sniffAllowed(pdf, "booth.pdf", "image/jpeg").clean, true);
  assert.equal(sniffAllowed(Buffer.concat([Buffer.from("\n"), pdf]), "booth.pdf", "application/pdf").clean, true);
  const exe = Buffer.from([0x4d, 0x5a, 0x00, 0x00]);
  assert.equal(sniffAllowed(exe, "booth.pdf", "application/pdf").clean, false);
});

test("keeps the extension when a phone omits it or the name is very long", () => {
  const pdf = Buffer.from("%PDF-1.4\n");
  assert.equal(prepareUploadFilename("Risk Assessment", pdf, "application/pdf"), "Risk Assessment.pdf");
  const long = `${"A".repeat(190)}.pdf`;
  const stored = prepareUploadFilename(long, pdf, "application/pdf");
  assert.equal(stored.endsWith(".pdf"), true);
  assert.equal(stored.length <= 180, true);
});

test("accepts a glTF model and another extension, and rejects scripts", () => {
  const glb = Buffer.from("glTF............", "utf8");
  assert.equal(sniffAllowed(glb, "booth.glb", "application/octet-stream").clean, true);
  assert.equal(sniffAllowed(Buffer.from("v 0 0 0\nv 1 0 0\n"), "stand.obj", "text/plain").clean, true);
  assert.equal(sniffAllowed(Buffer.from("render notes"), "notes.blendinfo", "").clean, true);
  assert.equal(sniffAllowed(Buffer.from("<html>"), "page.html", "text/html").clean, false);
  assert.equal(sniffAllowed(Buffer.from([0x4d, 0x5a, 0x00, 0x00]), "booth.glb", "model/gltf-binary").clean, false);
});

test("accepts phone photos labeled image/jpg", () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  assert.equal(sniffAllowed(jpeg, "photo.jpg", "image/jpg").clean, true);
  assert.equal(sniffAllowed(jpeg, "photo.jpeg", "image/pjpeg").clean, true);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.equal(sniffAllowed(png, "logo.png", "image/x-png").clean, true);
});

test("rejects the EICAR test string and html disguised as text", () => {
  const eicar = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");
  assert.equal(sniffAllowed(eicar, "note.txt", "text/plain").clean, false);
  assert.equal(sniffAllowed(Buffer.from("hello\0world"), "note.txt", "text/plain").clean, false);
  assert.equal(sniffAllowed(Buffer.from("<svg"), "logo.svg", "image/svg+xml").clean, false);
});
