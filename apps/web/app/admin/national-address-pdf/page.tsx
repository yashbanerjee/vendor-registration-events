"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { standFileDownloadFilename } from "@vmp/shared";
import { Download } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { ApiError, api, download } from "@/lib/api";
import { formatDate } from "@/lib/utils";
import { downloadXlsx } from "@/lib/xlsx-download";
import { useSession } from "@/components/providers";
import { Pager, usePagedRows } from "@/components/pager";
import { FileLink } from "@/components/file-preview";
import { Badge, Button, ErrorNote, FilterBar, LoadingState, PageHeader, StatCard, StatGrid, StatusBadge, inputClass } from "@/components/ui";

type AddressPdfRow = {
  id: string;
  assignmentId: string;
  status: string;
  uploaded: boolean;
  required: boolean;
  unread?: boolean;
  filename: string;
  uploadedAt: string | null;
  vendor: { id: string; companyName: string; contactName: string; email: string; phone: string };
  stand: { standNumber: string; sponsorCompanyName: string };
};

function standNamingQuery(stand: AddressPdfRow["stand"]) {
  return `naming=stand&stand=${encodeURIComponent(stand.standNumber || "")}`;
}

function standDownloadName(row: AddressPdfRow) {
  return standFileDownloadFilename({
    sponsor: row.stand.sponsorCompanyName,
    stand: row.stand.standNumber,
    filename: row.filename || "national-address.pdf",
  });
}

function latestUploadsFirst(left: AddressPdfRow, right: AddressPdfRow) {
  if (left.uploaded !== right.uploaded) return left.uploaded ? -1 : 1;
  if (left.uploaded && right.uploaded) {
    const leftAt = left.uploadedAt ? Date.parse(left.uploadedAt) || 0 : 0;
    const rightAt = right.uploadedAt ? Date.parse(right.uploadedAt) || 0 : 0;
    if (leftAt !== rightAt) return rightAt - leftAt;
  }
  if (left.required !== right.required) return left.required ? -1 : 1;
  return (left.stand.standNumber || "").localeCompare(right.stand.standNumber || "");
}

