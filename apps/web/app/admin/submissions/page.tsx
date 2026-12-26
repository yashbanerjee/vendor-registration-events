"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { api } from "@/lib/api";
import { collapseDuplicateStandSponsor, expandRowsByStand } from "@/lib/stands";
import { formatDate } from "@/lib/utils";
import { Pager, usePagedRows } from "@/components/pager";
import { Badge, ErrorNote, FilterBar, LoadingState, PageHeader, StatusBadge, inputClass } from "@/components/ui";

type FieldFill = { id: string; label: string; filled: boolean };
type ElectricalAnswer = { key: string; label: string; value: string };
type SubmissionRow = {
  id: string | null;
  status: string;
  submitted: boolean;
  submittedAt: string | null;
  standNumber?: string;
  sponsorCompanyName?: string;
  stands?: { standNumber: string; sponsorCompanyName: string }[];
  electrical?: ElectricalAnswer[];
  vendor: { id: string; reference: string; companyName: string; contactName: string; email: string };
  exhibition: { id: string; name: string } | null;
  form: { versionId: string; name: string; versionNumber: number } | null;
  fields: FieldFill[];
  filledCount: number;
  fieldCount: number;
};

function electricalOrderValue(row: SubmissionRow) {
  return row.electrical?.find((item) => item.key === "electrical_power_order_form" || item.key === "electrical_order_form")?.value?.trim() || "—";
}

