/**
 * Check whether TE-P02 is in stand dropdown options (forms / registration).
 *   npx tsx --env-file=.env scripts/check-tep02-options.ts
 */
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

function hasTeP02(values: string[]) {
  return values.some((v) => /^TE[\s-]?P0*2$/i.test(v.trim()));
}

async function main() {
  const jsonPath = path.resolve(__dirname, "stand-numbers.json");
  const fromJson: string[] = JSON.parse(readFileSync(jsonPath, "utf8"));

  const excelPath = path.join(os.homedir(), "Downloads", "IKTVA27 - Stand List.xlsx");
  const excelExists = existsSync(excelPath);

  const out = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const templates = await tx.formTemplate.findMany({
      where: { archivedAt: null },
      select: {
        id: true,
        name: true,
        versions: {
          orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }],
          take: 2,
          select: { id: true, versionNumber: true, publishedAt: true, schema: true },
        },
      },
    });

    const formOptions = templates.map((template) => {
      const version = template.versions[0];
      const parsed = version ? formSchemaDefinition.safeParse(version.schema) : null;
      const standField = parsed?.success
        ? parsed.data.fields.find((f) => f.key === "stand_number" || /stand/i.test(f.label))
        : null;
      const options = standField?.options?.map((o) => o.value) ?? [];
      return {
        form: template.name,
        version: version?.versionNumber,
        publishedAt: version?.publishedAt,
        optionCount: options.length,
        hasTeP02: hasTeP02(options),
        tePOptions: options.filter((v) => /^TE[\s-]?P/i.test(v)),
      };
    });

    // Registration link schemas if any
    const links = await tx.registrationLink.findMany({
      select: {
        id: true,
        slug: true,
        formVersion: {
          select: {
            versionNumber: true,
            template: { select: { name: true } },
            schema: true,
          },
        },
      },
      take: 20,
    }).catch(() => []);

    return { formOptions, links: Array.isArray(links) ? links.length : 0 };
  });

  console.log(
    JSON.stringify(
      {
        standNumbersJsonHasTeP02: hasTeP02(fromJson),
        excelExists,
        ...out,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
