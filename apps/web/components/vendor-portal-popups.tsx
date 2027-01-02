"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardList, FileUp, Layers, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { validateSubmission } from "@vmp/shared";
import { api, download } from "@/lib/api";
import { vendorErrorMessage } from "@/lib/errors";
import type { VendorAssignment } from "@/components/vendor-assignment-form";
import { isPowerPacket, type Packet } from "@/components/vendor-packets";
import { Button, ErrorNote, Field, Modal, ModalActions, inputClass } from "@/components/ui";

const OPEN_STATUSES = new Set([
  "INVITED",
  "IN_PROGRESS",
  "CORRECTION_REQUESTED",
  "EXPIRED",
  "SUBMITTED_PENDING_REVIEW",
  "RESUBMITTED_PENDING_REVIEW",
  "APPROVED",
]);
const ADDRESS_KEY = "national_address";
const ADDRESS_PDF_KEY = "address_pdf";
const VAT_KEY = "vat_certificate";
const POWER_SESSION_KEY = "vmp-power-popup-dismissed";
const MATERIAL_SESSION_KEY = "vmp-material-popup-dismissed";

export type MaterialSpecification = {
  id: string;
  status: string;
  filename: string;
  downloadFilename?: string;
  mimeType: string;
  adminNote: string;
  uploadedAt: string | null;
  needsUpload: boolean;
  attachments: { id: string; filename: string; mimeType: string }[];
};

type Details = {
  data: {
    complete: boolean;
  };
};

function isBlankText(value: unknown) {
  return typeof value !== "string" || !value.trim();
}

function hasDocument(value: unknown) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && (value as { documentId?: string }).documentId);
}

function fieldByKey(assignment: VendorAssignment, key: string) {
  return assignment.form.schema.fields.find((field) => field.key === key) ?? null;
}

function fieldStillOpen(assignment: VendorAssignment, fieldId: string) {
  if (["INVITED", "IN_PROGRESS", "EXPIRED"].includes(assignment.status)) return true;
  return assignment.editableFieldIds.includes(fieldId);
}

function assignmentNeedsCompliance(assignment: VendorAssignment) {
  if (!OPEN_STATUSES.has(assignment.status)) return false;
  const address = fieldByKey(assignment, ADDRESS_KEY);
  const vat = fieldByKey(assignment, VAT_KEY);
  const addressPdf = fieldByKey(assignment, ADDRESS_PDF_KEY);
  if (!address && !vat && !addressPdf?.required) return false;
  const values = assignment.values ?? {};
  if (address && isBlankText(values[address.id]) && fieldStillOpen(assignment, address.id)) return true;
  if (vat && !hasDocument(values[vat.id]) && fieldStillOpen(assignment, vat.id)) return true;
  if (addressPdf?.required && !hasDocument(values[addressPdf.id]) && fieldStillOpen(assignment, addressPdf.id)) return true;
  return false;
}

function powerNotSubmitted(form: Packet) {
  return form.status !== "SUBMITTED";
}

/**
 * Blocking popup for National Address + VAT Certificate when missing on an open form.
 * Shown after stand/sponsor details are complete.
 */
