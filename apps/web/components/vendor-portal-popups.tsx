"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardList, FileUp, Zap } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, download } from "@/lib/api";
import { vendorErrorMessage } from "@/lib/errors";
import type { VendorAssignment } from "@/components/vendor-assignment-form";
import type { Packet } from "@/components/vendor-packets";
import { Button, ErrorNote, Field, Modal, ModalActions, inputClass } from "@/components/ui";

const OPEN_STATUSES = new Set(["INVITED", "IN_PROGRESS", "CORRECTION_REQUESTED", "EXPIRED"]);
const ADDRESS_KEY = "national_address";
const VAT_KEY = "vat_certificate";
const POWER_SESSION_KEY = "vmp-power-popup-dismissed";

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

function assignmentNeedsCompliance(assignment: VendorAssignment) {
  if (!OPEN_STATUSES.has(assignment.status)) return false;
  const address = fieldByKey(assignment, ADDRESS_KEY);
  const vat = fieldByKey(assignment, VAT_KEY);
  if (!address && !vat) return false;
  const values = assignment.values ?? {};
  if (address && isBlankText(values[address.id])) return true;
  if (vat && !hasDocument(values[vat.id])) return true;
  return false;
}

function isPowerPacket(form: Packet) {
  return /electric(al)?\s+power|power\s+supply\s+order/i.test(form.name);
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
  const [address, setAddress] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");

  const targets = useMemo(() => assignments.filter(assignmentNeedsCompliance), [assignments]);
  const primary = targets[0] ?? null;
  const addressField = primary ? fieldByKey(primary, ADDRESS_KEY) : null;
  const vatField = primary ? fieldByKey(primary, VAT_KEY) : null;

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

  const save = useMutation({
    mutationFn: async () => {
      if (!primary) throw new Error("No open form.");
      if (!address.trim()) throw new Error("Enter your national address.");
      if (!file && !existingVatName) throw new Error("Upload your VAT certificate PDF.");
      if (file && file.type && file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
        throw new Error("VAT Certificate must be a PDF.");
      }

      for (const assignment of targets) {
        const addressTarget = fieldByKey(assignment, ADDRESS_KEY);
        const vatTarget = fieldByKey(assignment, VAT_KEY);
        let vatValue = assignment.values?.[vatTarget?.id ?? ""] ?? null;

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

        const nextValues = { ...(assignment.values ?? {}) };
        if (addressTarget) nextValues[addressTarget.id] = address.trim();
        if (vatTarget && vatValue) nextValues[vatTarget.id] = vatValue;

        await api(`/assignments/${assignment.id}/draft`, {
          method: "PUT",
          body: JSON.stringify({ lockVersion: assignment.lockVersion, values: nextValues }),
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
        /national address|VAT Certificate|PDF/i.test(message)
          ? message
          : vendorErrorMessage(caught, "Could not save. Please try again."),
      );
    },
  });

  if (!standsComplete || !primary || (!addressField && !vatField)) return null;

  return (
    <Modal open title="Please complete required details" dismissible={false} width="w-[min(560px,calc(100%-1.5rem))]" onClose={() => undefined}>
      <form
        className="grid gap-4"
        onSubmit={(event) => {
          event.preventDefault();
          setError("");
          if (!address.trim()) return setError("Enter your national address.");
          if (!file && !existingVatName) return setError("Upload your VAT certificate PDF.");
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
}: {
  packets: Packet[];
  standsComplete: boolean;
  complianceComplete: boolean;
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

  if (!standsComplete || !complianceComplete || !primary || dismissed) return null;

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
