"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { matchStandFromFilename, normalizeStandKey, powerOrderDownloadFilename } from "@vmp/shared";
import { api, download } from "@/lib/api";
import { formatDate, latestActivityAt, wasUpdatedAfter } from "@/lib/utils";
import { useSession } from "@/components/providers";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, FilterBar, LoadingState, PageHeader, StatCard, StatGrid, StatusBadge, inputClass } from "@/components/ui";

type StandOption = { standNumber: string; sponsorCompanyName: string };

type PowerGridFile = {
  id: string;
  filename: string;
  uploadedAt: string | null;
};

type ReturnRow = {
  id: string;
  unread?: boolean;
  status: string;
  filename: string;
  uploadedAt: string | null;
  submittedAt: string | null;
  updatedAt?: string | null;
  powerGrid?: PowerGridFile | null;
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

function vendorStandOptions(row: ReturnRow): StandOption[] {
  const fromStands = (row.vendor.stands ?? []).filter(
    (stand) => stand.standNumber.trim() || stand.sponsorCompanyName.trim(),
  );
  if (fromStands.length) {
    const seen = new Set<string>();
    return fromStands.filter((stand) => {
      const key = normalizeStandKey(stand.standNumber) || normalizeStandKey(stand.sponsorCompanyName);
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  // Legacy: stand / sponsor may be joined with commas or semicolons — never keep them as one cell.
  const stands = (row.vendor.standNumber || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const sponsors = (row.vendor.sponsorCompanyName || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!stands.length && !sponsors.length) return [{ standNumber: "", sponsorCompanyName: "" }];
  if (!stands.length) return sponsors.map((sponsor) => ({ standNumber: "", sponsorCompanyName: sponsor }));
  return stands.map((standNumber, index) => ({
    standNumber,
    sponsorCompanyName: sponsors[index] ?? sponsors[0] ?? "",
  }));
}

/**
 * One Power Orders row per stand.
 * If the filename names a stand, that upload is shown only on that stand;
 * otherwise every contractor stand gets its own row (never "H1-G02, TE-G08" in one cell).
 */
function standsForReturn(row: ReturnRow): StandOption[] {
  const options = vendorStandOptions(row);
  if (!options.length) return [{ standNumber: "", sponsorCompanyName: "" }];
  const matched = matchStandFromFilename(row.filename || "", options);
  if (matched) return [matched];
  return options;
}

export default function PowerOrdersPage() {
  const client = useQueryClient();
  const { session } = useSession();
  const userId = session?.id;
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("");
  const [opened, setOpened] = useState("");
  const [downloading, setDownloading] = useState("");
  const query = useQuery({
    queryKey: ["pdf-form-returns", userId],
    queryFn: () => api<{ data: { forms: FormBlock[]; unreadCount?: number } }>("/pdf-form-returns"),
    enabled: Boolean(userId),
  });
  const forms = query.data?.data.forms ?? [];
  const powerForms = forms.filter((form) => /power|electrical/i.test(form.name));
  const activeForms = powerForms.length ? powerForms : forms;
  const rows = useMemo(() => {
    // Newest first so, if the same contractor+stand appears twice, we keep the latest upload.
    const sortedReturns = activeForms.flatMap((form) =>
      form.returns.map((row) => ({ form, row, activity: latestActivityAt(row)?.getTime() ?? 0 })),
    );
    sortedReturns.sort((left, right) => right.activity - left.activity);

    const seenKeys = new Set<string>();
    const list: PowerOrderRow[] = [];
    for (const { form, row } of sortedReturns) {
      for (const stand of standsForReturn(row)) {
        const standKey = normalizeStandKey(stand.standNumber) || `no-stand:${stand.sponsorCompanyName}`;
        // Scope by vendor — never hide another contractor who shares the same stand label.
        const dedupeKey = `${row.vendor.id}:${standKey}:${form.id}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
        list.push({
          ...row,
          formId: form.id,
          formName: form.name,
          exhibitionName: form.exhibition.name,
          standNumber: stand.standNumber,
          sponsorCompanyName: stand.sponsorCompanyName,
          rowKey: `${row.id}:${standKey}`,
        });
      }
    }
    return list;
  }, [activeForms]);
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
      row.powerGrid?.filename,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (q.trim() && !haystack.includes(q.trim().toLowerCase())) return false;
    if (status && row.status !== status) return false;
    if (opened === "opened" && row.unread) return false;
    if (opened === "not-opened" && !row.unread) return false;
    return true;
  });
  const page = usePagedRows(filtered, `${q}|${status}|${opened}`);
  const powerOrderCount = filtered.filter((row) => Boolean(row.filename && isPowerReturnId(row.id))).length;
  const sentCount = filtered.filter((row) => row.status === "SUBMITTED").length;
  const notOpenedCount = filtered.filter((row) => row.unread).length;
  const gridCount = filtered.filter((row) => Boolean(row.powerGrid)).length;
  const gridOnlyCount = filtered.filter(
    (row) => Boolean(row.powerGrid) && !(row.filename && isPowerReturnId(row.id)),
  ).length;

  async function refreshOpened() {
    await Promise.all([
      client.invalidateQueries({ queryKey: ["pdf-form-returns"] }),
      client.invalidateQueries({ queryKey: ["pdf-form-returns", "unread-count"] }),
    ]);
  }

  function isPowerReturnId(id: string) {
    return Boolean(id) && !id.startsWith("grid-only:");
  }

  async function downloadPdf(row: PowerOrderRow) {
    if (!row.filename || !isPowerReturnId(row.id)) return;
    setDownloading(`${row.rowKey}:power`);
    try {
      const filename = powerOrderDownloadFilename({
        sponsor: row.sponsorCompanyName,
        stand: row.standNumber,
        contractor: row.vendor.contactName || row.vendor.companyName,
        filename: row.filename,
      });
      await download(`/pdf-returns/${row.id}/file?disposition=attachment`, filename);
      await refreshOpened();
    } finally {
      setDownloading("");
    }
  }

  async function downloadPowerGrid(row: PowerOrderRow) {
    const grid = row.powerGrid;
    if (!grid?.id) return;
    setDownloading(`${row.rowKey}:grid`);
    try {
      const safeName = grid.filename || "Electrical_Grid_Plan.pdf";
      const filename = powerOrderDownloadFilename({
        sponsor: row.sponsorCompanyName,
        stand: row.standNumber,
        contractor: row.vendor.contactName || row.vendor.companyName,
        filename: /grid/i.test(safeName) ? safeName : `Power_Grid_${safeName}`,
      });
      await download(`/documents/${grid.id}/content?disposition=attachment`, filename);
      try {
        await api(`/documents/${grid.id}/read`, { method: "POST" });
      } catch {
        // Download still works if the read receipt fails.
      }
    } finally {
      setDownloading("");
    }
  }

  return (
    <div>
      <PageHeader
        title="Power order PDFs"
        description={
          notOpenedCount
            ? `${notOpenedCount} not opened for you · Download marks opened only for your account — other admins still see Not opened.`
            : "Filled Electrical Power Supply Order PDFs and Electrical Grid Plans. Opened / Not opened is tracked separately for each admin."
        }
      />
      <StatGrid>
        <StatCard label="Power orders" value={powerOrderCount} hint={`${sentCount} marked sent`} />
        <StatCard label="Power grid" value={gridCount} hint={gridOnlyCount ? `${gridOnlyCount} grid only` : "Electrical grid plans"} />
        <StatCard label="Not opened" value={notOpenedCount} hint="For your account" />
        <StatCard label="Total rows" value={filtered.length} />
      </StatGrid>
      <FilterBar className="mt-3">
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
        <select
          className={`${inputClass} sm:max-w-[180px]`}
          aria-label="Opened"
          value={opened}
          onChange={(event) => setOpened(event.target.value)}
        >
          <option value="">All opened states</option>
          <option value="not-opened">Not opened</option>
          <option value="opened">Opened</option>
        </select>
      </FilterBar>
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
              <th>Uploaded</th>
              <th>Opened</th>
              <th>Power order</th>
              <th>Power grid</th>
            </tr>
          </thead>
          <tbody>
            {page.rows.map((row) => {
              const hasPower = Boolean(row.filename && isPowerReturnId(row.id));
              const hasGrid = Boolean(row.powerGrid?.id);
              return (
              <tr key={row.rowKey} className={row.unread ? "bg-[var(--badge-info-bg)] font-semibold" : undefined}>
                <td>
                  <span className="inline-flex items-center gap-2">
                    {row.unread ? <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-brand" aria-label="Not opened" /> : null}
                    <span>
                      <Link className="font-medium underline" href={`/admin/vendors/${row.vendor.id}`}>
                        {row.vendor.companyName}
                      </Link>
                      <p
                        className="truncate text-xs font-normal text-muted sm:max-w-xs"
                        title={`${row.vendor.contactName} · ${row.vendor.email}`}
                      >
                        {row.vendor.contactName} · {row.vendor.email}
                      </p>
                    </span>
                  </span>
                </td>
                <td data-label="Stand">{row.standNumber || "—"}</td>
                <td data-label="Sponsor">{row.sponsorCompanyName || "—"}</td>
                <td data-label="Status">
                  <StatusBadge status={row.status} />
                </td>
                <td data-label="Uploaded" className="whitespace-nowrap">
                  <span className="block">{formatDate(row.uploadedAt || latestActivityAt(row))}</span>
                  {wasUpdatedAfter(row.uploadedAt || row.submittedAt, row.updatedAt) ? (
                    <span className="block text-xs font-normal text-muted">Updated</span>
                  ) : null}
                </td>
                <td data-label="Opened">
                  {row.unread ? (
                    <span className="text-sm font-semibold text-[var(--badge-warning-fg,inherit)]">Not opened</span>
                  ) : (
                    <span className="text-sm text-muted">Opened</span>
                  )}
                </td>
                <td data-label="Power order">
                  {hasPower ? (
                    <div className="grid min-w-0 gap-1.5">
                      <span className="block max-w-[12rem] truncate text-sm" title={row.filename || undefined}>
                        {row.filename}
                      </span>
                      <Button
                        size="sm"
                        className="w-fit"
                        disabled={downloading === `${row.rowKey}:power`}
                        onClick={() => void downloadPdf(row)}
                      >
                        {downloading === `${row.rowKey}:power` ? "Preparing…" : "Download"}
                      </Button>
                    </div>
                  ) : (
                    <span className="text-sm text-muted">—</span>
                  )}
                </td>
                <td data-label="Power grid">
                  {hasGrid ? (
                    <div className="grid min-w-0 gap-1.5">
                      <span className="block max-w-[12rem] truncate text-sm" title={row.powerGrid?.filename || undefined}>
                        {row.powerGrid?.filename || "Electrical Grid Plan"}
                      </span>
                      <Button
                        size="sm"
                        className="w-fit"
                        variant="secondary"
                        disabled={downloading === `${row.rowKey}:grid`}
                        onClick={() => void downloadPowerGrid(row)}
                      >
                        {downloading === `${row.rowKey}:grid` ? "Preparing…" : "Download"}
                      </Button>
                    </div>
                  ) : (
                    <span className="text-sm text-muted">—</span>
                  )}
                </td>
              </tr>
              );
            })}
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
