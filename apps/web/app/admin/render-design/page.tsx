"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { ApiError, api, download } from "@/lib/api";
import { expandRowsByStand } from "@/lib/stands";
import { formatDate, latestActivityAt, wasUpdatedAfter } from "@/lib/utils";
import { useSession } from "@/components/providers";
import { Pager, usePagedRows } from "@/components/pager";
import { FileLink } from "@/components/file-preview";
import { Button, ErrorNote, FilterBar, LoadingState, PageHeader, StatusBadge, inputClass } from "@/components/ui";

type RenderRow = {
  id: string;
  unread?: boolean;
  status: string;
  filename: string;
  createdAt: string;
  updatedAt: string;
  assignmentId: string | null;
  vendor: { id: string; companyName: string; contactName: string; email: string; phone: string };
  stand: { standNumber: string; sponsorCompanyName: string };
  stands?: { standNumber: string; sponsorCompanyName: string }[];
};

export default function RenderDesignPage() {
  const client = useQueryClient();
  const { session } = useSession();
  const userId = session?.id;
  const [q, setQ] = useState("");
  const [downloading, setDownloading] = useState("");
  const [error, setError] = useState("");
  const query = useQuery({
    queryKey: ["renders-3d", userId],
    queryFn: () => api<{ data: RenderRow[]; unreadCount?: number }>("/documents/renders-3d"),
    enabled: Boolean(userId),
  });
  const standRows = useMemo(
    () =>
      expandRowsByStand(
        [...(query.data?.data ?? [])].sort(
          (left, right) => new Date(right.updatedAt || right.createdAt).getTime() - new Date(left.updatedAt || left.createdAt).getTime(),
        ),
        (row) => ({
          standNumber: row.stand.standNumber,
          sponsorCompanyName: row.stand.sponsorCompanyName,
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
    [query.data?.data],
  );
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return standRows;
    return standRows.filter((row) =>
      [
        row.vendor.companyName,
        row.vendor.contactName,
        row.vendor.email,
        row.vendor.phone,
        row.stand.standNumber,
        row.stand.sponsorCompanyName,
        row.filename,
        row.status,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [standRows, q]);
  const rows = usePagedRows(filtered, q);
  const unreadCount = query.data?.unreadCount ?? query.data?.data.filter((row) => row.unread).length ?? 0;

  async function refreshUnread() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["renders-3d"] }),
      client.invalidateQueries({ queryKey: ["renders-3d", "unread-count"] }),
    ]);
  }

  async function markOpened(documentId: string) {
    try {
      await api(`/documents/${documentId}/read`, { method: "POST" });
      await refreshUnread();
    } catch {
      // Viewing still works even if the read receipt fails.
    }
  }

  async function downloadFile(row: RenderRow) {
    setError("");
    setDownloading(row.id);
    try {
      await download(`/documents/${row.id}/content?disposition=attachment`, row.filename || "design-file");
      await refreshUnread();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not download this design file.");
    } finally {
      setDownloading("");
    }
  }

  return (
    <div>
      <PageHeader
        title="Render design"
        description={
          unreadCount
            ? `${unreadCount} unread for you · Open or download marks checked only for your account — other admins are unchanged.`
            : "3D / design files uploaded by contractors. Viewing is private to each admin."
        }
      />
      <ErrorNote className="mb-3" message={error || (query.isError ? "Could not load design renders." : "")} />
      {query.isLoading ? <LoadingState label="Loading design files…" description="Fetching 3D render uploads." /> : null}
      <FilterBar>
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search contractor, stand, sponsor, or file"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          aria-label="Search render design"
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
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.rows.map((row) => (
              <tr key={row.rowKey} className={row.unread ? "bg-[var(--badge-info-bg)] font-semibold" : undefined}>
                <td data-label="Sponsor name">
                  <span className="inline-flex items-center gap-2">
                    {row.unread ? <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-brand" aria-label="Unread" /> : null}
                    {row.stand.sponsorCompanyName || "—"}
                  </span>
                </td>
                <td data-label="Stand number">{row.stand.standNumber || "—"}</td>
                <td data-label="Contractor company name">
                  {row.assignmentId ? (
                    <Link className="font-medium underline" href={`/admin/reviews/${row.assignmentId}`}>
                      {row.vendor.companyName}
                    </Link>
                  ) : (
                    <Link className="font-medium underline" href={`/admin/vendors/${row.vendor.id}`}>
                      {row.vendor.companyName}
                    </Link>
                  )}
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
                  {wasUpdatedAfter(row.createdAt, row.updatedAt) ? (
                    <span className="block text-xs font-normal text-muted">Updated</span>
                  ) : null}
                </td>
                <td data-label="Action" className="sm:text-right">
                  <span className="mr-3 inline-block align-middle">
                    <FileLink documentId={row.id} filename="View" onOpen={() => void markOpened(row.id)} />
                  </span>
                  <Button size="sm" disabled={downloading === row.id} onClick={() => void downloadFile(row)}>
                    {downloading === row.id ? "Preparing…" : "Download"}
                  </Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager
        page={rows.page}
        pageCount={rows.pageCount}
        total={rows.total}
        rangeStart={rows.rangeStart}
        rangeEnd={rows.rangeEnd}
        onPage={rows.setPage}
      />
      {!query.isLoading && rows.total === 0 ? (
        <p className="text-sm text-muted sm:mt-3">No 3D / design render files have been uploaded yet.</p>
      ) : null}
    </div>
  );
}
