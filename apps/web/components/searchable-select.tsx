"use client";

import { ChevronDown } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

export type SelectOption = { value: string; label: string };

/** Lowercase and drop spaces/dashes so "h1g01" finds "H1- G01". */
function normalize(text: string) {
  return text.toLowerCase().replace(/[\s\-_/.]+/g, "");
}

/** Dropdowns with more options than this get a search box. */
export const SEARCHABLE_SELECT_MIN_OPTIONS = 12;

/**
 * A dropdown you can type into. Renders three siblings (input, list, chevron) so it can sit inside
 * the floating-label `.ff` wrapper next to the label, exactly like a native select.
 */
export function SearchableSelect({
  id,
  value,
  options,
  disabled,
  className,
  placeholder,
  describedBy,
  invalid,
  allowClear,
  onChange,
}: {
  id: string;
  value: string;
  options: SelectOption[];
  disabled?: boolean;
  className?: string;
  placeholder?: string;
  describedBy?: string;
  invalid?: boolean;
  allowClear?: boolean;
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef<HTMLUListElement>(null);
  const selected = options.find((option) => option.value === value);

  const filtered = useMemo(() => {
    const needle = normalize(query);
    if (!needle) return options;
    const starts: SelectOption[] = [];
    const contains: SelectOption[] = [];
    for (const option of options) {
      const haystack = normalize(`${option.label} ${option.value}`);
      if (haystack.startsWith(needle)) starts.push(option);
      else if (haystack.includes(needle)) contains.push(option);
    }
    return [...starts, ...contains];
  }, [options, query]);

  // Keep the highlighted row in view while arrowing through a long list.
  useEffect(() => {
    if (!open) return;
    const row = listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`);
    row?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  function openList() {
    if (disabled) return;
    setOpen(true);
    setQuery("");
    const index = options.findIndex((option) => option.value === value);
    setActive(Math.max(0, index));
  }

  function close() {
    setOpen(false);
    setQuery("");
  }

  function choose(next: string) {
    onChange(next);
    close();
  }

  const listId = `${id}-listbox`;

  return (
    <>
      <input
        id={id}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-describedby={describedBy}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        className={className}
        disabled={disabled}
        placeholder={open ? "Type to search" : placeholder}
        value={open ? query : selected?.label ?? ""}
        onFocus={openList}
        onClick={() => {
          if (!open) openList();
        }}
        onBlur={close}
        onChange={(event) => {
          setQuery(event.target.value);
          setActive(0);
          if (!open) setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            if (!open) openList();
            else setActive((current) => Math.min(filtered.length - 1, current + 1));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActive((current) => Math.max(0, current - 1));
          } else if (event.key === "Enter") {
            if (open) {
              event.preventDefault();
              const option = filtered[active];
              if (option) choose(option.value);
            }
          } else if (event.key === "Escape") {
            if (open) {
              event.preventDefault();
              close();
            }
          }
        }}
      />
      <ChevronDown size={16} aria-hidden className={`ff-chevron${open ? " is-open" : ""}`} />
      {open ? (
        <ul id={listId} ref={listRef} role="listbox" className="ff-listbox">
          {allowClear && value ? (
            // mousedown (not click) so the input keeps focus until the choice is made.
            <li role="option" aria-selected={false} className="ff-option ff-option--clear" onMouseDown={(event) => { event.preventDefault(); choose(""); }}>
              Clear selection
            </li>
          ) : null}
          {filtered.length === 0 ? (
            <li role="presentation" className="ff-option ff-option--empty">No matches found</li>
          ) : (
            filtered.map((option, index) => (
              <li
                key={option.value}
                role="option"
                aria-selected={option.value === value}
                data-index={index}
                className={`ff-option${index === active ? " is-active" : ""}${option.value === value ? " is-selected" : ""}`}
                onMouseEnter={() => setActive(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  choose(option.value);
                }}
              >
                {option.label}
              </li>
            ))
          )}
        </ul>
      ) : null}
    </>
  );
}
