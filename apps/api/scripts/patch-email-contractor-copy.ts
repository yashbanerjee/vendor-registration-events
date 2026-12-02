import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

function rewrite(value: string) {
  return value
    .replace(/Temporary Password:[^\n]*/gi, "")
    .replace(/\{\{\s*password\s*\}\}/gi, "")
    .replace(/\bSponsor\b/g, "Contractor")
    .replace(/\bsponsor\b/g, "contractor")
    .replace(/IKTVA\s*2027/gi, "iktva 2027")
    .replace(/IKTVA2027/gi, "iktva 2027")
    .replace(/Iktva 2027/g, "iktva 2027");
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

  const orgs = await prisma.organization.findMany({ select: { id: true, settings: true } });
  let orgUpdates = 0;
  for (const org of orgs) {
    const settings = (org.settings && typeof org.settings === "object" && !Array.isArray(org.settings)
      ? { ...(org.settings as Record<string, unknown>) }
      : {}) as Record<string, unknown>;
    let changed = false;

    // Force invitation/credentials back to code defaults (combined contractor mail, no password).
    if (settings.emailTemplates && typeof settings.emailTemplates === "object") {
      const templates = { ...(settings.emailTemplates as Record<string, unknown>) };
      if ("invitation" in templates) {
        delete templates.invitation;
        changed = true;
      }
      if ("credentials" in templates) {
        delete templates.credentials;
        changed = true;
      }
      settings.emailTemplates = templates;
    }

    const rewritten = rewriteJson(settings);
    const next = rewritten.next as Record<string, unknown>;
    changed = changed || rewritten.changed;

    if (!changed) continue;
    await prisma.organization.update({
      where: { id: org.id },
      data: { settings: next as object },
    });
    orgUpdates += 1;
  }

  const cancelled = await prisma.outboxEvent.deleteMany({
    where: {
      type: "email.credentials",
      status: { in: ["PENDING", "PROCESSING"] },
    },
  });

  console.log(JSON.stringify({ orgUpdates, cancelledCredentials: cancelled.count }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
