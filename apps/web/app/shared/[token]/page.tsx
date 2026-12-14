"use client";

import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight, ClipboardList, Download, LinkIcon, Lock, Store } from "lucide-react";
import { useParams } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { fileEntries } from "@/lib/answer-text";
import { formatBrandName, formatDate } from "@/lib/utils";
import { BRAND_LOGO } from "@/components/brand-mark";
import { FormRenderer } from "@/components/form-renderer";
import { PreviewPane } from "@/components/file-preview";
import { LoadingState, Modal, StatusBadge } from "@/components/ui";
import { isFieldVisible, type FormSchemaDefinition } from "@vmp/shared";

type SharedFile = { filename: string; mimeType: string; sizeBytes: number };
type Shared = {
  data: {
    expiresAt: string;
    /** "Sponsor_Stand number_Contractor name" */
    name: string;
    note: string;
    status: string;
    submittedAt: string;
    contractor: { companyName: string; contactName: string; email: string; phone: string; reference: string; standNumber: string; sponsorCompanyName: string };
    event: { name: string; venue: string };
    form: { name: string; versionNumber: number; schema: FormSchemaDefinition };
    values: Record<string, unknown>;
    files: Record<string, SharedFile>;
  };
};
type DocumentItem = { documentId: string; filename: string; sizeBytes: number; fieldLabel: string };

const FILE_TYPES = new Set(["file", "files", "image", "reupload"]);

