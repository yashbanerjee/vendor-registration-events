"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import Link from "next/link";
import { useMemo, useState } from "react";
import { materialSpecificationDownloadFilename } from "@vmp/shared";
import { ApiError, api, download } from "@/lib/api";
import { collapseDuplicateStandSponsor, expandRowsByStand } from "@/lib/stands";
import { formatDate } from "@/lib/utils";
import { downloadXlsx } from "@/lib/xlsx-download";
import { useSession } from "@/components/providers";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, Field, FilterBar, LoadingState, Modal, ModalActions, PageHeader, StatCard, StatGrid, inputClass, textareaClass } from "@/components/ui";

type Attachment = { id: string; filename: string; mimeType: string };

type MaterialRow = {
  id: string | null;
  vendorId: string;
  unread?: boolean;
  status: string;
  filename: string;
  adminNote: string;
  uploadedAt: string | null;
  attachments: Attachment[];
  vendor: {
    id: string;
    companyName: string;
    contactName: string;
    email: string;
    phone: string;
    standNumber: string;
    sponsorCompanyName: string;
    stands?: { standNumber: string; sponsorCompanyName: string }[];
  };
};

function statusLabel(status: string) {
  if (status === "SUBMITTED") return "Submitted";
  if (status === "REUPLOAD") return "Please upload again";
  return "Not submitted";
}

function statusClass(status: string) {
  if (status === "SUBMITTED") return "text-[var(--success)]";
  if (status === "REUPLOAD") return "text-[var(--badge-warning-fg)]";
  return "text-muted";
}

