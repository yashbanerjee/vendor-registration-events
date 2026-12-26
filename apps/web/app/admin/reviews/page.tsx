"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { contractorZipDownloadFilename } from "@vmp/shared";
import { ApiError, api, download } from "@/lib/api";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, Field, FilterBar, LoadingState, Modal, PageHeader, StatusBadge, inputClass } from "@/components/ui";
import { collapseDuplicateStandSponsor, expandRowsByStand } from "@/lib/stands";
import { loadAllVendors } from "@/lib/vendors";
import { formatBrandName, formatDate, latestActivityAt, wasUpdatedAfter } from "@/lib/utils";
import { useCan } from "@/lib/permissions";
import { useSession } from "@/components/providers";
import { ShareLinkDialog } from "@/components/share-link-dialog";

type QueueItem = {
  id: string;
  status: string;
  unread?: boolean;
  vendor: { companyName: string; contactName: string; email: string; phone: string };
  exhibition?: { name: string };
  form: { name: string };
  stand: { standNumber: string; sponsorCompanyName: string } | null;
  stands?: { standNumber: string; sponsorCompanyName: string }[];
  submittedAt: string | null;
  createdAt: string;
  updatedAt: string;
  filledCount?: number;
  fieldCount?: number;
  percent?: number;
};

type IncompleteItem = {
  id: string;
  status: string;
  filledCount: number;
  fieldCount: number;
  percent: number;
  form: { name: string };
  vendor: { companyName: string; contactName: string; email: string; phone: string };
  stand: { standNumber: string; sponsorCompanyName: string };
  stands?: { standNumber: string; sponsorCompanyName: string }[];
  createdAt: string;
  updatedAt: string;
};

type Option = { id: string; name?: string; companyName?: string; code?: string; versions?: { id: string; versionNumber: number }[] };

type StatusFilter = "all" | "submitted" | "not-started" | "in-progress";

const SUBMITTED_STATUSES = new Set([
  "SUBMITTED_PENDING_REVIEW",
  "RESUBMITTED_PENDING_REVIEW",
  "CORRECTION_REQUESTED",
  "APPROVED",
  "REJECTED",
]);

