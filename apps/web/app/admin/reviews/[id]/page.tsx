"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, Paperclip, X } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useRef, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { formatDate } from "@/lib/utils";
import { useCan } from "@/lib/permissions";
import { InlineFilePreview, RemoteFileLink } from "@/components/file-preview";
import { Pager, usePagedRows } from "@/components/pager";
import { Button, ErrorNote, Field, LoadingState, Modal, ModalActions, Notice, PageHeader, StatusBadge, textareaClass } from "@/components/ui";
import { isFieldVisible, type FormField, type FormSchemaDefinition } from "@vmp/shared";
import { displayAnswer, fileEntries } from "@/lib/answer-text";
import { ShareLinkDialog } from "@/components/share-link-dialog";

type Review = {
  data: {
    id: string;
    status: string;
    lockVersion: number;
    stand: { id: string | null; standNumber: string; sponsorCompanyName: string } | null;
    vendor: { id: string; companyName: string; email: string; contactName: string };
    exhibition: { name: string; code: string; venue: string };
    form: { name: string; versionNumber: number; schema: FormSchemaDefinition };
    values: Record<string, unknown>;
    retiredFiles?: RetiredFile[];
    previousFiles?: RetiredFile[];
    revisions: { id: string; revisionNumber: number; createdAt: string }[];
    notes: { id: string; body: string; createdAt: string }[];
    correction: { fields: { fieldId: string; note: string; files?: AttachedFile[] }[] } | null;
  };
};

/** An earlier upload kept after the field's template was replaced. */
type RetiredFile = { documentId: string; fieldKey: string; filename: string; uploadedAt: string };

/** A file attached to a field's comment. It goes with the correction email. */
type AttachedFile = { id: string; filename: string; sizeBytes: number };
const MAX_FILES_PER_COMMENT = 5;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const TEXT_FIELD_TYPES = new Set([
  "text",
  "textarea",
  "email",
  "tel",
  "number",
  "currency",
  "date",
  "time",
  "datetime",
  "select",
  "multiselect",
  "radio",
  "url",
  "address",
  "country",
]);

function canRemoveTextField(field: FormField, stand: Review["data"]["stand"]) {
  if (!TEXT_FIELD_TYPES.has(field.type)) return false;
  if (field.key === "stand_number" && stand?.standNumber.trim()) return false;
  if (field.key === "sponsor_exhibitor_company_name" && stand?.sponsorCompanyName.trim()) return false;
  return true;
}

