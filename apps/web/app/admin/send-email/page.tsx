"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, Film, ImageIcon, Music, Paperclip, Send, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { compactStandKey } from "@vmp/shared";
import { ApiError, api } from "@/lib/api";
import { formatDate } from "@/lib/utils";
import { Badge, Button, EmptyState, ErrorNote, Field, LoadingState, Modal, ModalActions, PageHeader, StatusBadge, inputClass, textareaClass } from "@/components/ui";
import { InvoiceDrafts } from "./invoice-drafts";

type Contractor = {
  id: string;
  reference: string;
  companyName: string;
  contactName: string;
  email: string;
  stands: string[];
  sponsors: string[];
};

type SentEmail = {
  id: string;
  createdAt: string;
  companyName: string;
  to: string;
  copyTo: string;
  cc?: string[];
  subject: string;
  body: string;
  attachments: string[];
  status: string;
  copyStatus: string;
};

type Overview = {
  data: {
    contractors: Contractor[];
    history: SentEmail[];
    copyTo: string;
    limits: { maxFiles: number; maxBytes: number; maxSubject: number; maxBody: number; maxCc?: number; maxInvoiceZipBytes?: number; maxInvoiceFiles?: number; extensions: string[] };
  };
};

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function extensionOf(name: string) {
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;
}

