/**
 * Inspect draft + published stand dropdown options for TE-P02.
 *   npx tsx --env-file=.env scripts/inspect-stand-options.ts
 */
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

function summarizeSchema(label: string, schema: unknown) {
  const parsed = formSchemaDefinition.safeParse(schema);
  if (!parsed.success) {
    console.log(label, "parse fail");
    return;
  }
  const stand = parsed.data.fields.find((field) => field.key === "stand_number");
  const teP = (stand?.options ?? [])
    .map((option) => option.value)
    .filter((value) => /^TE[\s-]?P/i.test(value));
  console.log(label, {
    standOptions: stand?.options?.length ?? 0,
    hasTeP02: (stand?.options ?? []).some((option) => /^TE[\s-]?P0*2$/i.test(option.value.trim())),
    teP,
  });
}

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const templates = await prisma.formTemplate.findMany({
    where: { archivedAt: null },
    select: {
      name: true,
      draftSchema: true,
      versions: {
        orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }],
        take: 3,
        select: { versionNumber: true, publishedAt: true, schema: true },
      },
    },
  });

  for (const template of templates) {
    console.log("TEMPLATE", template.name);
    summarizeSchema("  draft", template.draftSchema);
    for (const version of template.versions) {
      summarizeSchema(`  published v${version.versionNumber}`, version.schema);
    }
  }

  // Any vendor currently searchable as TE-P02 via joined standNumber text
  const vendors = await prisma.vendor.findMany({
    where: {
      OR: [
        { standNumber: { contains: "TE-P02", mode: "insensitive" } },
        { standNumber: { contains: "TE P02", mode: "insensitive" } },
        { standNumber: { contains: "TEP02", mode: "insensitive" } },
      ],
    },
    select: {
      companyName: true,
      contactName: true,
      email: true,
      standNumber: true,
      archivedAt: true,
      status: true,
      hidden: true,
    },
  });
  console.log("vendors mentioning TE-P02 text:", vendors);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
