import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
import { hasText } from "../src/common/vendor-details";

/**
 * Copies Stand Number and Sponsor / Exhibitor Company Name from the answers contractors already gave in their
 * forms (submitted revisions and drafts) onto their account. Existing account values are never overwritten.
 *
 *   npx tsx scripts/backfill-vendor-details.ts          -> preview only, nothing is written
 *   npx tsx scripts/backfill-vendor-details.ts --apply  -> writes the values
 */
const prisma = new PrismaClient();
const apply = process.argv.includes("--apply");

const norm = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const isStand = (field: { key?: string | null; label: string }) => field.key === "stand_number" || /^stand( no| number)?$/.test(norm(field.label));
const isSponsor = (field: { key?: string | null; label: string }) => field.key === "sponsor_exhibitor_company_name" || /sponsor/.test(norm(field.label));

async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const vendors = await tx.vendor.findMany({
      select: {
        id: true,
        reference: true,
        companyName: true,
        standNumber: true,
        sponsorCompanyName: true,
        assignments: {
          orderBy: { createdAt: "desc" },
          select: {
            submission: {
              select: {
                revisions: {
                  orderBy: { revisionNumber: "desc" },
                  select: { data: true, formVersion: { select: { schema: true } } },
                },
              },
            },
          },
        },
      },
    });

    const rows: { reference: string; company: string; standNumber: string; sponsor: string; changed: string }[] = [];
    let updated = 0;
    let stillMissing = 0;
    for (const vendor of vendors) {
      let standNumber = vendor.standNumber;
      let sponsor = vendor.sponsorCompanyName;
      for (const assignment of vendor.assignments) {
        for (const revision of assignment.submission?.revisions ?? []) {
          if (hasText(standNumber) && hasText(sponsor)) break;
          const schema = formSchemaDefinition.safeParse(revision.formVersion.schema);
          const data = revision.data && typeof revision.data === "object" && !Array.isArray(revision.data) ? (revision.data as Record<string, unknown>) : {};
          if (!schema.success) continue;
          for (const field of schema.data.fields) {
            const value = data[field.id];
            if (!hasText(value)) continue;
            if (!hasText(standNumber) && isStand(field)) standNumber = value.trim();
            else if (!hasText(sponsor) && isSponsor(field)) sponsor = value.trim();
          }
        }
      }
      const changes = [
        standNumber !== vendor.standNumber ? "stand" : "",
        sponsor !== vendor.sponsorCompanyName ? "sponsor" : "",
      ].filter(Boolean);
      if (!hasText(standNumber) || !hasText(sponsor)) stillMissing += 1;
      if (!changes.length) continue;
      rows.push({ reference: vendor.reference, company: vendor.companyName, standNumber, sponsor, changed: changes.join("+") });
      if (apply) {
        await tx.vendor.update({ where: { id: vendor.id }, data: { standNumber, sponsorCompanyName: sponsor } });
        updated += 1;
      }
    }
    return { total: vendors.length, willUpdate: rows.length, updated, stillMissing, rows };
  }, { timeout: 120_000 });
  console.log(JSON.stringify({ mode: apply ? "APPLIED" : "PREVIEW", ...result }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
