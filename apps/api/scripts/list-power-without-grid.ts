/**
 * Contractors who submitted/uploaded the electric requirement (power order)
 * but have not uploaded the electric grid plan.
 *
 *   npx tsx --env-file=.env scripts/list-power-without-grid.ts
 */
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition, matchStandFromFilename, normalizeStandKey } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const POWER_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);
const GRID_KEYS = new Set(["electrical_layout"]);
const POWER_ORDER_NAME = /electric(al)?\s+power(\s+supply)?\s+order/i;

type StandPair = { standNumber: string; sponsorCompanyName: string };

function hasUpload(value: unknown): boolean {
  if (!value) return false;
  if (Array.isArray(value)) return value.some(hasUpload);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.documentId === "string" && record.documentId) return true;
    return Object.values(record).some(hasUpload);
  }
  return false;
}

function standsFor(vendor: {
  standNumber: string;
  sponsorCompanyName: string;
  stands: StandPair[];
}): StandPair[] {
  if (vendor.stands.length) {
    return vendor.stands.map((stand) => ({
      standNumber: stand.standNumber || "",
      sponsorCompanyName: stand.sponsorCompanyName || "",
    }));
  }
  return [
    {
      standNumber: vendor.standNumber || "",
      sponsorCompanyName: vendor.sponsorCompanyName || "",
    },
  ];
}

async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const vendors = await tx.vendor.findMany({
      where: { archivedAt: null, hidden: false },
      select: {
        id: true,
        companyName: true,
        contactName: true,
        email: true,
        phone: true,
        standNumber: true,
        sponsorCompanyName: true,
        stands: {
          orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
          select: { standNumber: true, sponsorCompanyName: true },
        },
      },
    });

    const versions = await tx.formVersion.findMany({ select: { schema: true } });
    const powerFieldIds = new Set<string>();
    const gridFieldIds = new Set<string>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        if (POWER_KEYS.has(field.key)) powerFieldIds.add(field.id);
        if (GRID_KEYS.has(field.key)) gridFieldIds.add(field.id);
      }
    }

    const assignments = await tx.formAssignment.findMany({
      where: { vendor: { archivedAt: null, hidden: false }, status: { not: "REVOKED" } },
      select: {
        vendorId: true,
        vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        formVersion: { select: { schema: true } },
        submission: {
          select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } },
        },
      },
    });

    const powerForms = await tx.exhibitionForm.findMany({
      select: { id: true, name: true },
    });
    const powerFormIds = powerForms.filter((form) => POWER_ORDER_NAME.test(form.name)).map((form) => form.id);

    const returns = powerFormIds.length
      ? await tx.exhibitionFormReturn.findMany({
          where: { exhibitionFormId: { in: powerFormIds } },
          select: {
            vendorId: true,
            filename: true,
            storageKey: true,
            uploadedAt: true,
            submittedAt: true,
            status: true,
            files: {
              where: { storageKey: { not: "" }, filename: { not: "" } },
              select: { filename: true, name: true, uploadedAt: true },
            },
          },
        })
      : [];

    const powerDocs = powerFieldIds.size
      ? await tx.document.findMany({
          where: {
            deletedAt: null,
            status: "AVAILABLE",
            fieldId: { in: [...powerFieldIds] },
            vendor: { archivedAt: null, hidden: false },
          },
          select: { vendorId: true, assignmentId: true },
        })
      : [];

    const gridDocs = gridFieldIds.size
      ? await tx.document.findMany({
          where: {
            deletedAt: null,
            status: "AVAILABLE",
            fieldId: { in: [...gridFieldIds] },
            vendor: { archivedAt: null, hidden: false },
          },
          select: { vendorId: true },
        })
      : [];

    const hasGrid = new Set(gridDocs.map((doc) => doc.vendorId));

    // Also treat a grid answer on the latest form revision as uploaded.
    for (const assignment of assignments) {
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const gridField = parsed.success
        ? parsed.data.fields.find((field) => GRID_KEYS.has(field.key))
        : undefined;
      const data = assignment.submission?.revisions[0]?.data;
      const values =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      if (gridField && hasUpload(values[gridField.id])) hasGrid.add(assignment.vendorId);
    }

    const powerByVendor = new Map<string, { stands: Set<string>; sources: string[] }>();

    function markPower(vendorId: string, standKey: string | null, source: string) {
      const current = powerByVendor.get(vendorId) ?? { stands: new Set<string>(), sources: [] };
      if (standKey) current.stands.add(standKey);
      if (!current.sources.includes(source)) current.sources.push(source);
      powerByVendor.set(vendorId, current);
    }

    const vendorById = new Map(vendors.map((vendor) => [vendor.id, vendor]));

    for (const row of returns) {
      const vendor = vendorById.get(row.vendorId);
      if (!vendor) continue;
      const stands = standsFor(vendor);
      const uploadedReturn = Boolean(row.filename && row.storageKey);
      if (uploadedReturn) {
        const matched = matchStandFromFilename(row.filename, stands);
        markPower(row.vendorId, matched ? normalizeStandKey(matched.standNumber) : null, "power-pdf");
      }
      for (const file of row.files) {
        const matched =
          matchStandFromFilename(file.filename, stands) || matchStandFromFilename(file.name || "", stands);
        markPower(row.vendorId, matched ? normalizeStandKey(matched.standNumber) : null, "power-stand-file");
      }
    }

    for (const assignment of assignments) {
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const powerField = parsed.success
        ? parsed.data.fields.find((field) => POWER_KEYS.has(field.key))
        : undefined;
      const data = assignment.submission?.revisions[0]?.data;
      const values =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      if (powerField && hasUpload(values[powerField.id])) {
        const standKey = assignment.vendorStand?.standNumber
          ? normalizeStandKey(assignment.vendorStand.standNumber)
          : null;
        markPower(assignment.vendorId, standKey, "form-upload");
      }
    }

    for (const doc of powerDocs) {
      markPower(doc.vendorId, null, "form-document");
    }

    const rows: Array<{
      companyName: string;
      contactName: string;
      email: string;
      phone: string;
      standNumber: string;
      sponsor: string;
    }> = [];

    for (const vendor of vendors) {
      const power = powerByVendor.get(vendor.id);
      if (!power) continue;
      if (hasGrid.has(vendor.id)) continue;
      const stands = standsFor(vendor);
      const selected = power.stands.size
        ? stands.filter((stand) => power.stands.has(normalizeStandKey(stand.standNumber)))
        : stands;
      const list = selected.length ? selected : stands;
      for (const stand of list) {
        rows.push({
          companyName: vendor.companyName,
          contactName: vendor.contactName,
          email: vendor.email,
          phone: vendor.phone,
          standNumber: stand.standNumber,
          sponsor: stand.sponsorCompanyName,
        });
      }
    }

    rows.sort(
      (a, b) =>
        a.companyName.localeCompare(b.companyName) || a.standNumber.localeCompare(b.standNumber),
    );

    const uniqueContractors = new Set(rows.map((row) => row.email.toLowerCase())).size;
    return {
      uniqueContractors,
      standRows: rows.length,
      rows,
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
