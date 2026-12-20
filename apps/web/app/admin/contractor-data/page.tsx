"use client";

import { useQuery } from "@tanstack/react-query";
import { Download, Filter, Plus, Search, Table2, X } from "lucide-react";
import { useMemo, useState } from "react";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/utils";
import { downloadXlsx } from "@/lib/xlsx-download";
import { Badge, Button, EmptyState, ErrorNote, LoadingState, PageHeader, StatCard, StatGrid, StatusBadge, inputClass } from "@/components/ui";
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
type FilterRule = { id: number; column: string; operator: Operator; value: string };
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
  { id: "company", title: "Contractor company name", group: "main", read: (row) => row.companyName },
  { id: "contractor", title: "Contractor name", group: "main", read: (row) => row.contractorName },
  { id: "email", title: "Email", group: "main", read: (row) => row.email },
  { id: "phone", title: "Mobile number", group: "main", read: (row) => row.phone },
];

const norm = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

function matches(value: string, filter: FilterRule) {
  const text = norm(value);
  const wanted = norm(filter.value);
  if (filter.operator === "empty") return text === "";
  if (filter.operator === "filled") return text !== "";
  if (!wanted) return true;
  return filter.operator === "equals" ? text === wanted : text.includes(wanted);
}

function cellText(value: string) {
  const trimmed = value.trim();
  return trimmed || "—";
}

