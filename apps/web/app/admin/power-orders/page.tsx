"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { compactStandKey, looksLikePowerOrderFilename, matchStandFromFilename, normalizeStandKey, powerOrderDownloadFilename } from "@vmp/shared";
import { api, download } from "@/lib/api";
import { collapseDuplicateStandSponsor } from "@/lib/stands";
import { formatDate } from "@/lib/utils";
import { useSession } from "@/components/providers";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, FilterBar, LoadingState, PageHeader, StatCard, StatGrid, StatusBadge, inputClass } from "@/components/ui";

type StandOption = { standNumber: string; sponsorCompanyName: string };

type PowerGridFile = {
  id: string;
  filename: string;
  uploadedAt: string | null;
};

type UploadHistory = {
  standNumber: string;
  fromPowerField: boolean;
  reuploaded: boolean;
  firstUploadedAt: string | null;
};

type PowerFile = {
  upload?: UploadHistory | null;
  id: string;
  name: string;
  filename: string;
  status: string;
  uploadedAt: string | null;
  updatedAt?: string | null;
};

type ReturnRow = {
  id: string;
  unread?: boolean;
  status: string;
  filename: string;
  uploadedAt: string | null;
  submittedAt: string | null;
  updatedAt?: string | null;
  upload?: UploadHistory | null;
  powerGrid?: PowerGridFile | null;
  files?: PowerFile[];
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
  /** When set, download this ExhibitionFormFile instead of the return-level PDF. */
  fileId?: string | null;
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

type StandUpload = StandOption & {
  filename: string;
  status: string;
  uploadedAt: string | null;
  updatedAt?: string | null;
  fileId?: string | null;
  upload?: UploadHistory | null;
};

function uploadTime(value?: string | null) {
  const time = value ? Date.parse(value) : 0;
  return Number.isFinite(time) ? time : 0;
}

/**
 * One Power Orders row per stand PDF.
 * Prefer per-stand extra files (TE-S01 / TE-D05), then the return-level PDF (e.g. TE-G03).
 * If nothing names a stand, fall back to one row per contractor stand.
 */
function standUploadsForReturn(row: ReturnRow): StandUpload[] {
  const options = vendorStandOptions(row);
  if (!options.length) {
    return row.filename
      ? [
          {
            standNumber: "",
            sponsorCompanyName: "",
            filename: row.filename,
            status: row.status,
            uploadedAt: row.uploadedAt,
            updatedAt: row.updatedAt,
            fileId: null,
            upload: row.upload,
          },
        ]
      : [{ standNumber: "", sponsorCompanyName: "", filename: "", status: row.status, uploadedAt: row.uploadedAt, updatedAt: row.updatedAt, fileId: null }];
  }

  const uploads: StandUpload[] = [];

  function ownerStand(upload?: UploadHistory | null) {
    const key = normalizeStandKey(upload?.standNumber || "");
    return key ? options.find((stand) => normalizeStandKey(stand.standNumber) === key) || null : null;
  }

  function remember(next: StandUpload) {
    const key = normalizeStandKey(next.standNumber) || normalizeStandKey(next.sponsorCompanyName);
    if (!key) return;
    const index = uploads.findIndex(
      (item) => (normalizeStandKey(item.standNumber) || normalizeStandKey(item.sponsorCompanyName)) === key,
    );
    if (index >= 0) {
      if (uploadTime(next.uploadedAt) > uploadTime(uploads[index]?.uploadedAt)) uploads[index] = next;
      return;
    }
    uploads.push(next);
  }

  const extras = (row.files ?? []).filter((file) => file.filename?.trim());
  const powerExtras = extras.filter(
    (file) =>
      file.upload?.fromPowerField || looksLikePowerOrderFilename(file.filename) || looksLikePowerOrderFilename(file.name || ""),
  );
  // Booth drawings, grid plans, and certificates can be newer than the power order.
  // Use those extras only when this contractor has no power-order PDF to show.
  const listedExtras =
    powerExtras.length || row.upload?.fromPowerField || looksLikePowerOrderFilename(row.filename || "") ? powerExtras : extras;

  for (const file of listedExtras) {
    // Prefer the live contractor stand list so renamed stands still map correctly.
    const matched =
      matchStandFromFilename(file.filename, options) ||
      matchStandFromFilename(file.name || "", options) ||
      options.find((stand) => {
        const sponsorKey = normalizeStandKey(stand.sponsorCompanyName);
        return Boolean(sponsorKey) && normalizeStandKey(file.name || "").includes(sponsorKey);
      }) ||
      ownerStand(file.upload);
    if (!matched) continue;
    remember({
      standNumber: matched.standNumber,
      sponsorCompanyName: matched.sponsorCompanyName,
      filename: file.filename,
      status: file.status || row.status,
      uploadedAt: file.uploadedAt || row.uploadedAt,
      updatedAt: file.updatedAt || row.updatedAt,
      fileId: file.id,
      upload: file.upload,
    });
  }

  if (row.filename?.trim()) {
    const primary = {
      filename: row.filename,
      status: row.status,
      uploadedAt: row.uploadedAt,
      updatedAt: row.updatedAt,
      fileId: null,
      upload: row.upload,
    };
    const matched = matchStandFromFilename(row.filename, options) || ownerStand(row.upload);
    if (matched) {
      remember({ standNumber: matched.standNumber, sponsorCompanyName: matched.sponsorCompanyName, ...primary });
    } else if (!uploads.length) {
      // Legacy: unnamed return PDF — show on every stand for this contractor.
      for (const stand of options) remember({ ...stand, ...primary });
    } else if (options.length === 1 && uploads[0] && uploadTime(row.uploadedAt) > uploadTime(uploads[0].uploadedAt)) {
      uploads[0] = { ...options[0]!, ...primary };
    }
  }

  return uploads.length
    ? uploads
    : options.map((stand) => ({
        ...stand,
        filename: "",
        status: row.status,
        uploadedAt: row.uploadedAt,
        updatedAt: row.updatedAt,
        fileId: null,
      }));
}

function searchHaystack(row: PowerOrderRow) {
  return [
    row.vendor.companyName,
    row.vendor.email,
    row.vendor.contactName,
    row.vendor.reference,
    row.standNumber,
    normalizeStandKey(row.standNumber),
    compactStandKey(row.standNumber),
    row.sponsorCompanyName,
    row.formName,
    row.filename,
    row.powerGrid?.filename,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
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
    const list: PowerOrderRow[] = [];
    for (const { form, row } of activeForms.flatMap((form) => form.returns.map((row) => ({ form, row })))) {
      for (const stand of standUploadsForReturn(row)) {
        const standKey = normalizeStandKey(stand.standNumber) || `no-stand:${stand.sponsorCompanyName}`;
        list.push({
          ...row,
          filename: stand.filename || row.filename,
          status: stand.status || row.status,
          uploadedAt: stand.uploadedAt || row.uploadedAt || row.submittedAt,
          updatedAt: stand.updatedAt || row.updatedAt,
          fileId: stand.fileId ?? null,
          upload: stand.upload ?? (stand.fileId ? null : row.upload) ?? null,
          formId: form.id,
          formName: form.name,
          exhibitionName: form.exhibition.name,
          standNumber: stand.standNumber,
          sponsorCompanyName: stand.sponsorCompanyName,
          rowKey: `${row.id}:${stand.fileId || "return"}:${standKey}`,
        });
      }
    }
    const newestFirst = (left: PowerOrderRow, right: PowerOrderRow) =>
      uploadTime(right.uploadedAt) - uploadTime(left.uploadedAt) || left.rowKey.localeCompare(right.rowKey);
    const gridOnly = (row: PowerOrderRow) => (row.id.startsWith("grid-only:") ? 1 : 0);
    // Keep the latest upload when the same stand appears twice; a power order outranks a grid-only row.
    list.sort((left, right) => gridOnly(left) - gridOnly(right) || newestFirst(left, right));
    return collapseDuplicateStandSponsor(list).sort(newestFirst);
  }, [activeForms]);
  const filtered = rows.filter((row) => {
    const queryText = q.trim().toLowerCase();
    if (queryText) {
      const haystack = searchHaystack(row);
      const normalizedQuery = normalizeStandKey(queryText).toLowerCase();
      const matches =
        haystack.includes(queryText) ||
        (normalizedQuery.length > 0 &&
          (haystack.includes(normalizedQuery) || haystack.includes(normalizedQuery.replace(/-/g, ""))));
      if (!matches) return false;
    }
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
      const path = row.fileId
        ? `/pdf-files/${row.fileId}/file?disposition=attachment`
        : `/pdf-returns/${row.id}/file?disposition=attachment&exact=true`;
      await download(path, filename);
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
      // Same download naming as power order: Sponsor_Stand_Contractor_….pdf
      const filename = powerOrderDownloadFilename({
        sponsor: row.sponsorCompanyName,
        stand: row.standNumber,
        contractor: row.vendor.contactName || row.vendor.companyName,
        filename: "Electrical_Grid_Plan.pdf",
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
                  <span className="block text-right sm:text-left">
                    <span className="block">{formatDate(row.uploadedAt)}</span>
                    {hasPower && row.upload?.reuploaded ? (
                      <span
                        className="block text-xs font-semibold text-brand"
                        title={row.upload.firstUploadedAt ? `First uploaded ${formatDate(row.upload.firstUploadedAt)}` : undefined}
                      >
                        Reuploaded
                      </span>
                    ) : row.uploadedAt ? (
                      <span className="block text-xs font-normal text-muted">
                        {hasPower ? "Uploaded" : hasGrid ? "Grid plan uploaded" : "Uploaded"}
                      </span>
                    ) : null}
                  </span>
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
                    <Button
                      size="sm"
                      disabled={downloading === `${row.rowKey}:power`}
                      onClick={() => void downloadPdf(row)}
                    >
                      {downloading === `${row.rowKey}:power` ? "Preparing…" : "Download"}
                    </Button>
                  ) : (
                    <span className="text-sm text-muted">—</span>
                  )}
                </td>
                <td data-label="Power grid">
                  {hasGrid ? (
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={downloading === `${row.rowKey}:grid`}
                      onClick={() => void downloadPowerGrid(row)}
                    >
                      {downloading === `${row.rowKey}:grid` ? "Preparing…" : "Download"}
                    </Button>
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
