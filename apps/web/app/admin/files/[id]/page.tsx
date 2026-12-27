"use client";

import { useQuery } from "@tanstack/react-query";
import { standFileDownloadFilename } from "@vmp/shared";
import { ChevronLeft, ChevronRight, FileText } from "lucide-react";
import Link from "next/link";
import { useParams, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";
import { PreviewPane } from "@/components/file-preview";
import { Button, EmptyState, ErrorNote, LoadingState, PageHeader, StatusBadge } from "@/components/ui";
import { api } from "@/lib/api";
import { useCan } from "@/lib/permissions";
import { formatDate } from "@/lib/utils";

type ReviewFiles = {
  id: string;
  status: string;
  companyName: string;
  standNumber: string;
  sponsorCompanyName: string;
  groups: { key: string; label: string; section: string; files: { id: string; filename: string; uploadedAt: string }[] }[];
};

export default function ReviewFilesPage() {
  return (
    <Suspense fallback={<LoadingState label="Opening files…" />}>
      <ReviewFiles />
    </Suspense>
  );
}

function ReviewFiles() {
  const { id } = useParams<{ id: string }>();
  const search = useSearchParams();
  const field = search.get("field") || "";
  const file = search.get("file") || "";
  const can = useCan();
  const query = useQuery({
    queryKey: ["review-files", id],
    queryFn: () => api<{ data: ReviewFiles }>(`/reports/review-files/${id}`),
  });
  const data = query.data?.data;
  const files = useMemo(
    () => (data?.groups ?? []).flatMap((group) => group.files.map((item) => ({ ...item, key: group.key, label: group.label, section: group.section }))),
    [data],
  );
  const [picked, setSelected] = useState("");
  // A replaced upload falls back to the newest file on the same field.
  const start = files.find((item) => item.id === file) ?? files.find((item) => item.key === field) ?? (field || file ? undefined : files[0]);
  const selected = picked || start?.id || "";

  const index = files.findIndex((item) => item.id === selected);
  const current = index >= 0 ? files[index] : undefined;

  useEffect(() => {
    if (!data) return;
    document.title = [data.standNumber, current?.label || "Files"].filter(Boolean).join(" · ");
  }, [data, current?.label]);

  useEffect(() => {
    const item = selected ? document.getElementById(`review-file-${selected}`) : null;
    const list = item?.closest("nav");
    if (!item || !list) return;
    const top = item.offsetTop;
    if (top < list.scrollTop || top + item.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = Math.max(0, top - 40);
  }, [selected]);

  if (query.isLoading) return <LoadingState label="Opening files…" />;
  if (query.error || !data) return <ErrorNote message={query.error instanceof Error ? query.error.message : "These files could not be opened."} />;

  const content = current ? `/api/v1/documents/${current.id}/content` : "";
  const downloadName = current ? standFileDownloadFilename({ sponsor: data.sponsorCompanyName, stand: data.standNumber, filename: current.filename }) : "";
  const siblings = current ? files.filter((item) => item.key === current.key) : [];

  return (
    <div>
      <PageHeader
        eyebrow="Check answers"
        title={[data.sponsorCompanyName, data.standNumber].filter(Boolean).join(" · ") || data.companyName}
        description={`${data.companyName} · ${files.length} file${files.length === 1 ? "" : "s"}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={data.status} />
            {can("submissions.review", "submissions.read") ? (
              <Button asChild size="sm">
                <Link href={`/admin/reviews/${data.id}`}>Open answers</Link>
              </Button>
            ) : null}
          </div>
        }
      />
      {!files.length ? (
        <EmptyState title="No files yet" body="This contractor has not uploaded any files." />
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
          <section className="order-1 grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-3 lg:order-2">
            {current ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="text-base font-semibold">{current.label}</h2>
                    <p className="truncate text-sm text-muted" title={current.filename}>
                      {current.filename} · Uploaded {formatDate(current.uploadedAt)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button size="sm" disabled={index <= 0} onClick={() => setSelected(files[index - 1]!.id)}>
                      <ChevronLeft aria-hidden /> Previous
                    </Button>
                    <span className="text-xs text-muted">{index + 1} / {files.length}</span>
                    <Button size="sm" disabled={index >= files.length - 1} onClick={() => setSelected(files[index + 1]!.id)}>
                      Next <ChevronRight aria-hidden />
                    </Button>
                  </div>
                </div>
                {siblings.length > 1 ? (
                  <div className="flex flex-wrap gap-2">
                    {siblings.map((item, position) => (
                      <button
                        key={item.id}
                        type="button"
                        title={item.filename}
                        onClick={() => setSelected(item.id)}
                        className={`max-w-[16rem] truncate rounded-md border px-2.5 py-1 text-xs ${item.id === selected ? "border-primary bg-primary text-white" : "border-border bg-surface"}`}
                      >
                        {position + 1}. {item.filename}
                      </button>
                    ))}
                  </div>
                ) : null}
                <PreviewPane
                  key={current.id}
                  src={`${content}?disposition=inline`}
                  filename={current.filename}
                  downloadHref={`${content}?disposition=attachment&naming=stand&stand=${encodeURIComponent(data.standNumber)}`}
                  downloadName={downloadName}
                />
              </>
            ) : (
              <EmptyState title="This file is no longer available" body="It was removed after the Excel was exported. Pick another file from the list." />
            )}
          </section>
          <nav aria-label="Files" className="relative order-2 max-h-[80dvh] overflow-auto rounded-md border border-border bg-surface p-2 lg:order-1">
            {data.groups.map((group, position) => (
              <div key={group.key}>
                {position === 0 || data.groups[position - 1]!.section !== group.section ? (
                  <p className="px-2 pb-1 pt-2 text-[0.68rem] font-bold uppercase tracking-wide text-muted">{group.section}</p>
                ) : null}
                {group.files.map((item, itemIndex) => (
                  <button
                    key={item.id}
                    id={`review-file-${item.id}`}
                    type="button"
                    title={item.filename}
                    aria-current={item.id === selected ? "true" : undefined}
                    onClick={() => setSelected(item.id)}
                    className={`flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm ${item.id === selected ? "bg-primary text-white" : "hover:bg-[var(--hover)]"}`}
                  >
                    <FileText size={14} className="mt-0.5 shrink-0" aria-hidden />
                    <span className="min-w-0">
                      <span className="block">{group.label}{group.files.length > 1 ? ` (${itemIndex + 1}/${group.files.length})` : ""}</span>
                      <span className={`block truncate text-xs ${item.id === selected ? "text-white/80" : "text-muted"}`}>{item.filename}</span>
                    </span>
                  </button>
                ))}
              </div>
            ))}
          </nav>
        </div>
      )}
    </div>
  );
}
