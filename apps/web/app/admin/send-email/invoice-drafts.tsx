"use client";

import { Paperclip, Send, X } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { Badge, Button, ErrorNote, Field, Modal, ModalActions, inputClass, textareaClass } from "@/components/ui";

export type InvoiceContractor = {
  id: string;
  companyName: string;
  contactName: string;
  email: string;
  stands: string[];
};

type DraftFile = {
  filename: string;
  mimeType: string;
  fileBase64: string;
};

type DraftResponse = {
  id: string;
  filename: string;
  standNumber: string;
  vendorId: string;
  match: "matched" | "unmatched" | "ambiguous";
  note: string;
  subject: string;
  body: string;
  mimeType: string;
  fileBase64: string;
  files?: DraftFile[];
};

type Draft = DraftResponse & {
  include: boolean;
  attachments: File[];
  requestId: string;
  sent: boolean;
  sendError: string;
  generatedSubject: string;
  generatedBody: string;
};

function fillTemplate(template: string, values: { stand: string; company: string; contact: string }) {
  return template
    .replaceAll("{stand}", values.stand)
    .replaceAll("{company}", values.company)
    .replaceAll("{contact}", values.contact);
}

function draftCopy(subject: string, body: string, contractor: InvoiceContractor | undefined, standNumber: string) {
  const stand = standNumber || contractor?.stands[0] || "your stand";
  const company = contractor?.companyName || "Contractor";
  const contact = contractor?.contactName.trim() || company;
  return {
    stand,
    subject: fillTemplate(subject, { stand, company, contact }).replace(/[\r\n]+/g, " ").trim(),
    body: fillTemplate(body, { stand, company, contact }).trim(),
  };
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_SUBJECT = "Invoice for {stand}";
const DEFAULT_BODY = "Dear {contact},\n\nPlease find attached the invoice for {stand}.\n\niktva 2027";

function newRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function fileFromBase64(base64: string, filename: string, mimeType: string) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new File([bytes], filename, { type: mimeType || "application/octet-stream" });
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;
}

