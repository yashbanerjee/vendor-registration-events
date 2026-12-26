import { normalizeStandKey } from "./filenames";

export type ExportColumn = { key: string; title: string };

function standSponsorKey(stand: string, sponsor: string) {
  const standKey = normalizeStandKey(stand);
  const sponsorKey = sponsor.trim().toLowerCase();
  if (!standKey && !sponsorKey) return "";
  return `${standKey}|${sponsorKey}`;
}

function findColumn(columns: ExportColumn[], match: (column: ExportColumn) => boolean) {
  return columns.find(match) ?? null;
}

function cellText(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function joinFileNames(left: unknown, right: unknown) {
  const names: string[] = [];
  for (const value of [left, right]) {
    for (const part of cellText(value).split(";")) {
      const name = part.trim();
      if (name && !names.includes(name)) names.push(name);
    }
  }
  return names.join("; ");
}

/** Keep one Excel row for each stand number and sponsor. Extra file names stay on that row. */
export function uniqueStandSponsorRows<T extends Record<string, unknown>>(rows: T[], columns: ExportColumn[]): T[] {
  const standColumn = findColumn(columns, (column) => column.key === "stand" || column.key === "standNumber" || /^stand number$/i.test(column.title));
  const sponsorColumn = findColumn(columns, (column) => column.key === "sponsor" || /sponsor/i.test(column.title));
  if (!standColumn && !sponsorColumn) return rows;

  const fileColumns = columns.filter((column) => column.key === "file" || /^file$/i.test(column.title) || /^filename$/i.test(column.title));
  const seen = new Map<string, T>();
  const unique: T[] = [];

  for (const row of rows) {
    const stand = standColumn ? cellText(row[standColumn.key]) : "";
    const sponsor = sponsorColumn ? cellText(row[sponsorColumn.key]) : "";
    const key = standSponsorKey(stand, sponsor);
    if (!key) {
      unique.push(row);
      continue;
    }
    const existing = seen.get(key);
    if (!existing) {
      const copy = { ...row };
      seen.set(key, copy);
      unique.push(copy);
      continue;
    }
    for (const column of fileColumns) {
      existing[column.key as keyof T] = joinFileNames(existing[column.key], row[column.key]) as T[keyof T];
    }
  }

  return unique;
}

/** Same stand and sponsor rule for sheets whose row keys are the column titles. */
export function uniqueStandSponsorTitleRows(rows: Record<string, unknown>[], columns: string[]) {
  return uniqueStandSponsorRows(
    rows,
    columns.map((title) => ({ key: title, title })),
  );
}
