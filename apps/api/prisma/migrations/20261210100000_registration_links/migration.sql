-- CreateEnum
CREATE TYPE "VendorSource" AS ENUM ('MANUAL', 'SELF_REGISTERED');

-- AlterTable
ALTER TABLE "vendors" ADD COLUMN "source" "VendorSource" NOT NULL DEFAULT 'MANUAL';

-- CreateTable
CREATE TABLE "registration_links" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "exhibition_id" UUID NOT NULL,
    "form_version_id" UUID NOT NULL,
    "token" TEXT NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "expires_at" TIMESTAMPTZ(6),
    "created_by_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "registration_links_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "registration_links_token_key" ON "registration_links"("token");

-- CreateIndex
CREATE UNIQUE INDEX "registration_links_organization_id_id_key" ON "registration_links"("organization_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "registration_links_organization_id_exhibition_id_form_version_id_key" ON "registration_links"("organization_id", "exhibition_id", "form_version_id");

-- CreateIndex
CREATE INDEX "registration_links_organization_id_active_idx" ON "registration_links"("organization_id", "active");

-- CreateIndex
CREATE INDEX "vendors_organization_id_source_idx" ON "vendors"("organization_id", "source");

-- AddForeignKey
ALTER TABLE "registration_links" ADD CONSTRAINT "registration_links_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registration_links" ADD CONSTRAINT "registration_links_organization_id_exhibition_id_fkey" FOREIGN KEY ("organization_id", "exhibition_id") REFERENCES "exhibitions"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "registration_links" ADD CONSTRAINT "registration_links_organization_id_form_version_id_fkey" FOREIGN KEY ("organization_id", "form_version_id") REFERENCES "form_versions"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
