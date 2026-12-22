import { normalizeStandKey } from "@vmp/shared";

export type StandAssignment = {
  status: string;
  vendorStandId: string | null;
  vendorStand: { standNumber: string } | null;
};

export type StandVendor = {
  id: string;
  createdAt: Date;
  standNumber: string | null;
  sponsorCompanyName: string | null;
  stands: { standNumber: string; sponsorCompanyName: string }[];
  assignments: StandAssignment[];
};

export type UniqueStandRow = {
  key: string;
  vendorId: string;
  vendorCreatedAt: number;
  standNumber: string;
  status: string;
};

function standLines(vendor: StandVendor) {
  if (vendor.stands.length) {
    return vendor.stands
      .filter((stand) => stand.standNumber.trim() || stand.sponsorCompanyName.trim())
      .map((stand) => ({
        standNumber: stand.standNumber.trim(),
        sponsorCompanyName: stand.sponsorCompanyName.trim(),
      }));
  }
  const stands = (vendor.standNumber || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const sponsors = (vendor.sponsorCompanyName || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!stands.length && !sponsors.length) return [];
  if (!stands.length) return sponsors.map((sponsor) => ({ standNumber: "", sponsorCompanyName: sponsor }));
  return stands.map((standNumber, index) => ({
    standNumber,
    sponsorCompanyName: sponsors[index] ?? sponsors[0] ?? "",
  }));
}

/** Same assignment pick as the Contractors list: stand copy first, then stand order, then the first assignment. */
function assignmentForStand(assignments: StandAssignment[], standNumber: string, standIndex: number) {
  const byStand = assignments.find(
    (assignment) =>
      assignment.vendorStand?.standNumber === standNumber ||
      (standNumber && assignment.vendorStand?.standNumber?.trim() === standNumber),
  );
  if (byStand) return byStand;
  const standScoped = assignments.filter((assignment) => assignment.vendorStandId);
  if (standScoped[standIndex]) return standScoped[standIndex];
  return assignments[0];
}

/** One row per unique stand. First-registered contractor wins when stands clash. */
export function uniqueContractorStands(vendors: StandVendor[]): UniqueStandRow[] {
  const expanded: UniqueStandRow[] = [];
  for (const vendor of vendors) {
    const lines = standLines(vendor);
    const targets = lines.length ? lines : [{ standNumber: "", sponsorCompanyName: "" }];
    targets.forEach((line, index) => {
      const assignment = assignmentForStand(vendor.assignments, line.standNumber, index);
      expanded.push({
        key: normalizeStandKey(line.standNumber) || `no-stand:${vendor.id}`,
        vendorId: vendor.id,
        vendorCreatedAt: vendor.createdAt.getTime(),
        standNumber: line.standNumber,
        status: assignment?.status ?? "",
      });
    });
  }
  expanded.sort((left, right) => left.vendorCreatedAt - right.vendorCreatedAt);
  const seen = new Set<string>();
  const unique: UniqueStandRow[] = [];
  for (const row of expanded) {
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    unique.push(row);
  }
  return unique;
}

export function contractorStandCounts(rows: UniqueStandRow[]) {
  let approved = 0;
  let waitingForReview = 0;
  let rerequested = 0;
  let notSubmitted = 0;
  for (const row of rows) {
    if (row.status === "APPROVED") approved += 1;
    else if (row.status === "SUBMITTED_PENDING_REVIEW" || row.status === "RESUBMITTED_PENDING_REVIEW") waitingForReview += 1;
    else if (row.status === "CORRECTION_REQUESTED") rerequested += 1;
    else notSubmitted += 1;
  }
  return {
    contractorsRegistered: rows.length,
    approved,
    waitingForReview,
    rerequested,
    notSubmitted,
  };
}

/** Keep the first-registered row when several contractors share a stand number. */
export function firstRegisteredStandRows<T extends { standNumber?: string | null; createdAt?: Date | string | null }>(rows: T[]): T[] {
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
