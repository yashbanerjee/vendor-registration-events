import JSZip from "jszip";
import { compactStandKey, normalizeStandKey } from "@vmp/shared";
import { MAIL_FILE_EXTENSIONS, MAX_MAIL_BYTES, mailFileExtension } from "./contractor-mail";

export const MAX_INVOICE_ZIP_BYTES = 25 * 1024 * 1024;
export const MAX_INVOICE_FILES = 80;
export const MAX_INVOICE_UNCOMPRESSED = 20 * 1024 * 1024;
export const INVOICE_FILE_EXTENSIONS = MAIL_FILE_EXTENSIONS.filter((extension) => extension !== "zip");

export const DEFAULT_INVOICE_SUBJECT = "Invoice for {stand}";
export const DEFAULT_INVOICE_BODY = "Dear {contact},\n\nPlease find attached the invoice for {stand}.\n\niktva 2027";

export type InvoiceContractor = {
  id: string;
  companyName: string;
  contactName: string;
  email: string;
  stands: string[];
};

export type InvoiceMatch =
  | { status: "matched"; vendorId: string; standNumber: string }
  | { status: "unmatched"; standNumber: string }
  | { status: "ambiguous"; standNumber: string };

function tokenPresent(hay: string, token: string, digitBoundary = false) {
  if (!token) return false;
  let from = 0;
  while (from <= hay.length - token.length) {
    const at = hay.indexOf(token, from);
    if (at < 0) return false;
    const before = at === 0 ? "" : hay[at - 1]!;
    const after = hay[at + token.length] ?? "";
    const boundary = (char: string) => !char || (digitBoundary ? !/[0-9]/.test(char) : !/[A-Z0-9]/.test(char));
    if (boundary(before) && boundary(after)) return true;
    from = at + 1;
  }
  return false;
}

/** Stand numbers written in a file name, including `H5 S05`, `H5_S05`, and `H5S05`. */
export function standsMentionedInFilename(filename: string, standNumbers: string[]) {
  const base = filename.replace(/\.[^.]+$/, "");
  const hay = normalizeStandKey(base);
  const hayCompact = compactStandKey(base);
  const matches = standNumbers.filter((stand) => {
    const key = normalizeStandKey(stand);
    const compact = compactStandKey(stand);
    return Boolean(key) && (tokenPresent(hay, key) || tokenPresent(hayCompact, compact, true));
  });
  return matches.filter((stand) => {
    const key = normalizeStandKey(stand);
    return !matches.some((other) => {
      const otherKey = normalizeStandKey(other);
      return otherKey !== key && otherKey.includes(key);
    });
  });
}

export function matchInvoiceContractor(filename: string, contractors: InvoiceContractor[]): InvoiceMatch {
  const hits = contractors.flatMap((contractor) =>
    standsMentionedInFilename(filename, contractor.stands).map((standNumber) => ({ contractor, standNumber })),
  );
  const vendorIds = [...new Set(hits.map((hit) => hit.contractor.id))];
  if (vendorIds.length === 1) {
    const standNumber = [...hits].sort((a, b) => normalizeStandKey(b.standNumber).length - normalizeStandKey(a.standNumber).length)[0]!.standNumber;
    return { status: "matched", vendorId: vendorIds[0]!, standNumber };
  }
  const standNumber = [...new Set(hits.map((hit) => hit.standNumber))].join(", ");
  if (vendorIds.length > 1) return { status: "ambiguous", standNumber };
  return { status: "unmatched", standNumber: "" };
}

/** One stand number for a contractor who is building more than one stand. */
export function oneStandNumber(stands: string[], preferred: string[] = []) {
  const wanted = preferred.map((stand) => normalizeStandKey(stand)).filter(Boolean);
  const match = stands.find((stand) => wanted.includes(normalizeStandKey(stand)));
  return match || stands.find((stand) => stand.trim()) || preferred.find((stand) => stand.trim()) || "";
}

export type InvoiceDraftFile = {
  filename: string;
  mimeType: string;
  fileBase64: string;
  size: number;
};

export type InvoiceDraftRow = {
  id: string;
  filename: string;
  standNumber: string;
  vendorId: string;
  companyName: string;
  match: InvoiceMatch["status"];
  note: string;
  subject: string;
  body: string;
  mimeType: string;
  size: number;
  fileBase64: string;
  files: InvoiceDraftFile[];
};

/**
 * A contractor building several stands gets one invoice email.
 * Every matched invoice file is attached, and the email names only one stand.
 */