function fileKey(file: File) {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

function parseAddresses(value: string) {
  const unique: string[] = [];
  for (const part of value.split(/[\s,;]+/)) {
    const address = part.trim().toLowerCase();
    if (address && !unique.includes(address)) unique.push(address);
  }
  return unique;
}

function newRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export default function SendEmailPage() {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ["contractor-emails"],
    queryFn: () => api<Overview>("/contractor-emails"),
    refetchInterval: (current) =>
      current.state.data?.data.history.some((row) => row.status === "QUEUED" || row.copyStatus === "QUEUED") ? 5_000 : false,
  });
  const data = query.data?.data;
  const contractors = data?.contractors ?? [];
  const limits = data?.limits;

  const [vendorId, setVendorId] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [copyDraft, setCopyDraft] = useState<string | null>(null);
  const [cc, setCc] = useState("");
  const [mode, setMode] = useState<"single" | "invoices">("single");
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [fileError, setFileError] = useState("");
  const [viewing, setViewing] = useState<SentEmail | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const requestId = useRef("");

  const copyTo = copyDraft ?? data?.copyTo ?? "";
  const contractor = contractors.find((row) => row.id === vendorId) ?? null;
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  const ccAddresses = parseAddresses(cc);
  const maxCc = limits?.maxCc ?? 20;
  const deliveredCc = ccAddresses.filter((address) => {
    const skip = new Set([contractor?.email.trim().toLowerCase(), copyTo.trim().toLowerCase()].filter(Boolean));
    return EMAIL_PATTERN.test(address) && !skip.has(address);
  });

  function addFiles(incoming: File[]) {
    if (!limits || !incoming.length) return;
    const next = [...files];
    const problems: string[] = [];
    let size = totalBytes;
    for (const file of incoming) {
      if (next.some((item) => fileKey(item) === fileKey(file))) continue;
      if (!limits.extensions.includes(extensionOf(file.name))) {
        problems.push(`${file.name} is not a supported file type.`);
      } else if (!file.size) {
        problems.push(`${file.name} is empty.`);
      } else if (next.length >= limits.maxFiles) {
        problems.push(`Attach up to ${limits.maxFiles} files.`);
        break;
      } else if (size + file.size > limits.maxBytes) {
        problems.push(`${file.name} was not added. Attachments can be up to ${formatSize(limits.maxBytes)} in total.`);
      } else {
        next.push(file);
        size += file.size;
      }
    }
    setFiles(next);
    setFileError(problems.join(" "));
  }

  const send = useMutation({
    mutationFn: () => {
      const form = new FormData();
      form.set("requestId", requestId.current);
      form.set("vendorId", vendorId);
      form.set("subject", subject.trim());
      form.set("body", body.trim());
      form.set("copyTo", copyTo.trim());
      form.set("cc", cc.trim());
      for (const file of files) form.append("files", file);
      return api<{ data: { to: string; copyTo: string; cc?: string[] } }>("/contractor-emails", { method: "POST", body: form });
    },
    onSuccess: async (result) => {
      const { to, copyTo: copy, cc: sentCc = [] } = result.data;
      setConfirming(false);
      setError("");
      const lines = [`Email queued for ${to}.`];
      if (sentCc.length) lines.push(`CC: ${sentCc.join(", ")}.`);
      if (to.toLowerCase() !== copy.toLowerCase()) lines.push(`A separate copy is queued for ${copy}.`);
      setMessage(lines.join(" "));
      setVendorId("");
      setSubject("");
      setBody("");
      setCc("");
      setFiles([]);
      setFileError("");
      requestId.current = "";
      await client.invalidateQueries({ queryKey: ["contractor-emails"] });
    },
    onError: (caught) => {
      setConfirming(false);
      setError(caught instanceof ApiError ? caught.message : "The email could not be sent.");
    },
  });

  function review() {
    setMessage("");
    if (!contractor) return setError("Select a contractor.");
    if (!subject.trim()) return setError("Enter a subject.");
    if (!body.trim()) return setError("Enter the email content.");
    if (!EMAIL_PATTERN.test(copyTo.trim())) return setError("Enter a valid email address for your copy.");
    const invalidCc = ccAddresses.find((address) => !EMAIL_PATTERN.test(address));
    if (invalidCc) return setError(`${invalidCc} is not a valid CC email address.`);
    if (ccAddresses.length > maxCc) return setError(`Add up to ${maxCc} CC addresses.`);
    setError("");
    if (!requestId.current) requestId.current = newRequestId();
    setConfirming(true);
  }

  // A changed draft is a new email; an unchanged retry keeps its id so it is sent once.
  useEffect(() => {
    requestId.current = "";
    setError("");
  }, [vendorId, subject, body, files, copyTo, cc]);

  const history = data?.history ?? [];

  return (
    <div>
      <PageHeader
        title="Send email"
        description="Choose a contractor, write your message and attach media. You can CC one or more addresses on the contractor email. Your copy is sent separately. Invoice ZIP drafts one email per stand, with that stand's invoice."
      />
      {message ? (
        <p role="status" className="mb-3 rounded-md border border-[color-mix(in_srgb,var(--success)_45%,transparent)] bg-[var(--badge-success-bg)] px-3 py-2 text-sm text-foreground">
          {message}
        </p>
      ) : null}
      <ErrorNote className="mb-3" message={query.isError ? (query.error instanceof ApiError ? query.error.message : "Contractors could not be loaded.") : ""} />
      {query.isLoading ? <LoadingState label="Loading contractors…" description="Fetching the contractor list." /> : null}

      {data && limits ? (
        <div className="grid gap-4">
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant={mode === "single" ? "primary" : "secondary"} onClick={() => setMode("single")}>One contractor</Button>
            <Button type="button" variant={mode === "invoices" ? "primary" : "secondary"} onClick={() => setMode("invoices")}>Invoice ZIP</Button>
          </div>
          {mode === "invoices" ? (
            <InvoiceDrafts contractors={contractors} copyToDefault={data.copyTo} limits={limits} />
          ) : (
          <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(300px,400px)]">
            <form
              className="panel grid min-w-0 gap-4 p-4 sm:p-5"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                review();
              }}
            >
              <ContractorPicker contractors={contractors} selected={contractor} onSelect={setVendorId} />

              <Field label="CC" hint="Optional. One or more addresses, separated by commas. They are copied on the contractor email only.">
                <input
                  className={inputClass}
                  value={cc}
                  autoComplete="off"
                  placeholder="name@example.com, other@example.com"
                  onChange={(event) => setCc(event.target.value)}
                />
              </Field>

              <Field label="Subject">
                <input
                  className={inputClass}
                  value={subject}
                  maxLength={limits.maxSubject}
                  placeholder="Email subject"
                  onChange={(event) => setSubject(event.target.value)}
                />
              </Field>

              <Field label="Content" hint="Leave a blank line between paragraphs. Links become clickable.">
                <textarea
                  className={textareaClass}
                  rows={12}
                  value={body}
                  maxLength={limits.maxBody}
                  placeholder="Write your message"
                  onChange={(event) => setBody(event.target.value)}
                />
              </Field>

              <div className="grid gap-1.5 text-sm">
                <span className="font-medium leading-5">Media</span>
                <div
                  className={`grid justify-items-center gap-2 rounded-md border border-dashed px-4 py-5 text-center transition ${
                    dragging ? "border-[#009ef0] bg-[color-mix(in_srgb,#009ef0_10%,transparent)]" : "border-[var(--field-border)] bg-field"
                  }`}
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDragging(true);
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(event) => {
                    event.preventDefault();
                    setDragging(false);
                    addFiles(Array.from(event.dataTransfer.files));
                  }}
                >
                  <input
                    ref={fileInput}
                    type="file"
                    multiple
                    className="hidden"
                    aria-label="Choose media files"
                    accept={limits.extensions.map((extension) => `.${extension}`).join(",")}
                    onChange={(event) => {
                      addFiles(Array.from(event.target.files ?? []));
                      event.target.value = "";
                    }}
                  />
                  <Button type="button" size="sm" onClick={() => fileInput.current?.click()} disabled={files.length >= limits.maxFiles}>
                    <Paperclip aria-hidden /> Add media
                  </Button>
                  <p className="text-xs leading-5 text-muted">
                    Images, video, audio, PDF and office files. Up to {limits.maxFiles} files and {formatSize(limits.maxBytes)} in total.
                  </p>
                </div>
                {fileError ? <p className="text-xs leading-5 text-danger" role="alert">{fileError}</p> : null}
                {files.length ? (
                  <ul className="mt-1 grid gap-2 sm:grid-cols-2">
                    {files.map((file) => (
                      <MediaItem key={fileKey(file)} file={file} onRemove={() => {
                          setFiles((current) => current.filter((item) => item !== file));
                          setFileError("");
                        }} />
                    ))}
                  </ul>
                ) : null}
                {files.length ? (
                  <p className="text-xs text-muted">{files.length} {files.length === 1 ? "file" : "files"} · {formatSize(totalBytes)} of {formatSize(limits.maxBytes)}</p>
                ) : null}
              </div>

              <Field label="Send a copy to me" hint="This address receives its own separate email with the same content and attachments.">
                <input className={inputClass} type="email" value={copyTo} onChange={(event) => setCopyDraft(event.target.value)} />
              </Field>

              <ErrorNote message={error} />
              <div className="flex justify-end">
                <Button type="submit" variant="primary" className="max-sm:w-full" disabled={send.isPending}>
                  <Send aria-hidden /> {send.isPending ? "Sending…" : "Send email"}
                </Button>
              </div>
            </form>

            <EmailPreview to={contractor?.email ?? ""} cc={deliveredCc} copyTo={copyTo.trim()} subject={subject.trim()} body={body} files={files} />
          </div>
          )}

          <section className="grid gap-2">
            <h2 className="section-title mb-0">Recently sent</h2>
            {history.length ? (
              <ul className="panel divide-y divide-[var(--border)]">
                {history.map((row) => (
                  <li key={row.id}>
                    <button type="button" className="grid w-full gap-1 px-4 py-3 text-left hover:bg-secondary sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center sm:gap-4" onClick={() => setViewing(row)}>
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-semibold text-[var(--heading)]">{row.subject}</span>
                        <span className="block truncate text-xs text-muted">
                          {row.companyName} · {row.to}{row.attachments.length ? ` · ${row.attachments.length} ${row.attachments.length === 1 ? "attachment" : "attachments"}` : ""}
                        </span>
                      </span>
                      <span className="flex flex-wrap items-center gap-2 text-xs text-muted">
                        <span>{formatDate(row.createdAt)}</span>
                        <StatusBadge status={row.status} />
                        {row.copyStatus !== row.status ? <Badge tone={row.copyStatus === "FAILED" ? "danger" : "warning"}>Copy {row.copyStatus.toLowerCase()}</Badge> : null}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState title="No emails sent yet" body="Emails you send from this page will appear here." />
            )}
          </section>
        </div>
      ) : null}

      <Modal open={confirming} title="Send this email?" dismissible={!send.isPending} onClose={() => setConfirming(false)}>
        <dl className="mb-4 grid gap-3 text-sm">
          <Detail label="To" value={contractor ? `${contractor.companyName} <${contractor.email}>` : ""} />
          <Detail label="CC" value={deliveredCc.length ? deliveredCc.join(", ") : "None"} />
          <Detail label="Separate copy" value={copyTo.trim()} />
          <Detail label="Subject" value={subject.trim()} />
          <Detail label="Media" value={files.length ? files.map((file) => file.name).join(", ") : "None"} />
        </dl>
        <ModalActions>
          <Button type="button" onClick={() => setConfirming(false)} disabled={send.isPending}>Cancel</Button>
          <Button type="button" variant="primary" onClick={() => send.mutate()} disabled={send.isPending}>
            {send.isPending ? "Sending…" : "Send now"}
          </Button>
        </ModalActions>
      </Modal>

      <Modal open={Boolean(viewing)} title={viewing?.subject ?? "Email"} onClose={() => setViewing(null)}>
        {viewing ? (
          <dl className="grid gap-3 text-sm">
            <Detail label="To" value={`${viewing.companyName} <${viewing.to}>`} />
            <Detail label="CC" value={viewing.cc?.length ? viewing.cc.join(", ") : "None"} />
            <Detail label="Separate copy" value={viewing.copyTo} />
            <Detail label="Sent" value={formatDate(viewing.createdAt)} />
            <div>
              <dt className="text-xs text-muted">Content</dt>
              <dd className="mt-1 whitespace-pre-wrap break-words rounded-md border border-[var(--field-border)] bg-field p-3 leading-6">{viewing.body}</dd>
            </div>
            <Detail label="Media" value={viewing.attachments.length ? viewing.attachments.join(", ") : "None"} />
          </dl>
        ) : null}
      </Modal>
    </div>
  );
}

