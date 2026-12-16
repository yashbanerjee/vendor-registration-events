-- Per-admin opened receipts for power-order / PDF returns.
CREATE TABLE "packet_return_reads" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "organization_id" UUID NOT NULL,
  "return_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "read_at" TIMESTAMPTZ(6) NOT NULL,
  "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "packet_return_reads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "packet_return_reads_return_id_user_id_key"
  ON "packet_return_reads" ("return_id", "user_id");

CREATE INDEX "packet_return_reads_organization_id_user_id_idx"
  ON "packet_return_reads" ("organization_id", "user_id");

CREATE INDEX "packet_return_reads_user_id_read_at_idx"
  ON "packet_return_reads" ("user_id", "read_at");

ALTER TABLE "packet_return_reads"
  ADD CONSTRAINT "packet_return_reads_organization_id_fkey"
  FOREIGN KEY ("organization_id") REFERENCES "organizations"("id")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "packet_return_reads"
  ADD CONSTRAINT "packet_return_reads_return_org_fkey"
  FOREIGN KEY ("organization_id", "return_id") REFERENCES "exhibition_form_returns"("organization_id", "id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "packet_return_reads"
  ADD CONSTRAINT "packet_return_reads_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;
