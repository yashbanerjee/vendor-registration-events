"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { api, download } from "@/lib/api";
import { formatDate } from "@/lib/utils";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, FilterBar, LoadingState, PageHeader, StatusBadge, inputClass } from "@/components/ui";

type ReturnRow = {
  id: string;
  status: string;
  filename: string;
  uploadedAt: string | null;
  submittedAt: string | null;
  vendor: {
    id: string;
    reference: string;
    companyName: string;
    contactName: string;
    email: string;
    standNumber: string;
    sponsorCompanyName: string;
  };
};

type FormBlock = {
  id: string;
  name: string;
  filename: string;
  exhibition: { id: string; name: string };
  returns: ReturnRow[];
};

export default function PowerOrdersPage() {
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [downloading, setDownloading] = useState("");
  const query = useQuery({
    queryKey: ["pdf-form-returns"],
    queryFn: () => api<{ data: { forms: FormBlock[] } }>("/pdf-form-returns"),
  });
  const forms = query.data?.data.forms ?? [];
  const powerForms = forms.filter((form) => /power|electrical/i.test(form.name));
  const activeForms = powerForms.length ? powerForms : forms;
  const rows = useMemo(
    () =>
      activeForms.flatMap((form) =>
        form.returns.map((row) => ({
          ...row,
          formId: form.id,
          formName: form.name,
          exhibitionName: form.exhibition.name,
        })),
      ),
    [activeForms],
  );
  const filtered = rows.filter((row) => {
    const haystack = [
      row.vendor.companyName,
      row.vendor.email,
      row.vendor.contactName,
      row.vendor.standNumber,
      row.vendor.sponsorCompanyName,
      row.formName,
    ]
      .join(" ")
      .toLowerCase();
    if (q.trim() && !haystack.includes(q.trim().toLowerCase())) return false;
    if (status && row.status !== status) return false;
    return true;
  });
  const page = usePagedRows(filtered, `${q}|${status}`);

  async function downloadPdf(row: (typeof filtered)[number]) {
    if (!row.filename) return;
    setDownloading(row.id);
    try {
      await download(`/pdf-returns/${row.id}/file?disposition=attachment`, row.filename || "filled.pdf");
    } finally {
      setDownloading("");
    }
  }

  return (
    <div>
      <PageHeader
        title="Power order PDFs"
        description="Uploaded Electrical Power Supply Order forms from contractors. Download each filled PDF from the list."
      />
      <FilterBar>
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search contractor, email, stand, or sponsor"
          value={q}
          onChange={(event) => setQ(event.target.value)}
        />
        <select className={inputClass} value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">All statuses</option>
          <option value="SUBMITTED">Submitted</option>
          <option value="AWAITING">Awaiting</option>
          <option value="REUPLOAD">Re-upload</option>
          <option value="READY">Ready</option>
        </select>
      </FilterBar>
      <ErrorNote className="mb-3" message={query.isError ? "Could not load uploaded PDFs." : ""} />
      {query.isLoading ? <LoadingState label="Loading uploaded PDFs…" description="Fetching contractor returns." /> : null}
      <div className="brand-table-wrap">
        <table className="brand-table">
          <thead>
            <tr>
              <th>Contractor</th>
              <th>Email</th>
              <th>Stand</th>
              <th>Sponsor / Exhibitor</th>
              <th>Status</th>
              <th>Submitted</th>
              <th className="sm:text-right">PDF</th>
            </tr>
          </thead>
          <tbody>
            {page.rows.map((row) => (
              <tr key={row.id}>
                <td data-label="Contractor">
                  <div className="font-medium">{row.vendor.companyName}</div>
                  <div className="text-xs text-muted">{row.vendor.reference} · {row.vendor.contactName}</div>
                </td>
                <td data-label="Email">{row.vendor.email}</td>
                <td data-label="Stand">{row.vendor.standNumber || "—"}</td>
                <td data-label="Sponsor / Exhibitor">{row.vendor.sponsorCompanyName || "—"}</td>
                <td data-label="Status"><StatusBadge status={row.status} /></td>
                <td data-label="Submitted">{row.submittedAt ? formatDate(row.submittedAt) : "—"}</td>
                <td data-label="PDF" className="sm:text-right">
                  {row.filename ? (
                    <Button size="sm" disabled={downloading === row.id} onClick={() => void downloadPdf(row)}>
                      {downloading === row.id ? "Preparing…" : "Download"}
                    </Button>
                  ) : (
                    <span className="text-sm text-muted">Not uploaded</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={page.page} pageCount={page.pageCount} total={page.total} rangeStart={page.rangeStart} rangeEnd={page.rangeEnd} onPage={page.setPage} />
      {!query.isLoading && page.total === 0 ? <p className="mt-3 text-sm text-muted">No PDF returns yet.</p> : null}
    </div>
  );
}
