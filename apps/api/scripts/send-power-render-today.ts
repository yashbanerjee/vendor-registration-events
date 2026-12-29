/**
 * Remind active contractors who have not uploaded a 3D render or an Electrical
 * Power Order Form, and ask them to upload today.
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/send-power-render-today.ts
 * Send to contractors:
 *   npx tsx --env-file=.env scripts/send-power-render-today.ts --send
 */
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import { fieldAnswers, formSchemaDefinition, looksLikePowerOrderFilename, matchStandFromFilename, normalizeStandKey } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { fileEntries, revisionValues } from "../src/common/form-baseline";
import { latestDocumentsByAssignmentField, withLatestFileAnswers } from "../src/common/latest-files";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { powerUploadHistory, type FormUpload, type UploadHistory } from "../src/packets/power-upload-history";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";
import type { Tx } from "../src/prisma/prisma.service";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const FORM_NAME = "Mandatory design documents";
const TEMPLATE = "power-render-today";
const SUBJECT = "Please upload your 3D render and Electrical Power Order Form today – iktva 2027";
const TITLE = "Please upload today";
const ACTION_LABEL = "Open contractor portal";
const ATTACHMENT = "Electrical_Power_Supply_Order_Form.pdf";
const POWER_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);
const RENDER_KEYS = new Set(["renders_3d", "files_7"]);
const DAY = "2026-12-29";

type Stand = { standNumber: string; sponsorCompanyName: string };
type PowerFile = {
  id: string;
  name?: string;
  filename: string;
  status: string;
  checksum: string;
  storageKey: string;
  uploadedAt: Date | null;
  requestedAt: Date | null;
  createdAt: Date;
};
type StandGap = {
  assignmentId: string;
  standNumber: string;
  sponsorCompanyName: string;
  power: "" | "missing" | "reupload";
  render: boolean;
};
type Target = {
  id: string;
  companyName: string;
  contactName: string;
  email: string;
  stands: StandGap[];
};

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function standKey(stand: Stand) {
  return normalizeStandKey(stand.standNumber) || normalizeStandKey(stand.sponsorCompanyName);
}

function needsReupload(file: PowerFile) {
  if (file.status !== "REUPLOAD") return false;
  return !(file.uploadedAt && file.requestedAt && file.uploadedAt.getTime() > file.requestedAt.getTime());
}

function powerByStand(stands: Stand[], packet: (PowerFile & { files: PowerFile[] }) | undefined, forms: FormUpload[]) {
  const result = new Map<string, PowerFile>();
  if (!packet || !packet.filename || !packet.storageKey || !stands.length) return result;
  const history = powerUploadHistory(
    stands,
    [{ ...packet, extra: false }, ...packet.files.map((file) => ({ ...file, extra: true }))],
    forms,
  );
  const owner = (upload?: UploadHistory) => {
    const key = normalizeStandKey(upload?.standNumber || "");
    return key ? stands.find((stand) => normalizeStandKey(stand.standNumber) === key) || null : null;
  };
  const remember = (stand: Stand, file: PowerFile) => {
    const key = standKey(stand);
    if (!key) return;
    const current = result.get(key);
    if (current && (file.uploadedAt?.getTime() ?? 0) <= (current.uploadedAt?.getTime() ?? 0)) return;
    result.set(key, file);
  };
  const extras = packet.files.filter((file) => file.filename.trim());
  const powerExtras = extras.filter(
    (file) => history.get(file.id)?.fromPowerField || looksLikePowerOrderFilename(file.filename) || looksLikePowerOrderFilename(file.name || ""),
  );
  const listed = powerExtras.length || history.get(packet.id)?.fromPowerField || looksLikePowerOrderFilename(packet.filename) ? powerExtras : extras;
  for (const file of listed) {
    const matched =
      matchStandFromFilename(file.filename, stands) ||
      matchStandFromFilename(file.name || "", stands) ||
      stands.find((stand) => {
        const sponsorKey = normalizeStandKey(stand.sponsorCompanyName);
        return Boolean(sponsorKey) && normalizeStandKey(file.name || "").includes(sponsorKey);
      }) ||
      owner(history.get(file.id));
    if (matched) remember(matched, { ...file, uploadedAt: file.uploadedAt || packet.uploadedAt });
  }
  const primary = matchStandFromFilename(packet.filename, stands) || owner(history.get(packet.id));
  if (primary) remember(primary, packet);
  else if (!result.size) for (const stand of stands) remember(stand, packet);
  else if (stands.length === 1) remember(stands[0]!, packet);
  return result;
}

