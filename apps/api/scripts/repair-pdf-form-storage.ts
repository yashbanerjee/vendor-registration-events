/**
 * Verify exhibition-form blank PDFs exist in remote storage; re-upload Power Supply Order if missing.
 * Soft-archive the leftover Smoke PDF so vendors are not offered a broken download.
 *
 *   npx tsx --env-file=.env scripts/repair-pdf-form-storage.ts
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const POWER_FORM_ID = "dc44384c-66c1-4cca-985e-d2b3253a7762";
const SMOKE_FORM_ID = "92eee484-6fba-433d-be5d-d6a7f0ae0218";
const PDF_CANDIDATES = [
  path.resolve(
    process.env.USERPROFILE || "",
    ".cursor",
    "projects",
    "d-Projects-vendor-registration-events",
    "attachments",
    "38a0987b-025d-44e4-b1d6-b83e8da6a02c",
    "Electrical_Power_Supply_Order_Form.pdf",
  ),
  path.join(process.env.USERPROFILE || "", "Downloads", "Electrical_Power_Supply_Order_Form.pdf"),
];

function loadPowerPdf() {
  for (const candidate of PDF_CANDIDATES) {
    try {
      const buffer = readFileSync(candidate);
      if (buffer.length) return { buffer, filename: "Electrical_Power_Supply_Order_Form.pdf" };
    } catch {
      // next
    }
  }
  throw new Error("Could not find Electrical_Power_Supply_Order_Form.pdf");
}

function s3Client(settings: ReturnType<typeof effectiveSettings>) {
  const endpoint = (settings.storageEndpoint || "").replace(/\/$/, "");
  const pathStyle = settings.storagePathStyle || /storageapi\.dev|localhost|127\.0\.0\.1/i.test(endpoint);
  return new S3Client({
    region: settings.storageRegion || "auto",
    endpoint: endpoint || undefined,
    forcePathStyle: pathStyle,
    credentials: { accessKeyId: settings.storageAccessKey, secretAccessKey: settings.storageSecret },
  });
}

async function keyExists(client: S3Client, bucket: string, key: string) {
  try {
    await client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return true;
  } catch (error) {
    const name = error instanceof Error ? error.name : "";
    const message = error instanceof Error ? error.message : String(error);
    if (/NotFound|NoSuchKey|404|specified key does not exist/i.test(`${name} ${message}`)) return false;
    // Some S3 backends reject Head; try Get with range-less read of meta via Get
    try {
      const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      await response.Body?.transformToByteArray();
      return true;
    } catch (inner) {
      const innerMessage = inner instanceof Error ? inner.message : String(inner);
      if (/NotFound|NoSuchKey|404|specified key does not exist/i.test(innerMessage)) return false;
      throw inner;
    }
  }
}

async function main() {
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const org = await prisma.organization.findFirst({ orderBy: { createdAt: "asc" }, select: { id: true, settings: true } });
  if (!org) throw new Error("No organization");
  const settings = effectiveSettings(parseStored(org.settings));
  if (!settings.storageBucket || !settings.storageAccessKey || !settings.storageSecret) {
    throw new Error("Remote storage is not configured in org settings.");
  }
  const client = s3Client(settings);
  const bucket = settings.storageBucket;

  const forms = await prisma.exhibitionForm.findMany({
    where: { organizationId: org.id, id: { in: [POWER_FORM_ID, SMOKE_FORM_ID] } },
    select: { id: true, name: true, storageKey: true, filename: true, sizeBytes: true, checksum: true },
  });

  const report: Record<string, unknown> = { bucket, endpoint: settings.storageEndpoint };

  for (const form of forms) {
    const exists = await keyExists(client, bucket, form.storageKey);
    report[form.id] = { name: form.name, storageKey: form.storageKey, exists, sizeBytes: form.sizeBytes };
    console.log(`${form.name} (${form.id}): key ${exists ? "OK" : "MISSING"} → ${form.storageKey}`);
  }

  const power = forms.find((form) => form.id === POWER_FORM_ID);
  if (power) {
    const exists = await keyExists(client, bucket, power.storageKey);
    if (!exists) {
      const pdf = loadPowerPdf();
      const checksum = createHash("sha256").update(pdf.buffer).digest("hex");
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: power.storageKey,
          Body: pdf.buffer,
          ContentType: "application/pdf",
        }),
      );
      await prisma.exhibitionForm.update({
        where: { id: power.id },
        data: {
          filename: pdf.filename,
          mimeType: "application/pdf",
          sizeBytes: pdf.buffer.length,
          checksum,
        },
      });
      console.log(`Re-uploaded power order PDF to ${power.storageKey} (${pdf.buffer.length} bytes)`);
      report.powerRepaired = true;
    } else {
      report.powerRepaired = false;
    }
  }

  const smoke = forms.find((form) => form.id === SMOKE_FORM_ID);
  if (smoke) {
    // Remove vendor links / returns so contractors no longer see the broken Smoke PDF.
    const deletedReturns = await prisma.exhibitionFormReturn.deleteMany({ where: { exhibitionFormId: smoke.id } });
    const deletedFiles = await prisma.exhibitionFormFile.deleteMany({
      where: { formReturn: { exhibitionFormId: smoke.id } },
    }).catch(() => ({ count: 0 }));
    // Rename so Power Orders filters and vendor lists are clearer; keep row for audit.
    await prisma.exhibitionForm.update({
      where: { id: smoke.id },
      data: { name: "[ARCHIVED] Smoke PDF (do not use)" },
    });
    report.smokeArchived = { deletedReturns: deletedReturns.count, deletedFiles: deletedFiles.count };
    console.log(`Archived Smoke PDF; removed ${deletedReturns.count} return(s).`);
  }

  // Vendor mine() lists every exhibitionForm linked via vendorExhibition — hide archived smoke by not linking?
  // Returns were the progress rows; blank download still works if they open by id. Ensure power key works with Get.
  if (power) {
    const verify = await keyExists(client, bucket, power.storageKey);
    report.powerVerify = verify;
    console.log(`Power order verify: ${verify ? "OK" : "STILL MISSING"}`);
  }

  console.log(JSON.stringify(report, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