export default function SubmissionsPage() {
  const [q, setQ] = useState("");
  const [state, setState] = useState("");
  const [fieldId, setFieldId] = useState("");
  const [fieldState, setFieldState] = useState("");
  const query = useQuery({ queryKey: ["submissions"], queryFn: () => api<{ data: SubmissionRow[] }>("/submissions") });
  const rows = useMemo(
    () =>
      expandRowsByStand(
        [...(query.data?.data ?? [])].sort((left, right) => {
          const leftAt = new Date(left.submittedAt || 0).getTime();
          const rightAt = new Date(right.submittedAt || 0).getTime();
          if (leftAt !== rightAt) return rightAt - leftAt;
          return left.vendor.companyName.localeCompare(right.vendor.companyName);
        }),
        (row) => ({
          standNumber: row.standNumber,
          sponsorCompanyName: row.sponsorCompanyName,
          stands: row.stands,
        }),
        (row, stand, index) => `${row.id ?? row.vendor.id}:${stand.standNumber}:${index}`,
      ),
    [query.data?.data],
  );
  const uniqueRows = useMemo(() => collapseDuplicateStandSponsor(rows), [rows]);
  const fields = useMemo(() => {
    const seen = new Map<string, string>();
    for (const row of uniqueRows) {
      for (const field of row.fields) seen.set(field.id, field.label);
    }
    return [...seen].sort((left, right) => left[1].localeCompare(right[1]));
  }, [uniqueRows]);
  const filtered = uniqueRows.filter((row) => {
    const haystack = [
      row.vendor.companyName,
      row.vendor.email,
      row.vendor.contactName,
      row.vendor.reference,
      row.standNumber,
      row.sponsorCompanyName,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (q.trim() && !haystack.includes(q.trim().toLowerCase())) return false;
    if (state === "submitted" && !row.submitted) return false;
    if (state === "missing" && row.submitted) return false;
    if (fieldId) {
      const field = row.fields.find((item) => item.id === fieldId);
      if (!field) return false;
      if (fieldState === "filled" && !field.filled) return false;
      if (fieldState === "empty" && field.filled) return false;
    }
    return true;
  });
  const page = usePagedRows(filtered, `${q}|${state}|${fieldId}|${fieldState}`);
  const submittedCount = filtered.filter((row) => row.submitted).length;

  return (
    <div>
      <PageHeader title="Submissions" description="See which vendors have sent their form, which have not, and which fields are filled in." />
      <FilterBar>
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search vendor, stand, sponsor, or email"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          aria-label="Search submissions"
        />
        <select className={`${inputClass} sm:max-w-[180px]`} aria-label="Submission" value={state} onChange={(event) => setState(event.target.value)}>
          <option value="">All vendors</option>
          <option value="submitted">Submitted</option>
          <option value="missing">Not submitted</option>
        </select>
        <select
          className={`${inputClass} sm:max-w-xs`}
          aria-label="Form field"
          value={fieldId}
          onChange={(event) => {
            setFieldId(event.target.value);
            if (!event.target.value) setFieldState("");
          }}
        >
          <option value="">All fields</option>
          {fields.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
        <select
          className={`${inputClass} col-span-2 sm:max-w-[160px]`}
          aria-label="Field status"
          value={fieldState}
          disabled={!fieldId}
          onChange={(event) => setFieldState(event.target.value)}
        >
          <option value="">Filled or empty</option>
          <option value="filled">Filled</option>
          <option value="empty">Empty</option>
        </select>
      </FilterBar>
      <p className="mb-3 text-sm text-muted">
        {submittedCount} submitted · {filtered.length - submittedCount} not submitted
      </p>
      <ErrorNote className="mb-3" message={query.isError ? "Could not load submissions." : ""} />
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Vendor</th>
              <th>Stand</th>
              <th>Sponsor</th>
              <th>Status</th>
              <th>Created</th>
              <th title="Electrical Power Order Form">Electrical Power Order</th>
              <th>Fields</th>
            </tr>
          </thead>
          <tbody>
            {page.rows.map((row) => {
              const watched = fieldId ? row.fields.find((field) => field.id === fieldId) : undefined;
              return (
                <tr key={row.rowKey}>
                  <td>
                    <Link className="font-medium underline" href={row.id ? `/admin/reviews/${row.id}` : `/admin/vendors/${row.vendor.id}`}>
                      {row.vendor.companyName}
                    </Link>
                    <p className="truncate text-xs font-normal text-muted sm:max-w-xs" title={`${row.vendor.contactName} · ${row.vendor.email}`}>
                      {row.vendor.contactName} · {row.vendor.email}
                    </p>
                  </td>
                  <td data-label="Stand">{row.standNumber || "—"}</td>
                  <td data-label="Sponsor">{row.sponsorCompanyName || "—"}</td>
                  <td data-label="Status">
                    <StatusBadge status={row.status} />
                  </td>
                  <td data-label="Created">{row.submittedAt ? formatDate(row.submittedAt) : "—"}</td>
                  <td data-label="Electrical Power Order">{electricalOrderValue(row)}</td>
                  <td data-label="Fields" data-stack>
                    {row.fieldCount === 0 ? (
                      <span className="text-muted">—</span>
                    ) : (
                      <details>
                        <summary className="cursor-pointer py-0.5 text-sm">
                          {row.filledCount} of {row.fieldCount} filled
                          {watched ? ` · ${watched.filled ? "this field is filled" : "this field is empty"}` : ""}
                        </summary>
                        <ul className="mt-2 grid gap-1.5">
                          {row.fields.map((field) => (
                            <li key={field.id} className="flex items-center justify-between gap-3 text-xs">
                              <span className={`min-w-0 ${field.id === fieldId ? "font-semibold" : ""}`}>{field.label}</span>
                              <Badge tone={field.filled ? "success" : "neutral"}>{field.filled ? "Filled" : "Empty"}</Badge>
                            </li>
                          ))}
                        </ul>
                      </details>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <Pager page={page.page} pageCount={page.pageCount} total={page.total} rangeStart={page.rangeStart} rangeEnd={page.rangeEnd} onPage={page.setPage} />
      {query.isLoading ? <LoadingState label="Loading submissions…" description="Gathering company answers." /> : null}
      {!query.isLoading && !query.isError && page.total === 0 ? <p className="text-sm text-muted sm:mt-3">No vendors match this search.</p> : null}
    </div>
  );
}