function sizeLabel(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

/** Every uploaded file in form order, so the visitor can page through them with Previous / Next. */
function collectDocuments(schema: FormSchemaDefinition, values: Record<string, unknown>, files: Record<string, SharedFile>): DocumentItem[] {
  const byId = new Map(schema.fields.map((field) => [field.id, field]));
  const found: DocumentItem[] = [];
  const seen = new Set<string>();
  for (const section of [...schema.sections].sort((a, b) => a.order - b.order)) {
    for (const field of schema.fields.filter((item) => item.sectionId === section.id).sort((a, b) => a.order - b.order)) {
      if (!FILE_TYPES.has(field.type) || !isFieldVisible(field, values, byId)) continue;
      for (const entry of fileEntries(values[field.id])) {
        const meta = files[entry.documentId];
        if (!entry.documentId || !meta || seen.has(entry.documentId)) continue;
        seen.add(entry.documentId);
        found.push({ documentId: entry.documentId, filename: meta.filename || entry.filename, sizeBytes: meta.sizeBytes, fieldLabel: field.label });
      }
    }
  }
  return found;
}

/**
 * The submitted form, read-only, on the same page style as the contractor's own form: one long card
 * that scrolls down. Tapping a document name opens it in a viewer.
 */
export default function SharedSubmissionPage() {
  const params = useParams<{ token: string }>();
  const token = params.token;
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const query = useQuery({
    queryKey: ["shared", token],
    queryFn: () => api<Shared>(`/shared/${encodeURIComponent(token)}`),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const shared = query.data?.data;
  useEffect(() => {
    if (shared?.name) document.title = shared.name;
  }, [shared?.name]);
  const documents = useMemo(() => (shared ? collectDocuments(shared.form.schema, shared.values, shared.files) : []), [shared]);
  const fileUrl = (documentId: string, disposition: "inline" | "attachment") => `/api/v1/shared/${encodeURIComponent(token)}/files/${documentId}?disposition=${disposition}`;
  const current = openIndex === null ? null : documents[openIndex] ?? null;

  const view = useMemo(
    () => ({
      onOpenFile: (documentId: string) => {
        const at = documents.findIndex((item) => item.documentId === documentId);
        if (at >= 0) setOpenIndex(at);
      },
    }),
    [documents],
  );

  return (
    <div className="dark brand-page font-form">
      <nav className="brand-nav" aria-label="iktva 2027">
        <img src={BRAND_LOGO} alt="iktva 2027" className="brand-nav-logo" />
        <span className="ml-auto inline-flex items-center gap-1.5 rounded-full border border-[var(--field-border)] px-3 py-1 text-[0.7rem] font-semibold uppercase tracking-[0.12em] text-muted">
          <Lock size={12} aria-hidden /> View only
        </span>
      </nav>

      <main className="px-[4%] pb-16">
        <div className="brand-shell">
          {query.isLoading ? <LoadingState label="Opening shared form…" description="Please wait a moment." /> : null}

          {query.isError ? (
            <section className="brand-card mx-auto grid max-w-lg justify-items-center gap-3 text-center">
              <span className="inline-flex h-12 w-12 items-center justify-center rounded-full border border-[var(--field-border)] text-muted" aria-hidden><LinkIcon size={22} /></span>
              <h1 className="text-lg font-bold uppercase tracking-[0.06em] text-[var(--heading)]">This link cannot be opened</h1>
              <p className="text-sm leading-6 text-muted">{query.error instanceof ApiError ? query.error.message : "Something went wrong. Please try again."}</p>
            </section>
          ) : null}

          {shared ? (
            <section className="brand-card min-w-0">
              <div className="brand-card-head">
                <span className="brand-kicker">
                  <Store size={15} aria-hidden />
                  <span className="brand-name min-w-0 break-words">{formatBrandName(shared.event.name)}</span>
                </span>
              </div>
              {shared.name ? <h1 className="mb-3 break-words text-xl font-bold leading-snug text-[var(--heading)] sm:text-2xl">{shared.name}</h1> : null}
              <div className="brand-callout">
                <span className="brand-callout-icon"><ClipboardList size={20} aria-hidden /></span>
                <span className="brand-callout-text">
                  <strong title={shared.form.name}>{shared.form.name}</strong>
                  <span>
                    <b>{shared.contractor.companyName}</b>
                    {` – Submitted ${formatDate(shared.submittedAt)}`}
                  </span>
                </span>
                <StatusBadge status={shared.status} />
              </div>

              <h2 className="mt-5 text-xs font-bold uppercase tracking-[0.14em] text-muted">Contractor details</h2>
              <dl className="mt-2 grid grid-cols-1 gap-x-4 gap-y-3 rounded-md border border-[var(--field-border)] bg-[var(--tint)] p-3 min-[480px]:grid-cols-2 sm:grid-cols-3 sm:p-4">
                <Fact label="Sponsor / Exhibitor" value={shared.contractor.sponsorCompanyName} />
                <Fact label="Stand number" value={shared.contractor.standNumber} />
                <Fact label="Contractor name" value={shared.contractor.contactName} />
                <Fact label="Contractor company name" value={shared.contractor.companyName} />
                <Fact label="Email" value={shared.contractor.email} />
                <Fact label="Mobile number" value={shared.contractor.phone} />
                <Fact label="Reference" value={shared.contractor.reference} />
                <Fact label="Documents" value={String(documents.length)} />
                <Fact label="Link works until" value={formatDate(shared.expiresAt)} />
              </dl>
              {shared.note ? <p className="mt-3 break-words text-sm text-muted">Shared for: <span className="font-medium text-[var(--heading)]">{shared.note}</span></p> : null}
              <p className="mt-3 flex items-start gap-2 text-sm text-muted">
                <Lock size={14} className="mt-0.5 shrink-0" aria-hidden />
                <span>This is a read-only copy. Tap a document name to open it.</span>
              </p>

              <div className="mt-6">
                <FormRenderer bare schema={shared.form.schema} values={shared.values} disabled idPrefix="shared" documentTable view={view} />
              </div>
            </section>
          ) : null}
        </div>
      </main>

      <Modal open={Boolean(current)} title={current?.filename ?? "Document"} wide onClose={() => setOpenIndex(null)}>
        {current ? (
          <div className="grid gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <p className="min-w-0 text-muted">{current.fieldLabel} · {sizeLabel(current.sizeBytes)}</p>
              <a className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 font-medium hover:bg-secondary" href={fileUrl(current.documentId, "attachment")} download={current.filename}>
                <Download size={14} aria-hidden /> Download
              </a>
            </div>
            <PreviewPane key={current.documentId} src={fileUrl(current.documentId, "inline")} filename={current.filename} downloadHref={fileUrl(current.documentId, "attachment")} hideDownload />
            {documents.length > 1 && openIndex !== null ? (
              <div className="flex items-center justify-between gap-2 border-t border-[var(--border)] pt-3">
                <button type="button" className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 text-sm font-medium hover:bg-secondary disabled:opacity-40" disabled={openIndex <= 0} onClick={() => setOpenIndex(openIndex - 1)}>
                  <ArrowLeft size={14} aria-hidden /> Previous
                </button>
                <span className="text-sm text-muted">{openIndex + 1} of {documents.length}</span>
                <button type="button" className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 text-sm font-medium hover:bg-secondary disabled:opacity-40" disabled={openIndex >= documents.length - 1} onClick={() => setOpenIndex(openIndex + 1)}>
                  Next <ArrowRight size={14} aria-hidden />
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-[0.68rem] font-bold uppercase tracking-[0.12em] text-muted">{label}</dt>
      <dd className="mt-1 break-words text-sm font-medium text-[var(--heading)]">{value || <span className="font-normal text-muted">—</span>}</dd>
    </div>
  );
}
