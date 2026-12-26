"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { ApiError, api, download } from "@/lib/api";
import { expandRowsByStand } from "@/lib/stands";
import { formatDate, latestActivityAt, wasUpdatedAfter } from "@/lib/utils";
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
  assignmentId: string | null;
  designApproved?: boolean;
  designApprovedAt?: string | null;
  vendor: { id: string; companyName: string; contactName: string; email: string; phone: string };
  stand: { standNumber: string; sponsorCompanyName: string };
  stands?: { standNumber: string; sponsorCompanyName: string }[];
};

const RENDER_FIELD = "renders_3d";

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
  const unreadCount = showingRenders
    ? (query.data && "unreadCount" in query.data ? query.data.unreadCount : undefined) ?? query.data?.data.filter((row) => row.unread).length ?? 0
    : 0;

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

  async function setDesignApproval(row: DesignRow, approved: boolean) {
    setError("");
    setNotice("");
    setApproving(row.id);
    try {
      await api(`/documents/renders-3d/${row.id}/${approved ? "approve" : "unapprove"}`, { method: "POST" });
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

  async function downloadFile(row: DesignRow) {
    setError("");
    setDownloading(row.id);
    try {
      await download(`/documents/${row.id}/content?disposition=attachment`, row.filename || "design-file");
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
        designReceived: /SUBMITTED|APPROVED|CORRECTION|REJECTED|RESUBMITTED/.test(row.status || "") ? "YES" : "",
        status: row.status || "",
        designStatus: showingRenders ? (row.designApproved ? "Approved" : "Waiting for design approval") : "",
        created: formatDate(latestActivityAt(row)),
        value: row.value || row.filename || "",
        link:
          fileField && row.id
            ? {
                text: "Download",
                hyperlink: `${origin}/api/v1/documents/${row.id}/content?disposition=attachment`,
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
          { key: "created", title: "Created" },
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
              ? `${unreadCount} unread for you · Approve a design without approving the rest of the form. Open or download marks checked only for your account.`
              : "3D / design files uploaded by contractors. Approve a design on its own; form approval stays separate."
            : `${selectedField?.label || "Selected field"} answers and uploads. Choose 3D Renders to return to the design files.`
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
                {showingRenders ? (
                  <td data-label="Design">
                    <Badge tone={row.designApproved ? "success" : "warning"}>{row.designApproved ? "Approved" : "Waiting"}</Badge>
                  </td>
                ) : null}
                <td data-label={valueLabel}>
                  <span className="block max-w-[16rem] truncate" title={row.value || row.filename || undefined}>
                    {row.value || row.filename || "—"}
                  </span>
                </td>
                <td data-label="Created" className="whitespace-nowrap">
                  <span className="block">{formatDate(latestActivityAt(row))}</span>
                  {wasUpdatedAfter(row.createdAt, row.updatedAt) ? (
                    <span className="block text-xs font-normal text-muted">Updated</span>
                  ) : null}
                </td>
                <td data-label="Action" className="sm:text-right">
                  {fileField ? (
                    <>
                      <span className="mr-3 inline-block align-middle">
                        <FileLink documentId={row.id} filename="View" onOpen={() => void markOpened(row.id)} />
                      </span>
                      <Button size="sm" className="mr-3" disabled={downloading === row.id} onClick={() => void downloadFile(row)}>
                        {downloading === row.id ? "Preparing…" : "Download"}
                      </Button>
                      {showingRenders ? (
                        <Button
                          size="sm"
                          disabled={approving === row.id}
                          onClick={() => void setDesignApproval(row, !row.designApproved)}
                        >
                          {approving === row.id ? "Saving…" : row.designApproved ? "Unapprove" : "Approve"}
                        </Button>
                      ) : null}
                    </>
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
