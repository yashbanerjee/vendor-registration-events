/**
 * One personalized reminder per active contractor listing the documents still missing:
 * Electrical Power Order Form, 3D Renders, Material Specification, and the other
 * mandatory documents on the Mandatory design documents form.
 *
 * Preview:
 *   npx tsx --env-file=.env scripts/send-missing-documents-reminder.ts
 * Test copy only:
 *   npx tsx --env-file=.env scripts/send-missing-documents-reminder.ts --test-to=you@example.com
 * Send to contractors after approval:
 *   npx tsx --env-file=.env scripts/send-missing-documents-reminder.ts --send
 */
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { PrismaClient } from "@prisma/client";
import { fieldAnswers, formSchemaDefinition, looksLikePowerOrderFilename, matchStandFromFilename, normalizeStandKey, withAddressPdfRequirement } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../src/common/active-vendor";
import { fileEntries, revisionValues } from "../src/common/form-baseline";
import { latestDocumentsByAssignmentField, withLatestFileAnswers } from "../src/common/latest-files";
import { verifiedDesignDocuments } from "../src/documents/verified-designs";
import { graphMailFromSettings, sendGraphMail } from "../src/jobs/graph-mail";
import { EMAIL_LOGO_PATH, publicAssetUrl, renderEmail } from "../src/jobs/email-templates";
import { powerUploadHistory, type FormUpload, type UploadHistory } from "../src/packets/power-upload-history";
import { effectiveSettings, parseStored } from "../src/platform/org-settings";
import type { Tx } from "../src/prisma/prisma.service";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const SEND = process.argv.includes("--send");
const TEST_TO = (process.argv.find((arg) => arg.startsWith("--test-to="))?.slice("--test-to=".length) || "").trim().toLowerCase();
const PUBLIC_ORIGIN = "https://iktva.raa-controldeck.com";
const FORM_NAME = "Mandatory design documents";
const TEMPLATE = "missing-documents-reminder";
const SUBJECT = "Action required: Outstanding mandatory documents – iktva 2027";
const TITLE = "Outstanding mandatory documents";
const ACTION_LABEL = "Open contractor portal";
const ATTACHMENT = "Electrical_Power_Supply_Order_Form.pdf";
const POWER_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);
const RENDER_KEYS = new Set(["renders_3d", "files_7"]);
const FILE_TYPES = new Set(["file", "files", "image", "reupload"]);
const UNSENT_FORM = new Set(["INVITED", "IN_PROGRESS", "EXPIRED"]);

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
  documents: string[];
  corrections: string[];
  unsent: boolean;
};
type Target = {
  id: string;
  companyName: string;
  email: string;
  stands: StandGap[];
  material: "" | "missing" | "reupload";
  materialNote: string;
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

/** Same per-stand mapping the admin Power Orders list uses. */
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
    ...gap.documents,
    ...gap.corrections.map((label) => `${label} (correction requested)`),
  ];
}

function mailBody(target: Target, powerFormId: string) {
  const parts = [
    `Dear ${target.companyName},`,
    "Our records show that some mandatory documents for iktva 2027 are still outstanding. Please submit the items listed below as soon as possible.",
  ];
  for (const gap of target.stands) {
    const lines = [`Stand ${standLabel(gap)}:`, ...gapItems(gap).map((item) => `• ${item}`)];
    if (target.stands.length > 1) lines.push(`Open this stand form: ${PUBLIC_ORIGIN}/vendor/assignments/${gap.assignmentId}`);
    parts.push(lines.join("\n"));
  }
  if (target.material) {
    const lines = [
      target.material === "reupload"
        ? "Material Specification:\n• Please upload your Material Specification sheet again."
        : "Material Specification:\n• Please upload a Material Specification sheet (PDF) listing all materials used in the construction and finishing of your stand.",
    ];
    if (target.material === "reupload" && target.materialNote) lines.push(target.materialNote);
    lines.push(`Upload it here: ${PUBLIC_ORIGIN}/vendor?material=1`);
    parts.push(lines.join("\n"));
  }
  if (target.stands.some((gap) => gap.power)) {
    parts.push(
      `The blank Electrical Power Supply Order Form is attached. Fill it in for each stand listed, then upload the completed PDF on that stand's form or here:\n${PUBLIC_ORIGIN}/vendor?pdf=${powerFormId}`,
    );
  }
  if (target.stands.length) {
    parts.push(
      "You can download any other blank forms from your stand form on the contractor portal. Upload each completed document in its field and press Submit.",
    );
  }
  parts.push("Thank you.\n\nExhibition Administration Team\niktva 2027");
  return parts.join("\n\n");
}

