"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { standFileDownloadFilename } from "@vmp/shared";
import { Download } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { ApiError, api, download } from "@/lib/api";
import { collapseDuplicateStandSponsor, expandRowsByStand, groupStandFileRows, uniqueStandCount } from "@/lib/stands";
import { formatDate } from "@/lib/utils";
import { downloadXlsx } from "@/lib/xlsx-download";
import { useSession } from "@/components/providers";
import { Pager, usePagedRows } from "@/components/pager";
import { FileLink } from "@/components/file-preview";
import { Badge, Button, ErrorNote, FilterBar, LoadingState, PageHeader, StatusBadge, inputClass } from "@/components/ui";

type FieldOption = { key: string; label: string; type: string; file: boolean };

type DesignRow = {
  id: string;
  kind?: "file" | "answer";
  unread?: boolean;
  status: string;
  filename: string;
  value?: string;
  createdAt: string;
  updatedAt: string;
  uploadedAt?: string;
  assignmentId: string | null;
  designApproved?: boolean;
  designApprovedAt?: string | null;
  previous?: boolean;
  vendor: { id: string; companyName: string; contactName: string; email: string; phone: string };
  stand: { standNumber: string; sponsorCompanyName: string };
  stands?: { standNumber: string; sponsorCompanyName: string }[];
};

const RENDER_FIELD = "renders_3d";

/** When the file or answer was uploaded. Approval and other edits do not move it. */
function uploadedAt(row: DesignRow) {
  return row.uploadedAt || row.createdAt;
}

function newestFirst(left: DesignRow, right: DesignRow) {
  return (Date.parse(uploadedAt(right)) || 0) - (Date.parse(uploadedAt(left)) || 0);
}

function standNamingQuery(stand: DesignRow["stand"]) {
  return `naming=stand&stand=${encodeURIComponent(stand.standNumber || "")}`;
}

function standDownloadName(file: DesignRow, stand: DesignRow["stand"]) {
  return standFileDownloadFilename({ sponsor: stand.sponsorCompanyName, stand: stand.standNumber, filename: file.filename || "design-file" });
}

