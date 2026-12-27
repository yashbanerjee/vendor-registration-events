/**
 * Email every active contractor the Vehicle Access Pass Form PDF and a link to upload the filled copy.
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/send-vehicle-access-pass.ts --pdf=path/to/Vehicle_Access_Pass_Form.pdf
 * Send to contractors:
 *   npx tsx --env-file=.env scripts/send-vehicle-access-pass.ts --pdf=path/to/Vehicle_Access_Pass_Form.pdf --send
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const PDF_PATH = process.argv.find((arg) => arg.startsWith("--pdf="))?.slice("--pdf=".length) || "";
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const TEMPLATE = "vehicle-access-pass";
const SUBJECT = "Action required: Vehicle Access Pass Form – iktva 2027";
const TITLE = "Vehicle Access Pass Form";
const ACTION_LABEL = "Upload filled form";
const ATTACHMENT = "Vehicle_Access_Pass_Form.pdf";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mailBody(company: string, stands: string[]) {
  return [
    `Dear ${company},`,
    "Please find attached the Vehicle Access Pass Form for iktva 2027.",
    "Kindly fill in the form with the date and the details of your vehicles, including the driver name, mobile number, ID, vehicle registration number, and vehicle make, model and color.",
    "Then open your form using the link below and upload the filled PDF under Additional Documents → Vehicle Access Pass Form. Press Submit once it is uploaded.",
    stands.length > 1
      ? `Please upload a filled form for each of your stands: ${stands.join(", ")}.`
      : stands.length
        ? `Stand number: ${stands[0]}`
        : "",
    "Thank you.\n\nExhibition Administration Team\niktva 2027",
  ]
    .filter(Boolean)
    .join("\n\n");
}

async function recordSent(organizationId: string, vendor: { id: string; email: string }, providerMessageId: string) {
  const idempotencyKey = `${TEMPLATE}:live:${vendor.id}`;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
        await tx.emailMessage.upsert({
          where: { idempotencyKey },
          update: {},
          create: {
            organizationId,
            toAddress: vendor.email,
            template: TEMPLATE,
            subject: SUBJECT,
            status: "SENT",
            idempotencyKey,
            providerMessageId,
            attemptCount: 1,
          },
        });
      }, { timeout: 30_000, maxWait: 30_000 });
      return;
    } catch (error) {
      if (attempt >= 3) throw error;
      await sleep(5_000);
    }
  }
}

async function main() {
  if (!PDF_PATH) throw new Error("Pass --pdf=path/to/Vehicle_Access_Pass_Form.pdf.");
  const pdf = await readFile(PDF_PATH);
  const checksum = createHash("sha256").update(pdf).digest("hex");

  const prepared = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: "Mandatory design documents", mode: "insensitive" } },
      include: { organization: true, versions: { orderBy: { versionNumber: "desc" }, take: 1 } },
    });
    const version = form?.versions[0];
    if (!form || !version) throw new Error("Mandatory design documents form was not found.");
    const field = formSchemaDefinition.parse(version.schema).fields.find((item) => item.key === "vehicle_access_pass_form");
    const asset = field?.template?.assetId ? await tx.formAsset.findFirst({ where: { id: field.template.assetId } }) : null;
    if (!asset || asset.checksum !== checksum) throw new Error("The PDF does not match the Vehicle Access Pass Form template on the form.");

    const vendors = await tx.vendor.findMany({
      where: { organizationId: form.organizationId, ...ACTIVE_CONTRACTOR },
      orderBy: { companyName: "asc" },
      select: {
        id: true,
        companyName: true,
        email: true,
        assignments: {
          where: { formVersionId: version.id, status: { not: "REVOKED" } },
          orderBy: { vendorStand: { sortOrder: "asc" } },
          select: { id: true, vendorStand: { select: { standNumber: true } } },
        },
      },
    });
    const sent = new Set(
      (
        await tx.emailMessage.findMany({
          where: { organizationId: form.organizationId, template: TEMPLATE, status: "SENT", subject: SUBJECT },
          select: { toAddress: true },
        })
      ).map((row) => row.toAddress.trim().toLowerCase()),
    );
    const recipients = vendors
      .filter((vendor) => vendor.assignments.length && vendor.email.includes("@"))
      .map((vendor) => ({
        id: vendor.id,
        companyName: vendor.companyName.trim(),
        email: vendor.email.trim().toLowerCase(),
        stands: vendor.assignments.map((row) => row.vendorStand?.standNumber?.trim() || "").filter(Boolean),
        url: vendor.assignments.length === 1 ? `${PUBLIC_ORIGIN}/vendor/assignments/${vendor.assignments[0]!.id}` : `${PUBLIC_ORIGIN}/vendor`,
      }));
    return {
      org: form.organization,
      settings: effectiveSettings(parseStored(form.organization.settings)),
      recipients: recipients.filter((row) => !sent.has(row.email)),
      skipped: recipients.filter((row) => sent.has(row.email)).length,
      excluded: vendors.length - recipients.length,
    };
  }, { timeout: 60_000 });

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  console.log(JSON.stringify({
    mode: SEND ? "SEND_TO_CONTRACTORS" : "PREVIEW",
    contractors: prepared.recipients.length,
    alreadySent: prepared.skipped,
    excluded: prepared.excluded,
    attachment: `${ATTACHMENT} (${pdf.length} bytes)`,
    subject: SUBJECT,
  }, null, 2));

  if (!SEND) {
    const sample = prepared.recipients[0];
    if (sample) console.log(`${mailBody(sample.companyName, sample.stands)}\n\n${ACTION_LABEL}: ${sample.url}`);
    return;
  }

  let ok = 0;
  const failed: string[] = [];
  for (const [index, vendor] of prepared.recipients.entries()) {
    const rendered = renderEmail({
      template: TEMPLATE,
      audience: "vendor",
      organizationName: prepared.org.name,
      title: TITLE,
      body: mailBody(vendor.companyName, vendor.stands),
      actionUrl: vendor.url,
      actionLabel: ACTION_LABEL,
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    let providerMessageId: string;
    try {
      const info = await sendGraphMail(graph, {
        to: vendor.email,
        subject: SUBJECT,
        html: rendered.html,
        text: rendered.text,
        fromName: prepared.settings.emailFromName,
        replyTo: prepared.settings.emailFromAddress || graph.sender,
        attachments: [{ filename: ATTACHMENT, contentType: "application/pdf", content: pdf }],
      });
      providerMessageId = info.providerMessageId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push(`${vendor.email}: ${message}`);
      console.error(`FAIL → ${vendor.companyName} <${vendor.email}>: ${message}`);
      continue;
    }
    ok += 1;
    console.log(`OK → ${vendor.companyName} <${vendor.email}>`);
    await recordSent(prepared.org.id, vendor, providerMessageId);
    if ((index + 1) % 15 === 0 && index + 1 < prepared.recipients.length) await sleep(60_000);
  }
  console.log(JSON.stringify({ sent: ok, failed }, null, 2));
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