export function ComplianceFieldsPopup({
  assignments,
  standsComplete,
}: {
  assignments: VendorAssignment[];
  standsComplete: boolean;
}) {
  const client = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const addressPdfRef = useRef<HTMLInputElement>(null);
  const [address, setAddress] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [addressPdfFile, setAddressPdfFile] = useState<File | null>(null);
  const [error, setError] = useState("");

  const targets = useMemo(() => assignments.filter(assignmentNeedsCompliance), [assignments]);
  const primary = targets[0] ?? null;
  const addressField = primary ? fieldByKey(primary, ADDRESS_KEY) : null;
  const vatField = primary ? fieldByKey(primary, VAT_KEY) : null;
  const addressPdfField = primary ? fieldByKey(primary, ADDRESS_PDF_KEY) : null;
  const addressPdfRequired = Boolean(addressPdfField?.required);

  useEffect(() => {
    if (!primary || !addressField) return;
    const existing = primary.values?.[addressField.id];
    if (typeof existing === "string" && existing.trim()) setAddress(existing.trim());
  }, [primary, addressField]);

  const existingVatName = (() => {
    if (!primary || !vatField) return "";
    const value = primary.values?.[vatField.id];
    if (!value || typeof value !== "object" || Array.isArray(value)) return "";
    return String((value as { filename?: string }).filename || "").trim();
  })();

  const existingAddressPdfName = (() => {
    if (!primary || !addressPdfField) return "";
    const value = primary.values?.[addressPdfField.id];
    if (!value || typeof value !== "object" || Array.isArray(value)) return "";
    return String((value as { filename?: string }).filename || "").trim();
  })();

  const save = useMutation({
    mutationFn: async () => {
      if (!primary) throw new Error("No open form.");
      if (addressField && !address.trim()) throw new Error("Enter your national address.");
      if (vatField && !file && !existingVatName) throw new Error("Upload your VAT certificate PDF.");
      if (file && !pdfFileAllowed(file)) {
        throw new Error("VAT Certificate must be a PDF.");
      }
      if (addressPdfRequired && !addressPdfFile && !existingAddressPdfName) throw new Error("Upload your address PDF.");
      if (addressPdfFile && !pdfFileAllowed(addressPdfFile)) {
        throw new Error("Address PDF must be a PDF.");
      }

      for (const assignment of targets) {
        const addressTarget = fieldByKey(assignment, ADDRESS_KEY);
        const vatTarget = fieldByKey(assignment, VAT_KEY);
        const addressPdfTarget = fieldByKey(assignment, ADDRESS_PDF_KEY);
        let vatValue = assignment.values?.[vatTarget?.id ?? ""] ?? null;
        let addressPdfValue = assignment.values?.[addressPdfTarget?.id ?? ""] ?? null;

        if (vatTarget && file) {
          const body = new FormData();
          body.set("file", file);
          body.set("assignmentId", assignment.id);
          body.set("fieldId", vatTarget.id);
          body.set("vendorId", assignment.vendor.id);
          const uploaded = await api<{ data: { id: string; versions: { filename: string }[] } }>("/documents", {
            method: "POST",
            body,
          });
          vatValue = {
            documentId: uploaded.data.id,
            filename: uploaded.data.versions[0]?.filename ?? file.name,
          };
        }

        if (addressPdfTarget?.required && addressPdfFile) {
          const body = new FormData();
          body.set("file", addressPdfFile);
          body.set("assignmentId", assignment.id);
          body.set("fieldId", addressPdfTarget.id);
          body.set("vendorId", assignment.vendor.id);
          const uploaded = await api<{ data: { id: string; versions: { filename: string }[] } }>("/documents", {
            method: "POST",
            body,
          });
          addressPdfValue = {
            documentId: uploaded.data.id,
            filename: uploaded.data.versions[0]?.filename ?? addressPdfFile.name,
          };
        }

        const nextValues = { ...(assignment.values ?? {}) };
        if (addressTarget) nextValues[addressTarget.id] = address.trim();
        if (vatTarget && vatValue) nextValues[vatTarget.id] = vatValue;
        if (addressPdfTarget?.required && addressPdfValue) nextValues[addressPdfTarget.id] = addressPdfValue;

        const saved = await api<{ data: VendorAssignment }>(`/assignments/${assignment.id}/draft`, {
          method: "PUT",
          body: JSON.stringify({ lockVersion: assignment.lockVersion, values: nextValues }),
        });
        const submittedAlready = ["SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "APPROVED"].includes(assignment.status);
        if (!submittedAlready) continue;
        try {
          validateSubmission({ schema: saved.data.form.schema, values: saved.data.values });
        } catch {
          // Other required answers are still empty. The contractor finishes those on the form, then submits.
          continue;
        }
        await api(`/assignments/${assignment.id}/submit`, {
          method: "POST",
          body: JSON.stringify({ lockVersion: saved.data.lockVersion, values: saved.data.values }),
        });
      }
    },
    onSuccess: async () => {
      setError("");
      await client.invalidateQueries({ queryKey: ["my-assignments"] });
      await client.invalidateQueries({ queryKey: ["assignment"] });
    },
    onError: (caught) => {
      const message = caught instanceof Error ? caught.message : "";
      setError(
        /national address|VAT Certificate|address PDF|PDF/i.test(message)
          ? message
          : vendorErrorMessage(caught, "Could not save. Please try again."),
      );
    },
  });

  if (!standsComplete || !primary || (!addressField && !vatField && !addressPdfRequired)) return null;

  return (
    <Modal open title="Please complete required details" dismissible={false} width="w-[min(560px,calc(100%-1.5rem))]" onClose={() => undefined}>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          setError("");
          if (addressField && !address.trim()) return setError("Enter your national address.");
          if (vatField && !file && !existingVatName) return setError("Upload your VAT certificate PDF.");
          if (addressPdfRequired && !addressPdfFile && !existingAddressPdfName) return setError("Upload your address PDF.");
          save.mutate();
        }}
      >
        <div className="flex items-start gap-3 rounded-md border border-[var(--field-border)] bg-[var(--tint)] p-3 sm:p-3.5">
          <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--field-border)] bg-surface text-brand" aria-hidden>
            <ClipboardList size={18} />
          </span>
          <p className="min-w-0 text-sm leading-6 text-muted">
            Before you continue, enter your <strong className="font-semibold text-[var(--heading)]">National Address</strong> and upload your{" "}
            <strong className="font-semibold text-[var(--heading)]">VAT Certificate</strong> (PDF). Both are mandatory.
            {addressPdfRequired ? (
              <>
                {" "}
                Upload your <strong className="font-semibold text-[var(--heading)]">Address PDF</strong> as well.
              </>
            ) : null}
          </p>
        </div>
        <ErrorNote message={error} />
        {addressField ? (
          <Field label="National Address *">
            <input
              className={inputClass}
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              placeholder="Enter national address"
              disabled={save.isPending}
              autoComplete="street-address"
              required
            />
          </Field>
        ) : null}
        {vatField ? (
          <Field label="VAT Certificate *" hint={existingVatName && !file ? `Current file: ${existingVatName}` : "PDF only"}>
            <input
              ref={fileRef}
              className={inputClass}
              type="file"
              accept=".pdf,application/pdf"
              disabled={save.isPending}
              required={!existingVatName}
              onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            />
            {file ? <p className="mt-1 truncate text-xs text-muted">{file.name}</p> : null}
          </Field>
        ) : null}
        {addressPdfRequired && addressPdfField ? (
          <Field label="Address PDF *" hint={existingAddressPdfName && !addressPdfFile ? `Current file: ${existingAddressPdfName}` : "PDF only"}>
            <input
              ref={addressPdfRef}
              className={inputClass}
              type="file"
              accept=".pdf,application/pdf"
              disabled={save.isPending}
              required={!existingAddressPdfName}
              onChange={(event) => setAddressPdfFile(event.target.files?.[0] ?? null)}
            />
            {addressPdfFile ? <p className="mt-1 truncate text-xs text-muted">{addressPdfFile.name}</p> : null}
          </Field>
        ) : null}
        <ModalActions>
          <Button type="submit" variant="primary" className="col-span-2 h-11 w-full sm:h-10 sm:w-auto sm:min-w-44" disabled={save.isPending}>
            {save.isPending ? "Saving…" : "Save and continue"}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/**
 * Reminds contractors who have not submitted the Electrical Power Supply Order.
 * Shown after stand details and compliance fields are done.
 */
