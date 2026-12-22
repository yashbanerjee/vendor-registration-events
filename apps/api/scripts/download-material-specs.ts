import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const outDir = "storage/material-spec-exports";

function safeName(value: string) {
  return value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/\s+/g, " ").trim().slice(0, 120);
}

async function main() {
  mkdirSync(outDir, { recursive: true });
  await prisma.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
  const rows = await prisma.materialSpecification.findMany({
    where: { filename: { not: "" }, storageKey: { not: "" } },
    include: {
      vendor: { select: { companyName: true, contactName: true, email: true } },
      attachments: { select: { id: true, filename: true, storageKey: true, mimeType: true } },
    },
    orderBy: [{ submittedAt: "asc" }],
  });
  const client = new S3Client({
    region: process.env.REGION || "auto",
    endpoint: process.env.ENDPOINT,
    forcePathStyle: (process.env.AWS_S3_URL_STYLE || "path") === "path",
    credentials: {
      accessKeyId: process.env.ACCESS_KEY_ID || "",
      secretAccessKey: process.env.SECRET_ACCESS_KEY || "",
    },
  });
  const bucket = process.env.BUCKET || "";
  const manifest = [];
  for (const row of rows) {
    const filename = `${safeName(row.vendor.companyName)}__${row.id.slice(0, 8)}__${safeName(row.filename)}`;
    const target = join(outDir, filename.endsWith(".pdf") ? filename : `${filename}.pdf`);
    const object = await client.send(new GetObjectCommand({ Bucket: bucket, Key: row.storageKey }));
    const bytes = Buffer.from(await object.Body!.transformToByteArray());
    writeFileSync(target, bytes);
    const attachments = [];
    for (const attachment of row.attachments) {
      const attachName = `${safeName(row.vendor.companyName)}__${attachment.id.slice(0, 8)}__${safeName(attachment.filename)}`;
      const attachTarget = join(outDir, attachName);
      const attachObject = await client.send(new GetObjectCommand({ Bucket: bucket, Key: attachment.storageKey }));
      writeFileSync(attachTarget, Buffer.from(await attachObject.Body!.transformToByteArray()));
      attachments.push({ id: attachment.id, filename: attachment.filename, path: attachTarget });
    }
    manifest.push({
      id: row.id,
      email: row.vendor.email,
      companyName: row.vendor.companyName,
      filename: row.filename,
      mimeType: row.mimeType,
      submittedAt: row.submittedAt,
      path: target,
      bytes: bytes.length,
      attachments,
    });
  }
  writeFileSync(join(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));
  console.log(JSON.stringify({ count: manifest.length, files: manifest.map((row) => ({ id: row.id, bytes: row.bytes, attachments: row.attachments.length })) }, null, 2));
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