function Detail({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="break-words text-foreground">{value}</dd>
    </div>
  );
}

function standMatchesSearch(stand: string, term: string) {
  const compactTerm = compactStandKey(term);
  if (!compactTerm) return false;
  return compactStandKey(stand).includes(compactTerm);
}

function shownStands(row: Contractor, term = "") {
  const matched = term.trim() ? row.stands.filter((stand) => standMatchesSearch(stand, term)) : [];
  return (matched.length ? matched : row.stands).filter(Boolean).join(", ");
}

function contractorMeta(row: Contractor, stands = shownStands(row)) {
  return [stands, row.email].filter(Boolean).join(" · ");
}

function contractorMatchesSearch(row: Contractor, term: string) {
  if (row.stands.some((stand) => standMatchesSearch(stand, term))) return true;
  return [row.companyName, row.contactName, row.email, row.reference, ...row.sponsors].join(" ").toLowerCase().includes(term);
}

function ContractorPicker({ contractors, selected, onSelect }: { contractors: Contractor[]; selected: Contractor | null; onSelect: (id: string) => void }) {
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [selectedStand, setSelectedStand] = useState("");
  const wrapper = useRef<HTMLDivElement>(null);

  const matches = useMemo(() => {
    const term = search.trim().toLowerCase();
    if (!term) return contractors;
    return contractors.filter((row) => contractorMatchesSearch(row, term));
  }, [contractors, search]);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  useEffect(() => {
    if (open) document.getElementById(`contractor-option-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  function choose(row: Contractor) {
    setSelectedStand(shownStands(row, search));
    onSelect(row.id);
    setSearch("");
    setOpen(false);
  }

  if (selected) {
    return (
      <div className="grid gap-1.5 text-sm">
        <span className="font-medium leading-5">Contractor</span>
        <div className="flex items-center justify-between gap-3 rounded-md border border-[var(--field-border)] bg-field px-3 py-2">
          <div className="min-w-0">
            <p className="truncate font-semibold text-[var(--heading)]">{selected.companyName}</p>
            <p className="break-words text-xs text-muted">{[selected.contactName, contractorMeta(selected, selectedStand || shownStands(selected))].filter(Boolean).join(" · ")}</p>
          </div>
          <Button type="button" size="sm" onClick={() => { setSelectedStand(""); onSelect(""); }}>Change</Button>
        </div>
      </div>
    );
  }

  return (
    <div ref={wrapper} className="relative grid gap-1.5 text-sm">
      <label htmlFor="contractor-search" className="font-medium leading-5">Contractor</label>
      <div className="relative">
        <input
          id="contractor-search"
          className={inputClass}
          role="combobox"
          aria-expanded={open}
          aria-controls="contractor-options"
          aria-autocomplete="list"
          aria-activedescendant={open && matches[active] ? `contractor-option-${active}` : undefined}
          autoComplete="off"
          placeholder="Search by company, stand number or email"
          value={search}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onChange={(event) => {
            setSearch(event.target.value);
            setActive(0);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setOpen(true);
              setActive((index) => Math.min(index + 1, Math.max(matches.length - 1, 0)));
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActive((index) => Math.max(index - 1, 0));
            } else if (event.key === "Enter") {
              event.preventDefault();
              const row = matches[active];
              if (open && row) choose(row);
            } else if (event.key === "Escape" || event.key === "Tab") {
              setOpen(false);
            }
          }}
        />
      </div>
      {open ? (
        <ul id="contractor-options" role="listbox" aria-label="Contractors" className="absolute left-0 right-0 top-full z-30 mt-1 max-h-72 overflow-y-auto rounded-md border border-[var(--field-border)] bg-surface shadow-panel">
          {matches.length ? matches.map((row, index) => (
            <li
              key={row.id}
              id={`contractor-option-${index}`}
              role="option"
              aria-selected={index === active}
              className={`cursor-pointer px-3 py-2 ${index === active ? "bg-secondary" : ""}`}
              onMouseEnter={() => setActive(index)}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(row)}
            >
              <span className="block truncate font-medium text-[var(--heading)]">{row.companyName}</span>
              <span className="block truncate text-xs text-muted">{contractorMeta(row, shownStands(row, search))}</span>
            </li>
          )) : (
            <li className="px-3 py-3 text-muted">No contractors match your search.</li>
          )}
        </ul>
      ) : null}
    </div>
  );
}

function MediaItem({ file, onRemove }: { file: File; onRemove: () => void }) {
  const [preview, setPreview] = useState("");
  const isImage = file.type.startsWith("image/");
  useEffect(() => {
    if (!isImage) return;
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file, isImage]);
  const Icon = isImage ? ImageIcon : file.type.startsWith("video/") ? Film : file.type.startsWith("audio/") ? Music : FileText;
  return (
    <li className="flex min-w-0 items-center gap-2.5 rounded-md border border-[var(--field-border)] bg-field p-2">
      {preview ? (
        <img src={preview} alt="" className="size-10 shrink-0 rounded object-cover" />
      ) : (
        <span className="flex size-10 shrink-0 items-center justify-center rounded bg-secondary text-muted"><Icon size={18} aria-hidden /></span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block truncate text-xs font-medium" title={file.name}>{file.name}</span>
        <span className="block text-[0.7rem] text-muted">{formatSize(file.size)}</span>
      </span>
      <button type="button" className="inline-flex size-8 shrink-0 items-center justify-center rounded-md hover:bg-secondary" aria-label={`Remove ${file.name}`} onClick={onRemove}>
        <X size={15} aria-hidden />
      </button>
    </li>
  );
}

function EmailPreview({ to, cc, copyTo, subject, body, files }: { to: string; cc: string[]; copyTo: string; subject: string; body: string; files: File[] }) {
  const paragraphs = body.split(/\n{2,}/).map((paragraph) => paragraph.trim()).filter(Boolean);
  return (
    <aside className="grid min-w-0 gap-3 xl:sticky xl:top-4">
      <h2 className="section-title mb-0">Email preview</h2>
      <div className="grid gap-0.5 text-xs text-muted">
        <p className="truncate">To: {to || "Select a contractor"}</p>
        <p className="break-words">CC: {cc.length ? cc.join(", ") : "None"}</p>
        <p className="truncate">Separate copy: {copyTo || "—"}</p>
      </div>
      <div className="overflow-hidden rounded-lg border border-[var(--border)] bg-[#07090b] p-4 sm:p-5">
        <img src="/logo-iktva-forum.png" alt="iktva 2027" className="mb-4 h-6 w-auto max-w-[50%]" />
        <div className="overflow-hidden rounded-lg border border-[rgba(255,255,255,0.12)] bg-[#111519]">
          <div className="h-1 bg-[linear-gradient(90deg,#dda36c,#ad642d_28%,#4a7cb9_68%,#009ef0)]" aria-hidden />
          <div className="bg-[linear-gradient(180deg,rgba(255,255,255,0.04),transparent_42%)] p-5 font-form">
            <h3 className="break-words text-[1.25rem] font-bold leading-snug tracking-[0.03em] text-white">{subject || "Email subject"}</h3>
            <span className="mt-4 block h-[3px] w-[52px] bg-[linear-gradient(90deg,#dda36c,#009ef0)]" aria-hidden />
            <div className="mt-5 max-h-[28rem] space-y-3 overflow-y-auto rounded-md border border-[rgba(255,255,255,0.08)] bg-[#1a2027] p-4 text-[0.95rem] leading-6 text-[#d7e0e8]">
              {paragraphs.length ? paragraphs.map((paragraph, index) => (
                <p key={index} className="whitespace-pre-wrap break-words">{paragraph}</p>
              )) : <p className="text-dim">Email content</p>}
            </div>
            {files.length ? (
              <ul className="mt-4 grid gap-1.5">
                {files.map((file) => (
                  <li key={fileKey(file)} className="flex min-w-0 items-center gap-2 rounded border border-[rgba(255,255,255,0.1)] px-2.5 py-1.5 text-xs text-[#d7e0e8]">
                    <Paperclip size={13} className="shrink-0" aria-hidden />
                    <span className="truncate">{file.name}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <div className="h-[3px] bg-[linear-gradient(90deg,#009ef0,#4a7cb9_40%,#ad642d_75%,#dda36c)]" aria-hidden />
        </div>
        <p className="mt-4 text-center text-xs font-semibold tracking-[0.04em] text-[#d1a06e]">iktva 2027</p>
      </div>
    </aside>
  );
}
