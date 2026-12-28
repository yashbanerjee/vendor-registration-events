import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import type { AuthContext } from "../common/auth";
import { ContractorMailService } from "./contractor-mail.service";
import { matchInvoiceContractor, matchInvoiceFile, oneInvoiceDraftPerStand, readInvoiceZip, standsMentionedInFilename } from "./invoice-mail";

process.env.DATABASE_URL ||= "postgresql://test";
process.env.APP_ENCRYPTION_KEY ||= "test-key";

const contractors = [
  { id: "a", companyName: "Spell Bound", contactName: "Shankar", email: "a@example.com", stands: ["H5-S05"] },
  { id: "b", companyName: "Admark", contactName: "Emon", email: "b@example.com", stands: ["H5-S09"] },
  { id: "c", companyName: "Short stand", contactName: "", email: "c@example.com", stands: ["H5-S0"] },
];

test("reads the stand number from an invoice file name", () => {
  assert.deepEqual(standsMentionedInFilename("Invoice H5 S05.pdf", ["H5-S05", "H5-S09"]), ["H5-S05"]);
  assert.deepEqual(standsMentionedInFilename("H5_S05-invoice.pdf", ["H5-S05"]), ["H5-S05"]);
  assert.deepEqual(standsMentionedInFilename("invoice-H5S05.pdf", ["H5-S05"]), ["H5-S05"]);
  assert.deepEqual(standsMentionedInFilename("Invoice H5-S05.pdf", ["H5-S0", "H5-S05"]), ["H5-S05"]);
});

test("matches one contractor and leaves unclear files for the admin", () => {
  assert.deepEqual(matchInvoiceContractor("Invoice_H5-S05.pdf", contractors), { status: "matched", vendorId: "a", standNumber: "H5-S05" });
  assert.equal(matchInvoiceContractor("invoice.pdf", contractors).status, "unmatched");
  assert.equal(matchInvoiceContractor("H5-S05 and H5-S09.pdf", contractors).status, "ambiguous");
});

test("opens a ZIP and skips system files", async () => {
  const zip = new JSZip();
  zip.file("invoices/Invoice H5-S05.pdf", "%PDF-1.4 invoice");
  zip.file("__MACOSX/._Invoice H5-S05.pdf", "junk");
  zip.file(".DS_Store", "junk");
  const files = await readInvoiceZip(await zip.generateAsync({ type: "nodebuffer" }));
  assert.deepEqual(files.map((file) => file.filename), ["Invoice H5-S05.pdf"]);
  assert.deepEqual(files.map((file) => file.path), ["invoices/Invoice H5-S05.pdf"]);
});

test("matches a stand written in the ZIP folder when the file name has none", () => {
  assert.equal(matchInvoiceFile("310485053400003_RY1000.pdf", "RY1000_TE-G03_Tecnimont/310485053400003_RY1000.pdf", [
    ...contractors,
    { id: "d", companyName: "Meraki", contactName: "Sara", email: "d@example.com", stands: ["TE-G03"] },
  ]).status, "matched");
  assert.deepEqual(matchInvoiceFile("310485053400003_RY1000.pdf", "RY1000_TE-G03_Tecnimont/310485053400003_RY1000.pdf", [
    { id: "d", companyName: "Meraki", contactName: "Sara", email: "d@example.com", stands: ["TE-G03"] },
  ]), { status: "matched", vendorId: "d", standNumber: "TE-G03" });
});

test("drafts one editable invoice email per ZIP file", async () => {
  const zip = new JSZip();
  zip.file("Invoice H5-S05.pdf", "%PDF-1.4 spell");
  zip.file("notes.pdf", "%PDF-1.4 notes");
  const buffer = await zip.generateAsync({ type: "nodebuffer" });
  const user = { id: "44444444-4444-4444-8444-444444444444", organizationId: "11111111-1111-4111-8111-111111111111", email: "admin@example.com", vendorId: null, roles: ["ORG_ADMIN"] } as unknown as AuthContext;
  const service = new ContractorMailService(
    {
      transaction: async (_: string, fn: (tx: { vendor: { findMany: () => Promise<unknown[]> } }) => unknown) => fn({
        vendor: {
          findMany: async () => [
            { id: "22222222-2222-4222-8222-222222222222", reference: "V1", companyName: "Spell Bound", contactName: "Shankar", email: "shankar@example.com", standNumber: "H5-S05", stands: [{ standNumber: "H5-S05" }] },
          ],
        },
      }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const result = await service.draftInvoices(user, { buffer, originalname: "invoices.zip", mimetype: "application/zip", size: buffer.length }, {
    subject: "Invoice for {stand}",
    body: "Dear {contact},\n\nInvoice for {company}, stand {stand}.",
  });
  assert.equal(result.data.drafts.length, 2);
  const matched = result.data.drafts.find((draft) => draft.filename === "Invoice H5-S05.pdf");
  const unmatched = result.data.drafts.find((draft) => draft.filename === "notes.pdf");
  assert.equal(matched?.vendorId, "22222222-2222-4222-8222-222222222222");
  assert.equal(matched?.subject, "Invoice for H5-S05");
  assert.match(matched?.body ?? "", /Shankar/);
  assert.ok(matched?.fileBase64);
  assert.equal(unmatched?.vendorId, "");
  assert.match(unmatched?.note ?? "", /Select the contractor/);
});

test("sends one stand invoice in one email when a contractor builds several stands", () => {
  const contractor = { id: "a", companyName: "Adlinemedia", contactName: "Adil", email: "a@example.com", stands: ["TE-S05", "H2-S04"] };
  const file = (filename: string, standNumber: string) => ({
    id: filename,
    filename,
    standNumber,
    vendorId: "a",
    companyName: "Adlinemedia",
    match: "matched" as const,
    note: "",
    subject: `Invoice for ${standNumber}`,
    body: `Stand ${standNumber}`,
    mimeType: "application/pdf",
    size: 4,
    fileBase64: "Zg==",
    files: [{ filename, mimeType: "application/pdf", fileBase64: "Zg==", size: 4 }],
  });
  const drafts = oneInvoiceDraftPerStand(
    [file("Invoice TE-S05.pdf", "TE-S05"), file("Invoice H2-S04.pdf", "H2-S04"), file("Invoice TE-S05 copy.pdf", "TE-S05")],
    [contractor],
    { subject: "Invoice for {stand}", body: "Dear {contact},\n\nPlease find attached the invoice for {stand}." },
  );
  assert.equal(drafts.length, 2);
  assert.equal(drafts[0]?.standNumber, "TE-S05");
  assert.equal(drafts[0]?.subject, "Invoice for TE-S05");
  assert.match(drafts[0]?.body ?? "", /invoice for TE-S05/);
  assert.doesNotMatch(drafts[0]?.body ?? "", /H2-S04/);
  assert.deepEqual(drafts[0]?.files.map((row) => row.filename), ["Invoice TE-S05.pdf", "Invoice TE-S05 copy.pdf"]);
  assert.equal(drafts[1]?.standNumber, "H2-S04");
  assert.equal(drafts[1]?.subject, "Invoice for H2-S04");
  assert.match(drafts[1]?.body ?? "", /invoice for H2-S04/);
  assert.doesNotMatch(drafts[1]?.body ?? "", /TE-S05/);
  assert.deepEqual(drafts[1]?.files.map((row) => row.filename), ["Invoice H2-S04.pdf"]);
});
