"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import { formatBrandName, formatDate, formatLabel } from "@/lib/utils";
import { Pager, usePagedRows } from "@/components/pager";
import { useCan } from "@/lib/permissions";
import { Button, ErrorNote, Field, LoadingState, Modal, ModalActions, Notice, PageHeader, StatusBadge, inputClass } from "@/components/ui";

type Profile = {
  data: {
    id: string;
    reference: string;
    companyName: string;
    contactName: string;
    email: string;
    phone: string;
    status: string;
    archivedAt?: string | null;
    source: "MANUAL" | "SELF_REGISTERED";
    addressLine1: string;
    city: string;
    country: string;
    assignments: {
      id: string;
      status: string;
      exhibition: { id: string; name: string };
      formVersion: { id: string; template: { name: string }; versionNumber: number };
      vendorStand: { id: string; standNumber: string; sponsorCompanyName: string } | null;
    }[];
    documents: { id: string; status: string; versions: { filename: string }[] }[];
    audits: { id: string; action: string; createdAt: string; fieldId: string | null }[];
    emails: { id: string; toAddress: string; template: string; subject: string; status: string; createdAt: string }[];
  };
};

type FormOption = { id: string; name: string; status: string; versions?: { id: string; versionNumber: number }[] };
type ExhibitionOption = { id: string; name: string };

