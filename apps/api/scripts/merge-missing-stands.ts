/**
 * Syncs stand numbers from "IKTVA27 - Stand List.xlsx" into the portal dropdown
 * (registration + form). Excel spellings are preferred; unique portal-only stands are kept.
 *
 *   npx tsx --env-file=.env scripts/merge-missing-stands.ts
 */
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
import JSZip from "jszip";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const EXCEL_PATH = path.join(os.homedir(), "Downloads", "IKTVA27 - Stand List.xlsx");
const JSON_PATH = path.resolve(__dirname, "stand-numbers.json");

function decodeXml(text: string) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&amp;/g, "&");
}

/** Collapse formatting differences: spaces, O/0 typos, TE-X001 vs TE-X1 padding. */
function matchKey(value: string) {
  return value
    .toUpperCase()
    .replace(/\s+/g, "")
    .replace(/O(?=\d)/g, "0")
    .replace(/([A-Z])0+(\d)/g, "$1$2");
}

function naturalKey(value: string) {
  return value.toUpperCase().replace(/(\d+)/g, (digits) => digits.padStart(6, "0"));
}

async function readExcelStands(): Promise<string[]> {
  const buf = readFileSync(EXCEL_PATH);
  const zip = await JSZip.loadAsync(buf);
  const sheet = await zip.file("xl/worksheets/sheet1.xml")?.async("string");
  if (!sheet) throw new Error("Excel sheet1.xml was not found.");
  const values: string[] = [];
  for (const match of sheet.matchAll(/<x:c r="B\d+"[^>]*t="str"[^>]*>\s*<x:v>([\s\S]*?)<\/x:v>/g)) {
    const value = decodeXml(match[1]).trim();
    if (!value || /^stand\s*number$/i.test(value) || /iktva/i.test(value) || /^stands$/i.test(value)) continue;
    values.push(value);
  }
  if (!values.length) throw new Error("No stand numbers found in Excel column B.");
  return [...new Set(values)];
}

