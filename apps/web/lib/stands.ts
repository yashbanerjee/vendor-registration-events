/** Shared stand helpers — always prefer one stand per list row. */

import { normalizeStandKey } from "@vmp/shared";

export type StandPair = {
  standNumber: string;
  sponsorCompanyName: string;
};

function splitParts(value: string | null | undefined) {
  return (value || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Normalize stand/sponsor into separate pairs.
 * Never returns a single pair with "H1-G02, TE-G08" in one cell.
 */
export function standPairs(input: {
  standNumber?: string | null;
  sponsorCompanyName?: string | null;
  stands?: { standNumber?: string | null; sponsorCompanyName?: string | null }[] | null;
}): StandPair[] {
  if (input.stands?.length) {
    const seen = new Set<string>();
    const rows: StandPair[] = [];
    for (const stand of input.stands) {
      // Also split legacy joined values that landed inside a stands[] entry.
      const nested = standPairs({
        standNumber: stand.standNumber,
        sponsorCompanyName: stand.sponsorCompanyName,
      });
      for (const pair of nested) {
        if (!pair.standNumber && !pair.sponsorCompanyName) continue;
        const key = `${pair.standNumber.toLowerCase()}|${pair.sponsorCompanyName.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        rows.push(pair);
      }
    }
    if (rows.length) return rows;
  }

  const stands = splitParts(input.standNumber);
  const sponsors = splitParts(input.sponsorCompanyName);
  if (!stands.length && !sponsors.length) return [];
  if (!stands.length) return sponsors.map((sponsor) => ({ standNumber: "", sponsorCompanyName: sponsor }));
  return stands.map((standNumber, index) => ({
    standNumber,
    sponsorCompanyName: sponsors[index] ?? sponsors[0] ?? "",
  }));
}

/** Expand list rows so each stand is its own row (same underlying record otherwise). */
export function expandRowsByStand<T extends Record<string, unknown>>(
  rows: T[],
  getStandSource: (row: T) => {
    standNumber?: string | null;
    sponsorCompanyName?: string | null;
    stands?: { standNumber?: string | null; sponsorCompanyName?: string | null }[] | null;
  },
  rowKey: (row: T, stand: StandPair, index: number) => string,
): Array<T & StandPair & { rowKey: string }> {
  return rows.flatMap((row) => {
    const pairs = standPairs(getStandSource(row));
    const targets = pairs.length ? pairs : [{ standNumber: "", sponsorCompanyName: "" }];
    return targets.map((stand, index) => ({
      ...row,
      standNumber: stand.standNumber,
      sponsorCompanyName: stand.sponsorCompanyName,
      rowKey: rowKey(row, stand, index),
    }));
  });
}

/**
 * Keep one row per stand number. When several contractors share a stand,
 * keep the first-registered (earliest createdAt). Rows with no stand number stay.
 */
export function dedupeRowsByStandFirstRegistered<T extends { standNumber?: string | null; createdAt?: string | Date | null }>(
  rows: T[],
): T[] {
  const ordered = [...rows].sort((left, right) => {
    const leftAt = left.createdAt ? new Date(left.createdAt).getTime() : Number.POSITIVE_INFINITY;
    const rightAt = right.createdAt ? new Date(right.createdAt).getTime() : Number.POSITIVE_INFINITY;
    return leftAt - rightAt;
  });
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const row of ordered) {
    const key = normalizeStandKey(row.standNumber || "");
    if (!key) {
      unique.push(row);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  return unique;
}

/** Same stand number and sponsor, ignoring case and stand punctuation. */
export function standSponsorKey(standNumber?: string | null, sponsorCompanyName?: string | null) {
  const stand = normalizeStandKey(standNumber || "");
  const sponsor = (sponsorCompanyName || "").trim().toLowerCase();
  if (!stand && !sponsor) return "";
  return `${stand}|${sponsor}`;
}

function rowStandSponsor(row: {
  standNumber?: string | null;
  sponsorCompanyName?: string | null;
  stand?: { standNumber?: string | null; sponsorCompanyName?: string | null } | null;
}) {
  return standSponsorKey(row.stand?.standNumber ?? row.standNumber, row.stand?.sponsorCompanyName ?? row.sponsorCompanyName);
}

/** Keep the first row when the same stand number and sponsor appear more than once. */
export function collapseDuplicateStandSponsor<
  T extends {
    standNumber?: string | null;
    sponsorCompanyName?: string | null;
    stand?: { standNumber?: string | null; sponsorCompanyName?: string | null } | null;
  },
>(rows: T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const row of rows) {
    const key = rowStandSponsor(row);
    if (!key) {
      unique.push(row);
      continue;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(row);
  }
  return unique;
}

/** One admin-list row per stand and sponsor. Extra files stay on that row. */
export function groupStandFileRows<
  T extends {
    id: string;
    rowKey: string;
    standNumber?: string | null;
    sponsorCompanyName?: string | null;
    stand?: { standNumber?: string | null; sponsorCompanyName?: string | null } | null;
    unread?: boolean;
    designApproved?: boolean;
    filename?: string;
    value?: string;
  },
>(rows: T[]): Array<T & { files: T[]; rowKey: string }> {
  const groups = new Map<string, T & { files: T[]; rowKey: string }>();
  const order: string[] = [];
  for (const row of rows) {
    const key = rowStandSponsor(row) || row.rowKey;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, { ...row, files: [row], rowKey: key });
      order.push(key);
      continue;
    }
    if (!existing.files.some((file) => file.id === row.id)) existing.files.push(row);
    existing.unread = Boolean(existing.unread || row.unread);
    if (row.designApproved === false) existing.designApproved = false;
    const names = existing.files.map((file) => file.value || file.filename || "").filter(Boolean);
    existing.filename = names.join("; ");
    if ("value" in existing) existing.value = names.join("; ");
  }
  return order.map((key) => groups.get(key)!);
}

/** Count each stand once, even when several approved design files belong to it. */
export function uniqueStandCount(
  rows: {
    standNumber?: string | null;
    stand?: { standNumber?: string | null } | null;
    stands?: { standNumber?: string | null }[] | null;
  }[],
) {
  const keys = new Set<string>();
  for (const row of rows) {
    const numbers = row.stands?.length
      ? row.stands.map((stand) => stand.standNumber)
      : [row.stand?.standNumber || row.standNumber];
    for (const standNumber of numbers) {
      const key = normalizeStandKey(standNumber || "");
      if (key) keys.add(key);
    }
  }
  return keys.size;
}
