-- Give every open form that has no deadline yet the common deadline: 15 December 2026, 23:59:59 (UTC+05:30).
UPDATE "form_assignments"
SET "deadline" = TIMESTAMPTZ '2026-12-15 23:59:59+05:30'
WHERE "deadline" IS NULL
  AND "status" IN ('INVITED', 'IN_PROGRESS', 'CORRECTION_REQUESTED');