async function main() {
  const excelStands = await readExcelStands();
  const fromFile = JSON.parse(readFileSync(JSON_PATH, "utf8")) as string[];

  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const liveForm = await prisma.formTemplate.findFirst({
    where: { archivedAt: null, name: { equals: "Mandatory design documents", mode: "insensitive" } },
    include: { versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 1 } },
  });
  const liveSchema = liveForm?.versions[0] ? formSchemaDefinition.safeParse(liveForm.versions[0].schema) : null;
  const liveOptions =
    liveSchema?.success
      ? (liveSchema.data.fields.find((field) => field.key === "stand_number")?.options?.map((option) => option.value) ?? [])
      : [];

  const previousPortal = [...new Set([...fromFile, ...liveOptions].map((value) => value.trim()).filter(Boolean))];

  // Prefer Excel spelling for anything that matches after normalizing.
  const byKey = new Map<string, string>();
  for (const stand of excelStands) byKey.set(matchKey(stand), stand);

  const keptPortalOnly: string[] = [];
  for (const stand of previousPortal) {
    const key = matchKey(stand);
    if (byKey.has(key)) continue; // excel already covers this stand
    byKey.set(key, stand);
    keptPortalOnly.push(stand);
  }

  const merged = [...byKey.values()].sort((a, b) => naturalKey(a).localeCompare(naturalKey(b), "en"));
  const previousExact = new Set(previousPortal);
  const added = merged.filter((stand) => !previousExact.has(stand));

  if (merged.length > 1000) {
    throw new Error(`Merged stand list has ${merged.length} entries; raise the form-schema options max first.`);
  }

  writeFileSync(JSON_PATH, `${JSON.stringify(merged, null, 4)}\n`, "utf8");

  const options = merged.map((value) => ({ value, label: value }));
  const updatedForms: { name: string; versionId: string; before: number; after: number }[] = [];

  const templates = await prisma.formTemplate.findMany({
    where: { archivedAt: null },
    include: {
      versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 8 },
    },
  });

  // Map old portal spellings (spaces / O vs 0 / zero-padding) onto Excel values.
  const renameMap = new Map<string, string>();
  for (const old of previousPortal) {
    const preferred = byKey.get(matchKey(old));
    if (preferred && preferred !== old) renameMap.set(old, preferred);
  }

  let standsRenamed = 0;
  let vendorsRefreshed = 0;

  await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

      for (const [from, to] of renameMap) {
        const rows = await tx.vendorStand.findMany({ where: { standNumber: from } });
        for (const row of rows) {
          const clash = await tx.vendorStand.findFirst({
            where: {
              organizationId: row.organizationId,
              vendorId: row.vendorId,
              standNumber: to,
              NOT: { id: row.id },
            },
          });
          if (clash) {
            await tx.vendorStand.delete({ where: { id: row.id } });
          } else {
            await tx.vendorStand.update({ where: { id: row.id }, data: { standNumber: to } });
            standsRenamed += 1;
          }
        }
      }

      // Refresh joined display columns on vendors that still show an old spelling.
      const vendors = await tx.vendor.findMany({
        where: { archivedAt: null },
        select: {
          id: true,
          organizationId: true,
          standNumber: true,
          stands: { orderBy: { sortOrder: "asc" }, select: { standNumber: true, sponsorCompanyName: true } },
        },
      });
      for (const vendor of vendors) {
        const nextJoined = vendor.stands.map((row) => row.standNumber).filter(Boolean).join(", ");
        const mappedJoined =
          nextJoined ||
          vendor.standNumber
            .split(",")
            .map((part) => {
              const trimmed = part.trim();
              return renameMap.get(trimmed) ?? trimmed;
            })
            .filter(Boolean)
            .join(", ");
        if (mappedJoined !== vendor.standNumber) {
          await tx.vendor.update({ where: { id: vendor.id }, data: { standNumber: mappedJoined } });
          vendorsRefreshed += 1;
        }
      }

      for (const template of templates) {
        const candidates = [...template.versions.filter((v) => v.publishedAt), ...template.versions];
        const seenVersion = new Set<string>();
        let touchedDraft = false;

        for (const version of candidates) {
          if (seenVersion.has(version.id)) continue;
          seenVersion.add(version.id);
          const parsed = formSchemaDefinition.safeParse(version.schema);
          if (!parsed.success) continue;
          const field = parsed.data.fields.find((candidate) => candidate.key === "stand_number");
          if (!field || field.type !== "select") continue;

          const before = field.options?.length ?? 0;
          field.options = options;
          const next = formSchemaDefinition.parse(parsed.data);
          const checksum = createHash("sha256").update(JSON.stringify(next)).digest("hex");
          await tx.formVersion.update({
            where: { id: version.id },
            data: { schema: next as object, checksum },
          });
          updatedForms.push({ name: template.name, versionId: version.id, before, after: options.length });

          if (!touchedDraft && template.draftSchema) {
            const draftParsed = formSchemaDefinition.safeParse(template.draftSchema);
            if (draftParsed.success) {
              const draftField = draftParsed.data.fields.find((candidate) => candidate.key === "stand_number");
              if (draftField && draftField.type === "select") {
                draftField.options = options;
                const draftNext = formSchemaDefinition.parse(draftParsed.data);
                await tx.formTemplate.update({
                  where: { id: template.id },
                  data: { draftSchema: draftNext as object },
                });
                touchedDraft = true;
              }
            }
          }
        }
      }
    },
    { timeout: 120_000 },
  );

  console.log(
    JSON.stringify(
      {
        excelStands: excelStands.length,
        previousPortal: previousPortal.length,
        addedFromExcel: added.length,
        keptPortalOnly: keptPortalOnly.length,
        mergedTotal: merged.length,
        sampleAdded: added.slice(0, 25),
        samplePortalOnly: keptPortalOnly.slice(0, 15),
        renamedSpellings: renameMap.size,
        standsRenamed,
        vendorsRefreshed,
        updatedForms,
      },
      null,
      2,
    ),
  );
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
