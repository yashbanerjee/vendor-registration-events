-- A contractor can build more than one stand, each for its own sponsor / exhibitor.
CREATE TABLE "vendor_stands" (
    "id" UUID NOT NULL,
    "organization_id" UUID NOT NULL,
    "vendor_id" UUID NOT NULL,
    "stand_number" TEXT NOT NULL,
    "sponsor_company_name" TEXT NOT NULL,
    "sort_order" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "vendor_stands_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "vendor_stands_organization_id_vendor_id_stand_number_key" ON "vendor_stands"("organization_id", "vendor_id", "stand_number");
CREATE INDEX "vendor_stands_organization_id_vendor_id_idx" ON "vendor_stands"("organization_id", "vendor_id");

ALTER TABLE "vendor_stands" ADD CONSTRAINT "vendor_stands_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vendor_stands" ADD CONSTRAINT "vendor_stands_organization_id_vendor_id_fkey" FOREIGN KEY ("organization_id", "vendor_id") REFERENCES "vendors"("organization_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Copy the single stand / sponsor already saved on each contractor.
INSERT INTO "vendor_stands" ("id", "organization_id", "vendor_id", "stand_number", "sponsor_company_name", "sort_order", "created_at", "updated_at")
SELECT gen_random_uuid(), "organization_id", "id", "stand_number", "sponsor_company_name", 0, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
FROM "vendors"
WHERE TRIM("stand_number") <> '' OR TRIM("sponsor_company_name") <> '';