function standLabel(stand: Stand) {
  const number = stand.standNumber || "Your stand";
  return stand.sponsorCompanyName ? `${number} (${stand.sponsorCompanyName})` : number;
}

function gapItems(gap: StandGap) {
  return [
    ...(gap.power === "missing" ? ["Electrical Power Order Form"] : []),
    ...(gap.power === "reupload" ? ["Electrical Power Order Form (please upload a corrected copy)"] : []),
    ...(gap.render ? ["3D Renders"] : []),
  ];
}

function subjectFor(target: Target) {
  const power = target.stands.some((gap) => gap.power);
  const render = target.stands.some((gap) => gap.render);
  if (power && render) return SUBJECT;
  if (power) return "Please upload your Electrical Power Order Form today – iktva 2027";
  return "Please upload your 3D render today – iktva 2027";
}

function mailBody(target: Target, powerFormId: string) {
  const name = target.contactName.trim() || target.companyName;
  const power = target.stands.some((gap) => gap.power);
  const render = target.stands.some((gap) => gap.render);
  const missing =
    power && render
      ? "the 3D render and the Electrical Power Order Form"
      : power
        ? "the Electrical Power Order Form"
        : "the 3D render";
  const parts = [
    `Dear ${name},`,
    `Our records show that ${missing} ${power && render ? "have" : "has"} not been uploaded yet for iktva 2027. Please upload ${power && render ? "them" : "it"} today, Tuesday 29 December 2026.`,
  ];
  for (const gap of target.stands) {
    const lines = [`Stand ${standLabel(gap)}:`, ...gapItems(gap).map((item) => `• ${item}`)];
    if (target.stands.length > 1) lines.push(`Open this stand form: ${PUBLIC_ORIGIN}/vendor/assignments/${gap.assignmentId}`);
    parts.push(lines.join("\n"));
  }
  if (power) {
    parts.push(
      `The blank Electrical Power Supply Order Form is attached. Fill it in for each stand listed, then upload the completed PDF on that stand's form or here:\n${PUBLIC_ORIGIN}/vendor?pdf=${powerFormId}`,
    );
    if (target.stands.length > 1) {
      parts.push("If you have more than one stand, upload one filled power form for each stand and put the stand number in the file name.");
    }
  }
  if (render) {
    parts.push("Please upload the 3D render for each stand listed, showing the perspective views.");
  }
  parts.push("Upload the file on the stand form and press Submit today.");
  parts.push("Thank you.\n\nExhibition Administration Team\niktva 2027");
  return parts.join("\n\n");
}

function actionUrl(target: Target) {
  if (target.stands.length === 1) return `${PUBLIC_ORIGIN}/vendor/assignments/${target.stands[0]!.assignmentId}`;
  return `${PUBLIC_ORIGIN}/vendor`;
}

async function loadBlankPdf(storageKey: string, settings: ReturnType<typeof effectiveSettings>) {
  if (!settings.storageEndpoint || !settings.storageBucket || !settings.storageAccessKey || !settings.storageSecret) {
    throw new Error("File storage is not configured.");
  }
  const endpoint = settings.storageEndpoint.replace(/\/$/, "");
  const client = new S3Client({
    region: settings.storageRegion || "auto",
    endpoint,
    forcePathStyle: settings.storagePathStyle || /storageapi\.dev|localhost|127\.0\.0\.1/i.test(endpoint),
    credentials: { accessKeyId: settings.storageAccessKey, secretAccessKey: settings.storageSecret },
  });
  const object = await client.send(new GetObjectCommand({ Bucket: settings.storageBucket, Key: storageKey }));
  const buffer = Buffer.from(await object.Body!.transformToByteArray());
  if (!buffer.length) throw new Error("Blank power form PDF is empty.");
  return buffer;
}