export default function VendorProfilePage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const can = useCan();
  const client = useQueryClient();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [changing, setChanging] = useState(false);
  const [nextFormId, setNextFormId] = useState("");
  const [nextExhibitionId, setNextExhibitionId] = useState("");
  const [removing, setRemoving] = useState(false);
  const [removingStand, setRemovingStand] = useState<string | null>(null);
  const query = useQuery({ queryKey: ["vendor", params.id], queryFn: () => api<Profile>(`/vendors/${params.id}`) });
  const vendor = query.data?.data;
  const current = vendor?.assignments.find((assignment) => assignment.status !== "REVOKED");
  const forms = useQuery({ queryKey: ["forms"], queryFn: () => api<{ data: FormOption[] }>("/forms"), enabled: changing });
  const exhibitions = useQuery({ queryKey: ["exhibitions"], queryFn: () => api<{ data: ExhibitionOption[] }>("/exhibitions"), enabled: changing && !current });
  const publishedForms = (forms.data?.data ?? []).flatMap((item) =>
    item.status === "PUBLISHED" ? (item.versions ?? []).map((version) => ({ id: version.id, label: `${item.name} v${version.versionNumber}` })) : [],
  );
  const changeForm = useMutation({
    mutationFn: () => current
      // API resets every stand copy for this exhibition together.
      ? api(`/assignments/${current.id}/form`, { method: "POST", body: JSON.stringify({ formVersionId: nextFormId }) })
      : api("/assignments", { method: "POST", body: JSON.stringify({ vendorId: vendor?.id, exhibitionId: nextExhibitionId, formVersionId: nextFormId }) }),
    onSuccess: async () => { setChanging(false); setNotice("The form was saved for every stand. Use Send mail on the Contractors list to email the invitation once."); await client.invalidateQueries({ queryKey: ["vendor", params.id] }); },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not change the form."),
  });
  const assignments = usePagedRows(vendor?.assignments ?? []);
  const documents = usePagedRows(vendor?.documents ?? []);
  const history = usePagedRows(
    [
      ...(vendor?.audits ?? []).map((audit) => ({ kind: "audit" as const, ...audit })),
      ...(vendor?.emails ?? []).map((email) => ({ kind: "email" as const, ...email })),
    ].sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime()),
  );
  const archived = vendor?.status === "ARCHIVED" || Boolean(vendor?.archivedAt);
  const remove = useMutation({
    mutationFn: () => api(archived ? "/vendors/delete" : "/vendors/archive", { method: "POST", body: JSON.stringify({ ids: [vendor?.id] }) }),
    onSuccess: () => router.push("/admin/vendors"),
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : archived ? "Could not permanently delete the contractor." : "Could not archive the contractor."),
  });
  const removeStand = useMutation({
    mutationFn: (standNumber: string) => api<{ data: { standNumber: string; contractorDeleted: boolean } }>("/vendors/stands/delete", {
      method: "POST",
      body: JSON.stringify({ vendorId: vendor?.id, standNumber }),
    }),
    onSuccess: async (result) => {
      setRemovingStand(null);
      if (result.data.contractorDeleted) {
        router.push("/admin/vendors");
        return;
      }
      setNotice(`Stand ${result.data.standNumber} deleted.`);
      await client.invalidateQueries({ queryKey: ["vendor", params.id] });
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not delete the stand."),
  });
  if (!vendor) {
    return <LoadingState label="Loading contractor…" description="Opening this contractor profile." />;
  }
  return (
    <div>
      <PageHeader
        title={vendor.companyName}
        description={`${vendor.reference} · ${vendor.contactName} · ${vendor.email}`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={vendor.source || "MANUAL"} />
            <StatusBadge status={vendor.status} />
            {can("assignments.write") && !archived ? <Button onClick={() => { setError(""); setNextFormId(current?.formVersion.id ?? ""); setNextExhibitionId(current?.exhibition.id ?? ""); setChanging(true); }}>Change form</Button> : null}
            {can("vendors.write") ? <Button variant="danger" onClick={() => { setError(""); setRemoving(true); }}>{archived ? "Permanently delete" : "Archive"}</Button> : null}
          </div>
        }
      />
      <Notice message={notice} />
      <ErrorNote className="mb-3" message={error} />
      <p className="mb-4 break-words text-sm text-muted">{[vendor.addressLine1, vendor.city, vendor.country, vendor.phone].filter(Boolean).join(" · ")}</p>
      <div className="grid gap-5 lg:grid-cols-2">
        <section className="min-w-0">
          <h2 className="section-title">Assignments</h2>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>Stand</th><th>Exhibition</th><th>Form</th><th>Status</th><th></th></tr></thead>
              <tbody>
                {assignments.rows.map((assignment) => (
                  <tr key={assignment.id}>
                    <td data-label="Stand">
                      {assignment.vendorStand
                        ? `${assignment.vendorStand.standNumber}${assignment.vendorStand.sponsorCompanyName ? ` · ${assignment.vendorStand.sponsorCompanyName}` : ""}`
                        : "—"}
                    </td>
                    <td>{formatBrandName(assignment.exhibition.name)}</td>
                    <td data-label="Form"><Link className="underline" href={`/admin/reviews/${assignment.id}`}>{assignment.formVersion.template.name} v{assignment.formVersion.versionNumber}</Link></td>
                    <td data-label="Status"><StatusBadge status={assignment.status} /></td>
                    <td data-label="Delete">
                      {can("vendors.write") && !archived && assignment.vendorStand && assignment.status !== "REVOKED" ? (
                        <Button size="sm" variant="danger" onClick={() => { setError(""); setRemovingStand(assignment.vendorStand!.standNumber); }}>Delete stand</Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {assignments.total === 0 ? <p className="text-sm text-muted sm:mt-3">No form has been assigned.</p> : null}
          <Pager page={assignments.page} pageCount={assignments.pageCount} total={assignments.total} rangeStart={assignments.rangeStart} rangeEnd={assignments.rangeEnd} onPage={assignments.setPage} />
        </section>
        <section className="min-w-0">
          <h2 className="section-title">Documents</h2>
          <div className="table-wrap">
            <table className="data">
              <thead><tr><th>File</th><th>Status</th></tr></thead>
              <tbody>
                {documents.rows.map((document) => (
                  <tr key={document.id}>
                    <td><Link className="underline" href={`/admin/documents/vendors/${vendor.id}`}>{document.versions[0]?.filename ?? "Untitled file"}</Link></td>
                    <td data-label="Status"><StatusBadge status={document.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {documents.total === 0 ? <p className="text-sm text-muted sm:mt-3">No files have been uploaded.</p> : null}
          <Pager page={documents.page} pageCount={documents.pageCount} total={documents.total} rangeStart={documents.rangeStart} rangeEnd={documents.rangeEnd} onPage={documents.setPage} />
        </section>
      </div>
      <h2 className="section-title mt-5">Audit history</h2>
      <ul className="grid gap-2 text-sm">
        {history.rows.map((entry) => (
            <li key={`${entry.kind}-${entry.id}`} className="panel flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3.5 py-2.5">
              {entry.kind === "email" ? (
                <span className="inline-flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="font-medium">Email {formatLabel(entry.template).toLowerCase()}</span>
                  <StatusBadge status={entry.status} />
                  <span className="min-w-0 break-words text-muted">{entry.toAddress}</span>
                  {entry.subject ? <span className="min-w-0 break-words text-muted">{entry.subject}</span> : null}
                </span>
              ) : (
                <span className="min-w-0">
                  <span className="font-medium">{formatLabel(entry.action)}</span>
                  {entry.fieldId ? <span className="ml-2 text-muted">field {entry.fieldId.slice(0, 8)}</span> : null}
                </span>
              )}
              <span className="shrink-0 text-xs text-muted sm:text-sm">{formatDate(entry.createdAt)}</span>
            </li>
        ))}
      </ul>
      <Pager page={history.page} pageCount={history.pageCount} total={history.total} rangeStart={history.rangeStart} rangeEnd={history.rangeEnd} onPage={history.setPage} />
      <Modal open={changing} title="Change form" onClose={() => setChanging(false)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); setError(""); changeForm.mutate(); }}>
          <ErrorNote message={error} />
          {!current ? (
            <Field label="Exhibition">
              <select className={inputClass} required value={nextExhibitionId} onChange={(event) => setNextExhibitionId(event.target.value)}>
                <option value="">Select</option>
                {(exhibitions.data?.data ?? []).map((exhibition) => <option key={exhibition.id} value={exhibition.id}>{formatBrandName(exhibition.name)}</option>)}
              </select>
            </Field>
          ) : null}
          <Field label="Form" hint="This resets every stand form for this exhibition, even after the contractor has sent it. Use Send mail once from the Contractors list.">
            <select className={inputClass} required value={nextFormId} onChange={(event) => setNextFormId(event.target.value)}>
              <option value="">Select</option>
              {publishedForms.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
            </select>
          </Field>
          <Button type="submit" variant="primary" disabled={changeForm.isPending || !nextFormId}>Save form</Button>
        </form>
      </Modal>
      <Modal open={removing} title={archived ? "Permanently delete contractor" : "Archive contractor"} onClose={() => setRemoving(false)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); remove.mutate(); }}>
          <ErrorNote message={error} />
          <p className="text-sm">
            {archived
              ? `Permanently delete ${vendor.companyName}? This removes the contractor and their forms. This cannot be undone.`
              : `Archive ${vendor.companyName}? The contractor leaves the active list. You can open archived contractors later and permanently delete them.`}
          </p>
          <ModalActions>
            <Button type="button" onClick={() => setRemoving(false)}>Cancel</Button>
            <Button type="submit" variant="danger" disabled={remove.isPending}>{archived ? "Permanently delete" : "Archive"}</Button>
          </ModalActions>
        </form>
      </Modal>
      <Modal open={Boolean(removingStand)} title="Delete stand" onClose={() => setRemovingStand(null)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); if (removingStand) removeStand.mutate(removingStand); }}>
          <ErrorNote message={error} />
          <p className="text-sm">
            Delete stand {removingStand}? This removes the stand and its form. If it is the contractor&apos;s only stand, the contractor account is deleted too.
          </p>
          <ModalActions>
            <Button type="button" onClick={() => setRemovingStand(null)}>Cancel</Button>
            <Button type="submit" variant="danger" disabled={removeStand.isPending}>Delete stand</Button>
          </ModalActions>
        </form>
      </Modal>
    </div>
  );
}
