"use client";

import { fieldAnswers } from "@vmp/shared";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef } from "react";
import { api } from "@/lib/api";
import { vendorErrorMessage } from "@/lib/errors";
import { ContractorDetailsPopup } from "@/components/contractor-details-popup";
import { ContractorStandsEditor } from "@/components/contractor-stands-editor";
import { DeadlineCountdown } from "@/components/deadline-countdown";
import type { VendorAssignment } from "@/components/vendor-assignment-form";
import { isPowerPacket, PacketCard, type Packet } from "@/components/vendor-packets";
import { ComplianceFieldsPopup, MaterialSpecificationCard, MaterialSpecificationPopup, PowerRequirementPopup, useVendorStandsComplete } from "@/components/vendor-portal-popups";
import { Button, EmptyState, ErrorNote, LoadingState, Notice, StatusBadge } from "@/components/ui";
import { formatBrandName, formatDate } from "@/lib/utils";

export default function VendorHomePage() {
  return (
    <Suspense fallback={<LoadingState label="Loading your form…" description="Fetching your registration details." />}>
      <MasterForm />
    </Suspense>
  );
}

function MasterForm() {
  const search = useSearchParams();
  const submitted = search.get("submitted") === "1";
  const focusPdf = search.get("pdf");
  const focusMaterial = search.get("material") === "1";
  const pdfRef = useRef<HTMLDivElement>(null);
  const assignments = useQuery({ queryKey: ["my-assignments"], queryFn: () => api<{ data: VendorAssignment[] }>("/assignments") });
  const packets = useQuery({ queryKey: ["my-pdf-forms"], queryFn: () => api<{ data: Packet[] }>("/my/pdf-forms") });
  const stands = useVendorStandsComplete();
  const forms = (assignments.data?.data ?? []).filter((assignment) => assignment.status !== "REVOKED");
  const pdfForms = packets.data?.data ?? [];
  const profile = forms[0];
  const loading = assignments.isLoading;
  const failed = assignments.isError;
  const powerPending = pdfForms.some((form) => isPowerPacket(form) && form.status !== "SUBMITTED");
  const complianceNeeded = forms.some((assignment) => {
    if (!["INVITED", "IN_PROGRESS", "CORRECTION_REQUESTED", "EXPIRED", "SUBMITTED_PENDING_REVIEW", "RESUBMITTED_PENDING_REVIEW", "APPROVED"].includes(assignment.status)) return false;
    const address = assignment.form.schema.fields.find((field) => field.key === "national_address");
    const vat = assignment.form.schema.fields.find((field) => field.key === "vat_certificate");
    const addressPdf = assignment.form.schema.fields.find((field) => field.key === "address_pdf");
    if (!address && !vat && !addressPdf?.required) return false;
    const values = assignment.values ?? {};
    const editable = new Set(assignment.editableFieldIds);
    const stillOpen = ["INVITED", "IN_PROGRESS", "EXPIRED"].includes(assignment.status);
    const addressMissing = Boolean(address && (typeof values[address.id] !== "string" || !String(values[address.id]).trim()) && (stillOpen || editable.has(address.id)));
    const vatValue = vat ? values[vat.id] : null;
    const vatMissing =
      Boolean(vat && !(vatValue && typeof vatValue === "object" && !Array.isArray(vatValue) && (vatValue as { documentId?: string }).documentId) && (stillOpen || (vat && editable.has(vat.id))));
    const addressPdfValue = addressPdf ? values[addressPdf.id] : null;
    const addressPdfMissing =
      Boolean(addressPdf?.required) &&
      !(addressPdfValue && typeof addressPdfValue === "object" && !Array.isArray(addressPdfValue) && (addressPdfValue as { documentId?: string }).documentId) &&
      (stillOpen || Boolean(addressPdf && editable.has(addressPdf.id)));
    return Boolean(addressMissing || vatMissing || addressPdfMissing);
  });

  useEffect(() => {
    if (!focusPdf || !pdfForms.length) return;
    const target = document.getElementById(`pdf-${focusPdf}`);
    target?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [focusPdf, pdfForms.length]);

  return (
    <div className="grid gap-5 [&>*]:min-w-0">
      <header className="grid gap-2">
        <h1 className="brand-page-title">Your forms</h1>
        <p className="text-sm leading-6 text-muted">
          You get one form per stand you registered. Choose a stand, fill it in, then Send. Each stand is reviewed on its own.
        </p>
      </header>

      <ContractorDetailsPopup />
      <ComplianceFieldsPopup assignments={forms} standsComplete={stands.complete} />
      <PowerRequirementPopup
        packets={pdfForms}
        standsComplete={stands.complete}
        complianceComplete={!complianceNeeded}
        suppressed={focusMaterial}
      />
      <MaterialSpecificationPopup
        standsComplete={stands.complete}
        complianceComplete={!complianceNeeded}
        blocked={powerPending && !focusMaterial}
        forceOpen={focusMaterial}
      />
      <ContractorStandsEditor />
      <Notice message={submitted ? "Your form was submitted." : ""} />
      <ErrorNote
        message={
          !loading && failed
            ? vendorErrorMessage(assignments.error, "Could not load your form. Please refresh the page and try again.")
            : ""
        }
      />
      {loading ? <LoadingState label="Loading your form…" description="Fetching your registration details." /> : null}

      {profile ? (
        <section className="brand-list-card">
          <p className="eyebrow text-accent">Supplier/company</p>
          <h2 className="brand-list-title mt-2">{profile.vendor.companyName || profile.vendor.reference}</h2>
          <span className="brand-rule mt-3" aria-hidden />
          <dl className="mt-5 grid grid-cols-2 items-start gap-x-4 gap-y-4 border-t border-[var(--border)] pt-5 sm:gap-x-6 lg:grid-cols-3">
            <Detail label="Contact" value={profile.vendor.contactName} />
            <Detail label="Phone" value={profile.vendor.phone || "Not provided"} />
            <Detail wide label="Email" value={profile.vendor.email} />
          </dl>
        </section>
      ) : null}

      <MaterialSpecificationCard />

      {pdfForms.length ? (
        <section ref={pdfRef} className="grid gap-4">
          <div>
            <h2 className="text-lg font-semibold text-[var(--heading)]">
              {pdfForms.every(isPowerPacket) ? "Electric requirement document" : "PDF forms to return"}
            </h2>
            <p className="mt-1 text-sm text-muted">
              {pdfForms.every(isPowerPacket)
                ? "Download the blank Electrical Power Supply Order, fill it in, upload the completed file, then Send. After upload, the file stays locked unless the organizer removes it."
                : "Download the blank PDF, fill it in, upload the completed file, then Send."}
            </p>
          </div>
          {pdfForms.map((form) => (
            <div key={form.id} id={`pdf-${form.id}`}>
              <PacketCard form={form} onChange={async () => { await packets.refetch(); }} />
            </div>
          ))}
        </section>
      ) : null}

      {!loading && !failed && forms.length === 0 && pdfForms.length === 0 ? (
        <EmptyState title="No form yet" body="When an organizer assigns your registration form, the fields will appear here." />
      ) : null}

      {forms.map((assignment) => (
        <FormCard key={assignment.id} assignment={assignment} />
      ))}
    </div>
  );
}

// `wide` gives long values (an email address) the full row on a phone.
function Detail({ label, value, wide }: { label: string; value: string; wide?: boolean }) {
  return (
    <div className={wide ? "col-span-2 min-w-0 sm:col-span-1" : "min-w-0"}>
      <dt className="eyebrow">{label}</dt>
      <dd className="mt-1 break-words text-sm font-medium leading-5 text-[var(--heading)]">{value}</dd>
    </div>
  );
}

const OPEN_STATUSES = new Set(["INVITED", "IN_PROGRESS", "CORRECTION_REQUESTED", "EXPIRED"]);

function canContinueForm(assignment: VendorAssignment) {
  if (OPEN_STATUSES.has(assignment.status)) return true;
  return (
    (assignment.status === "SUBMITTED_PENDING_REVIEW" ||
      assignment.status === "RESUBMITTED_PENDING_REVIEW" ||
      assignment.status === "APPROVED") &&
    assignment.editableFieldIds.length > 0
  );
}

function FormCard({ assignment }: { assignment: VendorAssignment }) {
  const answers = fieldAnswers(assignment.form.schema, assignment.values ?? {});
  const total = answers.length;
  const completed = answers.filter((answer) => answer.filled).length;
  const mandatory = answers.filter((answer) => answer.required);
  const mandatoryTotal = mandatory.length;
  const mandatoryCompleted = mandatory.filter((answer) => answer.filled).length;
  const percent = total === 0 ? 0 : Math.round((completed / total) * 100);
  const canContinue = canContinueForm(assignment);
  const overdue = canContinue && assignment.deadline ? new Date(assignment.deadline).getTime() < Date.now() : false;
  const corrections = assignment.correction?.fields.length ?? 0;
  const standNumber = assignment.stand?.standNumber?.trim() || "";
  const sponsorName = assignment.stand?.sponsorCompanyName?.trim() || "";
  return (
    <section className="brand-list-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="eyebrow text-accent">Form for this stand</p>
          <h2 className="brand-list-title">
            {sponsorName || "Sponsor not set"}
            {standNumber ? ` · Stand ${standNumber}` : ""}
          </h2>
          <p className="mt-2 text-sm text-muted">
            {assignment.form.name}
            {assignment.form.versionNumber ? ` v${assignment.form.versionNumber}` : ""}
            {" · "}
            {formatBrandName(assignment.exhibition.name)}
            {assignment.deadline ? ` · Due ${formatDate(assignment.deadline)}` : ""}
            {overdue ? " · Deadline expired" : ""}
          </p>
        </div>
        <StatusBadge status={assignment.status === "APPROVED" ? "SUBMITTED_PENDING_REVIEW" : assignment.status} />
      </div>
      {canContinue && assignment.deadline ? <DeadlineCountdown className="mt-5" deadline={assignment.deadline} /> : null}
      <dl className="mt-5 grid grid-cols-2 items-start gap-x-4 gap-y-4 border-t border-[var(--border)] pt-5 sm:gap-x-6 lg:grid-cols-3">
        <Detail label="Sponsor name" value={sponsorName || "—"} />
        <Detail label="Stand number" value={standNumber || "—"} />
        <Detail label="Total fields" value={String(total)} />
        <Detail label="Mandatory fields" value={`${mandatoryCompleted} of ${mandatoryTotal}`} />
        <Detail label="Completed" value={`${completed} of ${total}`} />
      </dl>
      <div
        className={`brand-progress mt-5 ${percent === 100 ? "is-complete" : ""}`}
        role="progressbar"
        aria-valuenow={percent}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={`${assignment.form.name} progress`}
      >
        <span style={{ width: `${percent}%` }} />
      </div>
      {assignment.status === "CORRECTION_REQUESTED" ? (
        <p className="mt-3 text-sm text-[var(--badge-warning-fg)]">{corrections === 1 ? "1 question needs a change." : `${corrections} questions need a change.`}</p>
      ) : null}
      {canContinue && (assignment.status === "SUBMITTED_PENDING_REVIEW" || assignment.status === "RESUBMITTED_PENDING_REVIEW" || assignment.status === "APPROVED") ? (
        <p className="mt-3 text-sm text-muted">The organizer removed some answers. Open the form, fill those questions, then submit again.</p>
      ) : assignment.status === "SUBMITTED_PENDING_REVIEW" || assignment.status === "RESUBMITTED_PENDING_REVIEW" || assignment.status === "APPROVED" ? (
        <p className="mt-3 text-sm text-muted">Sent{assignment.submittedAt ? ` ${formatDate(assignment.submittedAt)}` : ""}. The organizer will look at it.</p>
      ) : null}
      {assignment.status === "REJECTED" ? <p className="mt-3 text-sm text-muted">Not accepted.</p> : null}
      <div className="mt-5">
        <Button className="w-full sm:w-auto" variant={canContinue ? "primary" : "secondary"} size="xl" asChild>
          <Link href={`/vendor/assignments/${assignment.id}`}>{canContinue ? "Continue" : "View"}</Link>

        </Button>
      </div>
    </section>
  );
}