async function recordSent(organizationId: string, to: string, subject: string, idempotencyKey: string, providerMessageId: string) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
        await tx.emailMessage.upsert({
          where: { idempotencyKey },
          update: {},
          create: { organizationId, toAddress: to, template: TEMPLATE, subject, status: "SENT", idempotencyKey, providerMessageId, attemptCount: 1 },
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
  const prepared = await prisma.$transaction(async (raw) => {
    await raw.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
    const tx = raw as unknown as Tx;
    const form = await tx.formTemplate.findFirst({
      where: { archivedAt: null, name: { equals: FORM_NAME, mode: "insensitive" } },
      include: { organization: true },
    });
    if (!form) throw new Error(`${FORM_NAME} was not found.`);
    const organizationId = form.organizationId;
    const powerForm = await tx.exhibitionForm.findFirst({
      where: { organizationId, name: { contains: "Power", mode: "insensitive" }, exhibition: { status: { not: "ARCHIVED" } } },
      orderBy: { createdAt: "desc" },
      select: { id: true, storageKey: true },
    });
    if (!powerForm?.storageKey) throw new Error("Electrical Power form was not found.");

    const versions = await tx.formVersion.findMany({ where: { organizationId }, select: { id: true, schema: true } });
    const schemas = new Map(versions.map((version) => [version.id, formSchemaDefinition.parse(version.schema)] as const));
    const powerFieldIds = [...new Set([...schemas.values()].flatMap((schema) => schema.fields.filter((field) => POWER_KEYS.has(field.key)).map((field) => field.id)))];

    const vendors = await tx.vendor.findMany({
      where: { organizationId, ...ACTIVE_CONTRACTOR },
      orderBy: { companyName: "asc" },
      select: {
        id: true,
        companyName: true,
        contactName: true,
        email: true,
        standNumber: true,
        sponsorCompanyName: true,
        stands: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { standNumber: true, sponsorCompanyName: true } },
        pdfReturns: { where: { exhibitionFormId: powerForm.id }, include: { files: true } },
        assignments: {
          where: { status: { not: "REVOKED" }, formVersion: { templateId: form.id }, exhibition: { status: { not: "ARCHIVED" } } },
          orderBy: { vendorStand: { sortOrder: "asc" } },
          select: {
            id: true,
            formVersionId: true,
            vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            submission: { select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } } },
          },
        },
      },
    });

    const latestFiles = await latestDocumentsByAssignmentField(tx, organizationId, vendors.flatMap((vendor) => vendor.assignments.map((row) => row.id)));
    const powerDocs = await tx.document.findMany({
      where: { organizationId, fieldId: { in: powerFieldIds }, deletedAt: null, status: { in: ["AVAILABLE", "REPLACED", "ARCHIVED"] }, vendor: ACTIVE_CONTRACTOR },
      select: {
        vendorId: true,
        status: true,
        category: true,
        assignment: { select: { status: true, vendorStand: { select: { standNumber: true } } } },
        versions: { select: { filename: true, checksum: true, storageKey: true, createdAt: true } },
      },
    });
    const powerForms = new Map<string, FormUpload[]>();
    for (const doc of powerDocs) {
      const list = powerForms.get(doc.vendorId) ?? [];
      for (const version of doc.versions) {
        list.push({
          standNumber: doc.assignment?.vendorStand?.standNumber || "",
          revoked: doc.assignment?.status === "REVOKED",
          available: doc.status === "AVAILABLE",
          fromPacket: doc.category === "power-order-packet",
          filename: version.filename,
          checksum: version.checksum,
          storageKey: version.storageKey,
          uploadedAt: version.createdAt,
        });
      }
      powerForms.set(doc.vendorId, list);
    }

    const sent = new Set(
      (await tx.emailMessage.findMany({
        where: { organizationId, template: TEMPLATE, status: "SENT", idempotencyKey: { startsWith: `${TEMPLATE}:live:${DAY}:` } },
        select: { idempotencyKey: true },
      })).map((row) => row.idempotencyKey),
    );

    const targets: Target[] = [];
    const excluded: string[] = [];
    const complete: string[] = [];
    let alreadySent = 0;

    for (const vendor of vendors) {
      const companyName = vendor.companyName.trim();
      const email = vendor.email.trim().toLowerCase();
      if (!vendor.assignments.length || !email.includes("@")) {
        excluded.push(`${companyName} <${email || "no email"}>`);
        continue;
      }
      const seen = new Set<string>();
      const stands = (vendor.stands.length ? vendor.stands : [{ standNumber: vendor.standNumber, sponsorCompanyName: vendor.sponsorCompanyName }])
        .filter((stand) => {
          const key = standKey(stand);
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      const packet = vendor.pdfReturns[0];
      const power = powerByStand(stands, packet, powerForms.get(vendor.id) ?? []);

      const gaps: StandGap[] = [];
      for (const assignment of vendor.assignments) {
        const schema = schemas.get(assignment.formVersionId)!;
        const stand = assignment.vendorStand ?? stands[0] ?? { standNumber: "", sponsorCompanyName: "" };
        const values = withLatestFileAnswers(schema, revisionValues(assignment.submission?.revisions[0]?.data), latestFiles, assignment.id);
        const answers = new Map(fieldAnswers(schema, values).map((answer) => [answer.id, answer] as const));

        const gap: StandGap = {
          assignmentId: assignment.id,
          standNumber: stand.standNumber.trim(),
          sponsorCompanyName: stand.sponsorCompanyName.trim(),
          power: "",
          render: false,
        };

        const powerField = schema.fields.find((field) => POWER_KEYS.has(field.key));
        const listed = power.get(standKey(stand));
        if (listed) {
          if (needsReupload(listed)) gap.power = "reupload";
        } else {
          const own = powerField ? fileEntries(values[powerField.id])[0] : undefined;
          const named = own ? matchStandFromFilename(own.filename, stands) : null;
          if (!own || (named && standKey(named) !== standKey(stand))) gap.power = "missing";
        }

        const renderField = schema.fields.find((field) => RENDER_KEYS.has(field.key));
        if (renderField) {
          const answer = answers.get(renderField.id);
          gap.render = !answer?.filled;
        }

        if (gapItems(gap).length) gaps.push(gap);
      }

      if (!gaps.length) {
        complete.push(companyName);
        continue;
      }
      if (sent.has(`${TEMPLATE}:live:${DAY}:${vendor.id}`)) {
        alreadySent += 1;
        continue;
      }
      targets.push({ id: vendor.id, companyName, contactName: vendor.contactName.trim(), email, stands: gaps });
    }

    return {
      org: form.organization,
      settings: effectiveSettings(parseStored(form.organization.settings)),
      powerForm,
      total: vendors.length,
      targets,
      excluded,
      complete,
      alreadySent,
    };
  }, { timeout: 180_000, maxWait: 30_000 });

  const { targets } = prepared;
  const missingPower = targets.filter((row) => row.stands.some((gap) => gap.power)).length;
  const missingRender = targets.filter((row) => row.stands.some((gap) => gap.render)).length;
  const missingBoth = targets.filter((row) => row.stands.some((gap) => gap.power) && row.stands.some((gap) => gap.render)).length;
  console.log(JSON.stringify({
    mode: SEND ? "SEND_TO_CONTRACTORS" : "PREVIEW",
    activeContractors: prepared.total,
    toRemind: targets.length,
    missingPower,
    missingRender,
    missingBoth,
    complete: prepared.complete.length,
    alreadySent: prepared.alreadySent,
    excluded: prepared.excluded,
    standsMissingPower: targets.reduce((sum, row) => sum + row.stands.filter((gap) => gap.power).length, 0),
    standsMissingRender: targets.reduce((sum, row) => sum + row.stands.filter((gap) => gap.render).length, 0),
  }, null, 2));

  for (const target of targets) {
    console.log(`\n${target.companyName} <${target.email}>`);
    for (const gap of target.stands) console.log(`  ${gap.standNumber}: ${gapItems(gap).join("; ")}`);
  }

  const sample = targets[0];
  if (!SEND) {
    if (sample) console.log(`\n--- Sample email ---\n${subjectFor(sample)}\n\n${mailBody(sample, prepared.powerForm.id)}\n\n${ACTION_LABEL}: ${actionUrl(sample)}`);
    return;
  }
  if (!sample) {
    console.log("No contractors need this reminder.");
    return;
  }

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const needsPdf = targets.some((row) => row.stands.some((gap) => gap.power));
  const pdf = needsPdf ? await loadBlankPdf(prepared.powerForm.storageKey, prepared.settings) : null;

  let ok = 0;
  const failed: string[] = [];
  for (const [index, target] of targets.entries()) {
    const subject = subjectFor(target);
    const rendered = renderEmail({
      template: TEMPLATE,
      audience: "vendor",
      organizationName: prepared.org.name,
      title: TITLE,
      body: mailBody(target, prepared.powerForm.id),
      actionUrl: actionUrl(target),
      actionLabel: ACTION_LABEL,
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    let providerMessageId: string;
    try {
      const info = await sendGraphMail(graph, {
        to: target.email,
        subject,
        html: rendered.html,
        text: rendered.text,
        fromName: prepared.settings.emailFromName,
        replyTo: prepared.settings.emailFromAddress || graph.sender,
        ...(pdf && target.stands.some((gap) => gap.power) ? { attachments: [{ filename: ATTACHMENT, contentType: "application/pdf", content: pdf }] } : {}),
      });
      providerMessageId = info.providerMessageId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push(`${target.email}: ${message}`);
      console.error(`FAIL → ${target.companyName} <${target.email}>: ${message}`);
      continue;
    }
    ok += 1;
    console.log(`OK → ${target.companyName} <${target.email}>`);
    await recordSent(prepared.org.id, target.email, subject, `${TEMPLATE}:live:${DAY}:${target.id}`, providerMessageId);
    if ((index + 1) % 15 === 0 && index + 1 < targets.length) await sleep(60_000);
  }
  console.log(JSON.stringify({ sent: ok, failed }, null, 2));
  if (failed.length) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
