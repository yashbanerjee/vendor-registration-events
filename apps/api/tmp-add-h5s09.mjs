import { createHash } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const STAND = "H5-S09";
const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

function withStand(schema) {
  const parsed = formSchemaDefinition.parse(schema);
  const field = parsed.fields.find((item) => item.key === "stand_number");
  if (!field || field.type !== "select") return null;
  const options = [...(field.options ?? [])];
  if (options.some((option) => option.value === STAND)) {
    return { schema: parsed, changed: false, count: options.length };
  }
  const after = options.findIndex((option) => option.value === "H5-S08");
  const entry = { value: STAND, label: STAND };
  if (after >= 0) options.splice(after + 1, 0, entry);
  else options.push(entry);
  field.options = options;
  const next = formSchemaDefinition.parse(parsed);
  return { schema: next, changed: true, count: next.fields.find((item) => item.key === "stand_number")?.options?.length ?? 0 };
}

await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

const templates = await prisma.formTemplate.findMany({
  where: { archivedAt: null },
  include: { versions: { orderBy: { versionNumber: "desc" } } },
});

const updated = [];
await prisma.$transaction(async (tx) => {
  await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  for (const template of templates) {
    if (template.draftSchema) {
      const draft = withStand(template.draftSchema);
      if (draft?.changed) {
        await tx.formTemplate.update({
          where: { id: template.id },
          data: { draftSchema: draft.schema },
        });
        updated.push({ form: template.name, target: "draft", count: draft.count });
      }
    }
    for (const version of template.versions) {
      const next = withStand(version.schema);
      if (!next?.changed) continue;
      await tx.formVersion.update({
        where: { id: version.id },
        data: {
          schema: next.schema,
          checksum: createHash("sha256").update(JSON.stringify(next.schema)).digest("hex"),
        },
      });
      updated.push({ form: template.name, target: `v${version.versionNumber}`, count: next.count });
    }
  }
}, { timeout: 60_000 });

const form = await prisma.formTemplate.findFirst({
  where: { archivedAt: null, name: { equals: "Mandatory design documents", mode: "insensitive" } },
  include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
});
const draftField = formSchemaDefinition.parse(form.draftSchema).fields.find((item) => item.key === "stand_number");
const liveField = formSchemaDefinition.parse(form.versions[0].schema).fields.find((item) => item.key === "stand_number");
const draftOptions = draftField?.options?.map((option) => option.value) ?? [];
const liveOptions = liveField?.options?.map((option) => option.value) ?? [];

console.log(JSON.stringify({
  updated,
  draftHas: draftOptions.includes(STAND),
  liveHas: liveOptions.includes(STAND),
  draftCount: draftOptions.length,
  liveCount: liveOptions.length,
  draftAround: draftOptions.slice(Math.max(0, draftOptions.indexOf(STAND) - 1), draftOptions.indexOf(STAND) + 2),
  liveAround: liveOptions.slice(Math.max(0, liveOptions.indexOf(STAND) - 1), liveOptions.indexOf(STAND) + 2),
}, null, 2));

await prisma.$disconnect();
