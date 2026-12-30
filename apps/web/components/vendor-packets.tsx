"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download, FileUp } from "lucide-react";
import { useRef, useState } from "react";
import { api, download } from "@/lib/api";
import { vendorErrorMessage } from "@/lib/errors";
import { RemoteFileLink } from "@/components/file-preview";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ErrorNote, Field, Spinner, StatusBadge, UploadStatus, UploadTick, inputClass } from "@/components/ui";
import { formatBrandName } from "@/lib/utils";

type PacketFile = { id: string; name: string; filename: string; status: string; adminNote: string };
export function isPowerPacket(form: { name: string }) {
  return /electric(al)?\s+power|power\s+supply\s+order/i.test(form.name);
}

export type Packet = {
  id: string;
  name: string;
  filename: string;
  exhibition: { id: string; name: string; venue: string };
  returnId: string | null;
  status: string;
  filledName: string;
  adminNote: string;
  files: PacketFile[];
};

export function PacketCard({ form, onChange }: { form: Packet; onChange: () => Promise<void> }) {
  const client = useQueryClient();
  const power = isPowerPacket(form);
  const powerUploaded = power && Boolean(form.filledName) && form.status !== "REUPLOAD";
  const locked = form.status === "SUBMITTED";
  const canReplaceFilled = !locked && !powerUploaded;
  const docRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const [docName, setDocName] = useState("");
  const [docFile, setDocFile] = useState<File | null>(null);
  const run = useMutation({
    mutationFn: async (job: { kind: string; task: () => Promise<unknown> }) => job.task(),
    onSuccess: async (result) => {
      setError("");
      setDocName("");
      setDocFile(null);
      if (docRef.current) docRef.current.value = "";
      if (result && typeof result === "object" && "data" in result) client.setQueryData(["my-pdf-forms"], result);
      await onChange();
    },
    onError: (caught) => setError(vendorErrorMessage(caught, "Could not save that file. Please try again.")),
  });
  const busy = run.isPending ? run.variables?.kind ?? "" : "";
  const steps = power
    ? ["Get the form", "Upload it", "Add another stand", "Send"]
    : ["Get the form", "Upload it", "Add papers", "Send"];
  const step = locked ? 4 : form.files.length ? 3 : form.filledName ? 2 : 0;

  function uploadFilled(file: File | null) {
    if (!file) return;
    const body = new FormData();
    body.set("file", file);
    run.mutate({ kind: "filled", task: () => api(`/my/pdf-forms/${form.id}/filled`, { method: "POST", body }) });
  }

  function uploadDocument(event: React.FormEvent) {
    event.preventDefault();
    if (!docFile) return;
    const body = new FormData();
    body.set("name", docName);
    body.set("file", docFile);
    run.mutate({ kind: "document", task: () => api(`/my/pdf-forms/${form.id}/documents`, { method: "POST", body }) });
  }

  return (
    <Card className="brand-list-card overflow-hidden !border-0">
      <CardHeader className="flex-row flex-wrap items-start justify-between gap-3 space-y-0 !p-0">
        <div className="min-w-0 basis-full sm:flex-1 sm:basis-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <CardTitle className="brand-list-title min-w-0 break-words" title={form.name}>{form.name}</CardTitle>
            <StatusBadge status={form.status === "AWAITING" && form.filledName ? "READY" : form.status} />
          </div>
          {form.exhibition.name ? <CardDescription>{formatBrandName(form.exhibition.name)}</CardDescription> : null}
          {power ? (
            <p className="mt-2 text-sm leading-6 text-muted">
              Download the blank Electrical Power Supply Order, fill it for your stand, upload the completed PDF, then Send.
              After upload, the file stays locked unless the organizer removes it.
              If you have more than one stand, add one filled power order per stand and put the stand number in the file name.
            </p>
          ) : null}
          <ol className="mt-3 flex flex-wrap gap-2 text-xs font-medium">
            {steps.map((label, index) => (
              <li key={label} className={`rounded-full px-2.5 py-1 ${index < step ? "bg-[var(--badge-success-bg)] text-[var(--badge-success-fg)]" : "bg-secondary text-muted ring-1 ring-border"}`}>{index + 1} {label}</li>
            ))}
          </ol>
        </div>
        <Button size="sm" variant="outline" className="w-full shrink-0 sm:w-auto" onClick={() => void download(`/pdf-forms/${form.id}/file?disposition=attachment`, form.filename).catch((caught) => setError(vendorErrorMessage(caught, "The download failed. Please try again.")))}>
          <Download size={14} aria-hidden />
          Download form
        </Button>
      </CardHeader>
      <CardContent className="!px-0 !pb-0 !pt-4">
      {form.filledName && form.returnId ? (
        <p className="mb-3 flex min-w-0 items-center gap-2 text-sm text-muted">
          <UploadTick />
          <span className="min-w-0 truncate">Filled copy: <RemoteFileLink path={`/pdf-returns/${form.returnId}/file`} filename={form.filledName} /></span>
        </p>
      ) : null}
      {form.adminNote ? (
        <p className="mb-3 whitespace-pre-wrap rounded-md bg-[var(--badge-warning-bg)] px-3 py-2 text-sm">
          Replace this form.{"\n"}
          {form.adminNote}
        </p>
      ) : null}
      <ErrorNote message={error} />
      {powerUploaded && !locked ? (
        <p className="mb-3 text-sm text-muted">This electric power requirement is locked. You can upload again only if the organizer removes it.</p>
      ) : null}
      {!locked ? (
        <div className="mt-4 grid gap-4">
          {canReplaceFilled ? (
            <Field label={power ? "Upload the filled electric requirement PDF" : "Upload the filled PDF"}>
              <input type="file" accept="application/pdf,.pdf" disabled={run.isPending} onChange={(event) => uploadFilled(event.target.files?.[0] ?? null)} />
              <UploadStatus pending={busy === "filled"} />
            </Field>
          ) : null}
          <form className="grid min-w-0 items-start gap-3 rounded-lg border border-border bg-secondary p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end sm:p-4" onSubmit={uploadDocument}>
            <Field label={power ? "Stand number" : "Document name"}>
              <input
                className={inputClass}
                value={docName}
                onChange={(event) => setDocName(event.target.value)}
                placeholder={power ? "TE-G05" : "Trade license"}
              />
            </Field>
            <Field label="File">
              <input ref={docRef} type="file" disabled={run.isPending} onChange={(event) => setDocFile(event.target.files?.[0] ?? null)} />
            </Field>
            <Button type="submit" className="w-full sm:w-auto" disabled={run.isPending || !docName.trim() || !docFile}>
              {busy === "document" ? <Spinner size="sm" /> : <FileUp size={14} aria-hidden />}
              {busy === "document" ? "Uploading…" : "Add"}
            </Button>
          </form>
        </div>
      ) : null}
      {form.files.length ? (
        <ul className="mt-3 grid gap-2">
          {form.files.map((file) => (
            <li key={file.id} className="min-w-0 rounded-lg border border-border bg-secondary px-3 py-2.5 text-sm">
              <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                <UploadTick />
                <span className="min-w-0 shrink truncate font-medium" title={file.name}>{file.name}</span>
                <StatusBadge status={file.status === "AWAITING" ? "READY" : file.status} />
                <div className="min-w-0 basis-full overflow-hidden sm:flex-1 sm:basis-0">
                  <RemoteFileLink path={`/pdf-files/${file.id}/file`} filename={file.filename} />
                </div>
              </div>
              {file.adminNote ? <p className="mt-1 break-words">Replace this document. {file.adminNote}</p> : null}
              {(power ? file.status === "REUPLOAD" : file.status === "REUPLOAD" || file.status === "READY") ? (
                <div className="mt-2 grid min-w-0 gap-1 overflow-hidden">
                  <input type="file" disabled={run.isPending} aria-label={`Replace ${file.name}`} onChange={(event) => {
                    const next = event.target.files?.[0];
                    event.target.value = "";
                    if (!next || run.isPending) return;
                    const body = new FormData();
                    body.set("file", next);
                    run.mutate({ kind: `replace:${file.id}`, task: () => api(`/pdf-files/${file.id}/replace`, { method: "POST", body }) });
                  }} />
                  <UploadStatus pending={busy === `replace:${file.id}`} />
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {!locked ? (
        <div className="mt-4">
          <Button className="w-full sm:w-auto" variant="primary" disabled={run.isPending || !form.filledName} onClick={() => run.mutate({ kind: "submit", task: () => api(`/my/pdf-forms/${form.id}/submit`, { method: "POST" }) })}>{busy === "submit" ? "Sending…" : "Send"}</Button>
        </div>
      ) : (
        <p className="mt-3 text-sm text-muted">
          {power
            ? "This electric power requirement is locked. You can upload again only if the organizer removes it."
            : "Sent. You can upload again only if the organizer asks for a new copy."}
        </p>
      )}
      </CardContent>
    </Card>
  );
}
