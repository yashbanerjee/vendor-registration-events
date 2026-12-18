/**
 * Check TE-P02 visibility (active / archived / missing).
 *
 *   npx tsx --env-file=.env scripts/check-tep02.ts
 */
import { PrismaClient } from "@prisma/client";
import { normalizeStandKey, compactStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const TARGET = "TE-P02";

function matchesStand(value: string | null | undefined) {
  if (!value) return false;
  const key = normalizeStandKey(TARGET);
  const compact = compactStandKey(TARGET);
  const n = normalizeStandKey(value);
  const c = compactStandKey(value);
  return n === key || c === compact || n.includes(key) || c.includes(compact);
}

async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const stands = await tx.vendorStand.findMany({
      select: {
        id: true,
        standNumber: true,
        sponsorCompanyName: true,
        createdAt: true,
        updatedAt: true,
        vendor: {
          select: {
            id: true,
            reference: true,
            companyName: true,
            contactName: true,
            email: true,
            standNumber: true,
            sponsorCompanyName: true,
            status: true,
            hidden: true,
            archivedAt: true,
            createdAt: true,
            updatedAt: true,
            stands: {
              orderBy: { sortOrder: "asc" },
              select: { id: true, standNumber: true, sponsorCompanyName: true },
            },
          },
        },
      },
    });
    const matchingStands = stands.filter((s) => matchesStand(s.standNumber));

    const vendors = await tx.vendor.findMany({
      where: {
        OR: [
          { standNumber: { contains: "TE-P02", mode: "insensitive" } },
          { standNumber: { contains: "TEP02", mode: "insensitive" } },
          { standNumber: { contains: "P02", mode: "insensitive" } },
        ],
      },
      select: {
        id: true,
        reference: true,
        companyName: true,
        contactName: true,
        email: true,
        standNumber: true,
        sponsorCompanyName: true,
        status: true,
        hidden: true,
        archivedAt: true,
        stands: {
          orderBy: { sortOrder: "asc" },
          select: { standNumber: true, sponsorCompanyName: true },
        },
      },
    });

    const nearby = stands
      .filter((s) => {
        const key = normalizeStandKey(s.standNumber);
        return key.includes("TE-P0") || key.includes("TEP0") || key.includes("P02");
      })
      .map((s) => ({
        standNumber: s.standNumber,
        sponsor: s.sponsorCompanyName,
        vendorId: s.vendor.id,
        vendor: s.vendor.companyName,
        contact: s.vendor.contactName,
        email: s.vendor.email,
        status: s.vendor.status,
        archived: s.vendor.archivedAt,
        hidden: s.vendor.hidden,
      }));

    const auditRaw = await tx.$queryRaw<
      Array<{
        action: string;
        resource_type: string;
        resource_id: string | null;
        created_at: Date;
        previous_value: unknown;
        new_value: unknown;
      }>
    >`
      SELECT action, resource_type, resource_id, created_at, previous_value, new_value
      FROM audit_logs
      WHERE
        COALESCE(previous_value::text, '') ILIKE '%TE-P02%'
        OR COALESCE(new_value::text, '') ILIKE '%TE-P02%'
        OR COALESCE(previous_value::text, '') ILIKE '%TEP02%'
        OR COALESCE(new_value::text, '') ILIKE '%TEP02%'
      ORDER BY created_at DESC
      LIMIT 40
    `;

    const files = await tx.$queryRaw<Array<{ id: string; filename: string; name: string; uploaded_at: Date | null }>>`
      SELECT id, filename, name, uploaded_at
      FROM exhibition_form_files
      WHERE COALESCE(filename,'') ILIKE '%TE-P02%'
         OR COALESCE(filename,'') ILIKE '%TEP02%'
         OR COALESCE(name,'') ILIKE '%TE-P02%'
      ORDER BY uploaded_at DESC NULLS LAST
      LIMIT 20
    `;

    const returns = await tx.$queryRaw<Array<{ id: string; filename: string; vendor_id: string }>>`
      SELECT id, filename, vendor_id
      FROM exhibition_form_returns
      WHERE COALESCE(filename,'') ILIKE '%TE-P02%' OR COALESCE(filename,'') ILIKE '%TEP02%'
      LIMIT 20
    `;

    const docs = await tx.$queryRaw<
      Array<{
        id: string;
        status: string;
        filename: string | null;
        company_name: string | null;
        contact_name: string | null;
        stand_number: string | null;
        vendor_archived: Date | null;
      }>
    >`
      SELECT d.id, d.status, dv.filename, v.company_name, v.contact_name, v.stand_number, v.archived_at as vendor_archived
      FROM documents d
      LEFT JOIN LATERAL (
        SELECT filename FROM document_versions WHERE document_id = d.id ORDER BY version_number DESC LIMIT 1
      ) dv ON true
      LEFT JOIN vendors v ON v.id = d.vendor_id
      WHERE COALESCE(dv.filename,'') ILIKE '%TE-P02%' OR COALESCE(dv.filename,'') ILIKE '%TEP02%'
      ORDER BY d.updated_at DESC
      LIMIT 20
    `;

    const emails = await tx.$queryRaw<
      Array<{ id: string; subject: string; created_at: Date }>
    >`
      SELECT id, subject, created_at
      FROM email_messages
      WHERE COALESCE(subject,'') ILIKE '%TE-P02%'
         OR COALESCE(subject,'') ILIKE '%TEP02%'
      ORDER BY created_at DESC
      LIMIT 20
    `;

    const answerHits = await tx.$queryRaw<
      Array<{
        assignment_id: string;
        company_name: string;
        contact_name: string;
        email: string;
        stand_number: string;
        archived_at: Date | null;
        vs_stand: string | null;
      }>
    >`
      SELECT DISTINCT ON (fa.id)
        fa.id as assignment_id, v.company_name, v.contact_name, v.email, v.stand_number, v.archived_at, vs.stand_number as vs_stand
      FROM form_assignments fa
      JOIN vendors v ON v.id = fa.vendor_id
      LEFT JOIN vendor_stands vs ON vs.id = fa.vendor_stand_id
      LEFT JOIN form_submissions fs ON fs.assignment_id = fa.id
      LEFT JOIN form_revisions r ON r.submission_id = fs.id
      WHERE COALESCE(r.data::text,'') ILIKE '%TE-P02%'
         OR COALESCE(r.data::text,'') ILIKE '%TE P02%'
         OR COALESCE(r.data::text,'') ILIKE '%TEP02%'
      LIMIT 30
    `;

    // All TE-P* stands currently registered (live + archived)
    const allTeP = stands
      .filter((s) => normalizeStandKey(s.standNumber).startsWith("TE-P") || normalizeStandKey(s.standNumber).startsWith("TEP"))
      .map((s) => ({
        standNumber: s.standNumber,
        sponsor: s.sponsorCompanyName,
        vendor: s.vendor.companyName,
        contact: s.vendor.contactName,
        email: s.vendor.email,
        archived: Boolean(s.vendor.archivedAt),
        hidden: s.vendor.hidden,
        status: s.vendor.status,
      }))
      .sort((a, b) => a.standNumber.localeCompare(b.standNumber));

    return {
      matchingStands,
      matchingVendors: vendors.filter(
        (v) => matchesStand(v.standNumber) || v.stands.some((s) => matchesStand(s.standNumber)),
      ),
      nearby,
      auditRaw,
      files,
      returns,
      docs,
      emails,
      answerHits,
      allTeP,
    };
  });

  console.log(JSON.stringify(result, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