export default function RenderDesignPage() {
  const client = useQueryClient();
  const { session } = useSession();
  const userId = session?.id;
  const [q, setQ] = useState("");
  const [fieldKey, setFieldKey] = useState(RENDER_FIELD);
  const [designFilter, setDesignFilter] = useState("");
  const [downloading, setDownloading] = useState("");
  const [approving, setApproving] = useState("");
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const fieldsQuery = useQuery({
    queryKey: ["render-form-fields", userId],
    queryFn: () => api<{ data: FieldOption[] }>("/documents/form-fields"),
    enabled: Boolean(userId),
  });
  const showingRenders = fieldKey === RENDER_FIELD;
  const query = useQuery({
    queryKey: showingRenders ? ["renders-3d", userId] : ["render-field", userId, fieldKey],
    queryFn: () =>
      showingRenders
        ? api<{ data: DesignRow[]; unreadCount?: number }>("/documents/renders-3d")
        : api<{ data: DesignRow[]; field: FieldOption }>(`/documents/form-fields/${encodeURIComponent(fieldKey)}`),
    enabled: Boolean(userId),
  });
  const selectedField = fieldsQuery.data?.data.find((field) => field.key === fieldKey);
  const fileField = showingRenders || selectedField?.file !== false;
  const valueLabel = fileField ? "File" : "Answer";
  const dateLabel = fileField ? "Uploaded" : "Updated";
  const standRows = useMemo(() => {
    const expanded = expandRowsByStand(
      [...(query.data?.data ?? [])].sort(newestFirst),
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
    }));
    return fileField ? groupStandFileRows(expanded) : collapseDuplicateStandSponsor(expanded).map((row) => ({ ...row, files: [row] }));
  }, [query.data?.data, fileField]);
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return standRows.filter((row) => {
      if (showingRenders && designFilter === "approved" && !row.designApproved) return false;
      if (showingRenders && designFilter === "waiting" && row.designApproved) return false;
      if (!needle) return true;
      return [
        row.vendor.companyName,
        row.vendor.contactName,
        row.vendor.email,
        row.vendor.phone,
        row.stand.standNumber,
        row.stand.sponsorCompanyName,
        row.filename,
        row.value,
        ...row.files.flatMap((file) => [file.filename, file.value]),
        row.status,
        row.designApproved ? "approved" : "waiting",
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [standRows, q, showingRenders, designFilter]);
  const rows = usePagedRows(filtered, `${fieldKey}:${q}:${showingRenders ? designFilter : ""}`);
  const standCount = uniqueStandCount(standRows.filter((row) => !row.previous));
  const previousCount = uniqueStandCount(standRows.filter((row) => row.previous));
  const unreadCount = showingRenders ? standRows.filter((row) => row.unread).length : 0;

  async function refreshUnread() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["renders-3d"] }),
      client.invalidateQueries({ queryKey: ["renders-3d", "unread-count"] }),
      client.invalidateQueries({ queryKey: ["render-field"] }),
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

  async function setDesignApproval(files: DesignRow[], approved: boolean) {
    setError("");
    setNotice("");
    setApproving(files[0]?.id || "");
    try {
      const seen = new Set<string>();
      for (const file of files) {
        const assignmentKey = file.assignmentId || file.id;
        if (seen.has(assignmentKey)) continue;
        seen.add(assignmentKey);
        await api(`/documents/renders-3d/${file.id}/${approved ? "approve" : "unapprove"}`, { method: "POST" });
      }
      setNotice(approved ? "Design approved. The form status is unchanged." : "Design approval removed.");
      await Promise.all([
        client.invalidateQueries({ queryKey: ["renders-3d"] }),
        client.invalidateQueries({ queryKey: ["renders-3d", "approved"] }),
      ]);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : approved ? "Could not approve this design." : "Could not remove this design approval.");
    } finally {
      setApproving("");
    }
  }

  async function downloadFile(row: DesignRow, stand: DesignRow["stand"]) {
    setError("");
    setDownloading(row.id);
    try {
      await download(`/documents/${row.id}/content?disposition=attachment&${standNamingQuery(stand)}`, standDownloadName(row, stand));
      await refreshUnread();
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
        designReceived: row.designApproved || /SUBMITTED|APPROVED|CORRECTION|REJECTED|RESUBMITTED/.test(row.status || "") ? "YES" : "",
        status: row.status || "",
        designStatus: showingRenders ? (row.previous ? "Previous design" : row.designApproved ? "Approved" : "Waiting for design approval") : "",
        created: formatDate(uploadedAt(row)),
        value: row.files.map((file) => file.value || file.filename || "").filter(Boolean).join("; ") || row.value || row.filename || "",
        link:
          fileField && row.id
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
          { key: "designReceived", title: "Design received" },
          { key: "status", title: "Status" },
          ...(showingRenders ? [{ key: "designStatus", title: "Design approval" }] : []),
          { key: "created", title: dateLabel },
          { key: "value", title: valueLabel },
          ...(fileField ? [{ key: "link", title: "File link" }] : []),
        ],
        `render-design-${fieldKey}-${stamp}.xlsx`,
        selectedField?.label || "Render design",
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not export the rows on screen.");
    } finally {
      setExporting(false);
    }
  }

  const fieldOptions = fieldsQuery.data?.data ?? [{ key: RENDER_FIELD, label: "3D Renders", type: "files", file: true }];

  return (
    <div>
      <PageHeader
        title="Render design"
        description={
          showingRenders
            ? unreadCount
              ? `${standCount} stand${standCount === 1 ? "" : "s"} with a render, counted once · ${unreadCount} unread for you.${previousCount ? ` ${previousCount} stand${previousCount === 1 ? "" : "s"} with a previous design after the field was emptied.` : ""} Approve a design without approving the rest of the form.`
              : `${standCount} stand${standCount === 1 ? "" : "s"} with a render, counted once.${previousCount ? ` ${previousCount} stand${previousCount === 1 ? "" : "s"} with a previous design after the field was emptied.` : ""} Approve a design on its own; form approval stays separate.`
            : `${selectedField?.label || "Selected field"} answers and uploads. Each stand is listed once. Choose 3D Renders to return to the design files.`
        }
        actions={
          <Button onClick={() => void exportVisible()} disabled={exporting || filtered.length === 0} title="Download the rows currently shown after the field, design, and search filters">
            <Download size={14} aria-hidden />
            {exporting ? "Preparing…" : "Export"}
          </Button>
        }
      />
      <ErrorNote className="mb-3" message={error || (query.isError ? "Could not load this form field." : "") || (fieldsQuery.isError ? "Could not load the form fields." : "")} />
      {notice ? <p className="mb-3 text-sm text-[var(--success)]">{notice}</p> : null}
      {query.isLoading ? <LoadingState label="Loading…" description={showingRenders ? "Fetching 3D render uploads." : "Fetching the selected form field."} /> : null}
      <FilterBar>
        <select
          className={`${inputClass} sm:max-w-sm`}
          value={fieldKey}
          onChange={(event) => setFieldKey(event.target.value)}
          aria-label="Form field"
        >
          {fieldOptions.map((field) => (
            <option key={field.key} value={field.key}>
              {field.label}
            </option>
          ))}
        </select>
        {showingRenders ? (
          <select
            className={`${inputClass} sm:max-w-[180px]`}
            aria-label="Design approval"
            value={designFilter}
            onChange={(event) => setDesignFilter(event.target.value)}
          >
            <option value="">All designs</option>
            <option value="approved">Approved</option>
            <option value="waiting">Waiting</option>
          </select>
        ) : null}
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
              {showingRenders ? <th>Design</th> : null}
              <th>{valueLabel}</th>
              <th>{dateLabel}</th>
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
                {showingRenders ? (
                  <td data-label="Design">
                    <Badge tone={row.previous ? "neutral" : row.designApproved ? "success" : "warning"}>{row.previous ? "Previous" : row.designApproved ? "Approved" : "Waiting"}</Badge>
                  </td>
                ) : null}
                <td data-label={valueLabel}>
                  <div className="grid max-w-[18rem] gap-1">
                    {row.files.map((file) => (
                      <span key={file.id} className="block truncate" title={file.value || file.filename || undefined}>
                        {file.value || file.filename || "—"}
                      </span>
                    ))}
                  </div>
                </td>
                <td data-label={dateLabel} className="whitespace-nowrap">
                  {formatDate(uploadedAt(row))}
                </td>
                <td data-label="Action" className="sm:text-right">
                  {fileField ? (
                    <div className="grid gap-2">
                      {row.files.map((file) => (
                        <span key={file.id} className="inline-flex flex-wrap items-center justify-end gap-2">
                          <FileLink
                            documentId={file.id}
                            filename={row.files.length > 1 ? `View ${file.filename || "file"}` : "View"}
                            onOpen={() => void markOpened(file.id)}
                            downloadAs={{ query: standNamingQuery(row.stand), filename: standDownloadName(file, row.stand) }}
                          />
                          <Button size="sm" disabled={downloading === file.id} onClick={() => void downloadFile(file, row.stand)}>
                            {downloading === file.id ? "Preparing…" : "Download"}
                          </Button>
                        </span>
                      ))}
                      {showingRenders && !row.previous ? (
                        <Button
                          size="sm"
                          disabled={approving === row.id}
                          onClick={() => void setDesignApproval(row.files, !row.designApproved)}
                        >
                          {approving === row.id ? "Saving…" : row.designApproved ? "Unapprove" : "Approve"}
                        </Button>
                      ) : null}
                    </div>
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
          {showingRenders
            ? q.trim() || designFilter
              ? "No 3D render designs match this filter."
              : "No 3D / design render files have been uploaded yet."
            : q.trim()
              ? "No contractors match this search."
              : "No contractors have data in this form field yet."}
        </p>
      ) : null}
    </div>
  );
}
