-- Contractor material specification sheets, organizer reference files, and per-admin reads.
CREATE TYPE "MaterialSpecificationStatus" AS ENUM ('AWAITING', 'SUBMITTED', 'REUPLOAD');

CREATE TABLE "material_specifications" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "vendor_id" UUID NOT NULL,
    "status" "MaterialSpecificationStatus" NOT NULL DEFAULT 'AWAITING',
    "storage_key" TEXT NOT NULL DEFAULT '',
    "filename" TEXT NOT NULL DEFAULT '',
    "mime_type" TEXT NOT NULL DEFAULT '',
    "size_bytes" INTEGER NOT NULL DEFAULT 0,
    "checksum" TEXT NOT NULL DEFAULT '',
    "admin_note" TEXT NOT NULL DEFAULT '',
    "requested_at" TIMESTAMPTZ(6),
    "uploaded_at" TIMESTAMPTZ(6),
    "submitted_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "material_specifications_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "material_specifications_organization_id_id_key" ON "material_specifications"("organization_id", "id");
CREATE UNIQUE INDEX "material_specifications_organization_id_vendor_id_key" ON "material_specifications"("organization_id", "vendor_id");
CREATE INDEX "material_specifications_organization_id_status_idx" ON "material_specifications"("organization_id", "status");

ALTER TABLE "material_specifications" ADD CONSTRAINT "material_specifications_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "material_specifications" ADD CONSTRAINT "material_specifications_organization_id_vendor_id_fkey" FOREIGN KEY ("organization_id", "vendor_id") REFERENCES "vendors"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "material_specification_attachments" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "specification_id" UUID NOT NULL,
    "storage_key" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "mime_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "checksum" TEXT NOT NULL,
    "uploaded_by_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "material_specification_attachments_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "material_specification_attachments_organization_id_id_key" ON "material_specification_attachments"("organization_id", "id");
CREATE INDEX "material_specification_attachments_organization_id_specification_id_idx" ON "material_specification_attachments"("organization_id", "specification_id");

ALTER TABLE "material_specification_attachments" ADD CONSTRAINT "material_specification_attachments_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "material_specification_attachments" ADD CONSTRAINT "material_specification_attachments_specification_fkey" FOREIGN KEY ("organization_id", "specification_id") REFERENCES "material_specifications"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "material_specification_reads" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "specification_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "read_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "material_specification_reads_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "material_specification_reads_specification_id_user_id_key" ON "material_specification_reads"("specification_id", "user_id");
CREATE INDEX "material_specification_reads_organization_id_user_id_idx" ON "material_specification_reads"("organization_id", "user_id");
CREATE INDEX "material_specification_reads_user_id_read_at_idx" ON "material_specification_reads"("user_id", "read_at");

ALTER TABLE "material_specification_reads" ADD CONSTRAINT "material_specification_reads_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "material_specification_reads" ADD CONSTRAINT "material_specification_reads_specification_fkey" FOREIGN KEY ("organization_id", "specification_id") REFERENCES "material_specifications"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "material_specification_reads" ADD CONSTRAINT "material_specification_reads_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
