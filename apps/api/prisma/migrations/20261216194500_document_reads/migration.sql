-- Per-admin read receipts for design / 3D render documents.
CREATE TABLE "document_reads" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "document_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "read_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "document_reads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "document_reads_document_id_user_id_key"
  ON "document_reads" ("document_id", "user_id");

CREATE INDEX "document_reads_organization_id_user_id_idx"
  ON "document_reads" ("organization_id", "user_id");

CREATE INDEX "document_reads_user_id_read_at_idx"
  ON "document_reads" ("user_id", "read_at");

ALTER TABLE "document_reads"
  ADD CONSTRAINT "document_reads_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "document_reads"
  ADD CONSTRAINT "document_reads_document_org_fkey"
  FOREIGN KEY ("organization_id", "document_id") REFERENCES "documents"("organization_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "document_reads"
  ADD CONSTRAINT "document_reads_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
