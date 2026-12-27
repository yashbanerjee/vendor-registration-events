import assert from "node:assert/strict";
import test from "node:test";
import { powerUploadHistory, type FormUpload, type PacketUpload } from "./power-upload-history";

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 20) + minutes * 60_000);
const stands = [
  { standNumber: "H1-D01", sponsorCompanyName: "ADES" },
  { standNumber: "H2-D01", sponsorCompanyName: "RTE Group" },
];

const packet = (id: string, checksum: string, minutes: number, extra: Partial<PacketUpload> = {}): PacketUpload => ({
  id,
  filename: "Electrical_Power_Order_Form.pdf",
  checksum,
  storageKey: `key-${checksum}`,
  uploadedAt: at(minutes),
  createdAt: at(minutes),
  extra: false,
  ...extra,
});

const form = (standNumber: string, checksum: string, minutes: number, extra: Partial<FormUpload> = {}): FormUpload => ({
  standNumber,
  revoked: false,
  available: false,
  fromPacket: false,
  filename: "Electrical_Power_Order_Form.pdf",
  checksum,
  storageKey: `key-${checksum}`,
  uploadedAt: at(minutes),
  ...extra,
});

test("unnamed power order belongs to the stand form it was uploaded on", () => {
  const history = powerUploadHistory(stands, [packet("r", "a", 10)], [form("H2-D01", "a", 10, { available: true })]);
  assert.equal(history.get("r")?.standNumber, "H2-D01");
  assert.equal(history.get("r")?.reuploaded, false);
});

test("a different earlier PDF for the same stand makes the latest a reupload", () => {
  const history = powerUploadHistory(
    stands,
    [packet("r", "b", 30), packet("f", "c", 20, { extra: true, name: "H2-D01 — RTE Group" })],
    [form("H1-D01", "a", 0), form("H2-D01", "c", 20, { available: true }), form("H1-D01", "b", 30, { available: true })],
  );
  assert.equal(history.get("r")?.reuploaded, true);
  assert.deepEqual(history.get("r")?.firstUploadedAt, at(0));
  assert.equal(history.get("f")?.reuploaded, false);
});

test("repeated copies of the same PDF and unrelated extras are not reuploads", () => {
  const history = powerUploadHistory(
    [stands[0]!],
    [packet("r", "a", 10), packet("f", "g", 5, { extra: true, name: "H1-D01", filename: "Grid_Plan.pdf" })],
    [form("H1-D01", "a", 0), form("H1-D01", "a", 10, { available: true, fromPacket: true })],
  );
  assert.equal(history.get("r")?.reuploaded, false);
});

test("an overwritten extra file is a reupload", () => {
  const history = powerUploadHistory(
    [stands[0]!],
    [packet("r", "a", 60), packet("f", "a", 60, { extra: true, name: "H1-D01", createdAt: at(0) })],
    [form("H1-D01", "a", 60, { available: true })],
  );
  assert.equal(history.get("f")?.reuploaded, true);
});
