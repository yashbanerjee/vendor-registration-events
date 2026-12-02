import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const BRAND = "iktva 2027";

function rewriteBrand(value: string) {
  return value
    .replace(/IKTVA\s*2027/gi, BRAND)
    .replace(/IKTVA2027/gi, BRAND)
    .replace(/Iktva Forum 2027/gi, BRAND)
    .replace(/iktva Forum 2027/g, BRAND)
    .replace(/Iktva 2027/g, BRAND);
}

function rewriteJson(value: unknown): { next: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = rewriteBrand(value);
    return { next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const result = rewriteJson(item);
      changed = changed || result.changed;
      return result.next;
    });
    return { next, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const result = rewriteJson(item);
      changed = changed || result.changed;
      next[key] = result.next;
    }
    return { next, changed };
  }
  return { next: value, changed: false };
}

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

  const orgs = await prisma.organization.findMany({ select: { id: true, name: true, settings: true } });
  const exhibitions = await prisma.exhibition.findMany({ select: { id: true, name: true } });
  const forms = await prisma.formTemplate.findMany({ select: { id: true, name: true, description: true, draftSchema: true } });
  const versions = await prisma.formVersion.findMany({ select: { id: true, schema: true } });

  let orgUpdates = 0;
  for (const org of orgs) {
    const name = rewriteBrand(org.name);
    const settings = rewriteJson(org.settings);
    if (name !== org.name || settings.changed) {
      await prisma.organization.update({
        where: { id: org.id },
        data: {
          name,
          ...(settings.changed ? { settings: settings.next as object } : {}),
        },
      });
      orgUpdates += 1;
    }
  }

  let exhibitionUpdates = 0;
  for (const exhibition of exhibitions) {
    const name = rewriteBrand(exhibition.name);
    if (name !== exhibition.name) {
      await prisma.exhibition.update({ where: { id: exhibition.id }, data: { name } });
      exhibitionUpdates += 1;
    }
  }

  let formUpdates = 0;
  for (const form of forms) {
    const name = rewriteBrand(form.name);
    const description = form.description ? rewriteBrand(form.description) : form.description;
    const draft = rewriteJson(form.draftSchema);
    if (name !== form.name || description !== form.description || draft.changed) {
      await prisma.formTemplate.update({
        where: { id: form.id },
        data: {
          name,
          description,
          ...(draft.changed ? { draftSchema: draft.next as object } : {}),
        },
      });
      formUpdates += 1;
    }
  }

  let versionUpdates = 0;
  for (const version of versions) {
    const schema = rewriteJson(version.schema);
    if (schema.changed) {
      await prisma.formVersion.update({
        where: { id: version.id },
        data: { schema: schema.next as object },
      });
      versionUpdates += 1;
    }
  }

  console.log(JSON.stringify({
    orgUpdates,
    exhibitionUpdates,
    formUpdates,
    versionUpdates,
    exhibitions: exhibitions.map((item) => ({ id: item.id, before: item.name, after: rewriteBrand(item.name) })),
    orgs: orgs.map((item) => ({ id: item.id, before: item.name, after: rewriteBrand(item.name) })),
  }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
