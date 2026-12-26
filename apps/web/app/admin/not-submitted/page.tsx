"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { api } from "@/lib/api";
import { collapseDuplicateStandSponsor, expandRowsByStand } from "@/lib/stands";
import { formatDate } from "@/lib/utils";
import { Pager, usePagedRows } from "@/components/pager";
import { ErrorNote, FilterBar, LoadingState, PageHeader, StatusBadge, inputClass } from "@/components/ui";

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

export default function NotSubmittedPage() {
  const [q, setQ] = useState("");
  const query = useQuery({
    queryKey: ["reviews", "incomplete"],
    queryFn: () => api<{ data: IncompleteItem[] }>("/reviews/incomplete"),
  });
  const standRows = useMemo(
    () =>
      expandRowsByStand(
        [...(query.data?.data ?? [])].sort(
          (left, right) =>
            new Date(right.updatedAt || right.createdAt).getTime() - new Date(left.updatedAt || left.createdAt).getTime(),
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
  const uniqueStandRows = useMemo(() => collapseDuplicateStandSponsor(standRows), [standRows]);
  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return uniqueStandRows;
    return uniqueStandRows.filter((row) =>
      [
        row.vendor.companyName,
        row.vendor.contactName,
        row.vendor.email,
        row.vendor.phone,
        row.stand.standNumber,
        row.stand.sponsorCompanyName,
        row.form.name,
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .includes(needle),
    );
  }, [uniqueStandRows, q]);
  const rows = usePagedRows(filtered, q);

  return (
    <div>
      <PageHeader
        title="Not submitted"
        description="Contractors who have not sent their form yet. Progress shows how much of the form they have filled in."
      />
      <ErrorNote className="mb-3" message={query.isError ? "Could not load contractors who have not submitted." : ""} />
      {query.isLoading ? <LoadingState label="Loading contractors…" description="Checking invited and in-progress forms." /> : null}
      <FilterBar>
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search contractor, stand, sponsor, or email"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          aria-label="Search not submitted"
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
              <th>Progress</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {rows.rows.map((row) => (
              <tr key={row.rowKey}>
                <td data-label="Sponsor name">{row.stand.sponsorCompanyName || "—"}</td>
                <td data-label="Stand number">{row.stand.standNumber || "—"}</td>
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
                <td data-label="Progress">
                  <span className="font-medium tabular-nums">{row.percent}%</span>
                  <span className="ml-1 text-xs text-muted">
                    ({row.filledCount}/{row.fieldCount})
                  </span>
                </td>
                <td data-label="Created" className="whitespace-nowrap">
                  {formatDate(row.updatedAt || row.createdAt)}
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
        <p className="text-sm text-muted sm:mt-3">Every assigned contractor has submitted or finished starting their form.</p>
      ) : null}
    </div>
  );
}
