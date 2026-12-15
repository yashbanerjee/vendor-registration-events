import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { PrismaClient } from "@prisma/client";
import { composeEmailTemplate } from "../src/jobs/email-catalog";
import { graphMailFromSettings, sendGraphMail, type GraphAttachment } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });
const to = process.argv[2] || "saadbhati1002@gmail.com";
const PUBLIC_ORIGIN = process.env.SAMPLE_MAIL_ORIGIN || "https://iktva.raa-controldeck.com";

/**
 * Sends a sample correction-request email (clearly marked TEST) with five PNG images attached,
 * through the same Graph code path the portal uses. Nothing is written to the database.
 * Usage: npx tsx --env-file=.env scripts/send-sample-correction-email.ts [to]
 */

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(buffer: Buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A real, viewable PNG: a coloured gradient with some noise so it is a realistic file size. */
function samplePng(width: number, height: number, hue: [number, number, number], noise: number) {
  const row = width * 3 + 1;
  const raw = Buffer.alloc(row * height);
  const random = randomBytes(width * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * row] = 0;
    for (let x = 0; x < width; x += 1) {
      const at = y * row + 1 + x * 3;
      const shade = (x / width) * 0.6 + (y / height) * 0.4;
      const jitter = (random[y * width + x] - 128) * noise;
      for (let channel = 0; channel < 3; channel += 1) {
        raw[at + channel] = Math.max(0, Math.min(255, Math.round(hue[channel] * (0.35 + shade * 0.65) + jitter)));
      }
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function main() {
  const org = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    return tx.organization.findFirst({ select: { id: true, name: true, settings: true }, orderBy: { createdAt: "asc" } });
  });
  if (!org) throw new Error("No organization found.");
  const mail = effectiveSettings(parseStored(org.settings));
  const graph = graphMailFromSettings(mail);
  if (!graph) throw new Error("Microsoft Graph is not configured for this organization.");

  const files: GraphAttachment[] = [
    { filename: "correction-example-1.png", contentType: "image/png", content: samplePng(900, 600, [0, 158, 240], 0.9) },
    { filename: "correction-example-2.png", contentType: "image/png", content: samplePng(800, 800, [200, 120, 60], 0.9) },
    { filename: "correction-example-3.png", contentType: "image/png", content: samplePng(1000, 700, [60, 180, 120], 0.9) },
    { filename: "correction-example-4.png", contentType: "image/png", content: samplePng(700, 500, [160, 80, 200], 0.9) },
    // Larger than 2.5 MB on purpose: this one goes through the Graph upload session.
    { filename: "correction-example-5-large.png", contentType: "image/png", content: samplePng(1300, 900, [220, 60, 90], 0.9) },
  ];

  const names = files.map((file) => file.filename);
  const fieldList = [
    `1.  Risk Assessments  —  Please replace this with the signed copy shown in the pictures.\n      Attached files: ${names.slice(0, 3).join(", ")}`,
    `2.  Method Statement  —  The stamp is missing, see the examples.\n      Attached files: ${names.slice(3).join(", ")}`,
  ].join("\n");
  const vars = {
    companyName: "Demo Contractor Co.",
    formName: "Mandatory design documents",
    exhibitionName: "iktva 2027",
    email: to,
    password: "",
    passwordLine: "",
    loginInstructions: "Login Instructions:\n1. Click on the Contractor Login Link above (or open the portal link).\n2. Sign in with your existing password.\n3. Use Forgot password on the login page if you need to reset it.",
    portal: `${PUBLIC_ORIGIN}/login`,
    vendorId: "TEST",
    intro: "Please replace this with the signed copy shown in the pictures.\nThe stamp is missing, see the examples.",
    fieldList,
    deadline: "as soon as possible",
    link: `${PUBLIC_ORIGIN}/vendor`,
    invitationHours: 72,
    actorName: "Test",
    fieldCount: 2,
    fieldCountPlural: "s",
  };
  const copy = composeEmailTemplate("correction", vars, mail.emailTemplates);
  const rendered = renderEmail({
    template: "correction",
    audience: "vendor",
    organizationName: org.name,
    title: copy.title,
    body: copy.body,
    actionUrl: `${PUBLIC_ORIGIN}/vendor`,
    actionLabel: copy.actionLabel,
    fromAddress: graph.sender,
    logoUrl: publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH),
  });
  const total = files.reduce((sum, file) => sum + file.content.length, 0);
  console.log(JSON.stringify({ to, sender: graph.sender, files: files.map((file) => `${file.filename} ${(file.content.length / 1048576).toFixed(2)} MB`), totalMB: (total / 1048576).toFixed(2) }, null, 2));
  const info = await sendGraphMail(graph, {
    to,
    subject: `[TEST] ${copy.subject}`,
    text: rendered.text,
    html: rendered.html,
    fromName: mail.emailFromName,
    replyTo: mail.emailFromAddress || graph.sender,
    attachments: files,
  });
  console.log(JSON.stringify(info, null, 2));
}

main()
  .then(async () => prisma.$disconnect())
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await prisma.$disconnect();
    process.exit(1);
  });