export default function MaterialSpecificationPage() {
  const client = useQueryClient();
  const { session } = useSession();
  const userId = session?.id;
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [downloading, setDownloading] = useState("");
  const [exporting, setExporting] = useState(false);
  const [target, setTarget] = useState<MaterialRow | null>(null);
  const [note, setNote] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);

  const query = useQuery({
    queryKey: ["material-specifications", userId],
    queryFn: () => api<{ data: MaterialRow[]; unreadCount?: number }>("/material-specifications"),
    enabled: Boolean(userId),
  });

  const submittedRows = useMemo(
    () =>
      (query.data?.data ?? [])
        .filter((row) => row.status === "SUBMITTED" || row.status === "REUPLOAD")
        .sort((left, right) => {
          const leftAt = new Date(left.uploadedAt || 0).getTime();
          const rightAt = new Date(right.uploadedAt || 0).getTime();
          return rightAt - leftAt;
        }),
    [query.data?.data],
  );

  const standRows = useMemo(
    () =>
      collapseDuplicateStandSponsor(
        expandRowsByStand(
          submittedRows,
          (row) => ({
            standNumber: row.vendor.standNumber,
            sponsorCompanyName: row.vendor.sponsorCompanyName,
            stands: row.vendor.stands,
          }),
          (row, stand, index) => `${row.vendorId}:${stand.standNumber}:${index}`,
        ),
      ),
    [submittedRows],
  );

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return standRows.filter((row) => {
      if (status && row.status !== status) return false;
      if (!needle) return true;
      return [row.vendor.companyName, row.vendor.contactName, row.vendor.email, row.vendor.phone, row.standNumber, row.sponsorCompanyName, row.filename, row.status]
        .join(" ")
        .toLowerCase()
        .includes(needle);
    });
  }, [standRows, q, status]);

  const rows = usePagedRows(filtered, `${q}:${status}`);
  const submitted = submittedRows.filter((row) => row.status === "SUBMITTED").length;
  const reupload = submittedRows.filter((row) => row.status === "REUPLOAD").length;
  const unreadCount = query.data?.unreadCount ?? submittedRows.filter((row) => row.unread).length;

  async function refresh() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["material-specifications"] }),
      client.invalidateQueries({ queryKey: ["material-specifications", "unread-count"] }),
    ]);
  }

  async function openFile(row: MaterialRow & { standNumber?: string; sponsorCompanyName?: string }, inline: boolean) {
    if (!row.id || !row.filename) return;
    setError("");
    setDownloading(row.id);
    try {
      const stand = row.standNumber || row.vendor.stands?.[0]?.standNumber || row.vendor.standNumber;
      const sponsor = row.sponsorCompanyName || row.vendor.stands?.[0]?.sponsorCompanyName || row.vendor.sponsorCompanyName;
      const standQuery = stand ? `&stand=${encodeURIComponent(stand)}` : "";
      if (inline) {
        await api(`/material-specifications/${row.id}/read`, { method: "POST" });
        window.open(`/api/v1/material-specifications/${row.id}/file${stand ? `?stand=${encodeURIComponent(stand)}` : ""}`, "_blank", "noopener,noreferrer");
        await refresh();
      } else {
        await download(
          `/material-specifications/${row.id}/file?disposition=attachment${standQuery}`,
          materialSpecificationDownloadFilename({
            sponsor,
            stand,
            company: row.vendor.companyName,
            filename: row.filename,
          }),
        );
        await refresh();
      }
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not open this file.");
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
        company: row.vendor.companyName || "",
        contact: row.vendor.contactName || "",
        email: row.vendor.email || "",
        phone: row.vendor.phone || "",
        stand: row.standNumber || "",
        sponsor: row.sponsorCompanyName || "",
        status: statusLabel(row.status),
        file: row.filename || "",
        uploaded: row.uploadedAt ? formatDate(row.uploadedAt) : "",
        link: row.id
          ? {
              text: "Download",
              hyperlink: `${origin}/api/v1/material-specifications/${row.id}/file?disposition=attachment${row.standNumber ? `&stand=${encodeURIComponent(row.standNumber)}` : ""}`,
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
          { key: "status", title: "Status" },
          { key: "file", title: "File" },
          { key: "uploaded", title: "Uploaded" },
          { key: "link", title: "Download" },
        ],
        `material-specifications-${stamp}.xlsx`,
        "Material Specifications",
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "Could not export the material specifications.");
    } finally {
      setExporting(false);
    }
  }

  async function sendAgain() {
    if (!target?.id) return;
    setError("");
    setNotice("");
    if (!note.trim()) {
      setError("Write the message the contractor should see.");
      return;
    }
    setSending(true);
    try {
      const body = new FormData();
      body.set("note", note.trim());
      for (const file of files) body.append("files", file);
      await api(`/material-specifications/${target.id}/reupload`, { method: "POST", body });
      setTarget(null);
      setNote("");
      setFiles([]);
      setNotice(`Upload request sent to ${target.vendor.email}.`);
      await refresh();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Could not ask for a new upload.");
    } finally {
      setSending(false);
    }
  }

  return (
    <div>
      <PageHeader
        title="Material Specification"
        description="Contractors who uploaded a material specification sheet. Ask for a new upload with a note and reference files when the sheet needs to be corrected."
        actions={
          <Button onClick={() => void exportVisible()} disabled={exporting || filtered.length === 0} title="Download the submitted material specifications currently shown">
            <Download size={14} aria-hidden />
            {exporting ? "Preparing…" : "Export"}
          </Button>
        }
      />
      <StatGrid>
        <StatCard label="Submitted" value={submitted} />
        <StatCard label="Please upload again" value={reupload} />
        <StatCard label="Unread" value={unreadCount} hint="For your account" />
      </StatGrid>
      <FilterBar className="mt-3">
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search contractor, stand, sponsor, or file"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          aria-label="Search material specifications"
        />
        <select className={`${inputClass} sm:max-w-[200px]`} aria-label="Status" value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option>
          <option value="SUBMITTED">Submitted</option>
          <option value="REUPLOAD">Please upload again</option>
        </select>
      </FilterBar>
      <ErrorNote className="mb-3" message={error || (query.isError ? "Could not load material specifications." : "")} />
      {notice ? <p className="mb-3 text-sm text-[var(--success)]">{notice}</p> : null}
      {query.isLoading ? <LoadingState label="Loading material specifications…" description="Fetching contractor uploads." /> : null}
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Contractor company name</th>
              <th>Contractor name</th>
              <th>Email</th>
              <th>Mobile number</th>
              <th>Stand number</th>
              <th>Sponsor name</th>
              <th>Status</th>
              <th>File</th>
              <th>Uploaded</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {rows.rows.map((row) => (
              <tr key={row.rowKey} className={row.unread ? "bg-[var(--badge-info-bg)] font-semibold" : undefined}>
                <td data-label="Contractor company name">
                  <span className="inline-flex items-center gap-2">
                    {row.unread ? <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-brand" aria-label="Unread" /> : null}
                    <Link className="font-medium underline" href={`/admin/vendors/${row.vendor.id}`}>
                      {row.vendor.companyName}
                    </Link>
                  </span>
                </td>
                <td data-label="Contractor name">{row.vendor.contactName || "—"}</td>
                <td data-label="Email">
                  <span className="block max-w-[16rem] truncate" title={row.vendor.email || undefined}>
                    {row.vendor.email || "—"}
                  </span>
                </td>
                <td data-label="Mobile number">{row.vendor.phone || "—"}</td>
                <td data-label="Stand number">{row.standNumber || "—"}</td>
                <td data-label="Sponsor name">{row.sponsorCompanyName || "—"}</td>
                <td data-label="Status">
                  <span className={statusClass(row.status)}>{statusLabel(row.status)}</span>
                </td>
                <td data-label="File">
                  <span className="block max-w-[16rem] truncate" title={row.filename || undefined}>
                    {row.filename || "—"}
                  </span>
                </td>
                <td data-label="Uploaded" className="whitespace-nowrap">
                  {row.uploadedAt ? formatDate(row.uploadedAt) : "—"}
                </td>
                <td data-label="Action">
                  <div className="flex flex-wrap gap-2">
                    {row.id && row.filename ? (
                      <>
                        <Button size="sm" disabled={downloading === row.id} onClick={() => void openFile(row, true)}>
                          View
                        </Button>
                        <Button size="sm" disabled={downloading === row.id} onClick={() => void openFile(row, false)}>
                          Download
                        </Button>
                      </>
                    ) : null}
                    {row.id && row.filename && row.status !== "AWAITING" ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => {
                          setTarget(row);
                          setNote(row.adminNote || "");
                          setFiles([]);
                          setError("");
                        }}
                      >
                        Request again
                      </Button>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={rows.page} pageCount={rows.pageCount} total={rows.total} rangeStart={rows.rangeStart} rangeEnd={rows.rangeEnd} onPage={rows.setPage} />
      {!query.isLoading && rows.total === 0 ? <p className="text-sm text-muted sm:mt-3">No submitted material specifications match this search.</p> : null}

      <Modal open={Boolean(target)} title="Request material specification again" onClose={() => setTarget(null)} width="w-[min(616px,calc(100%-1.5rem))]">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void sendAgain();
          }}
        >
          <p className="text-sm leading-6 text-muted">
            {target?.vendor.companyName} will receive this message and any reference files. They can then upload a new PDF file.
          </p>
          <Field label="Message">
            <textarea className={textareaClass} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Explain what needs to be corrected." required />
          </Field>
          <Field label="Reference files" hint="Images, video, PDF, Word, or Excel. Up to 8 files.">
            <input
              className={inputClass}
              type="file"
              multiple
              accept="image/*,video/mp4,video/webm,video/quicktime,.pdf,.doc,.docx,.xls,.xlsx"
              onChange={(event) => setFiles(Array.from(event.target.files ?? []).slice(0, 8))}
            />
          </Field>
          {files.length ? (
            <ul className="grid gap-1 text-xs text-muted">
              {files.map((file) => (
                <li key={`${file.name}-${file.size}`}>{file.name}</li>
              ))}
            </ul>
          ) : null}
          {target?.attachments.length ? (
            <p className="text-xs text-muted">Sending again replaces the previous reference files.</p>
          ) : null}
          <ModalActions>
            <Button type="button" variant="secondary" onClick={() => setTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={sending}>
              {sending ? "Sending…" : "Send request"}
            </Button>
          </ModalActions>
        </form>
      </Modal>
    </div>
  );
}