function actionUrl(target: Target) {
  if (target.material && !target.stands.length) return `${PUBLIC_ORIGIN}/vendor?material=1`;
  if (!target.material && target.stands.length === 1) return `${PUBLIC_ORIGIN}/vendor/assignments/${target.stands[0]!.assignmentId}`;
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
  if (SEND && TEST_TO) throw new Error("Use either --test-to=... or --send, not both.");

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
    const renderFieldIds = [...new Set([...schemas.values()].flatMap((schema) => schema.fields.filter((field) => RENDER_KEYS.has(field.key)).map((field) => field.id)))];
    const approvedDesigns = new Set((await verifiedDesignDocuments(tx, organizationId, renderFieldIds)).map((row) => row.assignmentId).filter(Boolean));

    const vendors = await tx.vendor.findMany({
      where: { organizationId, ...ACTIVE_CONTRACTOR },
      orderBy: { companyName: "asc" },
      select: {
        id: true,
        companyName: true,
        email: true,
        standNumber: true,
        sponsorCompanyName: true,
        stands: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { standNumber: true, sponsorCompanyName: true } },
        materialSpecification: { select: { status: true, storageKey: true, filename: true, adminNote: true } },
        pdfReturns: { where: { exhibitionFormId: powerForm.id }, include: { files: true } },
        assignments: {
          where: { status: { not: "REVOKED" }, formVersion: { templateId: form.id }, exhibition: { status: { not: "ARCHIVED" } } },
          orderBy: { vendorStand: { sortOrder: "asc" } },
          select: {
            id: true,
            status: true,
            formVersionId: true,
            vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
            submission: {
              select: {
                revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } },
                corrections: { where: { status: "OPEN" }, orderBy: { createdAt: "desc" }, take: 1, select: { createdAt: true, fields: { select: { fieldId: true } } } },
              },
            },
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
        where: { organizationId, template: TEMPLATE, status: "SENT", idempotencyKey: { startsWith: `${TEMPLATE}:live:` } },
        select: { idempotencyKey: true },
      })).map((row) => row.idempotencyKey),
    );

    const targets: Target[] = [];
    const excluded: string[] = [];
    const complete: string[] = [];
    const unsentOnly: string[] = [];
    let alreadySent = 0;

    for (const vendor of vendors) {
      const companyName = vendor.companyName.trim();
      const email = vendor.email.trim().toLowerCase();
      if (!vendor.assignments.length || !email.includes("@")) {
        excluded.push(`${companyName} <${email}>`);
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
        const published = schemas.get(assignment.formVersionId)!;
        const stand = assignment.vendorStand ?? stands[0] ?? { standNumber: "", sponsorCompanyName: "" };
        const schema = withAddressPdfRequirement(published, [stand.standNumber]);
        const values = withLatestFileAnswers(schema, revisionValues(assignment.submission?.revisions[0]?.data), latestFiles, assignment.id);
        const answers = new Map(fieldAnswers(schema, values).map((answer) => [answer.id, answer] as const));
        const correction = assignment.status === "CORRECTION_REQUESTED" ? assignment.submission?.corrections[0] : undefined;
        const corrected = new Set(correction?.fields.map((field) => field.fieldId) ?? []);

        const gap: StandGap = {
          assignmentId: assignment.id,
          standNumber: stand.standNumber.trim(),
          sponsorCompanyName: stand.sponsorCompanyName.trim(),
          power: "",
          render: false,
          documents: [],
          corrections: [],
          unsent: UNSENT_FORM.has(assignment.status),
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

        const sectionOrder = new Map(schema.sections.map((section) => [section.id, section.order] as const));
        const ordered = [...schema.fields].sort((a, b) => (sectionOrder.get(a.sectionId) ?? 0) - (sectionOrder.get(b.sectionId) ?? 0) || a.order - b.order);
        for (const field of ordered) {
          const answer = answers.get(field.id);
          if (!answer?.required || POWER_KEYS.has(field.key)) continue;
          if (!FILE_TYPES.has(field.type) && field.key !== "national_address") continue;
          const label = field.key === "vehicle_access_pass_form"
            ? "Vehicle Access Pass Form (new format, with the delivery date and time for each vehicle)"
            : field.label.trim();
          if (!answer.filled) {
            if (RENDER_KEYS.has(field.key)) gap.render = !approvedDesigns.has(assignment.id);
            else gap.documents.push(label);
            continue;
          }
          if (correction && corrected.has(field.id) && FILE_TYPES.has(field.type)) {
            const latest = latestFiles.get(`${assignment.id}:${field.id}`);
            if (!latest || latest.createdAt <= correction.createdAt) gap.corrections.push(label);
          }
        }

        if (gapItems(gap).length) gaps.push(gap);
        else if (gap.unsent) unsentOnly.push(`${gap.standNumber} ${companyName}`);
      }

      const spec = vendor.materialSpecification;
      const material: Target["material"] = spec?.status === "REUPLOAD" ? "reupload" : spec?.storageKey || spec?.filename ? "" : "missing";
      if (!gaps.length && !material) {
        complete.push(companyName);
        continue;
      }
      if (sent.has(`${TEMPLATE}:live:${vendor.id}`)) {
        alreadySent += 1;
        continue;
      }
      targets.push({ id: vendor.id, companyName, email, stands: gaps, material, materialNote: spec?.adminNote.trim() || "" });
    }

    return {
      org: form.organization,
      settings: effectiveSettings(parseStored(form.organization.settings)),
      powerForm,
      total: vendors.length,
      targets,
      excluded,
      complete,
      unsentOnly,
      alreadySent,
    };
  }, { timeout: 180_000, maxWait: 30_000 });

  const { targets } = prepared;
  const counts: Record<string, number> = {};
  for (const target of targets) {
    for (const gap of target.stands) {
      for (const item of gapItems(gap)) counts[item] = (counts[item] || 0) + 1;
    }
  }
  console.log(JSON.stringify({
    mode: SEND ? "SEND_TO_CONTRACTORS" : TEST_TO ? `TEST_ONLY -> ${TEST_TO}` : "PREVIEW",
    activeContractors: prepared.total,
    toRemind: targets.length,
    complete: prepared.complete.length,
    alreadySent: prepared.alreadySent,
    excluded: prepared.excluded,
    standsMissing: counts,
    contractorsMissingMaterial: targets.filter((row) => row.material).length,
    contractorsNeedingPowerPdf: targets.filter((row) => row.stands.some((gap) => gap.power)).length,
    unsentFormsWithAllDocuments: prepared.unsentOnly,
  }, null, 2));

  const sample = [...targets].sort((a, b) => score(b) - score(a))[0];
  if (!SEND && !TEST_TO) {
    for (const target of targets) {
      console.log(`\n${target.companyName} <${target.email}>${target.material ? ` [material ${target.material}]` : ""}`);
      for (const gap of target.stands) console.log(`  ${gap.standNumber}: ${gapItems(gap).join("; ")}`);
    }
    if (sample) console.log(`\n--- Sample email ---\n${SUBJECT}\n\n${mailBody(sample, prepared.powerForm.id)}\n\n${ACTION_LABEL}: ${actionUrl(sample)}`);
    return;
  }
  if (!sample) {
    console.log("No contractors need this reminder.");
    return;
  }

  const graph = graphMailFromSettings(prepared.settings);
  if (!graph) throw new Error("Microsoft Graph is not configured.");
  const logo = publicAssetUrl(PUBLIC_ORIGIN, EMAIL_LOGO_PATH);
  const pdf = await loadBlankPdf(prepared.powerForm.storageKey, prepared.settings);

  const queue = SEND ? targets : [sample];
  let ok = 0;
  const failed: string[] = [];
  for (const [index, target] of queue.entries()) {
    const to = SEND ? target.email : TEST_TO;
    const subject = SEND ? SUBJECT : `[TEST] ${SUBJECT}`;
    const note = SEND
      ? ""
      : `\n\n---\nTEST COPY ONLY. This sample uses ${target.companyName}'s outstanding items. ${targets.length} contractors are ready to receive their own list. No contractor has been emailed yet.`;
    const rendered = renderEmail({
      template: TEMPLATE,
      audience: "vendor",
      organizationName: prepared.org.name,
      title: TITLE,
      body: `${mailBody(target, prepared.powerForm.id)}${note}`,
      actionUrl: actionUrl(target),
      actionLabel: ACTION_LABEL,
      fromAddress: graph.sender,
      logoUrl: logo,
    });
    let providerMessageId: string;
    try {
      const info = await sendGraphMail(graph, {
        to,
        subject,
        html: rendered.html,
        text: rendered.text,
        fromName: prepared.settings.emailFromName,
        replyTo: prepared.settings.emailFromAddress || graph.sender,
        ...(target.stands.some((gap) => gap.power) ? { attachments: [{ filename: ATTACHMENT, contentType: "application/pdf", content: pdf }] } : {}),
      });
      providerMessageId = info.providerMessageId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push(`${to}: ${message}`);
      console.error(`FAIL → ${target.companyName} <${to}>: ${message}`);
      continue;
    }
    ok += 1;
    console.log(`OK → ${target.companyName} <${to}>`);
    await recordSent(prepared.org.id, to, subject, SEND ? `${TEMPLATE}:live:${target.id}` : `${TEMPLATE}:test:${Date.now()}`, providerMessageId);
    if ((index + 1) % 15 === 0 && index + 1 < queue.length) await sleep(60_000);
  }
  console.log(JSON.stringify({ sent: ok, failed }, null, 2));
  if (failed.length) process.exitCode = 1;
}

function score(target: Target) {
  return (
    (target.stands.some((gap) => gap.power) ? 4 : 0) +
    (target.stands.some((gap) => gap.render) ? 4 : 0) +
    (target.material ? 4 : 0) +
    (target.stands.some((gap) => gap.documents.length) ? 2 : 0) +
    (target.stands.length === 1 ? 1 : 0)
  );
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
