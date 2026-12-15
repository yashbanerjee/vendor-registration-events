"use client";

import { Plus, Trash2 } from "lucide-react";
import { useId } from "react";
import { SearchableSelect } from "@/components/searchable-select";
import { FloatingInput } from "@/components/auth-frame";

export type StandSponsor = { standNumber: string; sponsorCompanyName: string };

type Props = {
  stands: StandSponsor[];
  /** Stand numbers offered by the form. When empty, the contractor types the number. */
  standOptions: string[];
  disabled?: boolean;
  onChange: (stands: StandSponsor[]) => void;
};

const Required = () => <span className="text-[var(--accent)]"> *</span>;

const emptyStand = (): StandSponsor => ({ standNumber: "", sponsorCompanyName: "" });

/** One or more stands, each with its own sponsor / exhibitor company. Both fields are compulsory on every row. */
export function ContractorDetailsFields({ stands, standOptions, disabled, onChange }: Props) {
  const id = useId();
  const rows = stands.length ? stands : [emptyStand()];

  function update(index: number, patch: Partial<StandSponsor>) {
    const next = rows.map((row, at) => (at === index ? { ...row, ...patch } : row));
    onChange(next);
  }

  function addRow() {
    onChange([...rows, emptyStand()]);
  }

  function removeRow(index: number) {
    if (rows.length <= 1) {
      onChange([emptyStand()]);
      return;
    }
    onChange(rows.filter((_, at) => at !== index));
  }

  return (
    <div className="grid gap-4">
      {rows.map((row, index) => {
        const taken = new Set(rows.map((item, at) => (at === index ? "" : item.standNumber.trim())).filter(Boolean));
        const options = standOptions.filter((value) => value === row.standNumber || !taken.has(value));
        return (
          <div key={`${id}-${index}`} className="grid gap-3 rounded-md border border-[var(--field-border)] bg-[var(--tint)] p-3 sm:p-3.5">
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold uppercase tracking-[0.12em] text-muted">
                Stand {rows.length > 1 ? index + 1 : ""}
              </p>
              {rows.length > 1 ? (
                <button
                  type="button"
                  className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-sm font-medium text-muted hover:bg-secondary hover:text-[var(--heading)] disabled:opacity-50"
                  disabled={disabled}
                  onClick={() => removeRow(index)}
                >
                  <Trash2 size={14} aria-hidden /> Remove
                </button>
              ) : null}
            </div>
            {standOptions.length ? (
              <div className="ff ff--select" data-filled={row.standNumber ? "true" : undefined}>
                <SearchableSelect
                  id={`${id}-stand-${index}`}
                  className="ff-control"
                  disabled={disabled}
                  placeholder=" "
                  value={row.standNumber}
                  options={options.map((value) => ({ value, label: value }))}
                  onChange={(value) => update(index, { standNumber: value })}
                />
                <label htmlFor={`${id}-stand-${index}`}>
                  Stand Number
                  <Required />
                </label>
              </div>
            ) : (
              <FloatingInput
                label="Stand Number *"
                required
                value={row.standNumber}
                onChange={(event) => update(index, { standNumber: event.target.value })}
                disabled={disabled}
              />
            )}
            <FloatingInput
              label="Sponsor / Exhibitor Company Name *"
              required
              value={row.sponsorCompanyName}
              onChange={(event) => update(index, { sponsorCompanyName: event.target.value })}
              disabled={disabled}
              autoComplete="organization"
            />
          </div>
        );
      })}
      <button
        type="button"
        className="inline-flex h-10 items-center justify-center gap-1.5 rounded-md border border-dashed border-[var(--field-border)] px-3 text-sm font-semibold text-[var(--heading)] hover:bg-secondary disabled:opacity-50"
        disabled={disabled || (standOptions.length > 0 && rows.length >= standOptions.length)}
        onClick={addRow}
      >
        <Plus size={16} aria-hidden /> Add another stand
      </button>
    </div>
  );
}
