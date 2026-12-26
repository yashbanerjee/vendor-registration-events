"use client";

import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useMemo, useState } from "react";
import { contractorZipDownloadFilename } from "@vmp/shared";
import { ApiError, api, download } from "@/lib/api";
import { useCan } from "@/lib/permissions";
import { useSession } from "@/components/providers";
import { Pager, usePagedRows } from "@/components/pager";
import { ShareLinkDialog } from "@/components/share-link-dialog";
import { collapseDuplicateStandSponsor, expandRowsByStand } from "@/lib/stands";
import { formatDate } from "@/lib/utils";
import { Button, ErrorNote, LoadingState, PageHeader, StatCard, StatGrid } from "@/components/ui";

type HomeRow = {
  id: string;
  vendorId?: string;
  sponsorCompanyName: string;
  standNumber: string;
  contactName: string;
  companyName: string;
  email: string;
  phone: string;
  status: string;
  unread?: boolean;
  submittedAt?: string | null;
  deadline?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
};

type Dashboard = {
  data: {
    counts: Record<string, number>;
    byStatus: { status: string; count: number }[];
    recentSubmissions: HomeRow[];
    deadlines: HomeRow[];
    activity: { id: string; action: string; createdAt: string; actorName: string }[];
  };
};

export default function DashboardPage() {
  const can = useCan();
  if (!can("reports.read")) {
    return (
      <div>
        <PageHeader title="Home" description="Welcome. Use the menu on the left to open the areas your role can use." />
      </div>
    );
  }
  return <DashboardView />;
}