function sizeLabel(bytes: number) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export default function ReviewDetailPage() {
  const params = useParams<{ id: string }>();
  const client = useQueryClient();
  const can = useCan();
  const query = useQuery({
    queryKey: ["assignment", params.id],
    queryFn: async () => {
      const result = await api<Review>(`/assignments/${params.id}`);
      // Opening the form marks it read for this admin — refresh list badges.
      await Promise.all([
        client.invalidateQueries({ queryKey: ["reviews"] }),
        client.invalidateQueries({ queryKey: ["reviews", "unread-count"] }),
        client.invalidateQueries({ queryKey: ["dashboard"] }),
      ]);
      return result;
    },
  });
  const [marked, setMarked] = useState<Record<string, boolean>>({});
  const [comments, setComments] = useState<Record<string, string>>({});
  const [attached, setAttached] = useState<Record<string, AttachedFile[]>>({});
  const [uploadingField, setUploadingField] = useState("");
  const [fileError, setFileError] = useState<{ fieldId: string; message: string } | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [confirmCorrection, setConfirmCorrection] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [removedIds, setRemovedIds] = useState<string[]>([]);
  const [removedFieldIds, setRemovedFieldIds] = useState<string[]>([]);
  const [pendingUploads, setPendingUploads] = useState<Record<string, File[]>>({});
  const [savingDocuments, setSavingDocuments] = useState(false);
  const review = query.data?.data;
  const markedIds = Object.entries(marked).filter(([, on]) => on).map(([fieldId]) => fieldId);
  const readyFields = markedIds
    .filter((fieldId) => (comments[fieldId] ?? "").trim().length >= 3)
    .map((fieldId) => ({ fieldId, note: comments[fieldId].trim(), attachmentIds: (attached[fieldId] ?? []).map((file) => file.id) }));

  async function attachFiles(fieldId: string, chosen: File[]) {
    setFileError(null);
    const room = MAX_FILES_PER_COMMENT - (attached[fieldId]?.length ?? 0);
    if (chosen.length > room) {
      setFileError({ fieldId, message: room <= 0 ? `You can attach up to ${MAX_FILES_PER_COMMENT} files to one comment.` : `Only ${room} more file${room === 1 ? "" : "s"} can be attached to this comment.` });
      return;
    }
    const tooBig = chosen.find((file) => file.size > MAX_FILE_BYTES);
    if (tooBig) {
      setFileError({ fieldId, message: `${tooBig.name} is larger than 10 MB. Each file must be 10 MB or smaller so it can go by email.` });
      return;
    }
    setUploadingField(fieldId);
    try {
      for (const file of chosen) {
        const body = new FormData();
        body.set("fieldId", fieldId);
        body.set("file", file);
        const result = await api<{ data: AttachedFile }>(`/assignments/${params.id}/correction-files`, { method: "POST", body });
        setAttached((current) => ({ ...current, [fieldId]: [...(current[fieldId] ?? []), result.data] }));
        setMarked((current) => ({ ...current, [fieldId]: true }));
      }
    } catch (caught) {
      setFileError({ fieldId, message: caught instanceof ApiError ? caught.message : "The file could not be attached. Please try again." });
    } finally {
      setUploadingField("");
    }
  }

  async function detachFile(fieldId: string, file: AttachedFile) {
    setFileError(null);
    setAttached((current) => ({ ...current, [fieldId]: (current[fieldId] ?? []).filter((item) => item.id !== file.id) }));
    try {
      await api(`/assignments/${params.id}/correction-files/${file.id}`, { method: "DELETE" });
    } catch {
      // The file was only ever staged; if the cleanup call fails it is simply never sent.
    }
  }

  const correct = useMutation({
    mutationFn: () => {
      if (markedIds.length === 0) throw new Error("Mark at least one field.");
      if (readyFields.length !== markedIds.length) throw new Error("Write a comment on every marked field.");
      return api<Review>(`/assignments/${params.id}/corrections`, {
        method: "POST",
        body: JSON.stringify({
          lockVersion: review?.lockVersion,
          fields: readyFields,
        }),
      });
    },
    onSuccess: async (result) => {
      setConfirmCorrection(false);
      setError("");
      const fileCount = readyFields.reduce((sum, item) => sum + item.attachmentIds.length, 0);
      setMarked({});
      setComments({});
      setAttached({});
      setMessage(`One email was sent to ${review?.vendor.email} with ${readyFields.length} field${readyFields.length === 1 ? "" : "s"} and the comments${fileCount ? ` and ${fileCount} attached file${fileCount === 1 ? "" : "s"}` : ""}.`);
      client.setQueryData(["assignment", params.id], result);
      await client.invalidateQueries({ queryKey: ["reviews"] });
    },
    onError: (caught) => {
      setConfirmCorrection(false);
      setError(caught instanceof ApiError ? caught.message : caught instanceof Error ? caught.message : "Correction request failed.");
    },
  });
  const approve = useMutation({
    mutationFn: () => api<Review>(`/assignments/${params.id}/approve`, { method: "POST", body: JSON.stringify({ lockVersion: review?.lockVersion }) }),
    onSuccess: async (result) => {
      setError("");
      setMessage("Accepted. The status is now approved.");
      client.setQueryData(["assignment", params.id], result);
      await client.invalidateQueries({ queryKey: ["reviews"] });
    },
    onError: (caught) => setError(caught instanceof ApiError ? caught.message : "Approval failed."),
  });
  const addNote = useMutation({
    mutationFn: () => api(`/assignments/${params.id}/notes`, { method: "POST", body: JSON.stringify({ body: note }) }),
    onSuccess: async () => { setNote(""); await client.invalidateQueries({ queryKey: ["assignment", params.id] }); },
  });

  const notes = usePagedRows(review?.notes ?? []);
  const revisions = usePagedRows(review?.revisions ?? []);
  if (!review) {
    return query.isError
      ? <ErrorNote message="This submission could not be loaded." />
      : <LoadingState label="Loading submission…" description="Opening the vendor’s submitted form and files." />;
  }
  const canReview = can("submissions.review");
  const reviewable = canReview && (review.status === "SUBMITTED_PENDING_REVIEW" || review.status === "RESUBMITTED_PENDING_REVIEW");
  const canEditDocuments = canReview && review.status !== "REVOKED" && review.status !== "WITHDRAWN";
  const pendingUploadCount = Object.values(pendingUploads).reduce((sum, files) => sum + files.length, 0);
  const documentChanges = removedIds.length + removedFieldIds.length + pendingUploadCount;

  async function saveDocuments() {
    if (!review || documentChanges === 0) return;
    setSavingDocuments(true);
    setError("");
    try {
      const uploads: { fieldId: string; documentId: string; filename: string }[] = [];
      for (const [fieldId, files] of Object.entries(pendingUploads)) {
        for (const [index, file] of files.entries()) {
          const body = new FormData();
          body.set("file", file);
          if (index > 0) body.set("append", "true");
          body.set("assignmentId", review.id);
          body.set("fieldId", fieldId);
          body.set("vendorId", review.vendor.id);
          const uploaded = await api<{ data: { id: string; versions: { filename: string }[] } }>("/documents", { method: "POST", body });
          uploads.push({
            fieldId,
            documentId: uploaded.data.id,
            filename: uploaded.data.versions[0]?.filename ?? file.name,
          });
        }
      }
      const result = await api<Review>(`/assignments/${review.id}/form-documents`, {
        method: "POST",
        body: JSON.stringify({ lockVersion: review.lockVersion, removedDocumentIds: removedIds, removedFieldIds, uploads }),
      });
      setRemovedIds([]);
      setRemovedFieldIds([]);
      setPendingUploads({});
      setMessage(`Saved. An email was sent to ${review.vendor.email} and to you.`);
      client.setQueryData(["assignment", params.id], result);
      await client.invalidateQueries({ queryKey: ["assignment", params.id] });
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : caught instanceof Error ? caught.message : "The form changes could not be saved.");
    } finally {
      setSavingDocuments(false);
    }
  }

  return (
    <div>
      <PageHeader
        title={review.vendor.companyName}
        description={[
          review.stand?.standNumber ? `Stand ${review.stand.standNumber}` : null,
          review.stand?.sponsorCompanyName || null,
          `${review.form.name} v${review.form.versionNumber}`,
          review.exhibition.name,
        ].filter(Boolean).join(" · ")}
        actions={(
        <div className="flex flex-wrap items-center gap-2">
          {can("reports.export") ? <Button size="sm" onClick={() => setShareOpen(true)}><Link2 size={14} aria-hidden /> Share link</Button> : null}
          <StatusBadge status={review.status} />
        </div>
      )} />
      <ShareLinkDialog open={shareOpen} assignmentId={review.id} companyName={review.vendor.companyName} onClose={() => setShareOpen(false)} />
      <p className="mb-4 break-words text-sm text-muted">{[review.vendor.contactName, review.vendor.email, review.exhibition.venue].filter(Boolean).join(" · ")}</p>
      <ErrorNote className="mb-3" message={error} />
      <Notice message={message} />
      <div className="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_300px]">
        <div className="grid min-w-0 gap-4">
          {reviewable ? <p className="text-sm text-muted">Each answer is shown below. Mark a field that needs a change and write a comment on that field. The vendor gets one email with every marked field and its comment.</p> : null}
          {canEditDocuments ? <p className="text-sm text-muted">Remove a text field or a file, or upload a replacement, then Save. The contractor and the review team are emailed. The email includes any text that was removed. A removed answer or file must be filled again by the contractor. After an electric power requirement is removed, the contractor can upload it again.</p> : null}
          <AnswerList
            schema={review.form.schema}
            values={review.values}
            retiredFiles={review.retiredFiles ?? []}
            previousFiles={review.previousFiles ?? []}
            stand={review.stand}
            previous={review.correction?.fields ?? []}
            reviewable={reviewable}
            canEditDocuments={canEditDocuments}
            removedIds={removedIds}
            removedFieldIds={removedFieldIds}
            pendingUploads={pendingUploads}
            onRemoveFile={(documentId) => setRemovedIds((current) => current.includes(documentId) ? current : [...current, documentId])}
            onUndoRemove={(documentId) => setRemovedIds((current) => current.filter((id) => id !== documentId))}
            onRemoveField={(fieldId) => setRemovedFieldIds((current) => current.includes(fieldId) ? current : [...current, fieldId])}
            onUndoRemoveField={(fieldId) => setRemovedFieldIds((current) => current.filter((id) => id !== fieldId))}
            onPickFiles={(fieldId, files, multiple) => setPendingUploads((current) => ({ ...current, [fieldId]: multiple ? [...(current[fieldId] ?? []), ...files] : files.slice(0, 1) }))}
            onDropPending={(fieldId, index) => setPendingUploads((current) => ({ ...current, [fieldId]: (current[fieldId] ?? []).filter((_, itemIndex) => itemIndex !== index) }))}
            marked={marked}
            comments={comments}
            attached={attached}
            uploadingField={uploadingField}
            fileError={fileError}
            onAttach={(fieldId, chosen) => void attachFiles(fieldId, chosen)}
            onDetach={(fieldId, file) => void detachFile(fieldId, file)}
            onMark={(fieldId, on) => setMarked((current) => ({ ...current, [fieldId]: on }))}
            onComment={(fieldId, value) => {
              setComments((current) => ({ ...current, [fieldId]: value }));
              if (value.trim()) setMarked((current) => ({ ...current, [fieldId]: true }));
            }}
          />
        </div>
        <aside className="panel grid h-fit min-w-0 gap-3 p-4">
          <h2 className="text-base font-semibold">Decision</h2>
          {canEditDocuments ? (
            <>
              <p className="text-xs text-muted">{documentChanges === 0 ? "No changes yet." : `${documentChanges} change${documentChanges === 1 ? "" : "s"} ready to save.`}</p>
              <Button variant="primary" onClick={() => void saveDocuments()} disabled={savingDocuments || documentChanges === 0}>
                {savingDocuments ? "Saving…" : "Save"}
              </Button>
            </>
          ) : null}
          {reviewable ? (
            <>
              <p className="text-xs text-muted">{markedIds.length === 0 ? "No fields marked." : `${readyFields.length} of ${markedIds.length} marked fields have a comment.`}</p>
              <Button
                variant="primary"
                onClick={() => setConfirmCorrection(true)}
                disabled={correct.isPending || markedIds.length === 0 || readyFields.length !== markedIds.length}
              >
                Request correction
              </Button>
              <Button onClick={() => approve.mutate()} disabled={approve.isPending}>Approve submission</Button>
            </>
          ) : <p className="text-sm text-muted">{canReview ? "This submission is not waiting for a decision." : "You can view this submission but your role cannot approve or request changes."}</p>}
          <Modal
            open={confirmCorrection}
            title="Send correction email?"
            onClose={() => { if (!correct.isPending) setConfirmCorrection(false); }}
          >
            <p className="text-sm leading-6 text-muted">
              This will email {review.vendor.companyName} at {review.vendor.email} about {readyFields.length} field{readyFields.length === 1 ? "" : "s"} that need to be updated.
            </p>
            <div className="mt-4">
              <ModalActions>
                <Button type="button" disabled={correct.isPending} onClick={() => setConfirmCorrection(false)}>
                  Cancel
                </Button>
                <Button type="button" variant="primary" disabled={correct.isPending} onClick={() => correct.mutate()}>
                  {correct.isPending ? "Sending…" : "OK"}
                </Button>
              </ModalActions>
            </div>
          </Modal>
          <Link className="text-sm underline" href={`/admin/documents/vendors/${review.vendor.id}`}>Open document archive</Link>
          <h3 className="text-sm font-semibold">Internal notes</h3>
          <ul className="grid gap-2 text-sm">
            {notes.rows.map((item) => <li key={item.id} className="break-words rounded-md bg-secondary px-2.5 py-2">{item.body}<span className="mt-1 block text-xs text-muted">{formatDate(item.createdAt)}</span></li>)}
          </ul>
          <Pager page={notes.page} pageCount={notes.pageCount} total={notes.total} rangeStart={notes.rangeStart} rangeEnd={notes.rangeEnd} onPage={notes.setPage} />
          {canReview ? (
            <>
              <Field label="Add note"><textarea className={textareaClass} value={note} onChange={(event) => setNote(event.target.value)} /></Field>
              <Button onClick={() => addNote.mutate()} disabled={!note.trim()}>Save note</Button>
            </>
          ) : null}
          <h3 className="text-sm font-semibold">Revisions</h3>
          <ul className="text-sm text-muted">
            {revisions.rows.map((revision) => <li key={revision.id}>Revision {revision.revisionNumber} · {formatDate(revision.createdAt)}</li>)}
          </ul>
          <Pager page={revisions.page} pageCount={revisions.pageCount} total={revisions.total} rangeStart={revisions.rangeStart} rangeEnd={revisions.rangeEnd} onPage={revisions.setPage} />
        </aside>
      </div>
    </div>
  );
}

