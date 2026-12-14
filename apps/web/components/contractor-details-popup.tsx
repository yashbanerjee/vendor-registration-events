"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardList } from "lucide-react";
import { useState } from "react";
import { api } from "@/lib/api";
import { vendorErrorMessage } from "@/lib/errors";
import { ContractorDetailsFields } from "@/components/contractor-details-fields";
import { Button, ErrorNote, Modal, ModalActions } from "@/components/ui";

type Details = { data: { standNumber: string; sponsorCompanyName: string; complete: boolean; standOptions: string[] } };

/**
 * Older accounts did not give a stand number or sponsor / exhibitor company when they registered.
 * Until they do, this popup opens on the dashboard. It cannot be closed without saving.
 */
export function ContractorDetailsPopup() {
  const client = useQueryClient();
  const details = useQuery({ queryKey: ["vendor-details"], queryFn: () => api<Details>("/vendors/me/details") });
  const [standNumber, setStandNumber] = useState<string | null>(null);
  const [sponsor, setSponsor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const data = details.data?.data;

  const save = useMutation({
    mutationFn: (body: { standNumber: string; sponsorCompanyName: string }) =>
      api<Details>("/vendors/me/details", { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: async (result) => {
      client.setQueryData(["vendor-details"], result);
      // The form no longer asks for these two answers, so reload it.
      await client.invalidateQueries({ queryKey: ["my-assignments"] });
      await client.invalidateQueries({ queryKey: ["assignment"] });
    },
    onError: (caught) => setError(vendorErrorMessage(caught, "Could not save your details. Please try again.")),
  });

  if (!data || data.complete) return null;

  const stand = standNumber ?? data.standNumber;
  const company = sponsor ?? data.sponsorCompanyName;

  return (
    // 10% wider than the standard dialog (560px -> 616px); full width minus a small margin on phones.
    <Modal open title="Please complete your details" dismissible={false} width="w-[min(616px,calc(100%-1.5rem))]" onClose={() => undefined}>
      <form
        className="grid gap-4 sm:gap-5 [&_.ff-listbox]:max-h-48 sm:[&_.ff-listbox]:max-h-56 [&_.ff-option]:py-3 sm:[&_.ff-option]:py-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          setError("");
          if (!stand.trim()) return setError("Choose your stand number.");
          if (company.trim().length < 2) return setError("Enter the sponsor / exhibitor company name.");
          save.mutate({ standNumber: stand.trim(), sponsorCompanyName: company.trim() });
        }}
      >
        <div className="flex items-start gap-3 rounded-md border border-[var(--field-border)] bg-[var(--tint)] p-3 sm:p-3.5">
          <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--field-border)] bg-surface text-brand" aria-hidden>
            <ClipboardList size={18} />
          </span>
          <p className="min-w-0 text-sm leading-6 text-muted">
            We need two more details for your account. Both are compulsory. You only need to enter them once, and they will not be asked again on your forms.
          </p>
        </div>
        <ErrorNote message={error} />
        <ContractorDetailsFields
          standNumber={stand}
          sponsorCompanyName={company}
          standOptions={data.standOptions}
          disabled={save.isPending}
          onStandNumber={setStandNumber}
          onSponsorCompanyName={setSponsor}
        />
        <ModalActions>
          <Button type="submit" variant="primary" className="col-span-2 h-11 w-full sm:h-10 sm:w-auto sm:min-w-44" disabled={save.isPending}>
            {save.isPending ? "Saving…" : "Save and continue"}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
