-- Per-admin read receipts for submitted forms (unread until that user opens the review).
CREATE TABLE "assignment_reads" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "assignment_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "read_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "assignment_reads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "assignment_reads_assignment_id_user_id_key"
  ON "assignment_reads" ("assignment_id", "user_id");

CREATE INDEX "assignment_reads_organization_id_user_id_idx"
  ON "assignment_reads" ("organization_id", "user_id");

CREATE INDEX "assignment_reads_user_id_read_at_idx"
  ON "assignment_reads" ("user_id", "read_at");

ALTER TABLE "assignment_reads"
  ADD CONSTRAINT "assignment_reads_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "assignment_reads"
  ADD CONSTRAINT "assignment_reads_assignment_org_fkey"
  FOREIGN KEY ("organization_id", "assignment_id") REFERENCES "form_assignments"("organization_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "assignment_reads"
  ADD CONSTRAINT "assignment_reads_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
