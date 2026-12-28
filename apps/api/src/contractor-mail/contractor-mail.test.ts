import assert from "node:assert/strict";
import test from "node:test";
import type { AuthContext } from "../common/auth";
import { contractorMailMessages, contractorMailSchema, defaultCopyAddress, parseMailAddresses } from "./contractor-mail";
import { ContractorMailService } from "./contractor-mail.service";

process.env.DATABASE_URL ||= "postgresql://test";
process.env.APP_ENCRYPTION_KEY ||= "test-key";

const ORG = "11111111-1111-4111-8111-111111111111";
const VENDOR = "22222222-2222-4222-8222-222222222222";
const REQUEST = "33333333-3333-4333-8333-333333333333";
const user = { id: "44444444-4444-4444-8444-444444444444", organizationId: ORG, email: "admin@example.com", vendorId: null, roles: ["ORG_ADMIN"] } as unknown as AuthContext;
const input = { requestId: REQUEST, vendorId: VENDOR, subject: " Site update ", body: "Hello\r\n\r\nSee attached.", copyTo: "Me@Example.com" };

function harness() {
  const queued = new Map<string, Record<string, unknown>>();
  const stored: string[] = [];
  const audits: unknown[] = [];
  const tx = {
    vendor: { findFirst: async () => ({ id: VENDOR, companyName: "Acme", reference: "V1", email: "acme@example.com" }) },
    outboxEvent: { findUnique: async ({ where }: { where: { idempotencyKey: string } }) => (queued.has(where.idempotencyKey) ? { id: "x" } : null) },
  };
  const service = new ContractorMailService(
    { transaction: async (_: string, fn: (t: typeof tx) => unknown) => fn(tx) } as never,
    { put: async (_: string, key: string) => void stored.push(key) } as never,
    { record: async (_: unknown, row: unknown) => void audits.push(row) } as never,
    { enqueue: async (_: unknown, row: { idempotencyKey: string; payload: Record<string, unknown> }) => void queued.set(row.idempotencyKey, row.payload) } as never,
    { flush: async () => undefined } as never,
  );
  return { service, queued, stored, audits };
}

const pdf = Buffer.from("%PDF-1.4 test");
const file = (name = "plan.pdf", buffer = pdf) => ({ buffer, originalname: name, mimetype: "application/pdf", size: buffer.length });

test("sends the same email and media to the contractor and the copy address once", async () => {
  const { service, queued, stored, audits } = harness();
  await service.send(user, input, [file()]);
  await service.send(user, input, [file()]);
  const [contractor, copy] = [...queued.values()];
  assert.equal(queued.size, 2);
  assert.equal(stored.length, 1);
  assert.equal(audits.length, 1);
  assert.equal(contractor!.to, "acme@example.com");
  assert.equal(copy!.to, "me@example.com");
  assert.equal(contractor!.cc, undefined);
  assert.equal(copy!.cc, undefined);
  for (const message of [contractor!, copy!]) {
    assert.equal(message.subject, "Site update");
    assert.equal(message.text, "Hello\n\nSee attached.");
    assert.deepEqual(message.attachments, [{ storageKey: stored[0], filename: "plan.pdf", mimeType: "application/pdf" }]);
  }
});

test("puts CC on the contractor email and keeps the admin copy separate", async () => {
  const { service, queued } = harness();
  const result = await service.send(user, { ...input, cc: "One@Example.com, two@example.com; me@example.com acme@example.com one@example.com" }, []);
  const messages = [...queued.values()];
  const contractor = messages.find((message) => message.to === "acme@example.com");
  const copy = messages.find((message) => message.to === "me@example.com");
  assert.equal(queued.size, 2);
  assert.deepEqual(contractor!.cc, ["one@example.com", "two@example.com"]);
  assert.equal(copy!.cc, undefined);
  assert.deepEqual(result.data.cc, ["one@example.com", "two@example.com"]);
});

test("rejects an invalid CC address", async () => {
  await assert.rejects(harness().service.send(user, { ...input, cc: "not-an-email" }, []));
});

test("rejects unsupported and oversized files", async () => {
  await assert.rejects(harness().service.send(user, input, [file("run.exe")]), /not a supported file type/);
  await assert.rejects(harness().service.send(user, input, [file("big.pdf", Buffer.alloc(21 * 1024 * 1024))]), /20 MB in total/);
});

test("validates input and skips a duplicate copy", () => {
  assert.equal(contractorMailSchema.safeParse({ ...input, body: "  " }).success, false);
  assert.equal(contractorMailSchema.safeParse({ ...input, copyTo: "nope" }).success, false);
  assert.equal(contractorMailSchema.safeParse({ ...input, cc: "bad" }).success, false);
  assert.deepEqual(parseMailAddresses(" One@Example.com; two@example.com\nONE@example.com "), ["one@example.com", "two@example.com"]);
  assert.deepEqual(contractorMailSchema.parse({ ...input, cc: "a@example.com, b@example.com" }).cc, ["a@example.com", "b@example.com"]);
  const mail = contractorMailSchema.parse({ ...input, copyTo: "acme@example.com" });
  assert.equal(contractorMailMessages({ organizationId: ORG, mail, contractorEmail: "ACME@example.com", attachments: [] }).length, 1);
  assert.equal(defaultCopyAddress(" , Owner@Example.com", "admin@example.com"), "owner@example.com");
  assert.equal(defaultCopyAddress("", "admin@example.com"), "admin@example.com");
});
