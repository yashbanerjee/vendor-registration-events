"use client";

import { useQuery } from "@tanstack/react-query";
import { Download, Plus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { Button, ErrorNote, LoadingState, PageHeader, inputClass } from "@/components/ui";
import { useCan } from "@/lib/permissions";

type TableColumn = { id: string; key: string; title: string; type: string };
type TableRow = {
  vendorId: string;
  reference: string;
  status: string;
  formStatus: string;
  sponsor: string;
  standNumber: string;
  contractorName: string;
  companyName: string;
  email: string;
  phone: string;
  answers: Record<string, string>;
};
type TableData = { forms: { id: string; name: string }[]; formId: string; formName: string; columns: TableColumn[]; rows: TableRow[] };

type Operator = "contains" | "equals" | "empty" | "filled";
type Filter = { id: number; column: string; operator: Operator; value: string };
type GridColumn = { id: string; title: string; group: "main" | "form"; read: (row: TableRow) => string };

const OPERATORS: { value: Operator; label: string }[] = [
  { value: "contains", label: "contains" },
  { value: "equals", label: "is exactly" },
  { value: "empty", label: "is empty" },
  { value: "filled", label: "is not empty" },
];
const ANY = "*";

/** The first six columns, always in this order. The first one (sponsor) stays in place while the rest scroll. */
const MAIN_COLUMNS: GridColumn[] = [
  { id: "sponsor", title: "Sponsor / Exhibitor name", group: "main", read: (row) => row.sponsor },
  { id: "stand", title: "Stand number", group: "main", read: (row) => row.standNumber },
  { id: "contractor", title: "Contractor name", group: "main", read: (row) => row.contractorName },
  { id: "company", title: "Contractor company name", group: "main", read: (row) => row.companyName },
  { id: "email", title: "Email", group: "main", read: (row) => row.email },
  { id: "phone", title: "Mobile number", group: "main", read: (row) => row.phone },
];

const norm = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

function matches(value: string, filter: Filter) {
  const text = norm(value);
  const wanted = norm(filter.value);
  if (filter.operator === "empty") return text === "";
  if (filter.operator === "filled") return text !== "";
  if (!wanted) return true;
  return filter.operator === "equals" ? text === wanted : text.includes(wanted);
}

function csvCell(value: string) {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export default function ContractorDataPage() {
  const canExport = useCan()("reports.export");
  const [formId, setFormId] = useState("");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Filter[]>([]);
  const [nextId, setNextId] = useState(1);

  const table = useQuery({
    queryKey: ["contractor-table", formId],
    queryFn: () => api<{ data: TableData }>(`/reports/contractor-table${formId ? `?formTemplateId=${encodeURIComponent(formId)}` : ""}`),
    placeholderData: (previous) => previous,
  });
  const data = table.data?.data;

  const columns = useMemo<GridColumn[]>(
    () => [
      ...MAIN_COLUMNS,
      ...(data?.columns ?? []).map((column) => ({ id: column.id, title: column.title, group: "form" as const, read: (row: TableRow) => row.answers[column.id] ?? "" })),
    ],
    [data?.columns],
  );
  const byId = useMemo(() => new Map(columns.map((column) => [column.id, column])), [columns]);

  const rows = useMemo(() => {
    const all = data?.rows ?? [];
    const needle = norm(search);
    return all.filter((row) => {
      if (needle && !columns.some((column) => norm(column.read(row)).includes(needle))) return false;
      return filters.every((filter) => {
        if (filter.column === ANY) return columns.some((column) => matches(column.read(row), filter));
        const column = byId.get(filter.column);
        return column ? matches(column.read(row), filter) : true;
      });
    });
  }, [data?.rows, columns, byId, search, filters]);

  const activeFilters = filters.filter((filter) => filter.operator === "empty" || filter.operator === "filled" || filter.value.trim()).length + (search.trim() ? 1 : 0);

  function addFilter() {
    setFilters((current) => [...current, { id: nextId, column: "sponsor", operator: "contains", value: "" }]);
    setNextId((current) => current + 1);
  }
  function updateFilter(id: number, patch: Partial<Filter>) {
    setFilters((current) => current.map((filter) => (filter.id === id ? { ...filter, ...patch } : filter)));
  }
  function clearAll() {
    setSearch("");
    setFilters([]);
  }

  function downloadCsv() {
    const lines = [columns.map((column) => csvCell(column.title)).join(",")];
    for (const row of rows) lines.push(columns.map((column) => csvCell(column.read(row))).join(","));
    const blob = new Blob([`\uFEFF${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `contractor-data-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }

  const error = table.error instanceof ApiError ? table.error.message : table.error ? "Could not load the contractor data." : "";

  return (
    <div>
      <PageHeader
        title="Contractor data"
        description="Every contractor with the answers they gave. Fields that are not answered yet stay empty. Filter by any column."
        actions={canExport ? (
          <Button onClick={downloadCsv} disabled={!rows.length} title="Download the rows you see now as a CSV file">
            <Download size={14} aria-hidden /> Download CSV
          </Button>
        ) : undefined}
      />
      <ErrorNote message={error} className="mb-3" />

      <div className="panel mb-3 grid gap-3 p-3 sm:p-4">
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,18rem)]">
          <input
            className={inputClass}
            type="search"
            placeholder="Search any column (sponsor, stand, company, email, answer…)"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label="Search any column"
          />
          {data && data.forms.length > 1 ? (
            <select className={inputClass} value={data.formId} onChange={(event) => { setFormId(event.target.value); setFilters((current) => current.filter((filter) => filter.column === ANY || MAIN_COLUMNS.some((column) => column.id === filter.column))); }} aria-label="Form">
              {data.forms.map((form) => <option key={form.id} value={form.id}>{form.name}</option>)}
            </select>
          ) : null}
        </div>

        {filters.map((filter) => (
          <div key={filter.id} className="grid gap-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,9rem)_minmax(0,1fr)_auto] sm:items-center">
            <select className={inputClass} value={filter.column} onChange={(event) => updateFilter(filter.id, { column: event.target.value })} aria-label="Column to filter">
              <option value={ANY}>Any column</option>
              <optgroup label="Main details">
                {columns.filter((column) => column.group === "main").map((column) => <option key={column.id} value={column.id}>{column.title}</option>)}
              </optgroup>
              <optgroup label="Form fields">
                {columns.filter((column) => column.group === "form").map((column) => <option key={column.id} value={column.id}>{column.title}</option>)}
              </optgroup>
            </select>
            <select className={inputClass} value={filter.operator} onChange={(event) => updateFilter(filter.id, { operator: event.target.value as Operator })} aria-label="How to match">
              {OPERATORS.map((operator) => <option key={operator.value} value={operator.value}>{operator.label}</option>)}
            </select>
            {filter.operator === "empty" || filter.operator === "filled" ? (
              <span className="hidden sm:block" />
            ) : (
              <input className={inputClass} placeholder="Value" value={filter.value} onChange={(event) => updateFilter(filter.id, { value: event.target.value })} aria-label="Value to match" />
            )}
            <Button type="button" size="sm" onClick={() => setFilters((current) => current.filter((item) => item.id !== filter.id))} aria-label="Remove filter" className="max-sm:w-full">
              <X size={14} aria-hidden /> <span className="sm:sr-only">Remove</span>
            </Button>
          </div>
        ))}

        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" onClick={addFilter}><Plus size={14} aria-hidden /> Add filter</Button>
          {activeFilters > 0 ? <Button type="button" size="sm" variant="outline" onClick={clearAll}>Clear all</Button> : null}
          <p className="ml-auto text-sm text-muted" aria-live="polite">
            {data ? `Showing ${rows.length} of ${data.rows.length} contractors` : ""}
          </p>
        </div>
      </div>

      {table.isLoading ? <LoadingState label="Loading contractor data…" description="Collecting contractors and their answers." /> : null}

      {data ? (
        <div className="max-h-[calc(100dvh-22rem)] min-h-72 overflow-auto rounded-md border border-[var(--border)] bg-surface shadow-[var(--panel-shadow)]">
          <table className="w-max min-w-full border-separate border-spacing-0 text-sm">
            <thead>
              <tr>
                {columns.map((column, index) => (
                  <th
                    key={column.id}
                    scope="col"
                    title={column.title}
                    className={[
                      "sticky top-0 whitespace-nowrap border-b border-[var(--border)] bg-surface px-3 py-2.5 text-left text-[0.68rem] font-bold uppercase tracking-[0.12em] text-muted",
                      index === 0 ? "left-0 z-30 w-40 min-w-40 max-w-40 border-r sm:w-48 sm:min-w-48 sm:max-w-48" : "z-20 min-w-40",
                    ].join(" ")}
                  >
                    {column.title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.vendorId} className="group">
                  {columns.map((column, index) => {
                    const value = column.read(row);
                    return (
                      <td
                        key={column.id}
                        title={value}
                        className={[
                          "border-b border-[var(--border)] px-3 py-2.5 align-middle group-hover:bg-[var(--hover)]",
                          index === 0
                            ? "sticky left-0 z-10 w-40 min-w-40 max-w-40 truncate border-r bg-surface font-medium text-[var(--heading)] sm:w-48 sm:min-w-48 sm:max-w-48"
                            : "min-w-40 max-w-72 truncate",
                        ].join(" ")}
                      >
                        {value}
                      </td>
                    );
                  })}
                </tr>
              ))}
              {rows.length === 0 && !table.isLoading ? (
                <tr><td colSpan={Math.max(1, columns.length)} className="px-3 py-8 text-center text-muted">No contractors match these filters.</td></tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}
      {data ? <p className="mt-2 text-xs text-muted">Form: {data.formName}. Scroll sideways to see every field; the sponsor name stays in place.</p> : null}
    </div>
  );
}
