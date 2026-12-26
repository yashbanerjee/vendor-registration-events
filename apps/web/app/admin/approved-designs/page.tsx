"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { ApiError, api, download } from "@/lib/api";
import { expandRowsByStand, groupStandFileRows, uniqueStandCount } from "@/lib/stands";
import { formatDate } from "@/lib/utils";
import { downloadXlsx } from "@/lib/xlsx-download";
import { useSession } from "@/components/providers";
import { Pager, usePagedRows } from "@/components/pager";
import { FileLink } from "@/components/file-preview";
import { Badge, Button, ErrorNote, FilterBar, LoadingState, PageHeader, StatusBadge, inputClass } from "@/components/ui";

type ApprovedDesign = {
  id: string;
  status: string;
  filename: string;
  fileRemoved?: boolean;
  createdAt: string;
  updatedAt: string;
  designApprovedAt: string | null;
  assignmentId: string | null;
  vendor: { id: string; companyName: string; contactName: string; email: string; phone: string };
  stand: { standNumber: string; sponsorCompanyName: string };
  stands?: { standNumber: string; sponsorCompanyName: string }[];
};

export default function ApprovedDesignsPage() {
  const client = useQueryClient();
  const { session } = useSession();
  const userId = session?.id;
  const [q, setQ] = useState("");
  const [downloading, setDownloading] = useState("");
  const [approving, setApproving] = useState("");
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const query = useQuery({
    queryKey: ["renders-3d", "approved", userId],
    queryFn: () => api<{ data: ApprovedDesign[] }>("/documents/renders-3d/approved"),
    enabled: Boolean(userId),
  });

  const standRows = useMemo(
    () =>
      groupStandFileRows(
        expandRowsByStand(
          query.data?.data ?? [],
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
      ),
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
        ...row.files.map((file) => file.filename),
        row.status,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [standRows, q]);
  const rows = usePagedRows(filtered, q);
  const approvedStandCount = uniqueStandCount(query.data?.data ?? []);

  async function downloadFile(row: ApprovedDesign) {
    setError("");
    setDownloading(row.id);
    try {
      await download(`/documents/${row.id}/content?disposition=attachment`, row.filename || "design-file");
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not download this file.");
    } finally {
      setDownloading("");
    }
  }

  async function unapprove(files: ApprovedDesign[]) {
    setError("");
    setNotice("");
    const key = files[0]?.id || "";
    setApproving(key);
    try {
      const seen = new Set<string>();
      for (const file of files) {
        const assignmentKey = file.assignmentId || file.id;
        if (seen.has(assignmentKey)) continue;
        seen.add(assignmentKey);
        await api(`/documents/renders-3d/${file.id}/unapprove`, { method: "POST" });
      }
      setNotice("Design approval removed.");
      await Promise.all([
        client.invalidateQueries({ queryKey: ["renders-3d"] }),
        client.invalidateQueries({ queryKey: ["renders-3d", "approved"] }),
      ]);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not remove this design approval.");
    } finally {
      setApproving("");
    }
  }

  async function exportVisible() {
    setError("");
    setExporting(true);
    try {
      const origin = window.location.origin;
      const exportRows = filtered.map((row) => ({
        sponsor: row.stand.sponsorCompanyName || "",
        stand: row.stand.standNumber || "",
        company: row.vendor.companyName || "",
        contact: row.vendor.contactName || "",
        email: row.vendor.email || "",
        phone: row.vendor.phone || "",
        status: row.status || "",
        approved: formatDate(row.designApprovedAt || row.updatedAt),
        file: row.files.map((file) => file.filename).filter(Boolean).join("; "),
        link: {
          text: "Download",
          hyperlink: `${origin}/api/v1/documents/${row.id}/content?disposition=attachment`,
        },
      }));
      const stamp = new Date().toISOString().slice(0, 10);
      await downloadXlsx(
        exportRows,
        [
          { key: "company", title: "Contractor company name" },
          { key: "contact", title: "Contractor name" },
          { key: "email", title: "Email" },
          { key: "phone", title: "Mobile number" },
          { key: "stand", title: "Stand number" },
          { key: "sponsor", title: "Sponsor name" },
          { key: "status", title: "Form status" },
          { key: "approved", title: "Design approved" },
          { key: "file", title: "File" },
          { key: "link", title: "File link" },
        ],
        `approved-designs-${stamp}.xlsx`,
        "Approved designs",
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not export the rows on screen.");
    } finally {
      setExporting(false);
    }
  }

  return (
    <div>
      <PageHeader
        title="Approved designs"
        description={query.data ? `${approvedStandCount} stand${approvedStandCount === 1 ? "" : "s"} with an approved design. Each stand is listed once.` : "Stands with an approved design. Each stand is listed once."}
        actions={
          <Button onClick={() => void exportVisible()} disabled={exporting || filtered.length === 0} title="Download the rows currently shown after the search filter">
            <Download size={14} aria-hidden />
            {exporting ? "Preparing…" : "Export"}
          </Button>
        }
      />
      <ErrorNote className="mb-3" message={error || (query.isError ? "Could not load approved designs." : "")} />
      {notice ? <p className="mb-3 text-sm text-[var(--success)]">{notice}</p> : null}
      {query.isLoading ? <LoadingState label="Loading approved designs…" description="Checking approved design files." /> : null}
      <FilterBar>
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search contractor, stand, sponsor, or file"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          aria-label="Search approved designs"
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
              <th>Form status</th>
              <th>Design</th>
              <th>File</th>
              <th>Approved</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.rows.map((row) => (
              <tr key={row.rowKey}>
                <td data-label="Sponsor name">{row.stand.sponsorCompanyName || "—"}</td>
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
                <td data-label="Form status">
                  <StatusBadge status={row.status} />
                </td>
                <td data-label="Design">
                  <Badge tone="success">Approved</Badge>
                </td>
                <td data-label="File">
                  <div className="grid max-w-[18rem] gap-1">
                    {row.files.map((file) => (
                      <span key={file.id} className="block truncate" title={file.filename || undefined}>
                        {file.fileRemoved ? `Removed · ${file.filename || "design file"}` : file.filename || "—"}
                      </span>
                    ))}
                  </div>
                </td>
                <td data-label="Approved" className="whitespace-nowrap">
                  {formatDate(row.designApprovedAt || row.updatedAt)}
                </td>
                <td data-label="Action" className="sm:text-right">
                  <div className="grid gap-2">
                    {row.files.map((file) => (
                      <span key={file.id} className="inline-flex flex-wrap items-center justify-end gap-2">
                        <FileLink documentId={file.id} filename={row.files.length > 1 ? `View ${file.filename || "file"}` : "View"} />
                        <Button size="sm" disabled={downloading === file.id} onClick={() => void downloadFile(file)}>
                          {downloading === file.id ? "Preparing…" : "Download"}
                        </Button>
                      </span>
                    ))}
                    <Button size="sm" disabled={approving === row.id} onClick={() => void unapprove(row.files)}>
                      {approving === row.id ? "Saving…" : "Unapprove"}
                    </Button>
                  </div>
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
        <p className="text-sm text-muted sm:mt-3">No designs have been approved yet. Approve a design from Render design.</p>
      ) : null}
    </div>
  );
}