export function InvoiceDrafts({
  contractors,
  copyToDefault,
  limits,
}: {
  contractors: InvoiceContractor[];
  copyToDefault: string;
  limits: { maxSubject: number; maxBody: number; maxCc?: number; maxInvoiceZipBytes?: number; maxInvoiceFiles?: number; extensions: string[] };
}) {
  const zipInput = useRef<HTMLInputElement>(null);
  const replaceInput = useRef<HTMLInputElement>(null);
  const [zip, setZip] = useState<File | null>(null);
  const [subject, setSubject] = useState(DEFAULT_SUBJECT);
  const [body, setBody] = useState(DEFAULT_BODY);
  const [copyTo, setCopyTo] = useState(copyToDefault);
  const [cc, setCc] = useState("");
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [replaceId, setReplaceId] = useState("");
  const [replaceIndex, setReplaceIndex] = useState(0);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [drafting, setDrafting] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);

  const selected = drafts.filter((draft) => draft.include && !draft.sent);
  const invoiceExtensions = limits.extensions.filter((extension) => extension !== "zip");

  function updateDraft(id: string, patch: Partial<Draft>) {
    setDrafts((current) => current.map((draft) => (draft.id === id ? { ...draft, ...patch, requestId: "" } : draft)));
  }

  function removeDraft(id: string) {
    setDrafts((current) => current.filter((draft) => draft.id !== id));
    setError("");
    setMessage("");
  }

  async function createDrafts() {
    setMessage("");
    if (!zip) return setError("Upload a ZIP file of invoices.");
    if (!subject.trim()) return setError("Enter a subject.");
    if (!body.trim()) return setError("Enter the email content.");
    setDrafting(true);
    setError("");
    try {
      const form = new FormData();
      form.set("file", zip);
      form.set("subject", subject.trim());
      form.set("body", body.trim());
      const result = await api<{ data: { drafts: DraftResponse[] } }>("/contractor-emails/invoice-drafts", { method: "POST", body: form });
      setDrafts(result.data.drafts.map((draft) => {
        const attachments = (draft.files?.length ? draft.files : draft.fileBase64 ? [{ filename: draft.filename, mimeType: draft.mimeType, fileBase64: draft.fileBase64 }] : [])
          .map((file) => fileFromBase64(file.fileBase64, file.filename, file.mimeType));
        return {
          ...draft,
          include: Boolean(draft.vendorId && attachments.length),
          attachments,
          requestId: "",
          sent: false,
          sendError: "",
          generatedSubject: draft.subject,
          generatedBody: draft.body,
        };
      }));
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "The invoice drafts could not be created.");
    } finally {
      setDrafting(false);
    }
  }

  function reviewSend() {
    setMessage("");
    if (!selected.length) return setError("Select at least one invoice draft.");
    if (!EMAIL_PATTERN.test(copyTo.trim())) return setError("Enter a valid email address for your copy.");
    const ccAddresses = cc.split(/[\s,;]+/).map((part) => part.trim()).filter(Boolean);
    const invalidCc = ccAddresses.find((address) => !EMAIL_PATTERN.test(address));
    if (invalidCc) return setError(`${invalidCc} is not a valid CC email address.`);
    if (ccAddresses.length > (limits.maxCc ?? 20)) return setError(`Add up to ${limits.maxCc ?? 20} CC addresses.`);
    for (const draft of selected) {
      if (!draft.vendorId) return setError(`Select a contractor for ${draft.filename}.`);
      if (!draft.subject.trim()) return setError(`Enter a subject for ${draft.filename}.`);
      if (!draft.body.trim()) return setError(`Enter the email content for ${draft.filename}.`);
      if (!draft.attachments.length) return setError(`Attach the invoice file for ${draft.filename}.`);
    }
    setError("");
    setDrafts((current) => current.map((draft) => (draft.include && !draft.sent && !draft.requestId ? { ...draft, requestId: newRequestId() } : draft)));
    setConfirming(true);
  }

  async function sendSelected() {
    setSending(true);
    setError("");
    const failures: string[] = [];
    let sentCount = 0;
    for (const draft of drafts.filter((row) => row.include && !row.sent)) {
      const requestId = draft.requestId || newRequestId();
      const form = new FormData();
      form.set("requestId", requestId);
      form.set("vendorId", draft.vendorId);
      form.set("subject", draft.subject.trim());
      form.set("body", draft.body.trim());
      form.set("copyTo", copyTo.trim());
      form.set("cc", cc.trim());
      for (const file of draft.attachments) form.append("files", file);
      try {
        await api("/contractor-emails", { method: "POST", body: form });
        sentCount += 1;
        setDrafts((current) => current.map((row) => (row.id === draft.id ? { ...row, sent: true, sendError: "", requestId } : row)));
      } catch (caught) {
        const detail = caught instanceof ApiError ? caught.message : "The email could not be sent.";
        failures.push(`${draft.filename}: ${detail}`);
        setDrafts((current) => current.map((row) => (row.id === draft.id ? { ...row, sendError: detail, requestId } : row)));
      }
    }
    setSending(false);
    setConfirming(false);
    if (failures.length) setError(failures.join(" "));
    if (sentCount) setMessage(`${sentCount} invoice ${sentCount === 1 ? "email" : "emails"} queued. Your copy is sent separately.`);
  }

  const contractorName = useMemo(() => new Map(contractors.map((row) => [row.id, row])), [contractors]);

  return (
    <div className="grid gap-4">
      <form
        className="panel grid min-w-0 gap-4 p-4 sm:p-5"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void createDrafts();
        }}
      >
        <Field label="Invoice ZIP" hint={`Each invoice needs its stand number in the file name or folder name. Each stand is drafted as its own email, with that stand's invoice. Up to ${limits.maxInvoiceFiles ?? 80} files and ${formatSize(limits.maxInvoiceZipBytes ?? 25 * 1024 * 1024)}.`}>
          <input
            ref={zipInput}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            aria-label="Choose invoice ZIP"
            onChange={(event) => {
              setZip(event.target.files?.[0] ?? null);
              setDrafts([]);
              setError("");
              event.target.value = "";
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" onClick={() => zipInput.current?.click()}>
              <Paperclip aria-hidden /> Choose ZIP
            </Button>
            <span className="text-xs text-muted">{zip ? zip.name : "No ZIP selected"}</span>
          </div>
        </Field>

        <Field label="Subject" hint="Use {stand}, {company}, or {contact}. You can edit each draft after it is created.">
          <input className={inputClass} value={subject} maxLength={limits.maxSubject} onChange={(event) => setSubject(event.target.value)} />
        </Field>

        <Field label="Content" hint="This text is copied into every draft. You can change any draft before sending.">
          <textarea className={textareaClass} rows={7} value={body} maxLength={limits.maxBody} onChange={(event) => setBody(event.target.value)} />
        </Field>

        <Field label="CC" hint="Optional. These addresses are copied on each contractor email only.">
          <input className={inputClass} value={cc} autoComplete="off" placeholder="name@example.com, other@example.com" onChange={(event) => setCc(event.target.value)} />
        </Field>

        <Field label="Send a copy to me" hint="This address receives its own separate email for each invoice.">
          <input className={inputClass} type="email" value={copyTo} onChange={(event) => setCopyTo(event.target.value)} />
        </Field>

        <ErrorNote message={error} />
        {message ? <p role="status" className="text-sm text-foreground">{message}</p> : null}
        <div className="flex justify-end">
          <Button type="submit" variant="primary" disabled={drafting}>{drafting ? "Creating drafts…" : "Create drafts"}</Button>
        </div>
      </form>

      {drafts.length ? (
        <section className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="section-title mb-0">Invoice drafts</h2>
              <p className="mt-1 text-xs text-muted">{selected.length} of {drafts.length} will be sent. Remove any contractor you do not want to email.</p>
            </div>
            <Button type="button" variant="primary" onClick={reviewSend} disabled={sending || !selected.length}>
              <Send aria-hidden /> Send selected
            </Button>
          </div>
          <input
            ref={replaceInput}
            type="file"
            className="hidden"
            aria-label="Replace invoice file"
            accept={invoiceExtensions.map((extension) => `.${extension}`).join(",")}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file && replaceId) {
                setDrafts((current) => current.map((draft) => {
                  if (draft.id !== replaceId) return draft;
                  const attachments = draft.attachments.length ? draft.attachments.map((item, index) => (index === replaceIndex ? file : item)) : [file];
                  return { ...draft, attachments, filename: attachments.map((item) => item.name).join(", "), note: "", requestId: "" };
                }));
              }
              setReplaceId("");
              event.target.value = "";
            }}
          />
          <ul className="grid gap-3">
            {drafts.map((draft) => {
              const contractor = contractorName.get(draft.vendorId);
              return (
                <li key={draft.id} className="panel grid gap-3 p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <label className="flex items-center gap-2 text-sm font-medium">
                      <input
                        type="checkbox"
                        checked={draft.include}
                        disabled={draft.sent || !draft.attachments.length}
                        onChange={(event) => updateDraft(draft.id, { include: event.target.checked })}
                      />
                      {draft.filename}
                    </label>
                    <span className="flex flex-wrap items-center gap-2">
                      {draft.standNumber ? <Badge tone="info">{draft.standNumber}</Badge> : null}
                      <Badge tone={draft.sent ? "success" : draft.match === "matched" && draft.vendorId ? "success" : "warning"}>
                        {draft.sent ? "Queued" : draft.vendorId ? "Ready" : "Select contractor"}
                      </Badge>
                      {draft.sent ? null : (
                        <Button type="button" size="sm" onClick={() => removeDraft(draft.id)}>
                          <X aria-hidden /> Remove
                        </Button>
                      )}
                    </span>
                  </div>
                  {draft.note ? <p className="text-xs text-muted">{draft.note}</p> : null}
                  {draft.sendError ? <p className="text-xs text-danger" role="alert">{draft.sendError}</p> : null}
                  <Field label="Contractor">
                    <select
                      className={inputClass}
                      value={draft.vendorId}
                      disabled={draft.sent}
                      onChange={(event) => {
                        const vendorId = event.target.value;
                        const contractor = contractorName.get(vendorId);
                        const copy = draftCopy(subject, body, contractor, draft.standNumber);
                        const untouched = draft.subject === draft.generatedSubject && draft.body === draft.generatedBody;
                        updateDraft(draft.id, {
                          vendorId,
                          include: Boolean(vendorId && draft.attachments.length),
                          note: vendorId ? "" : draft.note,
                          ...(untouched ? { subject: copy.subject, body: copy.body, generatedSubject: copy.subject, generatedBody: copy.body, standNumber: draft.standNumber || copy.stand } : {}),
                        });
                      }}
                    >
                      <option value="">Select a contractor</option>
                      {contractors.map((row) => (
                        <option key={row.id} value={row.id}>{row.companyName} · {row.stands.join(", ") || row.email}</option>
                      ))}
                    </select>
                  </Field>
                  {contractor ? <p className="text-xs text-muted">{contractor.contactName ? `${contractor.contactName} · ` : ""}{contractor.email}</p> : null}
                  <Field label="Subject">
                    <input className={inputClass} value={draft.subject} maxLength={limits.maxSubject} disabled={draft.sent} onChange={(event) => updateDraft(draft.id, { subject: event.target.value })} />
                  </Field>
                  <Field label="Content">
                    <textarea className={textareaClass} rows={5} value={draft.body} maxLength={limits.maxBody} disabled={draft.sent} onChange={(event) => updateDraft(draft.id, { body: event.target.value })} />
                  </Field>
                  <div className="flex flex-wrap items-center gap-2">
                    {draft.attachments.length ? draft.attachments.map((file, index) => (
                      <span key={`${file.name}-${index}`} className="flex flex-wrap items-center gap-2">
                        <span className="text-xs text-muted">{file.name} · {formatSize(file.size)}</span>
                        <Button type="button" size="sm" disabled={draft.sent} onClick={() => { setReplaceId(draft.id); setReplaceIndex(index); replaceInput.current?.click(); }}>
                          Replace file
                        </Button>
                      </span>
                    )) : <span className="text-xs text-muted">No file attached</span>}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <Modal open={confirming} title="Send these invoice emails?" dismissible={!sending} onClose={() => setConfirming(false)}>
        <p className="mb-3 text-sm text-muted">Each stand is sent in its own email, with that stand's invoice. Your copy is sent separately for each one.</p>
        <ul className="mb-4 grid max-h-72 gap-2 overflow-y-auto text-sm">
          {selected.map((draft) => {
            const contractor = contractorName.get(draft.vendorId);
            return (
              <li key={draft.id} className="flex items-start justify-between gap-2 rounded-md border border-[var(--field-border)] px-3 py-2">
                <span>
                  <span className="block font-medium">{contractor?.companyName ?? "Contractor"}{draft.standNumber ? ` · ${draft.standNumber}` : ""}</span>
                  <span className="block text-xs text-muted">{draft.subject} · {draft.attachments.map((file) => file.name).join(", ") || draft.filename}</span>
                </span>
                <button
                  type="button"
                  className="inline-flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-secondary"
                  aria-label={`Remove ${contractor?.companyName ?? draft.filename}`}
                  disabled={sending}
                  onClick={() => {
                    removeDraft(draft.id);
                    if (selected.length <= 1) setConfirming(false);
                  }}
                >
                  <X size={15} aria-hidden />
                </button>
              </li>
            );
          })}
        </ul>
        <ModalActions>
          <Button type="button" onClick={() => setConfirming(false)} disabled={sending}>Cancel</Button>
          <Button type="button" variant="primary" onClick={() => void sendSelected()} disabled={sending}>
            {sending ? "Sending…" : "Send now"}
          </Button>
        </ModalActions>
      </Modal>
    </div>
  );
}
