"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { DeadlineCountdown } from "@/components/deadline-countdown";
import { ClipboardList, Store } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { FormValidationError, validateSubmission, type FormField, type FormSchemaDefinition } from "@vmp/shared";
import { FormRenderer } from "@/components/form-renderer";
import { ApiError, api } from "@/lib/api";
import { vendorErrorMessage, vendorFieldMessage } from "@/lib/errors";
import { formatBrandName, formatDate } from "@/lib/utils";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ErrorNote, LoadingState, Modal, ModalActions, Notice, StatusBadge } from "@/components/ui";
import { ImportantNotice } from "@/components/important-notice";

const AUTOSAVE_DELAY_MS = 900;

export type VendorAssignment = {
  id: string;
  status: string;
  lockVersion: number;
  deadline: string | null;
  submittedAt?: string | null;
  stand: { id: string | null; standNumber: string; sponsorCompanyName: string } | null;
  form: { name: string; versionNumber?: number; schema: FormSchemaDefinition };
  exhibition: { name: string };
  vendor: {
    id: string;
    reference: string;
    companyName: string;
    contactName: string;
    email: string;
    phone: string | null;
  };
  values: Record<string, unknown>;
  editableFieldIds: string[];
  correction: { fields: { fieldId: string; note: string }[] } | null;
};

type AutosaveState = "idle" | "saving" | "saved" | "error";

function serializeValues(values: Record<string, unknown>) {
  return JSON.stringify(values);
}

const backupKey = (assignmentId: string) => `vmp-draft:${assignmentId}`;

/** Browser-side safety copy of answers that are not yet on the server. */
function writeBackup(assignmentId: string, values: Record<string, unknown>) {
  try {
    window.sessionStorage.setItem(backupKey(assignmentId), serializeValues(values));
  } catch {
    // Storage may be full or blocked; the server autosave still applies.
  }
}

