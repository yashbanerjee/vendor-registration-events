-- One form assignment per registered stand so each booth can be submitted and reviewed separately.
ALTER TABLE "form_assignments" ADD COLUMN "vendor_stand_id" UUID;

ALTER TABLE "form_assignments"
  ADD CONSTRAINT "form_assignments_vendor_stand_id_fkey"
  FOREIGN KEY ("vendor_stand_id") REFERENCES "vendor_stands"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

-- Attach each existing open assignment to the contractor's first stand (if any).
UPDATE "form_assignments" AS fa
SET "vendor_stand_id" = first_stand.id
FROM (
  SELECT DISTINCT ON ("vendor_id")
    "id",
    "vendor_id"
  FROM "vendor_stands"
  ORDER BY "vendor_id", "sort_order" ASC, "created_at" ASC
) AS first_stand
WHERE fa."vendor_id" = first_stand."vendor_id"
  AND fa."vendor_stand_id" IS NULL
  AND fa."status" <> 'REVOKED';

-- Drop the old one-form-per-vendor uniqueness.
DROP INDEX IF EXISTS "form_assignments_vendor_id_exhibition_id_form_version_id_key";

-- One open form copy per stand for a given exhibition + form version.
CREATE UNIQUE INDEX "form_assignments_vendor_exhibition_form_stand_key"
  ON "form_assignments" ("vendor_id", "exhibition_id", "form_version_id", "vendor_stand_id")
  WHERE "vendor_stand_id" IS NOT NULL AND "status" <> 'REVOKED';

-- At most one unscoped (no stand yet) open assignment per exhibition + form version.
CREATE UNIQUE INDEX "form_assignments_vendor_exhibition_form_unscoped_key"
  ON "form_assignments" ("vendor_id", "exhibition_id", "form_version_id")
  WHERE "vendor_stand_id" IS NULL AND "status" <> 'REVOKED';

CREATE INDEX "form_assignments_vendor_id_exhibition_id_form_version_id_idx"
  ON "form_assignments" ("vendor_id", "exhibition_id", "form_version_id");

CREATE INDEX "form_assignments_vendor_stand_id_idx"
  ON "form_assignments" ("vendor_stand_id");
