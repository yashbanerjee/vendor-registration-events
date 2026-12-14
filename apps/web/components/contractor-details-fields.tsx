"use client";

import { useId } from "react";
import { SearchableSelect } from "@/components/searchable-select";
import { FloatingInput } from "@/components/auth-frame";

type Props = {
  standNumber: string;
  sponsorCompanyName: string;
  /** Stand numbers offered by the form. When empty, the contractor types the number. */
  standOptions: string[];
  disabled?: boolean;
  onStandNumber: (value: string) => void;
  onSponsorCompanyName: (value: string) => void;
};

const Required = () => <span className="text-[var(--accent)]"> *</span>;

/** The two details every contractor must give: stand number and sponsor / exhibitor company. Both are compulsory. */
export function ContractorDetailsFields({ standNumber, sponsorCompanyName, standOptions, disabled, onStandNumber, onSponsorCompanyName }: Props) {
  const id = useId();
  return (
    <>
      {standOptions.length ? (
        <div className="ff ff--select" data-filled={standNumber ? "true" : undefined}>
          <SearchableSelect
            id={`${id}-stand`}
            className="ff-control"
            disabled={disabled}
            placeholder=" "
            value={standNumber}
            options={standOptions.map((value) => ({ value, label: value }))}
            onChange={onStandNumber}
          />
          <label htmlFor={`${id}-stand`}>
            Stand Number
            <Required />
          </label>
        </div>
      ) : (
        <FloatingInput label="Stand Number *" required value={standNumber} onChange={(event) => onStandNumber(event.target.value)} disabled={disabled} />
      )}
      <FloatingInput
        label="Sponsor / Exhibitor Company Name *"
        required
        value={sponsorCompanyName}
        onChange={(event) => onSponsorCompanyName(event.target.value)}
        disabled={disabled}
        autoComplete="organization"
      />
    </>
  );
}