export function PowerRequirementPopup({
  packets,
  standsComplete,
  complianceComplete,
  suppressed = false,
}: {
  packets: Packet[];
  standsComplete: boolean;
  complianceComplete: boolean;
  suppressed?: boolean;
}) {
  const client = useQueryClient();
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.sessionStorage.getItem(POWER_SESSION_KEY) === "1";
    } catch {
      return false;
    }
  });

  const powerForms = useMemo(() => packets.filter(isPowerPacket).filter(powerNotSubmitted), [packets]);
  const primary = powerForms[0] ?? null;

  if (suppressed || !standsComplete || !complianceComplete || !primary || dismissed) return null;

  async function downloadBlank() {
    setError("");
    try {
      await download(`/pdf-forms/${primary!.id}/file?disposition=attachment`, primary!.filename || "Electrical_Power_Supply_Order_Form.pdf");
    } catch (caught) {
      setError(vendorErrorMessage(caught, "Could not download the form. Please try again."));
    }
  }

  function goUpload() {
    try {
      window.sessionStorage.setItem(POWER_SESSION_KEY, "1");
    } catch {
      // ignore
    }
    setDismissed(true);
    const target = document.getElementById(`pdf-${primary!.id}`);
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  return (
    <Modal open title="URGENT: Electrical Power Requirement" dismissible={false} width="w-[min(560px,calc(100%-1.5rem))]" onClose={() => undefined}>
      <div className="grid gap-4">
        <div className="flex items-start gap-3 rounded-md border border-[var(--field-border)] bg-[var(--tint)] p-3 sm:p-3.5">
          <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--field-border)] bg-surface text-brand" aria-hidden>
            <Zap size={18} />
          </span>
          <p className="min-w-0 text-sm leading-6 text-muted">
            You have not submitted your <strong className="font-semibold text-[var(--heading)]">{primary.name}</strong> yet.
            Download the blank PDF, fill Qty and amounts for your stand, upload it, then press Send.
          </p>
        </div>
        <ErrorNote message={error} />
        <ModalActions>
          <Button
            type="button"
            variant="outline"
            className="col-span-2 h-11 w-full sm:col-span-1 sm:h-10"
            onClick={() => void downloadBlank()}
          >
            <FileUp size={16} aria-hidden /> Download PDF
          </Button>
          <Button type="button" variant="primary" className="col-span-2 h-11 w-full sm:col-span-1 sm:h-10" onClick={goUpload}>
            Upload now
          </Button>
        </ModalActions>
        <button
          type="button"
          className="text-center text-xs text-muted underline"
          onClick={async () => {
            await client.invalidateQueries({ queryKey: ["my-pdf-forms"] });
          }}
        >
          Refresh status
        </button>
      </div>
    </Modal>
  );
}