export function oneInvoiceDraftPerContractor(
  drafts: InvoiceDraftRow[],
  contractors: InvoiceContractor[],
  template: { subject: string; body: string },
) {
  const byId = new Map(contractors.map((row) => [row.id, row]));
  const merged: InvoiceDraftRow[] = [];
  const indexByVendor = new Map<string, number>();
  for (const draft of drafts) {
    const contractor = draft.vendorId ? byId.get(draft.vendorId) : undefined;
    if (!contractor || draft.match !== "matched" || !draft.fileBase64) {
      merged.push(draft);
      continue;
    }
    const existing = indexByVendor.get(contractor.id);
    if (existing === undefined) {
      const standNumber = oneStandNumber(contractor.stands, draft.standNumber ? [draft.standNumber] : []);
      const copy = invoiceDraftCopy({
        subject: template.subject,
        body: template.body,
        standNumber,
        companyName: contractor.companyName,
        contactName: contractor.contactName,
      });
      indexByVendor.set(contractor.id, merged.length);
      merged.push({ ...draft, standNumber, subject: copy.subject, body: copy.body });
      continue;
    }
    const current = merged[existing]!;
    const files = [...current.files, ...draft.files];
    const standNumber = oneStandNumber(contractor.stands, [current.standNumber, draft.standNumber].filter(Boolean));
    const copy = invoiceDraftCopy({
      subject: template.subject,
      body: template.body,
      standNumber,
      companyName: contractor.companyName,
      contactName: contractor.contactName,
    });
    merged[existing] = {
      ...current,
      standNumber,
      filename: files.map((file) => file.filename).join(", "),
      mimeType: files[0]?.mimeType ?? current.mimeType,
      size: files.reduce((sum, file) => sum + file.size, 0),
      fileBase64: files[0]?.fileBase64 ?? "",
      files,
      subject: copy.subject,
      body: copy.body,
      note: "",
    };
  }
  return merged;
}

export function fillInvoiceTemplate(template: string, values: { stand: string; company: string; contact: string }) {
  return template
    .replaceAll("{stand}", values.stand)
    .replaceAll("{company}", values.company)
    .replaceAll("{contact}", values.contact);
}

export function invoiceDraftCopy(input: {
  subject: string;
  body: string;
  standNumber: string;
  companyName: string;
  contactName: string;
}) {
  const stand = input.standNumber || "your stand";
  const company = input.companyName || "Contractor";
  const contact = input.contactName.trim() || company;
  return {
    subject: fillInvoiceTemplate(input.subject, { stand, company, contact }).replace(/[\r\n]+/g, " ").trim(),
    body: fillInvoiceTemplate(input.body, { stand, company, contact }).trim(),
  };
}

function zipEntryName(path: string) {
  return path.split(/[/\\]/).pop()?.trim() ?? "";
}

function skipZipEntry(path: string, name: string) {
  return !name || name.startsWith(".") || path.split(/[/\\]/).includes("__MACOSX");
}

/** Read invoice files from a ZIP. The file name is kept for the attachment; the path is kept so a stand in the folder name can still match. */
export async function readInvoiceZip(buffer: Buffer) {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(buffer);
  } catch {
    throw new Error("This ZIP file could not be opened.");
  }
  const files: { filename: string; path: string; buffer: Buffer }[] = [];
  let total = 0;
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const filename = zipEntryName(path);
    if (skipZipEntry(path, filename)) continue;
    if (files.length >= MAX_INVOICE_FILES) throw new Error(`A ZIP can contain up to ${MAX_INVOICE_FILES} invoice files.`);
    const content = Buffer.from(await entry.async("uint8array"));
    if (!content.length) throw new Error(`${filename} is empty.`);
    total += content.length;
    if (total > MAX_INVOICE_UNCOMPRESSED) throw new Error(`Invoice files can be up to ${MAX_INVOICE_UNCOMPRESSED / 1024 / 1024} MB in total.`);
    files.push({ filename, path: path.replace(/\\/g, "/"), buffer: content });
  }
  if (!files.length) throw new Error("This ZIP does not contain any invoice files.");
  return files;
}

/** Prefer a stand in the file name. If the file name has none, use the folder path inside the ZIP. */
export function matchInvoiceFile(filename: string, path: string, contractors: InvoiceContractor[]): InvoiceMatch {
  const named = matchInvoiceContractor(filename, contractors);
  if (named.status !== "unmatched") return named;
  return matchInvoiceContractor(path || filename, contractors);
}

export function invoiceFileProblem(filename: string, buffer: Buffer) {
  const extension = mailFileExtension(filename);
  if (!INVOICE_FILE_EXTENSIONS.includes(extension)) return `${filename} is not a supported invoice file.`;
  if (buffer.length > MAX_MAIL_BYTES) return `${filename} is larger than ${MAX_MAIL_BYTES / 1024 / 1024} MB.`;
  return "";
}
