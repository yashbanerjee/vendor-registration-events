"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useState } from "react";
import { ApiError, api } from "@/lib/api";
import { formatDate, formatLabel } from "@/lib/utils";
import { useCan } from "@/lib/permissions";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, Field, LoadingState, Modal, ModalActions, Notice, PageHeader, inputClass } from "@/components/ui";

type FormRow = {
  id: string;
  name: string;
  scope: string;
  status: string;
  description: string;
  createdAt: string;
  updatedAt: string;
  versions: { versionNumber: number }[];
};

export default function FormsPage() {
  const client = useQueryClient();
  const canEdit = useCan()("forms.write");
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [removing, setRemoving] = useState<FormRow | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const query = useQuery({ queryKey: ["forms"], queryFn: () => api<{ data: FormRow[] }>("/forms") });
  const forms = usePagedRows(query.data?.data ?? []);
  const create = useMutation({
    mutationFn: () => api<{ data: { id: string } }>("/forms", { method: "POST", body: JSON.stringify({ name, scope: "GLOBAL" }) }),
    onSuccess: async () => { setOpen(false); setName(""); setError(""); setNotice("Form created."); await client.invalidateQueries({ queryKey: ["forms"] }); },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not create the form."),
  });
  const remove = useMutation({
    mutationFn: () => api("/forms/archive", { method: "POST", body: JSON.stringify({ ids: [removing?.id] }) }),
    onSuccess: async () => {
      setNotice(`${removing?.name ?? "Form"} deleted.`);
      setRemoving(null);
      setError("");
      await client.invalidateQueries({ queryKey: ["forms"] });
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Could not delete the form."),
  });
  return (
    <div>
      <PageHeader title="Forms" description="Write the questions a vendor answers online. Publish a form when it is ready to send." actions={canEdit ? <Button variant="primary" onClick={() => setOpen(true)}>New form</Button> : undefined} />
      <ErrorNote className="mb-3" message={error} />
      <Notice message={notice} />
      {query.isLoading ? <LoadingState label="Loading forms…" description="Fetching form templates." /> : null}
      <div className="table-wrap">
        <table className="data">
          <thead>
            <tr>
              <th>Name</th>
              <th>Scope</th>
              <th>Status</th>
              <th>Latest version</th>
              <th>Created</th>
              <th>Updated</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {forms.rows.map((form) => (
              <tr key={form.id}>
                <td><Link className="font-medium underline" href={`/admin/forms/${form.id}`}>{form.name}</Link></td>
                <td data-label="Scope">{formatLabel(form.scope)}</td>
                <td data-label="Status">{formatLabel(form.status)}</td>
                <td data-label="Latest version">{form.versions[0]?.versionNumber ?? "Draft"}</td>
                <td data-label="Created" className="whitespace-nowrap">{formatDate(form.createdAt)}</td>
                <td data-label="Updated" className="whitespace-nowrap">{formatDate(form.updatedAt)}</td>
                <td className="text-right">
                  <div className="inline-flex gap-2">
                    <Button size="sm" asChild>
                      <Link href={`/admin/forms/${form.id}`}>{canEdit ? "Edit" : "View"}</Link>
                    </Button>
                    {canEdit ? <Button size="sm" variant="danger" onClick={() => { setError(""); setRemoving(form); }}>Delete</Button> : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pager page={forms.page} pageCount={forms.pageCount} total={forms.total} rangeStart={forms.rangeStart} rangeEnd={forms.rangeEnd} onPage={forms.setPage} />
      <Modal open={open} title="New form" onClose={() => setOpen(false)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
          <Field label="Name"><input className={inputClass} required value={name} onChange={(event) => setName(event.target.value)} /></Field>
          <Button type="submit" variant="primary">Create draft</Button>
        </form>
      </Modal>
      <Modal open={Boolean(removing)} title="Delete form" onClose={() => setRemoving(null)}>
        <form className="grid gap-3" onSubmit={(event) => { event.preventDefault(); remove.mutate(); }}>
          <p className="text-sm">Delete {removing?.name}? It leaves this list and cannot be assigned again. Answers already sent stay on record. A company that has not sent it yet will no longer see it.</p>
          <ModalActions>
            <Button type="button" onClick={() => setRemoving(null)}>Cancel</Button>
            <Button type="submit" variant="danger" disabled={remove.isPending}>Delete</Button>
          </ModalActions>
        </form>
      </Modal>
    </div>
  );
}