const SHEET_ACCEPT = ".pdf,application/pdf";

function pdfFileAllowed(file: File) {
  const name = file.name.trim();
  const pdfName = /\.pdf$/i.test(name);
  const pdfType = !file.type || file.type === "application/pdf" || file.type === "application/octet-stream";
  if (pdfName && pdfType) return true;
  // Some phones drop the .pdf ending. The server still checks that the file is a PDF.
  return !/\.[a-z0-9]+$/i.test(name) && pdfType;
}

function sheetAllowed(file: File) {
  return pdfFileAllowed(file);
}

/**
 * Asks the contractor for the material specification sheet.
 * Opens from the email link (?material=1) and whenever the sheet is still required.
 */
export function MaterialSpecificationPopup({
  standsComplete,
  complianceComplete,
  blocked,
  forceOpen,
}: {
  standsComplete: boolean;
  complianceComplete: boolean;
  blocked: boolean;
  forceOpen: boolean;
}) {
  const client = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState(() => {
    try {
      return window.sessionStorage.getItem(MATERIAL_SESSION_KEY) === "1";
    } catch {
      return false;
    }
  });
  const query = useQuery({
    queryKey: ["my-material-specification"],
    queryFn: () => api<{ data: MaterialSpecification }>("/my/material-specification"),
  });
  const spec = query.data?.data;

  const save = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("Choose a PDF file.");
      if (!sheetAllowed(file)) throw new Error("Upload a PDF file.");
      const body = new FormData();
      body.set("file", file);
      return api<{ data: MaterialSpecification }>("/my/material-specification", { method: "POST", body });
    },
    onSuccess: async () => {
      setError("");
      setFile(null);
      try {
        window.sessionStorage.removeItem(MATERIAL_SESSION_KEY);
      } catch {
        // ignore
      }
      await client.invalidateQueries({ queryKey: ["my-material-specification"] });
    },
    onError: (caught) => {
      const message = caught instanceof Error ? caught.message : "";
      setError(/PDF|Excel|Word|Choose/i.test(message) ? message : vendorErrorMessage(caught, "Could not upload the sheet. Please try again."));
    },
  });

  if (!standsComplete || !complianceComplete || blocked || !spec?.needsUpload) return null;
  if (!forceOpen && dismissed) return null;

  const reupload = spec.status === "REUPLOAD";

  return (
    <Modal
      open
      title={reupload ? "Please upload the Material Specification again" : "Material Specification required"}
      dismissible
      width="w-[min(560px,calc(100%-1.5rem))]"
      onClose={() => {
        try {
          window.sessionStorage.setItem(MATERIAL_SESSION_KEY, "1");
        } catch {
          // ignore
        }
        setDismissed(true);
      }}
    >
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          setError("");
          if (!file) return setError("Choose a PDF file.");
          if (!sheetAllowed(file)) return setError("Upload a PDF file.");
          save.mutate();
        }}
      >
        <div className="flex items-start gap-3 rounded-md border border-[var(--field-border)] bg-[var(--tint)] p-3 sm:p-3.5">
          <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--field-border)] bg-surface text-brand" aria-hidden>
            <Layers size={18} />
          </span>
          <div className="min-w-0 text-sm leading-6 text-muted">
            <p>
              Please upload a <strong className="font-semibold text-[var(--heading)]">Material Specification</strong> sheet detailing all materials intended to be used in the construction and finishing of your exhibition stands.
            </p>
            <p className="mt-2">This information must be submitted as soon as possible. Permission to Build will only be issued upon receipt of this document. You can upload PDF only.</p>
            {reupload && spec.adminNote ? (
              <p className="mt-2 text-[var(--heading)]">
                Organizer note: {spec.adminNote}
              </p>
            ) : null}
          </div>
        </div>
        {reupload && spec.attachments.length ? (
          <div className="grid gap-1">
            <p className="text-sm font-medium text-[var(--heading)]">Reference files</p>
            {spec.attachments.map((attachment) => (
              <button
                key={attachment.id}
                type="button"
                className="truncate text-left text-sm underline"
                onClick={() => window.open(`/api/v1/material-specification-attachments/${attachment.id}/file`, "_blank", "noopener,noreferrer")}
              >
                {attachment.filename}
              </button>
            ))}
          </div>
        ) : null}
        <ErrorNote message={error} />
        <Field label="Material Specification sheet *" hint="PDF file only">
          <input
            ref={fileRef}
            className={inputClass}
            type="file"
            accept={SHEET_ACCEPT}
            disabled={save.isPending}
            required
            onChange={(event) => {
              const next = event.target.files?.[0] ?? null;
              if (next && !sheetAllowed(next)) {
                event.target.value = "";
                setFile(null);
                setError("Upload a PDF file.");
                return;
              }
              setError("");
              setFile(next);
            }}
          />
          {file ? <p className="mt-1 truncate text-xs text-muted">{file.name}</p> : null}
        </Field>
        <ModalActions>
          <Button
            type="button"
            variant="secondary"
            className="col-span-2 h-11 w-full sm:col-span-1 sm:h-10"
            onClick={() => {
              try {
                window.sessionStorage.setItem(MATERIAL_SESSION_KEY, "1");
              } catch {
                // ignore
              }
              setDismissed(true);
            }}
          >
            Later
          </Button>
          <Button type="submit" variant="primary" className="col-span-2 h-11 w-full sm:col-span-1 sm:h-10" disabled={save.isPending}>
            <FileUp size={16} aria-hidden />
            {save.isPending ? "Uploading…" : "Upload"}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}

