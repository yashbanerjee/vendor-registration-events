import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const prisma = new PrismaClient();
const FORM_NAME = "Mandatory design documents";

/** Stand numbers from "Portal - Stand Numbers.xlsx", stored in stand-numbers.json. */
const stands = JSON.parse(readFileSync(path.resolve(__dirname, "stand-numbers.json"), "utf8")) as string[];

async function main() {
  const unique = [...new Set(stands.map((value) => value.trim()).filter(Boolean))];
  if (unique.length !== stands.length) throw new Error("stand-numbers.json has blank or duplicate entries.");

  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const form = await prisma.formTemplate.findFirst({
    where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
    include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
  });
  if (!form?.versions[0]) throw new Error("Mandatory design documents form was not found.");

  const schema = formSchemaDefinition.parse(form.versions[0].schema);
  const field = schema.fields.find((candidate) => candidate.key === "stand_number");
  if (!field) throw new Error("stand_number field was not found.");
  field.type = "select";
  field.required = true;
  field.placeholder = "Select stand number";
  field.options = unique.map((value) => ({ value, label: value }));

  const next = formSchemaDefinition.parse(schema);
  const checksum = createHash("sha256").update(JSON.stringify(next)).digest("hex");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    await tx.formVersion.update({ where: { id: form.versions[0].id }, data: { schema: next as object, checksum } });
    await tx.formTemplate.update({ where: { id: form.id }, data: { draftSchema: next as object } });
  }, { timeout: 60_000 });

  const saved = next.fields.find((candidate) => candidate.key === "stand_number")!;
  console.log(JSON.stringify({
    label: saved.label,
    type: saved.type,
    required: saved.required,
    options: saved.options?.length,
    first: saved.options?.[0]?.value,
    last: saved.options?.at(-1)?.value,
  }, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
