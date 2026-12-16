"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { powerOrderDownloadFilename } from "@vmp/shared";
import { api, download } from "@/lib/api";
import { formatDate } from "@/lib/utils";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, FilterBar, LoadingState, PageHeader, StatusBadge, inputClass } from "@/components/ui";

type StandOption = {
  standNumber: string;
  sponsorCompanyName: string;
};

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
    stands?: StandOption[];
  };
};

type FormBlock = {
  id: string;
  name: string;
  filename: string;
  exhibition: { id: string; name: string };
  returns: ReturnRow[];
};

type PowerOrderRow = ReturnRow & {
  formId: string;
  formName: string;
  exhibitionName: string;
  standNumber: string;
  sponsorCompanyName: string;
  rowKey: string;
};

function standOptionsFor(row: ReturnRow): StandOption[] {
  const stands = (row.vendor.stands ?? []).filter(
    (stand) => stand.standNumber.trim() || stand.sponsorCompanyName.trim(),
  );
  if (stands.length) return stands;

  const standParts = (row.vendor.standNumber || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const sponsorParts = (row.vendor.sponsorCompanyName || "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  if (standParts.length > 1) {
    return standParts.map((standNumber, index) => ({
      standNumber,
      sponsorCompanyName: sponsorParts[index] || sponsorParts[0] || "",
    }));
  }

  return [
    {
      standNumber: row.vendor.standNumber || "",
      sponsorCompanyName: row.vendor.sponsorCompanyName || "",
    },
  ];
}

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
        form.returns.flatMap((row) => {
          const stands = standOptionsFor(row);
          return stands.map((stand, index): PowerOrderRow => ({
            ...row,
            formId: form.id,
            formName: form.name,
            exhibitionName: form.exhibition.name,
            standNumber: stand.standNumber,
            sponsorCompanyName: stand.sponsorCompanyName,
            rowKey: `${row.id}:${stand.standNumber || index}`,
          }));
        }),
      ),
    [activeForms],
  );
  const filtered = rows.filter((row) => {
    const haystack = [
      row.vendor.companyName,
      row.vendor.email,
      row.vendor.contactName,
      row.vendor.reference,
      row.standNumber,
      row.sponsorCompanyName,
      row.formName,
      row.filename,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (q.trim() && !haystack.includes(q.trim().toLowerCase())) return false;
    if (status && row.status !== status) return false;
    return true;
  });
  const page = usePagedRows(filtered, `${q}|${status}`);
  const sentCount = filtered.filter((row) => row.status === "SUBMITTED").length;

  async function downloadPdf(row: PowerOrderRow) {
    if (!row.filename) return;
    setDownloading(row.rowKey);
    try {
      const filename = powerOrderDownloadFilename({
        sponsor: row.sponsorCompanyName,
        stand: row.standNumber,
        contractor: row.vendor.contactName || row.vendor.companyName,
        filename: row.filename,
      });
      await download(`/pdf-returns/${row.id}/file?disposition=attachment`, filename);
    } finally {
      setDownloading("");
    }
  }

  return (
    <div>
      <PageHeader
        title="Power order PDFs"
        description="Filled Electrical Power Supply Order PDFs uploaded by contractors. Contractors with several stands appear once per stand. Download each file from the list."
      />
      <FilterBar>
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search contractor, email, stand, or sponsor"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          aria-label="Search power orders"
        />
        <select
          className={`${inputClass} sm:max-w-[180px]`}
          aria-label="Status"
          value={status}
          onChange={(event) => setStatus(event.target.value)}
        >
          <option value="">All statuses</option>
          <option value="SUBMITTED">Sent</option>
          <option value="AWAITING">Not sent</option>
          <option value="REUPLOAD">Please upload again</option>
          <option value="READY">Ready to send</option>
        </select>
      </FilterBar>
      <p className="mb-3 text-sm text-muted">
        {sentCount} sent · {filtered.length - sentCount} not sent · {filtered.length} total
      </p>
      <ErrorNote className="mb-3" message={query.isError ? "Could not load uploaded PDFs." : ""} />
      {query.isLoading ? <LoadingState label="Loading uploaded PDFs…" description="Fetching contractor returns." /> : null}
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Contractor</th>
              <th>Stand</th>
              <th>Sponsor</th>
              <th>Status</th>
              <th>Submitted</th>
              <th>File</th>
              <th aria-label="Download" />
            </tr>
          </thead>
          <tbody>
            {page.rows.map((row) => (
              <tr key={row.rowKey}>
                <td>
                  <Link className="font-medium underline" href={`/admin/vendors/${row.vendor.id}`}>
                    {row.vendor.companyName}
                  </Link>
                  <p
                    className="truncate text-xs font-normal text-muted sm:max-w-xs"
                    title={`${row.vendor.contactName} · ${row.vendor.email}`}
                  >
                    {row.vendor.contactName} · {row.vendor.email}
                  </p>
                </td>
                <td data-label="Stand">{row.standNumber || "—"}</td>
                <td data-label="Sponsor">{row.sponsorCompanyName || "—"}</td>
                <td data-label="Status">
                  <StatusBadge status={row.status} />
                </td>
                <td data-label="Submitted" className="whitespace-nowrap">
                  {row.submittedAt ? formatDate(row.submittedAt) : row.uploadedAt ? formatDate(row.uploadedAt) : "—"}
                </td>
                <td data-label="File">
                  <span className="block max-w-[14rem] truncate text-sm" title={row.filename || undefined}>
                    {row.filename || "—"}
                  </span>
                </td>
                <td data-label="Download" className="sm:text-right">
                  {row.filename ? (
                    <Button size="sm" disabled={downloading === row.rowKey} onClick={() => void downloadPdf(row)}>
                      {downloading === row.rowKey ? "Preparing…" : "Download"}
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
      <Pager
        page={page.page}
        pageCount={page.pageCount}
        total={page.total}
        rangeStart={page.rangeStart}
        rangeEnd={page.rangeEnd}
        onPage={page.setPage}
      />
      {!query.isLoading && page.total === 0 ? <p className="text-sm text-muted sm:mt-3">No PDF returns yet.</p> : null}
    </div>
  );
}