export function MaterialSpecificationCard() {
  const client = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const query = useQuery({
    queryKey: ["my-material-specification"],
    queryFn: () => api<{ data: MaterialSpecification }>("/my/material-specification"),
  });
  const spec = query.data?.data;
  if (!spec) return null;

  async function upload() {
    setError("");
    if (!file) return setError("Choose a PDF file.");
    if (!sheetAllowed(file)) return setError("Upload a PDF file.");
    setPending(true);
    try {
      const body = new FormData();
      body.set("file", file);
      await api("/my/material-specification", { method: "POST", body });
      setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      await client.invalidateQueries({ queryKey: ["my-material-specification"] });
    } catch (caught) {
      setError(vendorErrorMessage(caught, "Could not upload the sheet. Please try again."));
    } finally {
      setPending(false);
    }
  }

  const submitted = spec.status === "SUBMITTED";
  return (
    <section className="brand-list-card" id="material-specification">
      <p className="eyebrow text-accent">Required document</p>
      <h2 className="brand-list-title mt-2">Material Specification</h2>
      <span className="brand-rule mt-3" aria-hidden />
      <p className="mt-4 text-sm leading-6 text-muted">
        Please upload a Material Specification sheet detailing all materials intended to be used in the construction and finishing of your exhibition stands. This information must be submitted as soon as possible. Permission to Build will only be issued upon receipt of this document. You can upload PDF only.
      </p>
      {spec.status === "REUPLOAD" && spec.adminNote ? <p className="mt-3 text-sm text-[var(--heading)]">Organizer note: {spec.adminNote}</p> : null}
      {spec.status === "REUPLOAD" && spec.attachments.length ? (
        <div className="mt-3 grid gap-1">
          <p className="text-sm font-medium">Reference files</p>
          {spec.attachments.map((attachment) => (
            <button
              key={attachment.id}
              type="button"
              className="truncate text-left text-sm underline"
              onClick={() => window.open(`/api/v1/material-specification-attachments/${attachment.id}/file`, "_blank", "noopener,noreferrer")}
            >
              {attachment.filename}
            </button>
          ))}
        </div>
      ) : null}
      {spec.filename ? (
        <p className="mt-3 text-sm">
          Current file:{" "}
          <button type="button" className="underline" onClick={() => void download("/my/material-specification/file?disposition=attachment", spec.downloadFilename || spec.filename)}>
            {spec.filename}
          </button>
        </p>
      ) : null}
      <ErrorNote className="mt-3" message={error || (query.isError ? "Could not load the material specification request." : "")} />
      {!submitted || spec.status === "REUPLOAD" ? (
        <div className="mt-4 grid gap-3">
          <input
            ref={fileRef}
            className={inputClass}
            type="file"
            accept={SHEET_ACCEPT}
            disabled={pending}
            onChange={(event) => {
              const next = event.target.files?.[0] ?? null;
              if (next && !sheetAllowed(next)) {
                event.target.value = "";
                setFile(null);
                setError("Upload a PDF file.");
                return;
              }
              setError("");
              setFile(next);
            }}
          />
          <Button type="button" variant="primary" className="w-full sm:w-auto" disabled={pending} onClick={() => void upload()}>
            {pending ? "Uploading…" : spec.filename ? "Upload again" : "Upload sheet"}
          </Button>
        </div>
      ) : (
        <p className="mt-3 text-sm text-muted">Submitted. The organizer will review this sheet.</p>
      )}
    </section>
  );
}

/** Loads stand-details completeness so other popups wait for that first. */
export function useVendorStandsComplete() {
  const details = useQuery({
    queryKey: ["vendor-details"],
    queryFn: () => api<Details>("/vendors/me/details"),
  });
  return {
    loading: details.isLoading,
    complete: Boolean(details.data?.data.complete),
  };
}
