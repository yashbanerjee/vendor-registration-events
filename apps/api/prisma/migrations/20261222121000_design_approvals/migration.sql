-- Design-only approval on current 3D / render uploads. Form approval stays separate.
ALTER TABLE "documents" ADD COLUMN "design_approved_at" TIMESTAMPTZ(6);
ALTER TABLE "documents" ADD COLUMN "design_approved_by_id" UUID;

CREATE INDEX "documents_organization_id_design_approved_at_idx"
  ON "documents"("organization_id", "design_approved_at");

ALTER TABLE "documents"
  ADD CONSTRAINT "documents_design_approved_by_id_fkey"
  FOREIGN KEY ("design_approved_by_id") REFERENCES "users"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
