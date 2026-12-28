import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

async function main() {
  const result = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const assignments = await tx.formAssignment.findMany({
      where: { status: { not: "REVOKED" }, vendor: ACTIVE_CONTRACTOR, exhibition: { status: { not: "ARCHIVED" } } },
      select: { status: true, formVersionId: true, vendorId: true, vendorStandId: true },
    });
    const versionIds = [...new Set(assignments.map((a) => a.formVersionId))];
    const versions = await tx.formVersion.findMany({
      where: { id: { in: versionIds } },
      select: { id: true, versionNumber: true, schema: true, template: { select: { name: true } } },
    });
    const vendors = await tx.vendor.findMany({
      where: ACTIVE_CONTRACTOR,
      select: {
        id: true,
        companyName: true,
        stands: { select: { id: true, standNumber: true } },
        materialSpecification: { select: { status: true, filename: true } },
      },
    });
    return { assignments, versions, vendors };
  }, { timeout: 60_000 });

  const statuses: Record<string, number> = {};
  for (const a of result.assignments) statuses[a.status] = (statuses[a.status] || 0) + 1;
  const material: Record<string, number> = {};
  for (const v of result.vendors) {
    const m = v.materialSpecification;
    const key = m ? `${m.status}${m.filename ? "+file" : ""}` : "none";
    material[key] = (material[key] || 0) + 1;
  }
  const standsWithout = result.vendors.flatMap((v) =>
    v.stands
      .filter((s) => !result.assignments.some((a) => a.vendorStandId === s.id))
      .map((s) => `${v.companyName} ${s.standNumber}`),
  );
  console.log(JSON.stringify({ vendors: result.vendors.length, assignments: result.assignments.length, statuses, material, standsWithout }, null, 2));
  for (const version of result.versions) {
    const schema = formSchemaDefinition.parse(version.schema);
    console.log(`\n== ${version.template.name} v${version.versionNumber} (${result.assignments.filter((a) => a.formVersionId === version.id).length})`);
    for (const field of schema.fields) {
      const extra = field as unknown as Record<string, unknown>;
      console.log(`${field.required ? "REQ" : "   "} ${field.type.padEnd(9)} ${field.key.padEnd(36)} ${field.label}${extra.visibleWhen || extra.visibility || extra.condition ? " [conditional]" : ""}`);
    }
    console.log(Object.keys(schema.fields[0] || {}).join(","));
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