export default function NationalAddressPdfPage() {
  const client = useQueryClient();
  const { session } = useSession();
  const userId = session?.id;
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState("");
  const [downloading, setDownloading] = useState("");
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const query = useQuery({
    queryKey: ["address-pdf", userId],
    queryFn: () => api<{ data: AddressPdfRow[]; unreadCount?: number; uploadedCount?: number; missingRequiredCount?: number }>("/documents/address-pdf"),
    enabled: Boolean(userId),
  });

  const allRows = query.data?.data ?? [];
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return allRows
      .filter((row) => {
        if (filter === "uploaded" && !row.uploaded) return false;
        if (filter === "missing" && row.uploaded) return false;
        if (filter === "required-missing" && (row.uploaded || !row.required)) return false;
        if (filter === "unread" && !row.unread) return false;
        if (!needle) return true;
        return [
          row.vendor.companyName,
          row.vendor.contactName,
          row.vendor.email,
          row.vendor.phone,
          row.stand.standNumber,
          row.stand.sponsorCompanyName,
          row.filename,
          row.uploaded ? "uploaded" : "not uploaded",
          row.required ? "required" : "optional",
          row.unread ? "not viewed" : "viewed",
        ]
          .join(" ")
          .toLowerCase()
          .includes(needle);
      })
      .sort(latestUploadsFirst);
  }, [allRows, q, filter]);
  const rows = usePagedRows(filtered, `${q}:${filter}`);
  const uploaded = query.data?.uploadedCount ?? allRows.filter((row) => row.uploaded).length;
  const missingRequired = query.data?.missingRequiredCount ?? allRows.filter((row) => row.required && !row.uploaded).length;
  const unreadCount = query.data?.unreadCount ?? allRows.filter((row) => row.unread).length;

  async function refresh() {
    await client.invalidateQueries({ queryKey: ["address-pdf"] });
  }

  async function markOpened(documentId: string) {
    try {
      await api(`/documents/${documentId}/read`, { method: "POST" });
      await refresh();
    } catch {
      // Viewing still works even if the read receipt fails.
    }
  }

  async function downloadFile(row: AddressPdfRow) {
    setError("");
    setDownloading(row.id);
    try {
      await download(`/documents/${row.id}/content?disposition=attachment&${standNamingQuery(row.stand)}`, standDownloadName(row));
      await markOpened(row.id);
      await refresh();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not download this file.");
    } finally {
      setDownloading("");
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
        required: row.required ? "Yes" : "No",
        uploaded: row.uploaded ? "Yes" : "No",
        status: row.status || "",
        uploadedAt: row.uploadedAt ? formatDate(row.uploadedAt) : "",
        file: row.filename || "",
        link: row.uploaded
          ? {
              text: "Download",
              hyperlink: `${origin}/api/v1/documents/${row.id}/content?disposition=attachment&${standNamingQuery(row.stand)}`,
            }
          : "",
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
          { key: "required", title: "Required" },
          { key: "uploaded", title: "Uploaded" },
          { key: "status", title: "Form status" },
          { key: "uploadedAt", title: "Uploaded" },
          { key: "file", title: "File" },
          { key: "link", title: "File link" },
        ],
        `national-address-pdf-${stamp}.xlsx`,
        "National Address PDF",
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
        title="National Address PDF"
        description="Latest National Address PDF uploads appear first. Required stands must upload this file. Other stands can upload it optionally."
        actions={
          <Button onClick={() => void exportVisible()} disabled={exporting || filtered.length === 0} title="Download the rows currently shown after the search and status filters">
            <Download size={14} aria-hidden />
            {exporting ? "Preparing…" : "Export"}
          </Button>
        }
      />
      <StatGrid>
        <StatCard label="Uploaded" value={uploaded} />
        <StatCard label="Required, not uploaded" value={missingRequired} />
        <StatCard label="Not viewed" value={unreadCount} hint="Latest files for your account" />
      </StatGrid>
      <FilterBar className="mt-3">
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search contractor, stand, sponsor, or file"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          aria-label="Search national address PDFs"
        />
        <select className={`${inputClass} sm:max-w-[220px]`} aria-label="Upload status" value={filter} onChange={(event) => setFilter(event.target.value)}>
          <option value="">All stands</option>
          <option value="uploaded">Uploaded</option>
          <option value="missing">Not uploaded</option>
          <option value="required-missing">Required, not uploaded</option>
          <option value="unread">Not viewed</option>
        </select>
      </FilterBar>
      <ErrorNote className="mb-3" message={error || (query.isError ? "Could not load national address PDFs." : "")} />
      {query.isLoading ? <LoadingState label="Loading national address PDFs…" description="Checking which stands have uploaded the file." /> : null}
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
              <th>Required</th>
              <th>Upload</th>
              <th>File</th>
              <th>Uploaded</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.rows.map((row) => (
              <tr key={row.assignmentId} className={row.unread ? "bg-[var(--badge-info-bg)] font-semibold" : undefined}>
                <td data-label="Sponsor name">
                  <span className="inline-flex items-center gap-2">
                    {row.unread ? <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-brand" aria-label="Not viewed" /> : null}
                    {row.stand.sponsorCompanyName || "—"}
                  </span>
                </td>
                <td data-label="Stand number">{row.stand.standNumber || "—"}</td>
                <td data-label="Contractor company name">
                  <Link className="font-medium underline" href={`/admin/reviews/${row.assignmentId}`}>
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
                <td data-label="Form status">
                  <StatusBadge status={row.status} />
                </td>
                <td data-label="Required">
                  <Badge tone={row.required ? "warning" : "neutral"}>{row.required ? "Required" : "Optional"}</Badge>
                </td>
                <td data-label="Upload">
                  <Badge tone={row.uploaded ? "success" : "warning"}>{row.uploaded ? "Uploaded" : "Not uploaded"}</Badge>
                </td>
                <td data-label="File">
                  <span className="block max-w-[18rem] truncate" title={row.filename || undefined}>
                    {row.filename || "—"}
                  </span>
                </td>
                <td data-label="Uploaded" className="whitespace-nowrap">
                  {row.uploadedAt ? formatDate(row.uploadedAt) : "—"}
                </td>
                <td data-label="Action" className="sm:text-right">
                  {row.uploaded ? (
                    <span className="inline-flex flex-wrap items-center justify-end gap-2">
                      <FileLink
                        documentId={row.id}
                        filename="View"
                        onOpen={() => void markOpened(row.id)}
                        downloadAs={{ query: standNamingQuery(row.stand), filename: standDownloadName(row) }}
                      />
                      <Button size="sm" disabled={downloading === row.id} onClick={() => void downloadFile(row)}>
                        {downloading === row.id ? "Preparing…" : "Download"}
                      </Button>
                    </span>
                  ) : (
                    "—"
                  )}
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
        <p className="text-sm text-muted sm:mt-3">
          {q.trim() || filter ? "No stands match this filter." : "No contractor stands are listed yet."}
        </p>
      ) : null}
    </div>
  );
}
