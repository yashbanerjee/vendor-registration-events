/**
 * Excel: contractors who have not submitted the main form,
 * and/or who have provided a power requirement (PDF packet or in-form upload).
 *
 *   npx tsx --env-file=.env scripts/export-not-submitted-with-power.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { PrismaClient } from "@prisma/client";
import { formSchemaDefinition } from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const POWER_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);
const POWER_ORDER_NAME = /electric(al)?\s+power(\s+supply)?\s+order/i;
const NOT_SUBMITTED = new Set(["INVITED", "IN_PROGRESS"]);
const SUBMITTED = new Set([
  "SUBMITTED_PENDING_REVIEW",
  "RESUBMITTED_PENDING_REVIEW",
  "CORRECTION_REQUESTED",
  "APPROVED",
  "REJECTED",
]);

type StandPair = { standNumber: string; sponsorCompanyName: string };

type Row = {
  vendorId: string;
  reference: string;
  companyName: string;
  contactName: string;
  email: string;
  phone: string;
  standNumber: string;
  sponsorCompanyName: string;
  formStatus: string;
  exhibition: string;
  powerSource: string;
  powerFilename: string;
  powerUploadedAt: string;
};

function hasUpload(value: unknown): boolean {
  if (!value) return false;
  if (Array.isArray(value)) return value.some(hasUpload);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    if (typeof record.documentId === "string" && record.documentId) return true;
    return Object.values(record).some(hasUpload);
  }
  return false;
}

function standsFor(vendor: {
  standNumber: string;
  sponsorCompanyName: string;
  stands: StandPair[];
}): StandPair[] {
  if (vendor.stands.length) {
    return vendor.stands.map((stand) => ({
      standNumber: stand.standNumber || "",
      sponsorCompanyName: stand.sponsorCompanyName || "",
    }));
  }
  const stands = (vendor.standNumber || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  const sponsors = (vendor.sponsorCompanyName || "")
    .split(/[;,]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (!stands.length) {
    return [{ standNumber: "", sponsorCompanyName: sponsors[0] || "" }];
  }
  return stands.map((standNumber, index) => ({
    standNumber,
    sponsorCompanyName: sponsors[index] ?? sponsors[0] ?? "",
  }));
}

function fmtDate(value: Date | null | undefined) {
  if (!value) return "";
  return value.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function statusLabel(code: string) {
  const map: Record<string, string> = {
    INVITED: "Invited (not started)",
    IN_PROGRESS: "Started — incomplete",
    NOT_ASSIGNED: "No form assigned",
    SUBMITTED_PENDING_REVIEW: "Submitted",
    RESUBMITTED_PENDING_REVIEW: "Resubmitted",
    CORRECTION_REQUESTED: "Needs changes",
    APPROVED: "Approved",
    REJECTED: "Rejected",
  };
  return map[code] ?? code;
}

function writeSheet(workbook: ExcelJS.Workbook, name: string, rows: Row[]) {
  const sheet = workbook.addWorksheet(name);
  const headers = [
    "Contractor company name",
    "Contractor name",
    "Email",
    "Mobile number",
    "Stand number",
    "Sponsor name",
    "Status",
    "Reference",
    "Exhibition",
    "Power requirement source",
    "Power file",
    "Power uploaded at",
  ];
  sheet.addRow(headers);
  const header = sheet.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0F2C59" } };
  header.height = 24;
  for (const row of rows) {
    sheet.addRow([
      row.companyName,
      row.contactName,
      row.email,
      row.phone,
      row.standNumber,
      row.sponsorCompanyName,
      statusLabel(row.formStatus),
      row.reference,
      row.exhibition,
      row.powerSource,
      row.powerFilename,
      row.powerUploadedAt,
    ]);
  }
  sheet.columns.forEach((column, index) => {
    let longest = headers[index]!.length;
    for (const row of rows) {
      const values = [
        row.companyName,
        row.contactName,
        row.email,
        row.phone,
        row.standNumber,
        row.sponsorCompanyName,
        statusLabel(row.formStatus),
        row.reference,
        row.exhibition,
        row.powerSource,
        row.powerFilename,
        row.powerUploadedAt,
      ];
      longest = Math.max(longest, String(values[index] ?? "").length);
    }
    column.width = Math.min(42, Math.max(14, longest + 2));
  });
  sheet.views = [{ state: "frozen", ySplit: 1 }];
  sheet.autoFilter = {
    from: { row: 1, column: 1 },
    to: { row: 1, column: headers.length },
  };
}

async function main() {
  const data = await prisma.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;
      const org = await tx.organization.findFirst({
        orderBy: { createdAt: "asc" },
        select: { id: true, name: true },
      });
      if (!org) throw new Error("No organization found.");

      const vendors = await tx.vendor.findMany({
        where: {
          organizationId: org.id,
          archivedAt: null,
          hidden: false,
          status: { in: ["ACTIVE", "INVITED"] },
        },
        orderBy: [{ companyName: "asc" }, { contactName: "asc" }],
        select: {
          id: true,
          reference: true,
          companyName: true,
          contactName: true,
          email: true,
          phone: true,
          standNumber: true,
          sponsorCompanyName: true,
          stands: {
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { standNumber: true, sponsorCompanyName: true },
          },
        },
      });

      const assignments = await tx.formAssignment.findMany({
        where: {
          organizationId: org.id,
          vendor: { archivedAt: null, hidden: false },
          status: { not: "REVOKED" },
          exhibition: { status: { not: "ARCHIVED" } },
        },
        select: {
          id: true,
          vendorId: true,
          status: true,
          updatedAt: true,
          vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
          exhibition: { select: { name: true } },
          formVersion: { select: { schema: true, template: { select: { name: true } } } },
          submission: {
            select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } },
          },
        },
        orderBy: [{ updatedAt: "desc" }],
      });

      const powerForms = await tx.exhibitionForm.findMany({
        where: {
          organizationId: org.id,
          exhibition: { status: { not: "ARCHIVED" } },
        },
        select: { id: true, name: true },
      });
      const powerFormIds = powerForms.filter((form) => POWER_ORDER_NAME.test(form.name)).map((form) => form.id);

      const returns = powerFormIds.length
        ? await tx.exhibitionFormReturn.findMany({
            where: {
              organizationId: org.id,
              exhibitionFormId: { in: powerFormIds },
            },
            select: {
              vendorId: true,
              status: true,
              storageKey: true,
              filename: true,
              uploadedAt: true,
              updatedAt: true,
              files: { select: { storageKey: true, filename: true, createdAt: true } },
            },
          })
        : [];

      return { org, vendors, assignments, returns };
    },
    { timeout: 180_000 },
  );

  const assignmentsByVendor = new Map<string, typeof data.assignments>();
  for (const row of data.assignments) {
    const list = assignmentsByVendor.get(row.vendorId) ?? [];
    list.push(row);
    assignmentsByVendor.set(row.vendorId, list);
  }

  type PowerInfo = { source: string; filename: string; uploadedAt: string };
  const powerByVendor = new Map<string, PowerInfo>();

  for (const row of data.returns) {
    const child = row.files.find((file) => Boolean(file.storageKey && file.filename));
    const hasReturnFile = Boolean(row.storageKey && row.filename);
    if (!hasReturnFile && !child && row.status !== "SUBMITTED") continue;
    const filename = row.filename || child?.filename || "";
    const uploadedAt = fmtDate(row.uploadedAt || child?.createdAt || row.updatedAt);
    const existing = powerByVendor.get(row.vendorId);
    if (!existing) {
      powerByVendor.set(row.vendorId, {
        source: "Power Orders PDF",
        filename,
        uploadedAt,
      });
    }
  }

  for (const row of data.assignments) {
    const parsed = formSchemaDefinition.safeParse(row.formVersion.schema);
    if (!parsed.success) continue;
    const fieldIds = parsed.data.fields.filter((field) => POWER_KEYS.has(field.key)).map((field) => field.id);
    if (!fieldIds.length) continue;
    const raw = row.submission?.revisions[0]?.data;
    const values = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    if (!fieldIds.some((id) => hasUpload(values[id]))) continue;
    const existing = powerByVendor.get(row.vendorId);
    if (!existing) {
      powerByVendor.set(row.vendorId, {
        source: "Main form electrical upload",
        filename: "",
        uploadedAt: fmtDate(row.updatedAt),
      });
    } else if (existing.source === "Power Orders PDF") {
      // Keep PDF as primary; note form field also present via source text if needed later.
    }
  }

  function formStateForVendor(vendorId: string): { formStatus: string; exhibition: string; stand?: StandPair | null } {
    const list = assignmentsByVendor.get(vendorId) ?? [];
    if (!list.length) return { formStatus: "NOT_ASSIGNED", exhibition: "", stand: null };
    const open = list.find((row) => NOT_SUBMITTED.has(row.status));
    if (open) {
      return {
        formStatus: open.status,
        exhibition: open.exhibition.name,
        stand: open.vendorStand,
      };
    }
    const submitted = list.find((row) => SUBMITTED.has(row.status));
    if (submitted) {
      return {
        formStatus: submitted.status,
        exhibition: submitted.exhibition.name,
        stand: submitted.vendorStand,
      };
    }
    const first = list[0]!;
    return {
      formStatus: first.status,
      exhibition: first.exhibition.name,
      stand: first.vendorStand,
    };
  }

  function expandVendor(vendor: (typeof data.vendors)[number], formStatus: string, exhibition: string, power?: PowerInfo | null, preferredStand?: StandPair | null): Row[] {
    const pairs =
      preferredStand && (preferredStand.standNumber || preferredStand.sponsorCompanyName)
        ? [preferredStand]
        : standsFor(vendor);
    return pairs.map((stand) => ({
      vendorId: vendor.id,
      reference: vendor.reference,
      companyName: vendor.companyName,
      contactName: vendor.contactName,
      email: vendor.email,
      phone: vendor.phone,
      standNumber: stand.standNumber,
      sponsorCompanyName: stand.sponsorCompanyName,
      formStatus,
      exhibition,
      powerSource: power?.source || "",
      powerFilename: power?.filename || "",
      powerUploadedAt: power?.uploadedAt || "",
    }));
  }

  const notSubmittedFormRows: Row[] = [];
  const notSubmittedPowerRows: Row[] = [];

  for (const vendor of data.vendors) {
    const form = formStateForVendor(vendor.id);
    const notSubmittedForm = NOT_SUBMITTED.has(form.formStatus) || form.formStatus === "NOT_ASSIGNED";
    const power = powerByVendor.get(vendor.id) ?? null;
    const notSubmittedPower = !power;

    if (notSubmittedForm) {
      notSubmittedFormRows.push(...expandVendor(vendor, form.formStatus, form.exhibition, power, form.stand));
    }
    if (notSubmittedPower) {
      notSubmittedPowerRows.push(...expandVendor(vendor, form.formStatus, form.exhibition, null, form.stand));
    }
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Contractor portal";
  workbook.created = new Date();
  writeSheet(workbook, "Not submitted power requirement", notSubmittedPowerRows);
  writeSheet(workbook, "Not submitted form", notSubmittedFormRows);

  const stamp = new Date().toISOString().slice(0, 10);
  const outPath = path.join(os.homedir(), "Downloads", `not-submitted-form-and-power-${stamp}.xlsx`);
  await workbook.xlsx.writeFile(outPath);

  console.log(
    JSON.stringify(
      {
        organization: data.org.name,
        output: outPath,
        notSubmittedPowerRequirement: notSubmittedPowerRows.length,
        notSubmittedForm: notSubmittedFormRows.length,
        vendorsWithPower: powerByVendor.size,
      },
      null,
      2,
    ),
  );

  if (!fs.existsSync(outPath)) throw new Error(`Failed to write ${outPath}`);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
