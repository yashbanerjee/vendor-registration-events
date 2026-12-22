/** Contractors shown on the main Contractors list: active, not archived, not hidden. */
export const ACTIVE_CONTRACTOR = {
  archivedAt: null,
  hidden: false,
  status: { not: "ARCHIVED" as const },
};
