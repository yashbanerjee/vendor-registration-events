"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Copy, ExternalLink, Link2, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import { formatDate } from "@/lib/utils";
import { Badge, Button, ErrorNote, Field, LoadingState, Modal, inputClass } from "@/components/ui";

type ShareLink = {
  id: string;
  /** "Sponsor_Stand number_Contractor name" */
  name: string;
  label: string;
  status: "ACTIVE" | "EXPIRED" | "REVOKED";
  url: string;
  expiresAt: string;
  createdAt: string;
  lastViewedAt: string | null;
  viewCount: number;
};

const DURATIONS = [
  { days: 1, label: "1 day" },
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
];

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

/** Create, copy and turn off read-only links to one submitted form. */
export function ShareLinkDialog({ open, assignmentId, companyName, onClose }: { open: boolean; assignmentId: string; companyName: string; onClose: () => void }) {
  const client = useQueryClient();
  const key = ["share-links", assignmentId];
  const [days, setDays] = useState(7);
  const [label, setLabel] = useState("");
  const [error, setError] = useState("");
  const [copiedId, setCopiedId] = useState("");

  const links = useQuery({ queryKey: key, queryFn: () => api<{ data: ShareLink[] }>(`/assignments/${assignmentId}/share-links`), enabled: open });

  const create = useMutation({
    mutationFn: () => api<{ data: ShareLink }>(`/assignments/${assignmentId}/share-links`, { method: "POST", body: JSON.stringify({ days, label }) }),
    onSuccess: async (result) => {
      setError("");
      setLabel("");
      await client.invalidateQueries({ queryKey: key });
      await copy(result.data);
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not create the link."),
  });

  const revoke = useMutation({
    mutationFn: (id: string) => api(`/share-links/${id}`, { method: "DELETE" }),
    onSuccess: async () => {
      setError("");
      await client.invalidateQueries({ queryKey: key });
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not turn the link off."),
  });

  async function copy(link: ShareLink) {
    if (!link.url) return;
    const ok = await copyText(link.url);
    if (!ok) {
      setError("Your browser blocked copying. Select the link and copy it by hand.");
      return;
    }
    setCopiedId(link.id);
    window.setTimeout(() => setCopiedId((current) => (current === link.id ? "" : current)), 2500);
  }

  const rows = links.data?.data ?? [];

  return (
    <Modal open={open} title="Share this form" onClose={onClose} width="w-[min(640px,calc(100%-1.5rem))]">
      <div className="grid gap-4">
        <div className="flex items-start gap-3 rounded-md border border-[var(--field-border)] bg-[var(--tint)] p-3">
          <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--field-border)] bg-surface text-brand" aria-hidden>
            <ShieldCheck size={18} />
          </span>
          <p className="min-w-0 text-sm leading-6 text-muted">
            Anyone with the link can <strong className="font-semibold text-[var(--heading)]">view</strong> {companyName}&rsquo;s submitted answers and uploaded files.
            They cannot sign in, change anything or see other contractors. You can turn a link off at any time.
          </p>
        </div>

        <ErrorNote message={error} />

        <form
          className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_9rem_auto] sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            setError("");
            create.mutate();
          }}
        >
          <Field label="Who is it for? (optional)">
            <input className={inputClass} value={label} maxLength={120} placeholder="e.g. Client – Aramco team" onChange={(event) => setLabel(event.target.value)} />
          </Field>
          <Field label="Works for">
            <select className={inputClass} value={days} onChange={(event) => setDays(Number(event.target.value))}>
              {DURATIONS.map((item) => <option key={item.days} value={item.days}>{item.label}</option>)}
            </select>
          </Field>
          <Button type="submit" variant="primary" disabled={create.isPending} className="max-sm:w-full">
            <Link2 size={14} aria-hidden /> {create.isPending ? "Creating…" : "Create link"}
          </Button>
        </form>

        <div className="grid gap-2">
          <h3 className="text-xs font-bold uppercase tracking-[0.12em] text-muted">Links for this form</h3>
          {links.isLoading ? <LoadingState variant="panel" label="Loading links…" description="Checking existing links." className="min-h-[6rem]" /> : null}
          {!links.isLoading && rows.length === 0 ? <p className="rounded-md border border-dashed border-[var(--field-border)] p-4 text-center text-sm text-muted">No links yet. Create one above.</p> : null}
          {rows.map((link) => (
            <article key={link.id} className="grid gap-2 rounded-md border border-[var(--field-border)] p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 break-words text-sm font-semibold" title={link.name}>{link.name || "Shared link"}</p>
                <Badge tone={link.status === "ACTIVE" ? "success" : link.status === "EXPIRED" ? "warning" : "neutral"}>
                  {link.status === "ACTIVE" ? "Active" : link.status === "EXPIRED" ? "Expired" : "Turned off"}
                </Badge>
              </div>
              {link.status === "ACTIVE" && link.url ? (
                <input readOnly className={`${inputClass} font-mono text-xs`} value={link.url} onFocus={(event) => event.currentTarget.select()} aria-label="Share link" />
              ) : null}
              {link.label ? <p className="break-words text-xs text-muted">Shared for: <span className="font-medium text-[var(--heading)]">{link.label}</span></p> : null}
              <p className="text-xs leading-5 text-muted">
                Created {formatDate(link.createdAt)} · {link.status === "ACTIVE" ? "works until" : "worked until"} {formatDate(link.expiresAt)} ·{" "}
                {link.viewCount === 0 ? "not opened yet" : `opened ${link.viewCount} time${link.viewCount === 1 ? "" : "s"}${link.lastViewedAt ? `, last ${formatDate(link.lastViewedAt)}` : ""}`}
              </p>
              {link.status === "ACTIVE" ? (
                <div className="flex flex-wrap gap-2">
                  <Button size="sm" variant="primary" onClick={() => void copy(link)}>
                    {copiedId === link.id ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />} {copiedId === link.id ? "Copied" : "Copy link"}
                  </Button>
                  <a className="inline-flex h-8 items-center gap-1.5 rounded-md border border-border px-2.5 text-sm font-medium hover:bg-secondary" href={link.url} target="_blank" rel="noreferrer">
                    <ExternalLink size={14} aria-hidden /> Open
                  </a>
                  <Button size="sm" disabled={revoke.isPending} onClick={() => revoke.mutate(link.id)}>Turn off</Button>
                </div>
              ) : null}
            </article>
          ))}
        </div>
      </div>
    </Modal>
  );
}