export default function ContractorDataPage() {
  const canExport = useCan()("reports.export");
  const [formId, setFormId] = useState("");
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<FilterRule[]>([]);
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
  const mainCount = columns.filter((column) => column.group === "main").length;
  const formCount = columns.filter((column) => column.group === "form").length;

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
  const submittedCount = useMemo(
    () => rows.filter((row) => /SUBMITTED|APPROVED|RESUBMITTED/i.test(row.formStatus || row.status)).length,
    [rows],
  );

  function addFilter() {
    setFilters((current) => [...current, { id: nextId, column: "sponsor", operator: "contains", value: "" }]);
    setNextId((current) => current + 1);
  }
  function updateFilter(id: number, patch: Partial<FilterRule>) {
    setFilters((current) => current.map((filter) => (filter.id === id ? { ...filter, ...patch } : filter)));
  }
  function clearAll() {
    setSearch("");
    setFilters([]);
  }

  async function downloadExcel() {
    const exportColumns = [
      ...columns.filter((column) => column.id === "company" || column.id === "contractor" || column.id === "email" || column.id === "phone"),
      ...columns.filter((column) => column.id === "stand" || column.id === "sponsor"),
      { id: "designReceived", title: "Design received", group: "main" as const, read: (row: TableRow) => (/SUBMITTED|APPROVED|CORRECTION|REJECTED|RESUBMITTED/.test(row.formStatus) ? "YES" : "") },
      { id: "status", title: "Status", group: "main" as const, read: (row: TableRow) => row.formStatus || row.status },
      ...columns.filter((column) => column.group === "form"),
    ];
    const keys = exportColumns.map((column) => ({ key: column.id, title: column.title }));
    const exportRows = rows.map((row) => Object.fromEntries(exportColumns.map((column) => [column.id, column.read(row)])));
    await downloadXlsx(exportRows, keys, `contractor-data-${new Date().toISOString().slice(0, 10)}.xlsx`, "Contractor data");
  }

  const error = table.error instanceof ApiError ? table.error.message : table.error ? "Could not load the contractor data." : "";

  return (
    <div className="space-y-4">
      <PageHeader
        title="Contractor data"
        description="A live sheet of every contractor and the answers they gave. Empty cells mean the field is still unanswered."
        actions={canExport ? (
          <Button onClick={() => void downloadExcel()} disabled={!rows.length} title="Download the rows you see now as an Excel file">
            <Download size={14} aria-hidden /> Download Excel
          </Button>
        ) : undefined}
      />
      <ErrorNote message={error} />

      {data ? (
        <StatGrid>
          <StatCard label="Showing" value={rows.length} hint={activeFilters ? `of ${data.rows.length} after filters` : "contractors in this form"} />
          <StatCard label="In review / submitted" value={submittedCount} hint="Based on form status" />
          <StatCard label="Form fields" value={formCount} hint={data.formName} />
          <StatCard label="Columns" value={columns.length} hint={`${mainCount} fixed · ${formCount} answers`} />
        </StatGrid>
      ) : null}

      <section className="overflow-hidden rounded-md border border-border bg-[var(--panel-bg)] shadow-[var(--panel-shadow)]">
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-[var(--surface-secondary)] px-3 py-2.5 sm:px-4">
          <div className="inline-flex size-8 items-center justify-center rounded-sm border border-border bg-surface text-brand">
            <Table2 size={16} aria-hidden />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-semibold text-[var(--heading)]">{data?.formName || "Contractor sheet"}</p>
            <p className="truncate text-xs text-muted">Sponsor stays pinned on the left while you scroll the answers.</p>
          </div>
          {activeFilters > 0 ? <Badge tone="info">{activeFilters} active filter{activeFilters === 1 ? "" : "s"}</Badge> : null}
          {data && data.forms.length > 1 ? (
            <select
              className={cn(inputClass, "sm:max-w-[16rem]")}
              value={data.formId}
              onChange={(event) => {
                setFormId(event.target.value);
                setFilters((current) => current.filter((filter) => filter.column === ANY || MAIN_COLUMNS.some((column) => column.id === filter.column)));
              }}
              aria-label="Form"
            >
              {data.forms.map((form) => (
                <option key={form.id} value={form.id}>{form.name}</option>
              ))}
            </select>
          ) : null}
        </div>

        <div className="grid gap-3 border-b border-border p-3 sm:p-4">
          <div className="relative min-w-0">
            <Search size={16} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-dim" aria-hidden />
            <input
              className={cn(inputClass, "pl-10")}
              type="search"
              placeholder="Search any column (sponsor, stand, company, email, answer…)"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              aria-label="Search any column"
            />
          </div>

          {filters.length ? (
            <div className="grid gap-2">
              {filters.map((filter) => (
                <div
                  key={filter.id}
                  className="grid gap-2 rounded-sm border border-border bg-surface p-2 sm:grid-cols-[minmax(0,14rem)_minmax(0,9rem)_minmax(0,1fr)_auto] sm:items-center sm:p-2.5"
                >
                  <select className={inputClass} value={filter.column} onChange={(event) => updateFilter(filter.id, { column: event.target.value })} aria-label="Column to filter">
                    <option value={ANY}>Any column</option>
                    <optgroup label="Main details">
                      {columns.filter((column) => column.group === "main").map((column) => (
                        <option key={column.id} value={column.id}>{column.title}</option>
                      ))}
                    </optgroup>
                    <optgroup label="Form fields">
                      {columns.filter((column) => column.group === "form").map((column) => (
                        <option key={column.id} value={column.id}>{column.title}</option>
                      ))}
                    </optgroup>
                  </select>
                  <select className={inputClass} value={filter.operator} onChange={(event) => updateFilter(filter.id, { operator: event.target.value as Operator })} aria-label="How to match">
                    {OPERATORS.map((operator) => (
                      <option key={operator.value} value={operator.value}>{operator.label}</option>
                    ))}
                  </select>
                  {filter.operator === "empty" || filter.operator === "filled" ? (
                    <span className="hidden text-xs text-muted sm:block">No value needed</span>
                  ) : (
                    <input className={inputClass} placeholder="Value" value={filter.value} onChange={(event) => updateFilter(filter.id, { value: event.target.value })} aria-label="Value to match" />
                  )}
                  <Button type="button" size="sm" onClick={() => setFilters((current) => current.filter((item) => item.id !== filter.id))} aria-label="Remove filter" className="max-sm:w-full">
                    <X size={14} aria-hidden /> <span className="sm:sr-only">Remove</span>
                  </Button>
                </div>
              ))}
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" onClick={addFilter}>
              <Plus size={14} aria-hidden /> Add filter
            </Button>
            {activeFilters > 0 ? (
              <Button type="button" size="sm" variant="outline" onClick={clearAll}>
                <Filter size={14} aria-hidden /> Clear all
              </Button>
            ) : null}
            <p className="ml-auto text-sm text-muted" aria-live="polite">
              {data ? `${rows.length} of ${data.rows.length} rows` : ""}
            </p>
          </div>
        </div>

        {table.isLoading && !data ? (
          <div className="p-6">
            <LoadingState label="Loading contractor data…" description="Collecting contractors and their answers." />
          </div>
        ) : null}

        {data ? (
          <div className="max-h-[calc(100dvh-24rem)] min-h-72 overflow-auto">
            <table className="w-max min-w-full border-separate border-spacing-0 text-sm">
              <thead>
                <tr>
                  <th
                    colSpan={mainCount}
                    className="sticky top-0 z-40 border-b border-border bg-[color-mix(in_srgb,var(--brand)_10%,var(--surface))] px-3 py-1.5 text-left text-[0.65rem] font-bold uppercase tracking-[0.14em] text-brand"
                  >
                    Main details
                  </th>
                  {formCount > 0 ? (
                    <th
                      colSpan={formCount}
                      className="sticky top-0 z-40 border-b border-l border-border bg-[color-mix(in_srgb,var(--accent)_12%,var(--surface))] px-3 py-1.5 text-left text-[0.65rem] font-bold uppercase tracking-[0.14em] text-[var(--accent)]"
                    >
                      Form answers
                    </th>
                  ) : null}
                </tr>
                <tr>
                  {columns.map((column, index) => (
                    <th
                      key={column.id}
                      scope="col"
                      title={column.title}
                      className={cn(
                        "sticky top-8 z-30 whitespace-nowrap border-b border-border bg-surface px-3 py-2.5 text-left text-[0.68rem] font-bold uppercase tracking-[0.12em] text-muted shadow-[0_1px_0_var(--border)]",
                        index === 0 && "left-0 z-[35] w-40 min-w-40 max-w-40 border-r shadow-[4px_0_12px_rgba(16,24,40,0.06)] sm:w-52 sm:min-w-52 sm:max-w-52",
                        index > 0 && "z-20 min-w-40",
                        column.group === "form" && index === mainCount && "border-l",
                      )}
                    >
                      {column.title}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rowIndex) => {
                  const stripe = rowIndex % 2 === 1;
                  return (
                    <tr key={`${row.vendorId}:${row.standNumber}:${rowIndex}`} className="group">
                      {columns.map((column, index) => {
                        const raw = column.read(row);
                        const value = cellText(raw);
                        const empty = !raw.trim();
                        return (
                          <td
                            key={column.id}
                            title={raw || undefined}
                            className={cn(
                              "border-b border-border px-3 py-2.5 align-middle transition-colors group-hover:bg-[color-mix(in_srgb,var(--brand)_6%,var(--hover))]",
                              stripe ? "bg-[var(--surface-secondary)]" : "bg-surface",
                              index === 0 && "sticky left-0 z-10 w-40 min-w-40 max-w-40 truncate border-r font-semibold text-[var(--heading)] shadow-[4px_0_12px_rgba(16,24,40,0.05)] sm:w-52 sm:min-w-52 sm:max-w-52",
                              index > 0 && "min-w-40 max-w-72 truncate",
                              empty && index > 0 && "text-dim",
                              column.group === "form" && index === mainCount && "border-l",
                            )}
                          >
                            {index === 0 ? (
                              <div className="min-w-0">
                                <p className="truncate">{value}</p>
                                {row.formStatus ? (
                                  <span className="mt-1 inline-flex">
                                    <StatusBadge status={row.formStatus} />
                                  </span>
                                ) : null}
                              </div>
                            ) : (
                              value
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
                {rows.length === 0 && !table.isLoading ? (
                  <tr>
                    <td colSpan={Math.max(1, columns.length)} className="bg-surface px-3 py-10">
                      <EmptyState
                        title="No contractors match"
                        body="Try clearing the search or removing a filter to see more rows."
                        action={activeFilters > 0 ? <Button size="sm" variant="outline" onClick={clearAll}>Clear filters</Button> : undefined}
                      />
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
        ) : null}

        {data ? (
          <div className="flex flex-wrap items-center gap-2 border-t border-border bg-[var(--surface-secondary)] px-3 py-2.5 text-xs text-muted sm:px-4">
            <span>Form: <span className="font-medium text-foreground">{data.formName}</span></span>
            <span className="text-dim" aria-hidden>·</span>
            <span>Scroll sideways for every field. The sponsor column stays fixed.</span>
          </div>
        ) : null}
      </section>
    </div>
  );
}
