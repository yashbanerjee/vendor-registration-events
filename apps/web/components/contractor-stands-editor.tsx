"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil } from "lucide-react";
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

/** Lets a contractor who already saved details add or change stands later. */
export function ContractorStandsEditor() {
  const client = useQueryClient();
  const details = useQuery({ queryKey: ["vendor-details"], queryFn: () => api<Details>("/vendors/me/details") });
  const [open, setOpen] = useState(false);
  const [stands, setStands] = useState<StandSponsor[] | null>(null);
  const [error, setError] = useState("");
  const data = details.data?.data;

  const save = useMutation({
    mutationFn: (body: { stands: StandSponsor[] }) =>
      api<Details>("/vendors/me/details", { method: "PUT", body: JSON.stringify(body) }),
    onSuccess: async (result) => {
      client.setQueryData(["vendor-details"], result);
      setOpen(false);
      setStands(null);
      setError("");
      await client.invalidateQueries({ queryKey: ["my-assignments"] });
      await client.invalidateQueries({ queryKey: ["assignment"] });
    },
    onError: (caught) => setError(vendorErrorMessage(caught, "Could not save your stands. Please try again.")),
  });

  if (!data?.complete) return null;
  const rows = stands ?? asStands(data);

  return (
    <>
      <section className="brand-list-card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="eyebrow text-accent">Stands</p>
            <h2 className="brand-list-title mt-2">Your stands &amp; sponsors</h2>
          </div>
          <Button type="button" size="sm" onClick={() => { setStands(asStands(data)); setOpen(true); setError(""); }}>
            <Pencil size={14} aria-hidden /> Edit
          </Button>
        </div>
        <ul className="mt-4 grid gap-2 border-t border-[var(--border)] pt-4">
          {(data.stands?.length ? data.stands : asStands(data)).map((stand, index) => (
            <li key={`${stand.standNumber}-${index}`} className="min-w-0 text-sm">
              <span className="font-semibold text-[var(--heading)]">{stand.standNumber || "—"}</span>
              <span className="text-muted"> · {stand.sponsorCompanyName || "—"}</span>
            </li>
          ))}
        </ul>
      </section>

      <Modal open={open} title="Edit stands & sponsors" onClose={() => { if (!save.isPending) setOpen(false); }} width="w-[min(616px,calc(100%-1.5rem))]">
        <form
          className="grid gap-4 sm:gap-5 [&_.ff-listbox]:max-h-48 sm:[&_.ff-listbox]:max-h-56"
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
          <p className="text-sm leading-6 text-muted">
            Add every stand you are building. Each stand needs its own sponsor and gets its own form. Removing a stand closes that stand&apos;s form; adding one opens a fresh blank form.
          </p>
          <ErrorNote message={error} />
          <ContractorDetailsFields stands={rows} standOptions={data.standOptions} disabled={save.isPending} onChange={setStands} />
          <ModalActions>
            <Button type="button" disabled={save.isPending} onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save"}</Button>
          </ModalActions>
        </form>
      </Modal>
    </>
  );
}
