-- Stand number and sponsor / exhibitor company, asked at registration and once from the dashboard for older accounts.
ALTER TABLE "vendors" ADD COLUMN "stand_number" TEXT NOT NULL DEFAULT '';
ALTER TABLE "vendors" ADD COLUMN "sponsor_company_name" TEXT NOT NULL DEFAULT '';
