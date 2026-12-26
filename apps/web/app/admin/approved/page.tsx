"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { contractorZipDownloadFilename } from "@vmp/shared";
import { ApiError, api, download } from "@/lib/api";
import { collapseDuplicateStandSponsor, expandRowsByStand } from "@/lib/stands";
import { formatDate } from "@/lib/utils";
import { useCan } from "@/lib/permissions";
import { Pager, usePagedRows } from "@/components/pager";
import { ShareLinkDialog } from "@/components/share-link-dialog";
import { Button, ErrorNote, FilterBar, LoadingState, PageHeader, StatusBadge, inputClass } from "@/components/ui";

type ApprovedItem = {
  id: string;
  status: string;
  approvedAt: string | null;
  submittedAt: string | null;
  updatedAt: string;
  form: { name: string };
  vendor: { companyName: string; contactName: string; email: string; phone: string };
  stand: { standNumber: string; sponsorCompanyName: string } | null;
  stands?: { standNumber: string; sponsorCompanyName: string }[];
};

export default function ApprovedPage() {
  const canExport = useCan()("reports.export");
  const [q, setQ] = useState("");
  const [zippingId, setZippingId] = useState("");
  const [sharing, setSharing] = useState<ApprovedItem | null>(null);
  const [exportError, setExportError] = useState("");
  const query = useQuery({
    queryKey: ["reviews", "approved"],
    queryFn: () => api<{ data: ApprovedItem[] }>("/reviews/approved"),
  });

  async function exportContractor(row: ApprovedItem) {
    setExportError("");
    setZippingId(row.id);
    try {
      const filename = contractorZipDownloadFilename({
        sponsor: row.stand?.sponsorCompanyName,
        stand: row.stand?.standNumber,
        contractor: row.vendor.contactName || row.vendor.companyName,
      });
      await download(`/reports/assignment/${row.id}/zip`, filename);
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "Could not export this contractor. Please try again.");
    } finally {
      setZippingId("");
    }
  }

  const standRows = useMemo(
    () =>
      expandRowsByStand(
        query.data?.data ?? [],
        (row) => ({
          standNumber: row.stand?.standNumber,
          sponsorCompanyName: row.stand?.sponsorCompanyName,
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
        title="Approved"
        description="Contractors whose form has been approved. Open a row to review the answers that were accepted."
      />
      <ErrorNote className="mb-3" message={exportError || (query.isError ? "Could not load approved contractors." : "")} />
      {sharing ? <ShareLinkDialog open assignmentId={sharing.id} companyName={sharing.vendor.companyName} onClose={() => setSharing(null)} /> : null}
      {query.isLoading ? <LoadingState label="Loading approved contractors…" description="Checking approved forms." /> : null}
      <FilterBar>
        <input
          className={`${inputClass} col-span-2 sm:max-w-sm`}
          placeholder="Search contractor, stand, sponsor, or email"
          value={q}
          onChange={(event) => setQ(event.target.value)}
          aria-label="Search approved contractors"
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
              <th>Approved</th>
              {canExport ? <th>Action</th> : null}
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
                <td data-label="Approved" className="whitespace-nowrap">
                  {formatDate(row.approvedAt || row.submittedAt || row.updatedAt)}
                </td>
                {canExport ? (
                  <td data-label="Action" className="sm:text-right">
                    <Button size="sm" className="mr-2" onClick={() => setSharing(row)}>
                      Share link
                    </Button>
                    <Button size="sm" disabled={zippingId === row.id} onClick={() => void exportContractor(row)}>
                      {zippingId === row.id ? "Preparing…" : "Download zip"}
                    </Button>
                  </td>
                ) : null}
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
        <p className="text-sm text-muted sm:mt-3">No contractor forms have been approved yet.</p>
      ) : null}
    </div>
  );
}
