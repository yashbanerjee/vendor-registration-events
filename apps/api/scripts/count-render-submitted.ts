import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition, normalizeStandKey } from "@vmp/shared";
import { approvedDesignStandKeys } from "../src/platform/contractor-report";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const ACTIVE = { archivedAt: null, hidden: false, status: { not: "ARCHIVED" as const } };
const DESIGN_RECEIVED = new Set([
  "SUBMITTED_PENDING_REVIEW",
  "RESUBMITTED_PENDING_REVIEW",
  "CORRECTION_REQUESTED",
  "APPROVED",
  "REJECTED",
]);

function standsOf(row: {
  vendor: { standNumber: string; stands: { standNumber: string }[] };
  assignment: { vendorStand: { standNumber: string } | null } | null;
}) {
  if (row.assignment?.vendorStand) return [row.assignment.vendorStand.standNumber];
  if (row.vendor.stands.length) return row.vendor.stands.map((stand) => stand.standNumber);
  return [row.vendor.standNumber];
}

async function main() {
  const data = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const versions = await tx.formVersion.findMany({ select: { schema: true } });
    const fieldIds = new Set<string>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        if (field.key === "renders_3d") fieldIds.add(field.id);
      }
    }

    const vendors = await tx.vendor.findMany({
      where: ACTIVE,
      select: {
        id: true,
        createdAt: true,
        standNumber: true,
        stands: { select: { standNumber: true } },
      },
    });
    const registered = new Set<string>();
    const expanded = vendors
      .slice()
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .flatMap((vendor) => (vendor.stands.length ? vendor.stands.map((s) => s.standNumber) : vendor.standNumber.split(/[;,]/).map((p) => p.trim()).filter(Boolean)));
    for (const stand of expanded) {
      const key = normalizeStandKey(stand);
      if (key) registered.add(key);
    }

    const assignments = await tx.formAssignment.findMany({
      where: { vendor: ACTIVE },
      select: { status: true },
    });
    const formSubmitted = assignments.filter((row) => DESIGN_RECEIVED.has(row.status)).length;

    const docs = await tx.document.findMany({
      where: {
        deletedAt: null,
        fieldId: { in: [...fieldIds] },
        vendor: ACTIVE,
      },
      select: {
        id: true,
        status: true,
        assignmentId: true,
        designApprovedAt: true,
        vendorId: true,
        vendor: { select: { standNumber: true, stands: { select: { standNumber: true } } } },
        assignment: { select: { vendorStand: { select: { standNumber: true } } } },
      },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
    });

    const available = docs.filter((row) => row.status === "AVAILABLE");
    const latest: typeof available = [];
    const seen = new Set<string>();
    for (const row of available) {
      const key = row.assignmentId ? `${row.assignmentId}` : `${row.vendorId}:${row.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      latest.push(row);
    }

    const standKeys = new Set<string>();
    for (const row of latest) {
      for (const stand of standsOf(row)) {
        const key = normalizeStandKey(stand || "");
        if (key && registered.has(key)) standKeys.add(key);
      }
    }

    const assignmentIds = new Set(docs.filter((row) => row.assignmentId).map((row) => row.assignmentId));
    const approved = approvedDesignStandKeys(available.filter((row) => row.designApprovedAt));
    const approvedRegistered = approved.filter((key) => registered.has(normalizeStandKey(key)));

    return {
      registeredStands: registered.size,
      formSubmitted,
      renderDocsAnyStatus: docs.length,
      renderAvailable: available.length,
      latestRenderFiles: latest.length,
      distinctAssignmentsWithRender: assignmentIds.size,
      registeredStandsWithRender: standKeys.size,
      approvedRenderStands: approvedRegistered.length,
      fieldIds: fieldIds.size,
    };
  }, { timeout: 120_000 });
  console.log(JSON.stringify(data, null, 2));
}

main().finally(() => prisma.$disconnect());
