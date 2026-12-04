import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();

function rewrite(value: string) {
  return value
    .replace(/\bSponsors\b/g, "Contractors")
    .replace(/\bsponsors\b/g, "contractors")
    .replace(/\bSponsor\b/g, "Contractor")
    .replace(/\bsponsor\b/g, "contractor");
}

function rewriteJson(value: unknown): { next: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = rewrite(value);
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

  let orgUpdates = 0;
  const orgs = await prisma.organization.findMany({ select: { id: true, name: true, settings: true } });
  for (const org of orgs) {
    const name = rewrite(org.name);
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
  const exhibitions = await prisma.exhibition.findMany({ select: { id: true, name: true, description: true, venue: true } });
  for (const exhibition of exhibitions) {
    const name = rewrite(exhibition.name);
    const description = exhibition.description ? rewrite(exhibition.description) : exhibition.description;
    const venue = exhibition.venue ? rewrite(exhibition.venue) : exhibition.venue;
    if (name !== exhibition.name || description !== exhibition.description || venue !== exhibition.venue) {
      await prisma.exhibition.update({
        where: { id: exhibition.id },
        data: { name, description, venue },
      });
      exhibitionUpdates += 1;
    }
  }

  let formUpdates = 0;
  const forms = await prisma.formTemplate.findMany({
    select: { id: true, name: true, description: true, draftSchema: true },
  });
  for (const form of forms) {
    const name = rewrite(form.name);
    const description = form.description ? rewrite(form.description) : form.description;
    const draft = rewriteJson(form.draftSchema);
    let draftNext = draft.next;
    if (draft.changed || typeof form.draftSchema === "object") {
      const parsed = formSchemaDefinition.safeParse(draft.next);
      if (parsed.success) draftNext = parsed.data;
    }
    if (name !== form.name || description !== form.description || draft.changed) {
      await prisma.formTemplate.update({
        where: { id: form.id },
        data: {
          name,
          description,
          ...(draft.changed ? { draftSchema: draftNext as object } : {}),
        },
      });
      formUpdates += 1;
    }
  }

  let versionUpdates = 0;
  const versions = await prisma.formVersion.findMany({ select: { id: true, schema: true } });
  for (const version of versions) {
    const schema = rewriteJson(version.schema);
    if (!schema.changed) continue;
    const parsed = formSchemaDefinition.safeParse(schema.next);
    await prisma.formVersion.update({
      where: { id: version.id },
      data: { schema: (parsed.success ? parsed.data : schema.next) as object },
    });
    versionUpdates += 1;
  }

  console.log(JSON.stringify({
    orgUpdates,
    exhibitionUpdates,
    formUpdates,
    versionUpdates,
    orgNames: orgs.map((item) => rewrite(item.name)),
    formNames: forms.map((item) => rewrite(item.name)),
  }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