function AnswerList({
  schema,
  values,
  retiredFiles,
  previousFiles,
  stand,
  previous,
  reviewable,
  canEditDocuments,
  removedIds,
  removedFieldIds,
  pendingUploads,
  marked,
  comments,
  attached,
  uploadingField,
  fileError,
  onAttach,
  onDetach,
  onMark,
  onComment,
  onRemoveFile,
  onUndoRemove,
  onRemoveField,
  onUndoRemoveField,
  onPickFiles,
  onDropPending,
}: {
  schema: FormSchemaDefinition;
  values: Record<string, unknown>;
  retiredFiles: RetiredFile[];
  previousFiles: RetiredFile[];
  stand: Review["data"]["stand"];
  previous: { fieldId: string; note: string; files?: AttachedFile[] }[];
  reviewable: boolean;
  canEditDocuments: boolean;
  removedIds: string[];
  removedFieldIds: string[];
  pendingUploads: Record<string, File[]>;
  marked: Record<string, boolean>;
  comments: Record<string, string>;
  attached: Record<string, AttachedFile[]>;
  uploadingField: string;
  fileError: { fieldId: string; message: string } | null;
  onAttach: (fieldId: string, files: File[]) => void;
  onDetach: (fieldId: string, file: AttachedFile) => void;
  onMark: (fieldId: string, on: boolean) => void;
  onComment: (fieldId: string, value: string) => void;
  onRemoveFile: (documentId: string) => void;
  onUndoRemove: (documentId: string) => void;
  onRemoveField: (fieldId: string) => void;
  onUndoRemoveField: (fieldId: string) => void;
  onPickFiles: (fieldId: string, files: File[], multiple: boolean) => void;
  onDropPending: (fieldId: string, index: number) => void;
}) {
  const byId = new Map(schema.fields.map((field) => [field.id, field]));
  const sections = [...schema.sections].sort((a, b) => a.order - b.order);
  return (
    <div className="grid gap-4">
      {sections.map((section) => {
        const fields = schema.fields.filter((field) => field.sectionId === section.id).sort((a, b) => a.order - b.order).filter((field) => isFieldVisible(field, values, byId));
        return (
          <section key={section.id} className="panel min-w-0 p-4 sm:p-5">
            <h2 className="text-base font-semibold">{section.title}</h2>
            {section.description ? <p className="mt-1 text-sm text-muted">{section.description}</p> : null}
            <div className="mt-4 grid gap-4">
              {fields.map((field) => {
                if (field.type === "heading") return <h3 key={field.id} className="text-sm font-semibold">{field.label}</h3>;
                if (field.type === "info") return <p key={field.id} className="text-sm text-muted">{field.description || field.label}</p>;
                const earlierEntry = previous.find((item) => item.fieldId === field.id);
                const earlier = earlierEntry?.note;
                const earlierFiles = earlierEntry?.files ?? [];
                const files = attached[field.id] ?? [];
                const on = Boolean(marked[field.id]);
                const oldFiles = retiredFiles.filter((file) => file.fieldKey === field.key);
                const currentFiles = fileEntries(values[field.id]);
                const earlierDesigns = (field.key === "renders_3d" || field.key === "files_7") && currentFiles.length === 0
                  ? previousFiles.filter((file) => file.fieldKey === field.key)
                  : [];
                return (
                  <article key={field.id} className={`grid min-w-0 gap-2 rounded-lg border p-3 sm:p-4 ${on ? "border-brand bg-[var(--badge-info-bg)]" : "border-border"}`}>
                    <h3 className="text-sm font-semibold">{field.label}</h3>
                    <Answer
                      field={field}
                      value={values[field.id]}
                      canEditDocuments={canEditDocuments}
                      canRemoveText={canRemoveTextField(field, stand)}
                      removedIds={removedIds}
                      fieldRemoved={removedFieldIds.includes(field.id)}
                      pendingFiles={pendingUploads[field.id] ?? []}
                      onRemoveFile={onRemoveFile}
                      onUndoRemove={onUndoRemove}
                      onRemoveField={() => onRemoveField(field.id)}
                      onUndoRemoveField={() => onUndoRemoveField(field.id)}
                      onPickFiles={(files) => onPickFiles(field.id, files, field.type === "files")}
                      onDropPending={(index) => onDropPending(field.id, index)}
                    />
                    {oldFiles.length ? (
                      <div className="mt-2 grid min-w-0 gap-3 border-t border-border pt-3">
                        <h4 className="text-sm font-semibold">{field.label} (Old)</h4>
                        {oldFiles.map((file) => (
                          <div key={file.documentId} className="grid min-w-0 gap-1">
                            <p className="text-xs text-muted">Uploaded {formatDate(file.uploadedAt)}</p>
                            <InlineFilePreview documentId={file.documentId} filename={file.filename} />
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {earlierDesigns.length ? (
                      <div className="mt-2 grid min-w-0 gap-3 border-t border-border pt-3">
                        <h4 className="text-sm font-semibold">Previous designs</h4>
                        <p className="text-xs text-muted">These files were removed and the 3D Renders field is empty.</p>
                        {earlierDesigns.map((file) => (
                          <div key={file.documentId} className="grid min-w-0 gap-1">
                            <p className="text-xs text-muted">Uploaded {formatDate(file.uploadedAt)}</p>
                            <InlineFilePreview documentId={file.documentId} filename={file.filename} />
                          </div>
                        ))}
                      </div>
                    ) : null}
                    {earlier ? (
                      <p className="text-sm text-[var(--badge-warning-fg)]">
                        Previous comment: {earlier}
                        {earlierFiles.length ? <span className="mt-0.5 block text-xs">Files sent: {earlierFiles.map((file) => file.filename).join(", ")}</span> : null}
                      </p>
                    ) : null}
                    {reviewable ? (
                      <div className="grid gap-2 border-t border-border pt-2">
                        <label className="flex min-h-9 items-center gap-2 text-sm">
                          <input type="checkbox" checked={on} onChange={(event) => onMark(field.id, event.target.checked)} />
                          Mark this field
                        </label>
                        <Field label="Comment">
                          <textarea className={textareaClass} value={comments[field.id] ?? ""} onChange={(event) => onComment(field.id, event.target.value)} placeholder="Tell the vendor what to change" />
                        </Field>
                        <div className="grid gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <AttachButton
                              label={uploadingField === field.id ? "Attaching…" : files.length ? "Attach more files" : "Attach files"}
                              disabled={uploadingField === field.id || files.length >= MAX_FILES_PER_COMMENT}
                              onPick={(chosen) => onAttach(field.id, chosen)}
                            />
                            <span className="text-xs text-muted">Sent with the email. Up to {MAX_FILES_PER_COMMENT} files, 10 MB each.</span>
                          </div>
                          {files.length ? (
                            <ul className="grid gap-1.5">
                              {files.map((file) => (
                                <li key={file.id} className="flex min-w-0 items-center gap-2 rounded-md border border-border bg-[var(--tint)] px-2.5 py-1.5 text-sm">
                                  <Paperclip size={14} className="shrink-0 text-muted" aria-hidden />
                                  <span className="min-w-0 flex-1 truncate" title={file.filename}>{file.filename}</span>
                                  <span className="shrink-0 text-xs text-muted">{sizeLabel(file.sizeBytes)}</span>
                                  <button type="button" className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-secondary" aria-label={`Remove ${file.filename}`} onClick={() => onDetach(field.id, file)}>
                                    <X size={14} aria-hidden />
                                  </button>
                                </li>
                              ))}
                            </ul>
                          ) : null}
                          {fileError?.fieldId === field.id ? <p className="text-sm text-[var(--badge-danger-fg,#ff8a8a)]" role="alert">{fileError.message}</p> : null}
                        </div>
                      </div>
                    ) : null}
                  </article>
                );
              })}
            </div>
          </section>
        );
      })}
    </div>
  );
}

/**
 * Opens the file picker from a button. The input is `display: none` on purpose: a visually hidden input
 * is positioned against the page, not this scrolling panel, and the browser then scrolls the whole page to it.
 */
function AttachButton({ label, disabled, onPick, multiple = true, accept }: { label: string; disabled: boolean; onPick: (files: File[]) => void; multiple?: boolean; accept?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        className="inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-3 text-sm font-medium hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50"
        onClick={() => input.current?.click()}
      >
        <Paperclip size={14} aria-hidden /> {label}
      </button>
      <input
        ref={input}
        type="file"
        multiple={multiple}
        accept={accept}
        className="hidden"
        tabIndex={-1}
        onChange={(event) => {
          const chosen = Array.from(event.target.files ?? []);
          event.target.value = "";
          if (chosen.length) onPick(chosen);
        }}
      />
    </>
  );
}

function Answer({
  field,
  value,
  canEditDocuments,
  canRemoveText,
  removedIds,
  fieldRemoved,
  pendingFiles,
  onRemoveFile,
  onUndoRemove,
  onRemoveField,
  onUndoRemoveField,
  onPickFiles,
  onDropPending,
}: {
  field: FormField;
  value: unknown;
  canEditDocuments: boolean;
  canRemoveText: boolean;
  removedIds: string[];
  fieldRemoved: boolean;
  pendingFiles: File[];
  onRemoveFile: (documentId: string) => void;
  onUndoRemove: (documentId: string) => void;
  onRemoveField: () => void;
  onUndoRemoveField: () => void;
  onPickFiles: (files: File[]) => void;
  onDropPending: (index: number) => void;
}) {
  const fileField = field.type === "file" || field.type === "image" || field.type === "files" || field.type === "reupload";
  const text = displayAnswer(field, value);
  if (!fileField) {
    if (fieldRemoved && text) {
      return (
        <div className="grid gap-1 text-sm">
          <p className="whitespace-pre-wrap break-words text-muted line-through">{text}</p>
          <button type="button" className="justify-self-start underline" onClick={onUndoRemoveField}>Undo remove</button>
        </div>
      );
    }
    if (!text) return <p className="text-sm text-muted">Not answered</p>;
    return (
      <div className="grid gap-1">
        <p className="whitespace-pre-wrap break-words text-sm">{text}</p>
        {canEditDocuments && canRemoveText ? (
          <button type="button" className="justify-self-start text-sm font-medium text-[var(--badge-danger-fg,#ff8a8a)] underline" onClick={onRemoveField}>
            Remove
          </button>
        ) : null}
      </div>
    );
  }
  const files = fileEntries(value);
  const visible = files.filter((file) => !file.documentId || !removedIds.includes(file.documentId));
  const removed = files.filter((file) => file.documentId && removedIds.includes(file.documentId));
  const accept = field.type === "image" ? "image/*" : field.file?.accept?.join(",");
  return (
    <div className="grid gap-3 text-sm">
      {field.type === "reupload" && field.template?.assetId && field.template.filename ? (
        <div>
          <p className="text-xs text-muted">File provided to the vendor</p>
          <RemoteFileLink path={`/form-assets/${field.template.assetId}/content`} filename={field.template.filename} />
        </div>
      ) : null}
      {visible.length === 0 && pendingFiles.length === 0 ? <p className="text-sm text-muted">Not answered</p> : null}
      {visible.length ? (
        <ul className="grid gap-2">
          {visible.map((file) => (
            <li key={file.documentId || file.filename} className="grid gap-1">
              {field.type === "reupload" ? <p className="text-xs text-muted">Completed file</p> : null}
              {file.documentId ? <InlineFilePreview documentId={file.documentId} filename={file.filename} /> : file.filename}
              {canEditDocuments && file.documentId ? (
                <button type="button" className="justify-self-start text-sm font-medium text-[var(--badge-danger-fg,#ff8a8a)] underline" onClick={() => onRemoveFile(file.documentId)}>
                  Remove
                </button>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
      {removed.length ? (
        <ul className="grid gap-1">
          {removed.map((file) => (
            <li key={file.documentId} className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <span className="line-through">{file.filename}</span>
              <button type="button" className="underline" onClick={() => onUndoRemove(file.documentId)}>Undo remove</button>
            </li>
          ))}
        </ul>
      ) : null}
      {pendingFiles.length ? (
        <ul className="grid gap-1">
          {pendingFiles.map((file, index) => (
            <li key={`${file.name}-${index}`} className="flex flex-wrap items-center gap-2">
              <span>{file.name}</span>
              <span className="text-xs text-muted">{visible.length ? "Not saved yet · replaces the current files" : "Not saved yet"}</span>
              <button type="button" className="underline" onClick={() => onDropPending(index)}>Remove</button>
            </li>
          ))}
        </ul>
      ) : null}
      {canEditDocuments ? (
        <AttachButton
          label={
            field.type === "files"
              ? pendingFiles.length ? "Add more files" : visible.length ? "Replace files" : "Upload files"
              : visible.length || pendingFiles.length ? "Replace file" : "Upload file"
          }
          disabled={false}
          multiple={field.type === "files"}
          accept={accept}
          onPick={onPickFiles}
        />
      ) : null}
    </div>
  );
}
