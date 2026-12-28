import { z } from "zod";

export const CONTRACTOR_MAIL_TEMPLATE = "contractor-message";
export const CONTRACTOR_MAIL_TYPE = "email.contractor-message";
export const CONTRACTOR_MAIL_RESOURCE = "contractor_email";
export const CONTRACTOR_MAIL_ACTION = "contractor_email.sent";

export const MAX_MAIL_FILES = 10;
/** Kept under common inbox limits once the files are encoded into the message. */
export const MAX_MAIL_BYTES = 20 * 1024 * 1024;
export const MAX_SUBJECT_LENGTH = 200;
export const MAX_BODY_LENGTH = 20_000;
export const MAX_CC_ADDRESSES = 20;

export const MAIL_FILE_EXTENSIONS = [
  "pdf", "png", "jpg", "jpeg", "jfif", "webp", "gif", "bmp", "heic", "tif", "tiff",
  "mp4", "webm", "mov", "mp3", "wav",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "txt", "csv", "zip",
];

const emailSchema = z.string().trim().toLowerCase().email().max(254);

export const contractorMailSchema = z.object({
  requestId: z.string().uuid(),
  vendorId: z.string().uuid(),
  subject: z.string().trim().min(1).max(MAX_SUBJECT_LENGTH).transform((value) => value.replace(/[\r\n]+/g, " ")),
  body: z.string().max(MAX_BODY_LENGTH).transform((value) => value.replace(/\r\n?/g, "\n").trim()).pipe(z.string().min(1)),
  copyTo: emailSchema,
  cc: z.union([z.string(), z.array(z.string())]).optional().default("").transform((value) => parseMailAddresses(Array.isArray(value) ? value.join(",") : value)).pipe(z.array(emailSchema).max(MAX_CC_ADDRESSES)),
});

export type ContractorMailInput = z.infer<typeof contractorMailSchema>;

export function isMailAddress(value: string) {
  return emailSchema.safeParse(value).success;
}

/** Split a CC field into unique addresses. Commas, semicolons, and line breaks all separate entries. */
export function parseMailAddresses(value: string) {
  const unique: string[] = [];
  for (const part of value.split(/[\s,;]+/)) {
    const address = part.trim().toLowerCase();
    if (address && !unique.includes(address)) unique.push(address);
  }
  return unique;
}

/** CC addresses that are not already the contractor or the separate admin copy. */
export function contractorCcAddresses(cc: string[], contractorEmail: string, copyTo: string) {
  const skip = new Set([contractorEmail.trim().toLowerCase(), copyTo.trim().toLowerCase()]);
  return cc.filter((address) => !skip.has(address));
}

/** The admin inbox that receives a copy of each contractor email. */
export function defaultCopyAddress(notifyEmails: string, fallback: string) {
  const listed = notifyEmails.split(",").map((value) => value.trim().toLowerCase()).find(isMailAddress);
  return listed || fallback.trim().toLowerCase();
}

export function mailFileExtension(filename: string) {
  const dot = filename.lastIndexOf(".");
  return dot >= 0 ? filename.slice(dot + 1).toLowerCase() : "";
}

export function mailKey(organizationId: string, requestId: string, recipient: "contractor" | "copy") {
  return `${CONTRACTOR_MAIL_TEMPLATE}:${organizationId}:${requestId}:${recipient}`;
}

/** The contractor's email and an identical copy for the admin. */
export function contractorMailMessages(input: {
  organizationId: string;
  mail: ContractorMailInput;
  contractorEmail: string;
  attachments: { storageKey: string; filename: string; mimeType: string }[];
}) {
  const to = input.contractorEmail.trim().toLowerCase();
  const cc = contractorCcAddresses(input.mail.cc, to, input.mail.copyTo);
  const recipients: { address: string; kind: "contractor" | "copy" }[] = [{ address: to, kind: "contractor" }];
  // The admin copy is its own email. CC stays on the contractor message only.
  if (input.mail.copyTo !== to) recipients.push({ address: input.mail.copyTo, kind: "copy" });
  return recipients.map(({ address, kind }) => {
    const idempotencyKey = mailKey(input.organizationId, input.mail.requestId, kind);
    return {
      kind,
      idempotencyKey,
      payload: {
        to: address,
        template: CONTRACTOR_MAIL_TEMPLATE,
        audience: "vendor",
        subject: input.mail.subject,
        title: input.mail.subject,
        text: input.mail.body,
        verbatim: true,
        ...(kind === "contractor" && cc.length ? { cc } : {}),
        ...(input.attachments.length ? { attachments: input.attachments } : {}),
        idempotencyKey,
      },
    };
  });
}
