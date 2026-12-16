import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const LABELS: Record<string, string> = {
  INVITED: "Invited",
  IN_PROGRESS: "In progress",
  SUBMITTED_PENDING_REVIEW: "Waiting for review",
  RESUBMITTED_PENDING_REVIEW: "Waiting for review",
  CORRECTION_REQUESTED: "Needs changes",
  EXPIRED: "Deadline passed",
  APPROVED: "Approved",
  REJECTED: "Rejected",
  REUPLOAD: "Please upload again",
  AWAITING: "Not sent",
  READY: "Ready to send",
  SUBMITTED: "Sent",
  REVOKED: "Revoked",
  ARCHIVED: "Archived",
  AVAILABLE: "Active",
  REPLACED: "Replaced",
  QUARANTINED: "Scanning",
  DRAFT: "Draft",
  PUBLISHED: "Published",
  ACTIVE: "Active",
  DISABLED: "Disabled",
  FAILED: "Failed",
  SENT: "Sent",
  QUEUED: "Queued",
  DELIVERED: "Delivered",
  BOUNCED: "Bounced",
  PENDING: "Pending",
  PROCESSING: "Processing",
  CREATED: "Created",
  SKIPPED: "Skipped",
  ERROR: "Error",
  ORG_ADMIN: "Organization admin",
  VENDOR: "Contractor",
  REVIEWER: "Reviewer",
  MANUAL: "Added by admin",
  SELF_REGISTERED: "Self-registered",
};

export function formatLabel(value: string): string {
  if (!value) return value;
  if (value.includes(",")) return value.split(",").map((part) => formatLabel(part.trim())).filter(Boolean).join(", ");
  const known = LABELS[value];
  if (known) return known;
  if (!/[._-]/.test(value)) {
    if (/^[A-Z0-9]+$/.test(value) && value.length > 1) return `${value.charAt(0)}${value.slice(1).toLowerCase()}`;
    if (/^[a-z][a-z0-9]*$/.test(value)) return `${value.charAt(0).toUpperCase()}${value.slice(1)}`;
    return value;
  }
  const words = value.replace(/[._-]+/g, " ").trim().toLowerCase();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

export { formatBrandName, isBrandName } from "@vmp/shared";

/** Display timestamps as `17/12/2026 11.10 PM`. */
export function formatDate(value?: string | Date | null) {
  if (!value) return "—";
  const date = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return "—";
  const day = String(date.getDate()).padStart(2, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const year = date.getFullYear();
  let hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const period = hours >= 12 ? "PM" : "AM";
  hours = hours % 12;
  if (hours === 0) hours = 12;
  return `${day}/${month}/${year} ${hours}.${minutes} ${period}`;
}

function toTime(value?: string | Date | null) {
  if (!value) return 0;
  const date = typeof value === "string" ? new Date(value) : value;
  const time = date.getTime();
  return Number.isNaN(time) ? 0 : time;
}

/** Prefer the latest of updated / submitted / uploaded / created for list columns. */
export function latestActivityAt(row: {
  updatedAt?: string | Date | null;
  submittedAt?: string | Date | null;
  uploadedAt?: string | Date | null;
  createdAt?: string | Date | null;
}) {
  const times = [row.updatedAt, row.submittedAt, row.uploadedAt, row.createdAt]
    .map((value) => toTime(value))
    .filter((time) => time > 0);
  if (!times.length) return null;
  return new Date(Math.max(...times));
}

/** True when updatedAt is meaningfully after the first submit/create time. */
export function wasUpdatedAfter(base?: string | Date | null, updated?: string | Date | null) {
  const baseTime = toTime(base);
  const updatedTime = toTime(updated);
  if (!baseTime || !updatedTime) return false;
  return updatedTime > baseTime + 2000;
}
