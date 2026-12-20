/**
 * Styled Excel: contractors who submitted the electric requirement form
 * but have not uploaded the electric grid.
 *
 *   npx tsx --env-file=.env scripts/export-power-without-grid.ts
 */
import os from "node:os";
import path from "node:path";
import ExcelJS from "exceljs";
import { PrismaClient } from "@prisma/client";
import {
  filenameMentionsStand,
  formSchemaDefinition,
  matchStandFromFilename,
  normalizeStandKey,
} from "@vmp/shared";

const databaseUrl = `${(process.env.DATABASE_URL ?? "").split("?")[0]}?connect_timeout=90&pool_timeout=90&connection_limit=1`;
const prisma = new PrismaClient({ datasources: { db: { url: databaseUrl } } });

const COLORS = {
  navy: "0F2C59",
  teal: "0D7377",
  accent: "14919B",
  white: "FFFFFF",
  ink: "1A2332",
  muted: "5B6B7C",
  border: "D7DEE8",
  zebra: "EEF3F8",
};

const POWER_KEYS = new Set(["electrical_power_order_form", "electrical_order_form"]);
const GRID_KEYS = new Set(["electrical_layout"]);
const POWER_ORDER_NAME = /electric(al)?\s+power(\s+supply)?\s+order/i;

type StandPair = { standNumber: string; sponsorCompanyName: string };
type Row = {
  companyName: string;
  contactName: string;
  email: string;
  phone: string;
  standNumber: string;
  sponsor: string;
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
  return [
    {
      standNumber: vendor.standNumber || "",
      sponsorCompanyName: vendor.sponsorCompanyName || "",
    },
  ];
}

function fmtDate(value: Date) {
  return value.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function applyHeaderRow(sheet: ExcelJS.Worksheet, rowNumber: number, columns: number) {
  const row = sheet.getRow(rowNumber);
  row.height = 28;
  for (let col = 1; col <= columns; col += 1) {
    const cell = row.getCell(col);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.navy } };
    cell.font = { name: "Calibri", size: 11, bold: true, color: { argb: COLORS.white } };
    cell.alignment = { vertical: "middle", horizontal: "left", wrapText: true };
    cell.border = { bottom: { style: "thin", color: { argb: COLORS.accent } } };
  }
}

function styleDataRow(row: ExcelJS.Row, columns: number, zebra: boolean) {
  row.height = 22;
  for (let col = 1; col <= columns; col += 1) {
    const cell = row.getCell(col);
    cell.font = { name: "Calibri", size: 10, color: { argb: COLORS.ink } };
    cell.alignment = { vertical: "middle", wrapText: true };
    if (zebra) {
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.zebra } };
    }
    cell.border = { bottom: { style: "hair", color: { argb: COLORS.border } } };
  }
}

function addTitleBlock(sheet: ExcelJS.Worksheet, title: string, subtitle: string, columns: number) {
  sheet.mergeCells(1, 1, 1, columns);
  const titleCell = sheet.getCell(1, 1);
  titleCell.value = title;
  titleCell.font = { name: "Calibri", size: 18, bold: true, color: { argb: COLORS.navy } };
  titleCell.alignment = { vertical: "middle", horizontal: "left" };
  sheet.getRow(1).height = 32;

  sheet.mergeCells(2, 1, 2, columns);
  const sub = sheet.getCell(2, 1);
  sub.value = subtitle;
  sub.font = { name: "Calibri", size: 10, color: { argb: COLORS.muted } };
  sub.alignment = { vertical: "middle" };
  sheet.getRow(2).height = 18;

  for (let col = 1; col <= columns; col += 1) {
    sheet.getCell(3, col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.accent } };
  }
  sheet.getRow(3).height = 4;
}

