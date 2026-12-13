-- Demo contractors stay out of admin lists, counts, exports and emails.
ALTER TABLE "vendors" ADD COLUMN "hidden" BOOLEAN NOT NULL DEFAULT false;