function matchesSearch(row: QueueItem, needle: string) {
  if (!needle) return true;
  return [
    row.vendor.companyName,
    row.vendor.contactName,
    row.vendor.email,
    row.vendor.phone,
    row.stand?.standNumber,
    row.stand?.sponsorCompanyName,
    row.form.name,
    row.exhibition?.name,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase()
    .includes(needle);
}

function mapIncomplete(row: IncompleteItem): QueueItem {
  return {
    id: row.id,
    status: row.status,
    vendor: row.vendor,
    form: row.form,
    stand: row.stand,
    stands: row.stands,
    submittedAt: null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    filledCount: row.filledCount,
    fieldCount: row.fieldCount,
    percent: row.percent,
  };
}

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
  const [q, setQ] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("submitted");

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

  async function exportAnswers(assignmentIds: string[]) {
    setExportError("");
    if (!assignmentIds.length) {
      setExportError("Nothing to export for this filter.");
      return;
    }
    setExporting(true);
    try {
      const stamp = new Date().toISOString().slice(0, 10);
      const label =
        statusFilter === "all" ? "all" : statusFilter === "in-progress" ? "incomplete" : "submitted";
      await download(`/reports/review-queue.zip`, `check-answers-${label}-${stamp}.zip`, {
        method: "POST",
        body: JSON.stringify({ assignmentIds }),
      });
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "Could not export the answers. Please try again.");
    } finally {
      setExporting(false);
    }
  }
  const [form, setForm] = useState({ vendorId: "", exhibitionId: "", formVersionId: "", deadline: "" });
  const queue = useQuery({
    queryKey: ["reviews", userId],
    queryFn: () => api<{ data: QueueItem[]; unreadCount?: number }>("/reviews"),
    enabled: Boolean(userId),
  });
  const needsIncomplete = statusFilter === "all" || statusFilter === "not-started" || statusFilter === "in-progress";
  const incomplete = useQuery({
    queryKey: ["reviews", "incomplete", userId],
    queryFn: () => api<{ data: IncompleteItem[] }>("/reviews/incomplete"),
    enabled: Boolean(userId) && needsIncomplete,
  });

  const sourceRows = useMemo(() => {
    const submitted = queue.data?.data ?? [];
    const incompleteRows = (incomplete.data?.data ?? []).map(mapIncomplete);
    if (statusFilter === "submitted") return submitted;
    if (statusFilter === "not-started") return incompleteRows.filter((row) => row.status === "INVITED");
    if (statusFilter === "in-progress") return incompleteRows.filter((row) => row.status === "IN_PROGRESS");
    // All contractors: submitted + not started + in progress
    const byId = new Map<string, QueueItem>();
    for (const row of [...incompleteRows, ...submitted]) byId.set(row.id, row);
    return [...byId.values()].sort(
      (a, b) => (latestActivityAt(b)?.getTime() ?? 0) - (latestActivityAt(a)?.getTime() ?? 0),
    );
  }, [statusFilter, queue.data?.data, incomplete.data?.data]);

  const standRows = useMemo(
    () =>
      expandRowsByStand(
        sourceRows,
        (row) => ({
          standNumber: row.stand?.standNumber,
          sponsorCompanyName: row.stand?.sponsorCompanyName,
          stands: row.stands,
        }),
        (row, stand, index) => `${row.id}:${stand.standNumber}:${index}`,
      ).map((row) => ({
        ...row,
        stand: {
          standNumber: row.standNumber,
          sponsorCompanyName: row.sponsorCompanyName,
        },
      })),
    [sourceRows],
  );
  const uniqueStandRows = useMemo(() => collapseDuplicateStandSponsor(standRows), [standRows]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return uniqueStandRows.filter((row) => matchesSearch(row, needle));
  }, [uniqueStandRows, q]);
  const reviews = usePagedRows(filtered, `${q}|${statusFilter}`);
  const unreadCount = queue.data?.unreadCount ?? queue.data?.data.filter((row) => row.unread).length ?? 0;
  const showProgress = statusFilter !== "submitted";
  const showExport = canExport && statusFilter !== "not-started";
  const showActionsColumn = (statusFilter === "submitted" || statusFilter === "all") && canExport;
  const loading =
    statusFilter === "submitted"
      ? queue.isLoading
      : statusFilter === "all"
        ? queue.isLoading || incomplete.isLoading
        : incomplete.isLoading;
  const failed =
    statusFilter === "submitted"
      ? queue.isError
      : statusFilter === "all"
        ? queue.isError || incomplete.isError
        : incomplete.isError;

  const vendors = useQuery({ queryKey: ["vendors", "assign"], queryFn: () => loadAllVendors<Option>(), enabled: open });
  const exhibitions = useQuery({ queryKey: ["exhibitions"], queryFn: () => api<{ data: Option[] }>("/exhibitions"), enabled: open });
  const forms = useQuery({ queryKey: ["forms"], queryFn: () => api<{ data: Option[] }>("/forms"), enabled: open });
  const assign = useMutation({
    mutationFn: () => api("/assignments", { method: "POST", body: JSON.stringify({ ...form, deadline: form.deadline ? new Date(form.deadline).toISOString() : undefined }) }),
    onSuccess: async () => {
      setOpen(false);
      setError("");
      await Promise.all([
        client.invalidateQueries({ queryKey: ["reviews"] }),
        client.invalidateQueries({ queryKey: ["reviews", "incomplete"] }),
      ]);
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not assign the form."),
  });

  const description =
    statusFilter === "all"
      ? "All contractors with a form — submitted, started, and not started."
      : statusFilter === "submitted"
        ? unreadCount
          ? `${unreadCount} unread for you · Opening a submission marks it checked only for your account — other admins still see it unread.`
          : "Submitted forms waiting for review. Viewing is private to each admin."
        : statusFilter === "not-started"
          ? "Contractors who were invited but have not started filling the form."
          : "Contractors who started the form but have not submitted it yet.";

  return (
    <div>
      <PageHeader
        title="Check answers"
        description={description}
        actions={canSend || showExport ? (
          <div className="flex flex-wrap items-center gap-2">
            {showExport ? (
              <Button
                onClick={() => void exportAnswers([...new Set(filtered.map((row) => row.id))])}
                disabled={exporting || filtered.length === 0}
                title="Download a zip of the contractors currently listed: answers.xlsx (empty cells when nothing was uploaded) plus every uploaded file"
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
        <select
          className={`${inputClass} sm:max-w-[240px]`}
          aria-label="Form status filter"
          value={statusFilter}
          onChange={(event) => setStatusFilter(event.target.value as StatusFilter)}
        >
          <option value="submitted">Submitted</option>
          <option value="all">All contractors</option>
          <option value="not-started">Not started</option>
          <option value="in-progress">Started - Incomplete</option>
        </select>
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
              {showProgress ? <th>Progress</th> : null}
              <th>Created</th>
              {showActionsColumn ? <th>Action</th> : null}
            </tr>
          </thead>
          <tbody>
            {reviews.rows.map((row) => {
              const isSubmitted = Boolean(row.submittedAt) || SUBMITTED_STATUSES.has(row.status);
              return (
              <tr key={row.rowKey} className={row.unread ? "bg-[var(--badge-info-bg)] font-semibold" : undefined}>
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
                {showProgress ? (
                  <td data-label="Progress">
                    {typeof row.percent === "number" ? (
                      <>
                        <span className="font-medium tabular-nums">{row.percent}%</span>
                        <span className="ml-1 text-xs text-muted">
                          ({row.filledCount ?? 0}/{row.fieldCount ?? 0})
                        </span>
                      </>
                    ) : (
                      <span className="text-xs text-muted">—</span>
                    )}
                  </td>
                ) : null}
                <td data-label="Created" className="whitespace-nowrap">
                  <span className="block">{formatDate(latestActivityAt(row))}</span>
                  {wasUpdatedAfter(row.submittedAt || row.createdAt, row.updatedAt) ? (
                    <span className="block text-xs font-normal text-muted">Updated</span>
                  ) : null}
                </td>
                {showActionsColumn ? (
                  <td data-label="Action" className="sm:text-right">
                    {isSubmitted ? (
                      <>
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
                      </>
                    ) : (
                      <span className="text-xs text-muted">—</span>
                    )}
                  </td>
                ) : null}
              </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Pager page={reviews.page} pageCount={reviews.pageCount} total={reviews.total} rangeStart={reviews.rangeStart} rangeEnd={reviews.rangeEnd} onPage={reviews.setPage} />
      {loading ? <LoadingState label="Loading forms…" description="Checking contractor form status." /> : null}
      <ErrorNote className="mt-3" message={failed ? "Could not load this list." : ""} />
      {!loading && reviews.total === 0 ? (
        <p className="text-sm text-muted sm:mt-3">
          {statusFilter === "all"
            ? "No contractors with forms yet."
            : statusFilter === "submitted"
              ? "No submitted forms are waiting for review."
              : statusFilter === "not-started"
                ? "Every invited contractor has started their form."
                : "No contractors are mid-form without submitting."}
        </p>
      ) : null}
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
