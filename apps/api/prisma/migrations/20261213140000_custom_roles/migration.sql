-- Custom, organisation-scoped roles for staff accounts.
ALTER TABLE "roles" ADD COLUMN "description" TEXT NOT NULL DEFAULT '';
ALTER TABLE "roles" ADD COLUMN "is_system" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "roles" ADD COLUMN "organization_id" UUID;
ALTER TABLE "roles" ADD COLUMN "created_by_id" UUID;
ALTER TABLE "roles" ADD COLUMN "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();
ALTER TABLE "roles" ADD COLUMN "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT now();

UPDATE "roles" SET "is_system" = true WHERE "name" IN ('ORG_ADMIN', 'REVIEWER', 'VENDOR');
UPDATE "roles" SET "description" = 'Full access. The top role: nobody can see or manage roles above it.' WHERE "name" = 'ORG_ADMIN';
UPDATE "roles" SET "description" = 'Checks answers and approves or rejects submissions.' WHERE "name" = 'REVIEWER';
UPDATE "roles" SET "description" = 'Contractor portal access only.' WHERE "name" = 'VENDOR';

CREATE INDEX "roles_organization_id_idx" ON "roles"("organization_id");
