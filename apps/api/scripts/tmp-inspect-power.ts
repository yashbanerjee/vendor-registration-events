import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
const prisma = new PrismaClient();
async function main() {
  const version = await prisma.formVersion.findFirst({
    where: { id: "93efa9ee-431b-4721-b0b1-392c6aa7d0a6" },
    select: { id: true, schema: true, templateId: true, organizationId: true },
  });
  const schema = formSchemaDefinition.parse(version!.schema);
  const power = schema.fields.filter((f) => /power_qty|electrical_order|electric power/i.test(`${f.key} ${f.label}`));
  const sections = schema.sections.filter((s) => /electric|power/i.test(s.title));
  const assets = await prisma.formAsset.findMany({
    where: { organizationId: version!.organizationId },
    orderBy: { createdAt: "desc" },
    take: 10,
    select: { id: true, filename: true, storageKey: true, mimeType: true, createdAt: true },
  });
  console.log(JSON.stringify({
    versionId: version!.id,
    templateId: version!.templateId,
    organizationId: version!.organizationId,
    sections,
    powerFields: power.map((f) => ({ id: f.id, key: f.key, label: f.label, type: f.type, required: f.required, sectionId: f.sectionId, order: f.order, assetId: (f as any).assetId, templateAssetId: (f as any).templateAssetId, helpText: (f as any).helpText })),
    recentAssets: assets,
    sampleReupload: schema.fields.find((f) => f.type === "reupload"),
  }, null, 2));
}
main().then(() => prisma.$disconnect());
