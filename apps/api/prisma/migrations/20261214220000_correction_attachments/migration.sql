-- Files a reviewer attaches to the comment on a field. They are sent with the correction email.
CREATE TABLE "correction_attachments" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "assignment_id" UUID NOT NULL,
    "correction_request_id" UUID,
    "field_id" TEXT NOT NULL,
    "storage_key" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "uploaded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "correction_attachments_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "correction_attachments_organization_id_assignment_id_idx" ON "correction_attachments"("organization_id", "assignment_id");
CREATE INDEX "correction_attachments_correction_request_id_idx" ON "correction_attachments"("correction_request_id");

ALTER TABLE "correction_attachments" ADD CONSTRAINT "correction_attachments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "correction_attachments" ADD CONSTRAINT "correction_attachments_assignment_id_fkey" FOREIGN KEY ("assignment_id") REFERENCES "form_assignments"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "correction_attachments" ADD CONSTRAINT "correction_attachments_correction_request_id_fkey" FOREIGN KEY ("correction_request_id") REFERENCES "correction_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;