function readBackup(assignmentId: string): Record<string, unknown> | null {
  try {
    const raw = window.sessionStorage.getItem(backupKey(assignmentId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function clearBackup(assignmentId: string) {
  try {
    window.sessionStorage.removeItem(backupKey(assignmentId));
  } catch {
    // Ignore.
  }
}

function isUploadFieldType(type: FormField["type"]) {
  return type === "file" || type === "files" || type === "reupload" || type === "image";
}

export function VendorAssignmentForm({
  assignment,
  compact = false,
  onSubmitted,
}: {
  assignment: VendorAssignment;
  compact?: boolean;
  onSubmitted?: () => void;
}) {
  const client = useQueryClient();
  const [values, setValues] = useState<Record<string, unknown>>(() => assignment.values ?? {});
  const [error, setError] = useState("");
  const [fieldErrors, setFieldErrors] = useState<{ fieldId: string; message: string }[]>([]);
  const [message, setMessage] = useState("");
  const [autosaveState, setAutosaveState] = useState<AutosaveState>("idle");

  const valuesRef = useRef(values);
  const lockVersionRef = useRef(assignment.lockVersion);
  const lastSavedRef = useRef(serializeValues(assignment.values ?? {}));
  const savingRef = useRef(false);
  const pendingRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const canDraftRef = useRef(assignment.status !== "CORRECTION_REQUESTED");
  const statusRef = useRef(assignment.status);
  const restoredRef = useRef(false);

  const completingMissing =
    (assignment.status === "SUBMITTED_PENDING_REVIEW" ||
      assignment.status === "RESUBMITTED_PENDING_REVIEW" ||
      assignment.status === "APPROVED") &&
    assignment.editableFieldIds.length > 0;
  const editable =
    assignment.status === "INVITED" ||
    assignment.status === "IN_PROGRESS" ||
    assignment.status === "CORRECTION_REQUESTED" ||
    assignment.status === "EXPIRED" ||
    completingMissing;
  // A form sent back for correction is not saved as a draft: the vendor fixes the marked fields and sends again.
  const canDraft =
    assignment.status === "INVITED" ||
    assignment.status === "IN_PROGRESS" ||
    assignment.status === "EXPIRED" ||
    completingMissing;

  useEffect(() => {
    const server = assignment.values ?? {};
    // A backup only exists when the last edits never reached the server (closed tab, lost connection).
    const backup = canDraft ? readBackup(assignment.id) : null;
    const restore = backup && serializeValues(backup) !== serializeValues(server);
    const next = restore ? { ...server, ...backup } : server;
    setValues(next);
    valuesRef.current = next;
    lockVersionRef.current = assignment.lockVersion;
    lastSavedRef.current = serializeValues(server);
    restoredRef.current = Boolean(restore);
    setAutosaveState("idle");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assignment.id]);

  useEffect(() => {
    lockVersionRef.current = assignment.lockVersion;
    canDraftRef.current =
      assignment.status === "INVITED" ||
      assignment.status === "IN_PROGRESS" ||
      assignment.status === "EXPIRED" ||
      ((assignment.status === "SUBMITTED_PENDING_REVIEW" ||
        assignment.status === "RESUBMITTED_PENDING_REVIEW" ||
        assignment.status === "APPROVED") &&
        assignment.editableFieldIds.length > 0);
    statusRef.current = assignment.status;
  }, [assignment.lockVersion, assignment.status, assignment.editableFieldIds.length]);

  const cacheAssignment = useCallback((result: { data: VendorAssignment }) => {
    client.setQueryData<{ data: VendorAssignment[] }>(["my-assignments"], (current) =>
      current
        ? { ...current, data: current.data.map((item) => (item.id === result.data.id ? result.data : item)) }
        : current,
    );
    client.setQueryData(["assignment", assignment.id], result);
  }, [assignment.id, client]);

  const persistDraft = useCallback(async (options?: { manual?: boolean }) => {
    if (!canDraftRef.current) return false;
    if (
      statusRef.current !== "INVITED" &&
      statusRef.current !== "IN_PROGRESS" &&
      statusRef.current !== "EXPIRED" &&
      statusRef.current !== "SUBMITTED_PENDING_REVIEW" &&
      statusRef.current !== "RESUBMITTED_PENDING_REVIEW" &&
      statusRef.current !== "APPROVED"
    ) return false;

    const snapshot = valuesRef.current;
    const serialized = serializeValues(snapshot);
    if (serialized === lastSavedRef.current) {
      if (options?.manual) setAutosaveState("saved");
      return true;
    }

    if (savingRef.current) {
      pendingRef.current = true;
      return false;
    }

    savingRef.current = true;
    setAutosaveState("saving");
    if (options?.manual) {
      setError("");
      setMessage("");
    }

    try {
      const result = await api<{ data: VendorAssignment }>(`/assignments/${assignment.id}/draft`, {
        method: "PUT",
        body: JSON.stringify({ lockVersion: lockVersionRef.current, values: snapshot }),
        // Lets the request finish even if the vendor closes the tab right now (limit is 64 KB).
        keepalive: serialized.length < 50_000,
      });
      lockVersionRef.current = result.data.lockVersion;
      lastSavedRef.current = serialized;
      if (serializeValues(valuesRef.current) === serialized) clearBackup(assignment.id);
      cacheAssignment(result);
      setAutosaveState("saved");
      if (options?.manual) setMessage("Saved. The status is now in progress.");
      return true;
    } catch (caught) {
      setAutosaveState("error");
      if (options?.manual) {
        setError(vendorErrorMessage(caught, "The form could not be saved. Please try again."));
      }
      if (caught instanceof ApiError && caught.status === 409) {
        try {
          const fresh = await api<{ data: VendorAssignment }>(`/assignments/${assignment.id}`);
          lockVersionRef.current = fresh.data.lockVersion;
          cacheAssignment(fresh);
          pendingRef.current = true;
        } catch {
          // Keep the local draft; the next change will retry.
        }
      }
      return false;
    } finally {
      savingRef.current = false;
      if (pendingRef.current) {
        pendingRef.current = false;
        void persistDraft();
      }
    }
  }, [assignment.id, cacheAssignment]);

  const scheduleAutosave = useCallback((immediate = false) => {
    if (!canDraftRef.current) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (immediate) {
      void persistDraft();
      return;
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void persistDraft();
    }, AUTOSAVE_DELAY_MS);
  }, [persistDraft]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  // Push restored (previously unsaved) answers to the server straight away.
  useEffect(() => {
    if (!restoredRef.current) return;
    restoredRef.current = false;
    scheduleAutosave(true);
  }, [assignment.id, scheduleAutosave]);

  // Flush a pending draft when the tab is hidden or closed so refresh/return keeps answers.
  useEffect(() => {
    const flush = () => {
      if (!canDraftRef.current) return;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const snapshot = valuesRef.current;
      if (serializeValues(snapshot) === lastSavedRef.current) return;
      if (savingRef.current) return;
      void persistDraft();
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [persistDraft]);

  async function upload(field: FormField, file: File) {
    // One automatic retry for dropped connections (Safari "Load failed" / proxy reset).
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const body = new FormData();
      body.set("file", file);
      body.set("assignmentId", assignment.id);
      body.set("fieldId", field.id);
      if (assignment.vendor.id) body.set("vendorId", assignment.vendor.id);
      try {
        const result = await api<{ data: { id: string; versions: { filename: string }[] } }>("/documents", { method: "POST", body });
        return { documentId: result.data.id, filename: result.data.versions[0]?.filename ?? file.name };
      } catch (caught) {
        lastError = caught;
        const retryable =
          caught instanceof ApiError
          && (caught.status === 0 || caught.code === "NETWORK" || caught.code === "UPLOAD_ABORTED" || caught.status >= 502);
        if (!retryable || attempt === 1) throw caught;
        await new Promise((resolve) => setTimeout(resolve, 600));
      }
    }
    throw lastError;
  }

  function handleChange(fieldId: string, value: unknown) {
    setValues((current) => {
      const next = { ...current, [fieldId]: value };
      valuesRef.current = next;
      if (canDraftRef.current) writeBackup(assignment.id, next);
      return next;
    });
    const field = assignment.form.schema.fields.find((item) => item.id === fieldId);
    scheduleAutosave(field ? isUploadFieldType(field.type) : false);
  }

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [sentOpen, setSentOpen] = useState(false);

  /** Show the important notice first, but only when the form is complete (otherwise show what is missing). */
  function requestSubmit() {
    try {
      validateSubmission({
        schema: assignment.form.schema,
        values: valuesRef.current,
        editableFieldIds:
          statusRef.current === "CORRECTION_REQUESTED" ||
          statusRef.current === "SUBMITTED_PENDING_REVIEW" ||
          statusRef.current === "RESUBMITTED_PENDING_REVIEW" ||
          statusRef.current === "APPROVED"
            ? new Set(assignment.editableFieldIds)
            : undefined,
      });
    } catch {
      save.mutate("submit");
      return;
    }
    setConfirmOpen(true);
  }

  function goToDashboard() {
    setSentOpen(false);
    onSubmitted?.();
  }

  const save = useMutation({
    mutationFn: async (mode: "draft" | "submit") => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      // Wait briefly for an in-flight autosave so submit uses the latest lockVersion.
      for (let attempt = 0; attempt < 40 && savingRef.current; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      if (mode === "draft") {
        const ok = await persistDraft({ manual: true });
        if (!ok && serializeValues(valuesRef.current) !== lastSavedRef.current) {
          throw new Error("The form could not be saved. Please try again.");
        }
        return { data: { ...assignment, lockVersion: lockVersionRef.current, values: valuesRef.current, status: "IN_PROGRESS" } };
      }

      const correcting = statusRef.current === "CORRECTION_REQUESTED";
      const completing =
        statusRef.current === "SUBMITTED_PENDING_REVIEW" ||
        statusRef.current === "RESUBMITTED_PENDING_REVIEW" ||
        statusRef.current === "APPROVED";
      validateSubmission({
        schema: assignment.form.schema,
        values: valuesRef.current,
        editableFieldIds: correcting ? new Set(assignment.editableFieldIds) : undefined,
      });
      if (completing && !assignment.editableFieldIds.some((fieldId) => {
        const value = valuesRef.current[fieldId];
        if (value === undefined || value === null) return false;
        if (typeof value === "string") return value.trim() !== "";
        if (Array.isArray(value)) return value.length > 0;
        if (typeof value === "object") return Boolean((value as { documentId?: string }).documentId) || Object.keys(value as object).length > 0;
        return true;
      })) {
        throw new Error("Fill at least one empty field before submitting.");
      }
      return api<{ data: VendorAssignment }>(`/assignments/${assignment.id}/submit`, {
        method: "POST",
        body: JSON.stringify({ lockVersion: lockVersionRef.current, values: valuesRef.current }),
      });
    },
    onSuccess: async (result, mode) => {
      setError("");
      setFieldErrors([]);
      if (mode === "draft") {
        setAutosaveState("saved");
        return;
      }
      lockVersionRef.current = result.data.lockVersion;
      lastSavedRef.current = serializeValues(valuesRef.current);
      clearBackup(assignment.id);
      cacheAssignment(result);
      setMessage("Sent. The organizer will look at it.");
      setSentOpen(true);
    },
    onError: (caught) => {
      const showFieldErrors = (issues: { fieldId: string; message: string }[]) => {
        setFieldErrors(issues);
        setError("Fill every compulsory field before submitting.");
        const first = issues[0]?.fieldId;
        requestAnimationFrame(() => {
          if (!first) return;
          document.getElementById(`${assignment.id}-${first}`)?.scrollIntoView({ block: "center" });
        });
      };
      if (caught instanceof FormValidationError) {
        showFieldErrors(caught.issues);
        return;
      }
      if (caught instanceof ApiError && Array.isArray(caught.details)) {
        const issues = caught.details
          .filter((item): item is { fieldId: string; message: string } => {
            return Boolean(item) && typeof item === "object" && "fieldId" in item && "message" in item;
          })
          .map((item) => ({
            fieldId: item.fieldId,
            message: vendorFieldMessage(item.message, "Please check this field and try again."),
          }));
        if (!issues.length) {
          setFieldErrors([]);
          setError(vendorErrorMessage(caught, "The form could not be saved. Please try again."));
          return;
        }
        showFieldErrors(issues);
        return;
      }
      setError(vendorErrorMessage(caught, "The form could not be saved. Please try again."));
    },
  });

  const sections = [...assignment.form.schema.sections]
    .sort((left, right) => left.order - right.order)
    .filter((section) => assignment.form.schema.fields.some((field) => field.sectionId === section.id));
  const cardId = `assignment-${assignment.id}`;
  const autosaveLabel =
    autosaveState === "saving"
      ? "Saving…"
      : autosaveState === "saved"
        ? "All changes saved"
        : autosaveState === "error"
          ? "Could not autosave — try Save"
          : "";

  return (
    <section id={cardId} className="brand-card min-w-0 scroll-mt-4">
      {save.isPending && save.variables === "submit" ? (
        <LoadingState
          variant="overlay"
          label="Sending your form…"
          description="Please wait a moment."
        />
      ) : null}
      <div className="brand-card-head">
        <span className="brand-kicker">
          <Store size={15} aria-hidden />
          <span className="brand-name min-w-0 break-words">{formatBrandName(assignment.exhibition.name)}</span>
        </span>
      </div>
      {compact ? null : (
        <div className="brand-callout">
          <span className="brand-callout-icon"><ClipboardList size={20} aria-hidden /></span>
          <span className="brand-callout-text">
            <strong title={assignment.stand?.sponsorCompanyName || assignment.form.name}>
              {assignment.stand?.sponsorCompanyName?.trim()
                ? `${assignment.stand.sponsorCompanyName.trim()}${assignment.stand.standNumber ? ` · Stand ${assignment.stand.standNumber}` : ""}`
                : assignment.form.name}
            </strong>
            <span>
              <b>{assignment.vendor.companyName}</b>
              {" – "}
              {assignment.form.name}
              {assignment.stand?.standNumber
                ? ` – Stand ${assignment.stand.standNumber}${assignment.stand.sponsorCompanyName ? ` (${assignment.stand.sponsorCompanyName})` : ""}`
                : ""}
              {assignment.deadline ? ` – Due ${formatDate(assignment.deadline)}` : ""}
            </span>
          </span>
          <StatusBadge status={assignment.status} />
        </div>
      )}
      <div className="mt-4 grid min-w-0 grid-cols-1 gap-3 empty:hidden">
        {editable && assignment.deadline ? <DeadlineCountdown deadline={assignment.deadline} /> : null}
        <ErrorNote message={error} />
        <Notice message={message} />
        {completingMissing ? (
          <Alert><AlertDescription>Some answers are still empty. Fill only those questions, then submit again. Answers you already sent stay locked.</AlertDescription></Alert>
        ) : assignment.status === "SUBMITTED_PENDING_REVIEW" || assignment.status === "RESUBMITTED_PENDING_REVIEW" ? (
          <Alert><AlertDescription>Sent. The organizer will look at it.</AlertDescription></Alert>
        ) : null}
        {assignment.status === "CORRECTION_REQUESTED" ? (
          <Alert variant="warning"><AlertDescription>Please fix the marked questions, then press Send again.</AlertDescription></Alert>
        ) : null}
        {assignment.status === "APPROVED" && !completingMissing ? (
          <Alert variant="success"><AlertDescription>Accepted. This part cannot be changed.</AlertDescription></Alert>
        ) : null}
      </div>
      <FormRenderer
        bare
        schema={{
          ...assignment.form.schema,
          // Keep section titles; hide empty sections only.
          sections: sections.length > 0 ? sections : assignment.form.schema.sections,
        }}
        values={values}
        editableFieldIds={assignment.editableFieldIds}
        notes={assignment.correction?.fields}
        errors={fieldErrors}
        disabled={!editable}
        idPrefix={assignment.id}
        documentTable
        onChange={handleChange}
        onUpload={upload}
      />
      {editable ? (
        <div className="form-actions">
          {canDraft ? (
            <>
              <Button size="xl" variant="secondary" onClick={() => save.mutate("draft")} disabled={save.isPending || autosaveState === "saving"}>
                {autosaveState === "saving" || (save.isPending && save.variables === "draft") ? "Saving…" : "Save"}
              </Button>
              {autosaveLabel ? (
                <span className="self-center text-sm text-[var(--muted)]" aria-live="polite">
                  {autosaveLabel}
                </span>
              ) : null}
            </>
          ) : null}
          <Button size="xl" variant="primary" className="is-primary" onClick={requestSubmit} disabled={save.isPending}>
            {save.isPending && save.variables === "submit" ? "Submitting…" : assignment.status === "CORRECTION_REQUESTED" || completingMissing ? "Submit again" : "Submit"}
          </Button>
        </div>
      ) : null}

      <Modal open={confirmOpen} title="Important notice" onClose={() => setConfirmOpen(false)}>
        <p className="mb-4 text-sm text-muted">Please read this notice before you send your form.</p>
        <ImportantNotice />
        <div className="mt-5">
          <ModalActions>
            <Button type="button" onClick={() => setConfirmOpen(false)}>Go back</Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                setConfirmOpen(false);
                save.mutate("submit");
              }}
            >
              I understand, submit
            </Button>
          </ModalActions>
        </div>
      </Modal>

      <Modal open={sentOpen} title="Form submitted" onClose={goToDashboard}>
        <p className="mb-4 text-sm font-medium text-success">Thank you. Your form was submitted and is waiting for review.</p>
        <p className="mb-3 eyebrow">Important notice</p>
        <ImportantNotice />
        <div className="mt-5">
          <ModalActions>
            <Button type="button" variant="primary" className="col-span-2" onClick={goToDashboard}>Back to dashboard</Button>
          </ModalActions>
        </div>
      </Modal>
    </section>
  );
}