async function loadRows() {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.bypass_rls', 'on', true)`;

    const org = await tx.organization.findFirst({
      orderBy: { createdAt: "asc" },
      select: { name: true },
    });

    const vendors = await tx.vendor.findMany({
      where: { archivedAt: null, hidden: false },
      select: {
        id: true,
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

    const versions = await tx.formVersion.findMany({ select: { schema: true } });
    const powerFieldIds = new Set<string>();
    const gridFieldIds = new Set<string>();
    for (const version of versions) {
      const parsed = formSchemaDefinition.safeParse(version.schema);
      if (!parsed.success) continue;
      for (const field of parsed.data.fields) {
        if (POWER_KEYS.has(field.key)) powerFieldIds.add(field.id);
        if (GRID_KEYS.has(field.key)) gridFieldIds.add(field.id);
      }
    }

    const assignments = await tx.formAssignment.findMany({
      where: { vendor: { archivedAt: null, hidden: false }, status: { not: "REVOKED" } },
      select: {
        vendorId: true,
        vendorStand: { select: { standNumber: true, sponsorCompanyName: true } },
        formVersion: { select: { schema: true } },
        submission: {
          select: { revisions: { orderBy: { revisionNumber: "desc" }, take: 1, select: { data: true } } },
        },
      },
    });

    const powerForms = await tx.exhibitionForm.findMany({ select: { id: true, name: true } });
    const powerFormIds = powerForms.filter((form) => POWER_ORDER_NAME.test(form.name)).map((form) => form.id);
    const returns = powerFormIds.length
      ? await tx.exhibitionFormReturn.findMany({
          where: { exhibitionFormId: { in: powerFormIds } },
          select: {
            vendorId: true,
            filename: true,
            storageKey: true,
            files: {
              where: { storageKey: { not: "" }, filename: { not: "" } },
              select: { filename: true, name: true },
            },
          },
        })
      : [];

    const powerDocs = powerFieldIds.size
      ? await tx.document.findMany({
          where: {
            deletedAt: null,
            status: "AVAILABLE",
            fieldId: { in: [...powerFieldIds] },
            vendor: { archivedAt: null, hidden: false },
          },
          select: { vendorId: true, assignmentId: true },
        })
      : [];

    const gridDocs = gridFieldIds.size
      ? await tx.document.findMany({
          where: {
            deletedAt: null,
            status: "AVAILABLE",
            fieldId: { in: [...gridFieldIds] },
            vendor: { archivedAt: null, hidden: false },
          },
          select: { vendorId: true },
        })
      : [];

    const hasGrid = new Set(gridDocs.map((doc) => doc.vendorId));
    for (const assignment of assignments) {
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const gridField = parsed.success
        ? parsed.data.fields.find((field) => GRID_KEYS.has(field.key))
        : undefined;
      const data = assignment.submission?.revisions[0]?.data;
      const values =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      if (gridField && hasUpload(values[gridField.id])) hasGrid.add(assignment.vendorId);
    }

    const vendorById = new Map(vendors.map((vendor) => [vendor.id, vendor]));
    const powerStands = new Map<string, Set<string>>();
    const unmatchedPower = new Set<string>();

    function markStand(vendorId: string, standNumber: string) {
      const set = powerStands.get(vendorId) ?? new Set<string>();
      set.add(normalizeStandKey(standNumber));
      powerStands.set(vendorId, set);
    }

    for (const row of returns) {
      const vendor = vendorById.get(row.vendorId);
      if (!vendor) continue;
      const stands = standsFor(vendor);
      const names = [
        ...(row.filename && row.storageKey ? [row.filename] : []),
        ...row.files.flatMap((file) => [file.filename, file.name || ""]),
      ].filter(Boolean);
      if (!names.length) continue;
      let matchedAny = false;
      for (const name of names) {
        const matched = matchStandFromFilename(name, stands);
        if (matched?.standNumber) {
          markStand(row.vendorId, matched.standNumber);
          matchedAny = true;
        }
      }
      if (!matchedAny) unmatchedPower.add(row.vendorId);
    }

    for (const assignment of assignments) {
      const vendor = vendorById.get(assignment.vendorId);
      if (!vendor) continue;
      const parsed = formSchemaDefinition.safeParse(assignment.formVersion.schema);
      const powerField = parsed.success
        ? parsed.data.fields.find((field) => POWER_KEYS.has(field.key))
        : undefined;
      const data = assignment.submission?.revisions[0]?.data;
      const values =
        data && typeof data === "object" && !Array.isArray(data)
          ? (data as Record<string, unknown>)
          : {};
      if (!powerField || !hasUpload(values[powerField.id])) continue;
      const answer = values[powerField.id];
      const filename =
        answer && typeof answer === "object" && !Array.isArray(answer)
          ? String((answer as { filename?: string }).filename || "")
          : "";
      const standNumber = assignment.vendorStand?.standNumber || "";
      // Count the stand only when the uploaded power file belongs to that stand.
      if (standNumber && filename && filenameMentionsStand(filename, standNumber)) {
        markStand(assignment.vendorId, standNumber);
        continue;
      }
      const matched = filename ? matchStandFromFilename(filename, standsFor(vendor)) : null;
      if (matched?.standNumber) markStand(assignment.vendorId, matched.standNumber);
      else if (!standNumber) unmatchedPower.add(assignment.vendorId);
    }

    for (const doc of powerDocs) unmatchedPower.add(doc.vendorId);

    const rows: Row[] = [];
    for (const vendor of vendors) {
      const matched = powerStands.get(vendor.id);
      const hasPower = Boolean(matched?.size) || unmatchedPower.has(vendor.id);
      if (!hasPower || hasGrid.has(vendor.id)) continue;
      const stands = standsFor(vendor);
      const selected = matched?.size
        ? stands.filter((stand) => matched.has(normalizeStandKey(stand.standNumber)))
        : stands.length === 1
          ? stands
          : [];
      for (const stand of selected) {
        rows.push({
          companyName: vendor.companyName,
          contactName: vendor.contactName,
          email: vendor.email,
          phone: vendor.phone,
          standNumber: stand.standNumber,
          sponsor: stand.sponsorCompanyName,
        });
      }
    }

    rows.sort(
      (a, b) => a.companyName.localeCompare(b.companyName) || a.standNumber.localeCompare(b.standNumber),
    );
    return { orgName: org?.name || "iktva 2027", rows };
  });
}

async function main() {
  const generatedAt = new Date();
  const data = await loadRows();
  const unique = new Set(data.rows.map((row) => row.email.toLowerCase())).size;

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "Vendor Registration";
  workbook.created = generatedAt;

  const sheet = workbook.addWorksheet("Power without grid");
  const headers = [
    "#",
    "Contractor company name",
    "Contractor name",
    "Email",
    "Mobile number",
    "Stand number",
    "Sponsor / exhibitor",
  ];
  addTitleBlock(
    sheet,
    `${data.orgName} — Electric requirement submitted, electric grid missing`,
    `Generated ${fmtDate(generatedAt)} · ${unique} contractors · ${data.rows.length} stands`,
    headers.length,
  );
  sheet.getRow(4).values = headers;
  applyHeaderRow(sheet, 4, headers.length);
  sheet.views = [{ state: "frozen", ySplit: 4 }];

  data.rows.forEach((item, index) => {
    const row = sheet.getRow(5 + index);
    row.values = [
      index + 1,
      item.companyName,
      item.contactName,
      item.email,
      item.phone,
      item.standNumber,
      item.sponsor,
    ];
    styleDataRow(row, headers.length, index % 2 === 1);
  });

  [6, 38, 26, 32, 18, 14, 36].forEach((width, index) => {
    sheet.getColumn(index + 1).width = width;
  });

  const outPath = path.join(os.homedir(), "Downloads", "IKTVA27-Power-Submitted-Grid-Missing.xlsx");
  try {
    await workbook.xlsx.writeFile(outPath);
  } catch {
    const stamp = generatedAt.toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const fallback = path.join(os.homedir(), "Downloads", `IKTVA27-Power-Submitted-Grid-Missing-${stamp}.xlsx`);
    await workbook.xlsx.writeFile(fallback);
    console.log(JSON.stringify({ ok: true, path: fallback, contractors: unique, stands: data.rows.length, rows: data.rows }, null, 2));
    return;
  }
  console.log(JSON.stringify({ ok: true, path: outPath, contractors: unique, stands: data.rows.length, rows: data.rows }, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
