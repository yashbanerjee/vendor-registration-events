import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const form = await prisma.formTemplate.findFirst({
    where: { archivedAt: null, name: { equals: "Mandatory design documents", mode: "insensitive" } },
    include: { versions: { orderBy: { versionNumber: "desc" }, take: 2 } },
  });
  if (!form) throw new Error("not found");
  console.log("versions", form.versions.map((v) => v.versionNumber), "draftSchemaFields", (form.draftSchema as { fields?: unknown[] }).fields?.length);
  const schema = formSchemaDefinition.parse(form.versions[0].schema);
  const section = schema.sections.find((s) => /undertaking|declaration/i.test(s.title));
  console.log("section", section?.id, section?.title);
  for (const f of schema.fields.filter((x) => x.sectionId === section?.id).sort((a, b) => a.order - b.order)) {
    console.log(f.order, f.key, "|", f.type, "|", f.label, "| req:", f.required, "| id:", f.id);
  }
  const count = await prisma.formAssignment.count({ where: { formVersionId: form.versions[0].id } });
  console.log("assignments on latest version:", count);
}

main().then(() => prisma.$disconnect()).catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
