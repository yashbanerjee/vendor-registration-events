/**
 * Keep both Contractor Access Form templates mandatory:
 *  1. PDF (original)
 *  2. Excel (Contractor Access Form 2.xlsx)
 *
 *   npx tsx --env-file=.env scripts/patch-contractor-access-pdf-and-excel.ts
 */
import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition, type FormField } from "@vmp/shared";
// createHash used for schema checksum

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const FORM_NAME = "Mandatory design documents";
const PDF_KEY = "contractor_access_form";
const EXCEL_KEY = "contractor_access_form_excel";

async function main() {
  const summary = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const form = await tx.formTemplate.findFirst({
        where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
        include: {
          versions: { orderBy: [{ publishedAt: "desc" }, { versionNumber: "desc" }], take: 1 },
          assets: { select: { id: true, filename: true, mimeType: true, createdAt: true }, orderBy: { createdAt: "desc" } },
        },
      });
      if (!form?.versions[0]) throw new Error(`${FORM_NAME} was not found.`);

      const schema = formSchemaDefinition.parse(form.versions[0].schema);
      const pdfAsset =
        form.assets.find((asset) => asset.filename === "Contractor Access Form.pdf") ||
        form.assets.find((asset) => asset.filename === "Contractor_Access_Form.pdf");
      const excelAsset =
        form.assets.find((asset) => asset.filename === "Contractor_Access_Form_2.xlsx") ||
        form.assets.find((asset) => /\.xlsx$/i.test(asset.filename) && /contractor.?access/i.test(asset.filename));
      if (!pdfAsset) throw new Error("Original Contractor Access Form PDF asset was not found.");
      if (!excelAsset) throw new Error("Contractor Access Form Excel asset was not found. Run the xlsx patch first.");

      let pdfField = schema.fields.find((field) => field.key === PDF_KEY);
      let excelField = schema.fields.find((field) => field.key === EXCEL_KEY);
      const vehicle = schema.fields.find((field) => field.key === "vehicle_access_pass_form");
      const sectionId = pdfField?.sectionId || excelField?.sectionId || vehicle?.sectionId;
      if (!sectionId) throw new Error("Access form section was not found.");

      const baseOrder = pdfField?.order ?? vehicle?.order ?? 1;

      // Ensure room for PDF + Excel before vehicle (orders base, base+1).
      if (vehicle && vehicle.order < baseOrder + 2) {
        const shiftFrom = baseOrder + 2;
        for (const field of schema.fields) {
          if (field.sectionId === sectionId && field.order >= shiftFrom && field.key !== PDF_KEY && field.key !== EXCEL_KEY) {
            field.order += 1;
          }
        }
        // If vehicle sits on excel slot, push it down.
        if (vehicle.order <= baseOrder + 1) {
          for (const field of schema.fields) {
            if (field.sectionId === sectionId && field.order > baseOrder && field.key !== PDF_KEY && field.key !== EXCEL_KEY) {
              field.order += 1;
            }
          }
        }
      }

      const ensure = (input: {
        existing: FormField | undefined;
        key: string;
        label: string;
        order: number;
        description: string;
        accept: string[];
        template: { assetId: string; filename: string };
      }) => {
        if (input.existing) {
          input.existing.type = "reupload";
          input.existing.label = input.label;
          input.existing.required = true;
          input.existing.description = input.description;
          input.existing.sectionId = sectionId;
          input.existing.order = input.order;
          input.existing.file = { accept: input.accept, maxSizeBytes: 500_000_000, maxFiles: 1 };
          input.existing.template = input.template;
          return { key: input.key, action: "updated" as const, order: input.order };
        }
        schema.fields.push({
          id: randomUUID(),
          key: input.key,
          type: "reupload",
          label: input.label,
          required: true,
          description: input.description,
          sectionId,
          order: input.order,
          conditional: null,
          file: { accept: input.accept, maxSizeBytes: 500_000_000, maxFiles: 1 },
          template: input.template,
        });
        return { key: input.key, action: "added" as const, order: input.order };
      };

      // Re-read after possible pushes
      pdfField = schema.fields.find((field) => field.key === PDF_KEY);
      excelField = schema.fields.find((field) => field.key === EXCEL_KEY);

      const pdfChange = ensure({
        existing: pdfField,
        key: PDF_KEY,
        label: "Contractor Access Form (PDF)",
        order: baseOrder,
        description: "Download the PDF template, complete it, then upload your filled PDF.",
        accept: [".pdf"],
        template: { assetId: pdfAsset.id, filename: pdfAsset.filename },
      });
      const excelChange = ensure({
        existing: excelField,
        key: EXCEL_KEY,
        label: "Contractor Access Form (Excel)",
        order: baseOrder + 1,
        description: "Download the Excel template, complete it, then upload your filled copy (.xlsx).",
        accept: [".xlsx", ".xls"],
        template: { assetId: excelAsset.id, filename: excelAsset.filename },
      });

      // Keep vehicle after the two access forms when present.
      const vehicleField = schema.fields.find((field) => field.key === "vehicle_access_pass_form");
      if (vehicleField && vehicleField.order <= baseOrder + 1) {
        vehicleField.order = baseOrder + 2;
      }

      const parsed = formSchemaDefinition.parse(schema);
      const checksum = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
      await tx.formVersion.update({
        where: { id: form.versions[0].id },
        data: { schema: parsed as object, checksum },
      });
      await tx.formTemplate.update({
        where: { id: form.id },
        data: { draftSchema: parsed as object },
      });

      return {
        form: form.name,
        versionNumber: form.versions[0].versionNumber,
        changes: [pdfChange, excelChange],
        fields: parsed.fields
          .filter((field) => field.sectionId === sectionId)
          .sort((a, b) => a.order - b.order)
          .map((field) => ({
            order: field.order,
            key: field.key,
            label: field.label,
            required: field.required,
            template: field.template?.filename ?? null,
            accept: field.file?.accept ?? [],
          })),
      };
    },
    { timeout: 60_000 },
  );

  console.log(JSON.stringify(summary, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