function DashboardView() {
  const can = useCan();
  const { session } = useSession();
  const userId = session?.id;
  const canExport = can("reports.export");
  const query = useQuery({
    queryKey: ["dashboard", userId],
    queryFn: () => api<Dashboard>("/dashboard"),
    enabled: Boolean(userId),
  });
  const data = query.data?.data;
  const recentRows = useMemo(
    () =>
      collapseDuplicateStandSponsor(
        expandRowsByStand(
          data?.recentSubmissions ?? [],
          (row) => ({ standNumber: row.standNumber, sponsorCompanyName: row.sponsorCompanyName }),
          (row, stand, index) => `${row.id}:${stand.standNumber}:${index}`,
        ),
      ),
    [data?.recentSubmissions],
  );
  const deadlineRows = useMemo(
    () =>
      collapseDuplicateStandSponsor(
        expandRowsByStand(
          data?.deadlines ?? [],
          (row) => ({ standNumber: row.standNumber, sponsorCompanyName: row.sponsorCompanyName }),
          (row, stand, index) => `${row.id}:${stand.standNumber}:${index}`,
        ),
      ),
    [data?.deadlines],
  );
  const submissions = usePagedRows(recentRows);
  const deadlines = usePagedRows(deadlineRows);
  const counts = data?.counts;
  const [zippingId, setZippingId] = useState("");
  const [downloadingMaster, setDownloadingMaster] = useState(false);
  const [exportError, setExportError] = useState("");
  const [sharing, setSharing] = useState<HomeRow | null>(null);

  async function downloadMasterSheet() {
    setExportError("");
    setDownloadingMaster(true);
    try {
      await download("/reports/contractor-documents", "IKTVA27-Contractor-Documents.xlsx");
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "Could not download the contractor documents sheet. Please try again.");
    } finally {
      setDownloadingMaster(false);
    }
  }

  async function exportContractor(row: HomeRow) {
    setExportError("");
    setZippingId(row.id);
    try {
      const filename = contractorZipDownloadFilename({
        sponsor: row.sponsorCompanyName,
        stand: row.standNumber,
        contractor: row.contactName || row.companyName,
      });
      await download(`/reports/assignment/${row.id}/zip`, filename);
    } catch (caught) {
      setExportError(caught instanceof ApiError ? caught.message : "Could not export this contractor. Please try again.");
    } finally {
      setZippingId("");
    }
  }

  return (
    <div>
      <PageHeader
        title="Home"
        description="Sponsor and contractor totals, plus recent submissions and deadlines."
        actions={
          canExport ? (
            <Button
              variant="primary"
              disabled={downloadingMaster}
              onClick={() => void downloadMasterSheet()}
              title="Download the latest contractor documents master sheet"
            >
              {downloadingMaster ? "Preparing…" : "Download master sheet"}
            </Button>
          ) : null
        }
      />
      {query.isLoading ? <LoadingState label="Loading dashboard…" description="Gathering the latest activity." /> : null}
      <ErrorNote className="mb-3" message={query.isError ? "The home page could not be loaded." : exportError} />
      {sharing ? (
        <ShareLinkDialog open assignmentId={sharing.id} companyName={sharing.companyName} onClose={() => setSharing(null)} />
      ) : null}
      <StatGrid>
        <StatCard label="Total sponsors" value={counts?.totalSponsors ?? "—"} />
        <StatCard label="Contractors registered" value={counts?.contractorsRegistered ?? "—"} />
        <StatCard label="Design file uploaded" value={counts?.renders3dUploaded ?? "—"} />
        <StatCard label="Power form" value={counts?.powerFormsSubmitted ?? "—"} />
        <StatCard label="Approved" value={counts?.verifiedContractors ?? "—"} />
        <StatCard label="Waiting for review" value={counts?.waitingForReview ?? "—"} />
        <StatCard label="Request for resubmit" value={counts?.rerequested ?? "—"} />
        <StatCard label="Not submitted" value={counts?.formNotStarted ?? "—"} />
      </StatGrid>
      <div className="mt-5 grid gap-5">
        <section className="min-w-0">
          <h2 className="section-title">Just sent in</h2>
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
                  <th>Created</th>
                  {canExport ? <th>Action</th> : null}
                </tr>
              </thead>
              <tbody>
                {submissions.rows.map((row) => {
                  const waiting = row.status === "SUBMITTED_PENDING_REVIEW" || row.status === "RESUBMITTED_PENDING_REVIEW";
                  return (
                    <tr
                      key={row.rowKey}
                      className={
                        row.unread
                          ? "bg-[var(--badge-info-bg)] font-semibold"
                          : waiting
                            ? "bg-[var(--badge-warning-bg)]"
                            : undefined
                      }
                    >
                      <td data-label="Sponsor name">
                        <span className="inline-flex items-center gap-2">
                          {row.unread ? <span className="inline-block h-2 w-2 shrink-0 rounded-full bg-brand" aria-label="Unread" /> : null}
                          {row.sponsorCompanyName || "—"}
                        </span>
                      </td>
                      <td data-label="Stand number">{row.standNumber || "—"}</td>
                      <td data-label="Contractor company name">
                        <Link className="font-medium underline" href={`/admin/reviews/${row.id}`}>
                          {row.companyName}
                        </Link>
                      </td>
                      <td data-label="Contractor name">{row.contactName || "—"}</td>
                      <td data-label="Email">
                        <span className="block max-w-[16rem] truncate" title={row.email || undefined}>
                          {row.email || "—"}
                        </span>
                      </td>
                      <td data-label="Mobile number">
                        <span className="block max-w-[12rem] truncate" title={row.phone || undefined}>
                          {row.phone || "—"}
                        </span>
                      </td>
                      <td data-label="Created" className="whitespace-nowrap">
                        {formatDate(row.submittedAt || row.updatedAt || row.createdAt)}
                      </td>
                      {canExport ? (
                        <td data-label="Action" className="sm:text-right">
                          <Button
                            size="sm"
                            className="mr-2"
                            onClick={() => setSharing(row)}
                            title={`Create a view-only link to ${row.companyName}'s submitted form`}
                          >
                            Share link
                          </Button>
                          <Button
                            size="sm"
                            disabled={zippingId === row.id}
                            onClick={() => void exportContractor(row)}
                            title={`Download ${row.companyName}'s answers and files as a zip`}
                          >
                            {zippingId === row.id ? "Preparing…" : "Download zip"}
                          </Button>
                        </td>
                      ) : null}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          {data && submissions.total === 0 ? <p className="text-sm text-muted sm:mt-3">Nothing has been sent in yet.</p> : null}
          <Pager
            page={submissions.page}
            pageCount={submissions.pageCount}
            total={submissions.total}
            rangeStart={submissions.rangeStart}
            rangeEnd={submissions.rangeEnd}
            onPage={submissions.setPage}
          />
        </section>
        <section className="min-w-0">
          <h2 className="section-title">Due soon</h2>
          <p className="mb-2 text-xs text-muted">Active contractors who have not sent their form yet.</p>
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
                  <th>Created</th>
                </tr>
              </thead>
              <tbody>
                {deadlines.rows.map((row) => (
                  <tr key={row.rowKey}>
                    <td data-label="Sponsor name">{row.sponsorCompanyName || "—"}</td>
                    <td data-label="Stand number">{row.standNumber || "—"}</td>
                    <td data-label="Contractor company name">
                      <Link className="font-medium underline" href={`/admin/vendors/${row.vendorId}`}>
                        {row.companyName}
                      </Link>
                    </td>
                    <td data-label="Contractor name">{row.contactName || "—"}</td>
                    <td data-label="Email">
                      <span className="block max-w-[16rem] truncate" title={row.email || undefined}>
                        {row.email || "—"}
                      </span>
                    </td>
                    <td data-label="Mobile number">
                      <span className="block max-w-[12rem] truncate" title={row.phone || undefined}>
                        {row.phone || "—"}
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
          {data && deadlines.total === 0 ? <p className="text-sm text-muted sm:mt-3">Every active contractor has sent their form.</p> : null}
          <Pager
            page={deadlines.page}
            pageCount={deadlines.pageCount}
            total={deadlines.total}
            rangeStart={deadlines.rangeStart}
            rangeEnd={deadlines.rangeEnd}
            onPage={deadlines.setPage}
          />
        </section>
      </div>
    </div>
  );
}
