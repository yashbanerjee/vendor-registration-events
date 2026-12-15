"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardList } from "lucide-react";
import { useState } from "react";
import { api } from "@/lib/api";
import { vendorErrorMessage } from "@/lib/errors";
import { ContractorDetailsFields, type StandSponsor } from "@/components/contractor-details-fields";
import { Button, ErrorNote, Modal, ModalActions } from "@/components/ui";

type Details = {
  data: {
    stands?: StandSponsor[];
    standNumber: string;
    sponsorCompanyName: string;
    complete: boolean;
    standOptions: string[];
  };
};

function asStands(data: Details["data"]): StandSponsor[] {
  if (data.stands?.length) return data.stands;
  if (data.standNumber || data.sponsorCompanyName) {
    return [{ standNumber: data.standNumber, sponsorCompanyName: data.sponsorCompanyName }];
  }
  return [{ standNumber: "", sponsorCompanyName: "" }];
}

/**
 * Older accounts did not give a stand number or sponsor / exhibitor company when they registered.
 * Until they do, this popup opens on the dashboard. It cannot be closed without saving.
 */
export function ContractorDetailsPopup() {
  const client = useQueryClient();
  const details = useQuery({ queryKey: ["vendor-details"], queryFn: () => api<Details>("/vendors/me/details") });
  const [stands, setStands] = useState<StandSponsor[] | null>(null);
  const [error, setError] = useState("");
  const data = details.data?.data;

  const save = useMutation({
    mutationFn: (body: { stands: StandSponsor[] }) =>
      api<Details>("/vendors/me/details", { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: async (result) => {
      client.setQueryData(["vendor-details"], result);
      await client.invalidateQueries({ queryKey: ["my-assignments"] });
      await client.invalidateQueries({ queryKey: ["assignment"] });
    },
    onError: (caught) => setError(vendorErrorMessage(caught, "Could not save your details. Please try again.")),
  });

  if (!data || data.complete) return null;

  const rows = stands ?? asStands(data);

  return (
    <Modal open title="Please complete your details" dismissible={false} width="w-[min(616px,calc(100%-1.5rem))]" onClose={() => undefined}>
      <form
        className="grid gap-4 sm:gap-5 [&_.ff-listbox]:max-h-48 sm:[&_.ff-listbox]:max-h-56 [&_.ff-option]:py-3 sm:[&_.ff-option]:py-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          setError("");
          for (const [index, row] of rows.entries()) {
            if (!row.standNumber.trim()) return setError(`Choose stand number${rows.length > 1 ? ` for stand ${index + 1}` : ""}.`);
            if (row.sponsorCompanyName.trim().length < 2) {
              return setError(`Enter the sponsor / exhibitor company name${rows.length > 1 ? ` for stand ${index + 1}` : ""}.`);
            }
          }
          save.mutate({
            stands: rows.map((row) => ({
              standNumber: row.standNumber.trim(),
              sponsorCompanyName: row.sponsorCompanyName.trim(),
            })),
          });
        }}
      >
        <div className="flex items-start gap-3 rounded-md border border-[var(--field-border)] bg-[var(--tint)] p-3 sm:p-3.5">
          <span className="mt-0.5 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-[var(--field-border)] bg-surface text-brand" aria-hidden>
            <ClipboardList size={18} />
          </span>
          <p className="min-w-0 text-sm leading-6 text-muted">
            Add every stand you are building, with the sponsor / exhibitor for that stand. You get a separate form for each stand, and stand details are filled in automatically.
          </p>
        </div>
        <ErrorNote message={error} />
        <ContractorDetailsFields stands={rows} standOptions={data.standOptions} disabled={save.isPending} onChange={setStands} />
        <ModalActions>
          <Button type="submit" variant="primary" className="col-span-2 h-11 w-full sm:h-10 sm:w-auto sm:min-w-44" disabled={save.isPending}>
            {save.isPending ? "Saving…" : "Save and continue"}
          </Button>
        </ModalActions>
      </form>
    </Modal>
  );
}
