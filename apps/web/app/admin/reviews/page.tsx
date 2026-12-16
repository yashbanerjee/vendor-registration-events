"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { contractorZipDownloadFilename } from "@vmp/shared";
import { ApiError, api, download } from "@/lib/api";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, Field, FilterBar, LoadingState, Modal, PageHeader, StatusBadge, inputClass } from "@/components/ui";
import { formatBrandName, formatDate, latestActivityAt, wasUpdatedAfter } from "@/lib/utils";
import { useCan } from "@/lib/permissions";
import { useSession } from "@/components/providers";
import { ShareLinkDialog } from "@/components/share-link-dialog";

type QueueItem = {
  id: string;
  status: string;
  unread?: boolean;
  vendor: { companyName: string; contactName: string; email: string; phone: string };
  exhibition: { name: string };
  form: { name: string };
  stand: { standNumber: string; sponsorCompanyName: string } | null;
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
};
type Option = { id: string; name?: string; companyName?: string; code?: string; versions?: { id: string; versionNumber: number }[] };

export default function ReviewsPage() {
  const client = useQueryClient();
  const { session } = useSession();
  const userId = session?.id;
  const can = useCan();
  const canSend = can("assignments.write");
  const canExport = can("reports.export");
  const [open, setOpen] = useState(false);
  const [error, setError] = useState("");
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");

  const [zippingId, setZippingId] = useState("");
  const [sharing, setSharing] = useState<QueueItem | null>(null);
  async function exportContractor(row: QueueItem) {
    setExportError("");
    setZippingId(row.id);
    try {
      const filename = contractorZipDownloadFilename({
        sponsor: row.stand?.sponsorCompanyName,
        stand: row.stand?.standNumber,
        contractor: row.vendor.contactName || row.vendor.companyName,
      });
      await download(`/reports/assignment/${row.id}/zip`, filename);
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "Could not export this contractor. Please try again.");
    } finally {
      setZippingId("");
    }
  }

  async function exportAnswers() {
    setExportError("");
    setExporting(true);
    try {
      await download("/reports/review-queue.zip", `check-answers-${new Date().toISOString().slice(0, 10)}.zip`);
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "Could not export the answers. Please try again.");
    } finally {
      setExporting(false);
    }
  }
  const [q, setQ] = useState("");
  const [form, setForm] = useState({ vendorId: "", exhibitionId: "", formVersionId: "", deadline: "" });
  const queue = useQuery({
    queryKey: ["reviews", userId],
    queryFn: () => api<{ data: QueueItem[]; unreadCount?: number }>("/reviews"),
    enabled: Boolean(userId),
  });
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const rows = queue.data?.data ?? [];
    if (!needle) return rows;
    return rows.filter((row) =>
      [
        row.vendor.companyName,
        row.vendor.contactName,
        row.vendor.email,
        row.vendor.phone,
        row.stand?.standNumber,
        row.stand?.sponsorCompanyName,
        row.form.name,
        row.exhibition.name,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [queue.data?.data, q]);
  const reviews = usePagedRows(filtered, q);
  const unreadCount = queue.data?.unreadCount ?? queue.data?.data.filter((row) => row.unread).length ?? 0;
  const vendors = useQuery({ queryKey: ["vendors", "assign"], queryFn: () => api<{ data: Option[] }>("/vendors?limit=100"), enabled: open });
  const exhibitions = useQuery({ queryKey: ["exhibitions"], queryFn: () => api<{ data: Option[] }>("/exhibitions"), enabled: open });
  const forms = useQuery({ queryKey: ["forms"], queryFn: () => api<{ data: Option[] }>("/forms"), enabled: open });
  const assign = useMutation({
    mutationFn: () => api("/assignments", { method: "POST", body: JSON.stringify({ ...form, deadline: form.deadline ? new Date(form.deadline).toISOString() : undefined }) }),
    onSuccess: async () => { setOpen(false); setError(""); await client.invalidateQueries({ queryKey: ["reviews"] }); },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not assign the form."),
  });
  return (
    <div>
      <PageHeader
        title="Check answers"
        description={
          unreadCount
            ? `${unreadCount} unread for you · Opening a submission marks it checked only for your account — other admins still see it unread.`
            : "Open a vendor to accept their form, or ask them to fix something. Viewing is private to each admin."
        }
        actions={canSend || canExport ? (
          <div className="flex flex-wrap items-center gap-2">
            {canExport ? (
              <Button
                onClick={() => void exportAnswers()}
                disabled={exporting || reviews.total === 0}
                title="Download a zip with one Excel file of all answers and every uploaded file"
              >
                {exporting ? "Preparing zip…" : "Export"}
              </Button>
            ) : null}
            {canSend ? <Button variant="primary" onClick={() => setOpen(true)}>Send a form</Button> : null}
          </div>
        ) : undefined}
      />
      <ErrorNote message={exportError} className="mb-3" />
      {sharing ? <ShareLinkDialog open assignmentId={sharing.id} companyName={sharing.vendor.companyName} onClose={() => setSharing(null)} /> : null}
      <FilterBar>
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search contractor, stand, sponsor, or email"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          aria-label="Search check answers"
        />
      </FilterBar>
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Sponsor name</th>
              <th>Stand number</th>
              <th>Contractor company name</th>
              <th>Contractor name</th>
              <th>Email</th>
              <th>Mobile number</th>
              <th>Status</th>
              <th>Created</th>
              {canExport ? <th>Action</th> : null}
            </tr>
          </thead>
          <tbody>
            {reviews.rows.map((row) => (
              <tr key={row.id} className={row.unread ? "bg-[var(--badge-info-bg)] font-semibold" : undefined}>
                <td data-label="Sponsor name">
                  <span className="inline-flex items-center gap-2">
                    {row.unread ? <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-brand" aria-label="Unread" /> : null}
                    {row.stand?.sponsorCompanyName || "—"}
                  </span>
                </td>
                <td data-label="Stand number">{row.stand?.standNumber || "—"}</td>
                <td data-label="Contractor company name">
                  <Link className="font-medium underline" href={`/admin/reviews/${row.id}`}>
                    {row.vendor.companyName}
                  </Link>
                </td>
                <td data-label="Contractor name">{row.vendor.contactName || "—"}</td>
                <td data-label="Email">
                  <span className="block max-w-[16rem] truncate" title={row.vendor.email || undefined}>
                    {row.vendor.email || "—"}
                  </span>
                </td>
                <td data-label="Mobile number">
                  <span className="block max-w-[12rem] truncate" title={row.vendor.phone || undefined}>
                    {row.vendor.phone || "—"}
                  </span>
                </td>
                <td data-label="Status">
                  <StatusBadge status={row.status} />
                </td>
                <td data-label="Created" className="whitespace-nowrap">
                  <span className="block">{formatDate(latestActivityAt(row))}</span>
                  {wasUpdatedAfter(row.submittedAt || row.createdAt, row.updatedAt) ? (
                    <span className="block text-xs font-normal text-muted">Updated</span>
                  ) : null}
                </td>
                {canExport ? (
                  <td data-label="Action" className="sm:text-right">
                    <Button
                      size="sm"
                      className="mr-2"
                      onClick={() => setSharing(row)}
                      title={`Create a view-only link to ${row.vendor.companyName}'s submitted form`}
                    >
                      Share link
                    </Button>
                    <Button
                      size="sm"
                      disabled={zippingId === row.id}
                      onClick={() => void exportContractor(row)}
                      title={`Download ${row.vendor.companyName}'s answers and files as a zip`}
                    >
                      {zippingId === row.id ? "Preparing…" : "Download zip"}
                    </Button>
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={reviews.page} pageCount={reviews.pageCount} total={reviews.total} rangeStart={reviews.rangeStart} rangeEnd={reviews.rangeEnd} onPage={reviews.setPage} />
      {queue.isLoading ? <LoadingState label="Loading review queue…" description="Checking submitted vendor forms." /> : null}
      {reviews.total === 0 && !queue.isLoading ? <p className="text-sm text-muted sm:mt-3">The queue is empty.</p> : null}
      <Modal open={open} title="Send a form" onClose={() => setOpen(false)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); assign.mutate(); }}>
          <ErrorNote message={error} />
          <Field label="Vendor">
            <select className={inputClass} required value={form.vendorId} onChange={(event) => setForm({ ...form, vendorId: event.target.value })}>
              <option value="">Select</option>
              {(vendors.data?.data ?? []).map((vendor) => <option key={vendor.id} value={vendor.id}>{vendor.companyName}</option>)}
            </select>
          </Field>
          <Field label="Event">
            <select className={inputClass} required value={form.exhibitionId} onChange={(event) => setForm({ ...form, exhibitionId: event.target.value })}>
              <option value="">Select</option>
              {(exhibitions.data?.data ?? []).map((exhibition) => <option key={exhibition.id} value={exhibition.id}>{formatBrandName(exhibition.name)}</option>)}
            </select>
          </Field>
          <Field label="Published version">
            <select className={inputClass} required value={form.formVersionId} onChange={(event) => setForm({ ...form, formVersionId: event.target.value })}>
              <option value="">Select</option>
              {(forms.data?.data ?? []).flatMap((item) => (item.versions ?? []).map((version) => (
                <option key={version.id} value={version.id}>{item.name} v{version.versionNumber}</option>
              )))}
            </select>
          </Field>
          <Field label="Deadline"><input className={inputClass} type="datetime-local" value={form.deadline} onChange={(event) => setForm({ ...form, deadline: event.target.value })} /></Field>
          <Button type="submit" variant="primary" disabled={assign.isPending}>Assign form</Button>
        </form>
      </Modal>
    </div>
  );
}
