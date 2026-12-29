import ExcelJS from "exceljs";
import { formSchemaDefinition, normalizeStandKey } from "@vmp/shared";
import { ACTIVE_CONTRACTOR } from "../common/active-vendor";
import type { Tx } from "../prisma/prisma.service";

const COLORS = {
  navy: "0F2C59",
  teal: "14919B",
  white: "FFFFFF",
  ink: "1A2332",
  muted: "5B6B7C",
  line: "D7DEE8",
  zebra: "F4F7FB",
  green: "166534",
  greenBg: "DCFCE7",
  red: "991B1B",
  redBg: "FEE2E2",
  summaryBg: "E8F4F4",
};

const FILE_KEYS = {
  power: ["electrical_power_order_form", "electrical_order_form"],
  grid: ["electrical_layout"],
  vat: ["vat_certificate"],
  commercial: ["commercial_registration"],
  internet: ["internet_order_form", "reupload_16"],
  render: ["renders_3d", "files_7"],
  bond: ["performance_bond_form", "reupload_25"],
} as const;

const FILE_LABELS: Record<keyof typeof FILE_KEYS, RegExp> = {
  power: /electrical power (supply )?order|power order form/i,
  grid: /electrical grid/i,
  vat: /^vat\b/i,
  commercial: /commercial registration/i,
  internet: /internet/i,
  render: /3d render/i,
  bond: /performance bond|stand bond/i,
};

const HEADERS = [
  "Contractor company name",
  "Contractor name",
  "Email",
  "Mobile number",
  "Stand number",
  "Sponsor name",
  "Electric Power order",
  "Electric Grid",
  "VAT",
  "National address",
  "Commercial Registration",
  "Freight",
  "Internet Requirement form",
  "3D Render",
  "Material Specification",
  "Stand Bond",
] as const;

const COLUMN_WIDTHS = [34, 18, 30, 16, 12, 28, 12, 11, 8, 12, 14, 10, 14, 11, 13, 11];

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

function hasText(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

function fmtDate(value: Date) {
  return value.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function paintYesNo(cell: ExcelJS.Cell, yes: boolean) {
  cell.value = yes ? "Yes" : "No";
  cell.alignment = { vertical: "middle", horizontal: "center" };
  cell.font = { name: "Calibri", size: 10, bold: true, color: { argb: yes ? COLORS.green : COLORS.red } };
  cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: yes ? COLORS.greenBg : COLORS.redBg } };
}

function paintSubmitted(cell: ExcelJS.Cell, submitted: boolean) {
  cell.alignment = { vertical: "middle", horizontal: "center" };
  if (!submitted) {
    cell.value = "";
    return;
  }
  cell.value = "submitted";
  cell.font = { name: "Calibri", size: 9, bold: true, color: { argb: COLORS.green } };
  cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.greenBg } };
}

function fieldMatches(field: { key: string; label: string }, keys: readonly string[], label: RegExp) {
  return keys.includes(field.key) || label.test(field.label.trim());
}

export function contractorDocumentsFilename(generatedAt = new Date()) {
  const stamp = generatedAt.toISOString().slice(0, 10);
  return `IKTVA27-Contractor-Documents-${stamp}.xlsx`;
}

export async function buildContractorDocumentsReport(tx: Tx, organizationId: string) {
  const generatedAt = new Date();
  const versions = await tx.formVersion.findMany({
    where: { organizationId },
    select: { id: true, schema: true },
  });
  const idsByGroup = new Map<string, Set<string>>();
  for (const group of [...Object.keys(FILE_KEYS), "address"]) idsByGroup.set(group, new Set());
  for (const version of versions) {
    const parsed = formSchemaDefinition.safeParse(version.schema);
    if (!parsed.success) continue;
    for (const field of parsed.data.fields) {
      if (field.key === "national_address" || (field.type === "text" && /national address/i.test(field.label))) idsByGroup.get("address")?.add(field.id);
      for (const group of Object.keys(FILE_KEYS) as Array<keyof typeof FILE_KEYS>) {
        if (fieldMatches(field, FILE_KEYS[group], FILE_LABELS[group])) idsByGroup.get(group)?.add(field.id);
      }
    }
  }
  const fileIds = [...idsByGroup.values()].flatMap((ids) => [...ids]);

  const vendors = await tx.vendor.findMany({
    where: { organizationId, ...ACTIVE_CONTRACTOR },
    orderBy: [{ createdAt: "asc" }],
    select: {
      id: true,
      companyName: true,
      contactName: true,
      email: true,
      phone: true,
      standNumber: true,
      sponsorCompanyName: true,
      createdAt: true,
      stands: {
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        select: { id: true, standNumber: true, sponsorCompanyName: true },
      },
      materialSpecification: {
        select: { status: true, filename: true, storageKey: true },
      },
      assignments: {
        select: {
          id: true,
          status: true,
          formVersionId: true,
          vendorStandId: true,
          vendorStand: { select: { standNumber: true } },
          submission: {
            select: { revisions: { orderBy: { revisionNumber: "desc" }, select: { data: true } } },
          },
          documents: {
            where: { deletedAt: null, status: { in: ["AVAILABLE", "REPLACED"] }, fieldId: { in: fileIds } },
            select: { fieldId: true, status: true },
          },
        },
      },
      documents: {
        where: { deletedAt: null, status: "AVAILABLE", fieldId: { in: fileIds } },
        select: { fieldId: true, assignmentId: true },
      },
    },
  });

  type Row = {
    companyName: string;
    contactName: string;
    email: string;
    phone: string;
    standNumber: string;
    sponsorCompanyName: string;
    power: boolean;
    grid: boolean;
    vat: boolean;
    address: boolean;
    commercial: boolean;
    internet: boolean;
    render: boolean;
    material: boolean;
    bond: boolean;
  };

  const expanded: Array<Row & { createdAt: number; vendorId: string }> = [];
  for (const vendor of vendors) {
    const stands = vendor.stands.length
      ? vendor.stands.map((stand) => ({
          id: stand.id,
          standNumber: stand.standNumber,
          sponsorCompanyName: stand.sponsorCompanyName,
        }))
      : (() => {
          const standParts = (vendor.standNumber || "").split(/[;,]/).map((part) => part.trim()).filter(Boolean);
          const sponsorParts = (vendor.sponsorCompanyName || "").split(/[;,]/).map((part) => part.trim()).filter(Boolean);
          if (!standParts.length) return [{ id: "", standNumber: "", sponsorCompanyName: sponsorParts[0] || "" }];
          return standParts.map((standNumber, index) => ({
            id: "",
            standNumber,
            sponsorCompanyName: sponsorParts[index] ?? sponsorParts[0] ?? "",
          }));
        })();

    const materialUploaded = Boolean(
      vendor.materialSpecification && (vendor.materialSpecification.storageKey || vendor.materialSpecification.filename),
    );

    stands.forEach((stand, index) => {
      const standAssignments = vendor.assignments.filter((item) => {
        if (item.vendorStandId && stand.id && item.vendorStandId === stand.id) return true;
        if (item.vendorStand?.standNumber && normalizeStandKey(item.vendorStand.standNumber) === normalizeStandKey(stand.standNumber)) return true;
        return false;
      });
      const fallback =
        vendor.assignments.find((item) => item.status !== "REVOKED" && item.vendorStandId && item.vendorStandId === stand.id) ||
        vendor.assignments.find((item) => item.status !== "REVOKED" && item.vendorStand?.standNumber === stand.standNumber) ||
        vendor.assignments.filter((item) => item.status !== "REVOKED" && item.vendorStandId)[index] ||
        vendor.assignments.find((item) => item.status !== "REVOKED");
      const assignments = standAssignments.length ? standAssignments : fallback ? [fallback] : [];
      const assignmentIds = new Set(assignments.map((item) => item.id));

      const revisions = assignments.flatMap((assignment) =>
        (assignment.submission?.revisions ?? []).map((revision) => {
          const values = revision.data && typeof revision.data === "object" && !Array.isArray(revision.data)
            ? (revision.data as Record<string, unknown>)
            : {};
          return values;
        }),
      );

      const fileProvided = (group: keyof typeof FILE_KEYS) => {
        const ids = idsByGroup.get(group);
        if (!ids?.size) return false;
        if (revisions.some((values) => [...ids].some((id) => hasUpload(values[id])))) return true;
        if (assignments.some((assignment) => assignment.documents.some((doc) => doc.status === "AVAILABLE" && doc.fieldId && ids.has(doc.fieldId)))) {
          return true;
        }
        return vendor.documents.some((doc) => {
          if (!doc.fieldId || !ids.has(doc.fieldId)) return false;
          if (doc.assignmentId) return assignmentIds.has(doc.assignmentId);
          return stands.length === 1;
        });
      };
      const addressIds = idsByGroup.get("address");
      const address = Boolean(addressIds && revisions.some((values) => [...addressIds].some((id) => hasText(values[id]))));

      expanded.push({
        vendorId: vendor.id,
        createdAt: vendor.createdAt.getTime(),
        companyName: vendor.companyName,
        contactName: vendor.contactName || "",
        email: vendor.email || "",
        phone: vendor.phone || "",
        standNumber: stand.standNumber || "",
        sponsorCompanyName: stand.sponsorCompanyName || "",
        power: fileProvided("power"),
        grid: fileProvided("grid"),
        vat: fileProvided("vat"),
        address,
        commercial: fileProvided("commercial"),
        internet: fileProvided("internet"),
        render: fileProvided("render"),
        material: materialUploaded,
        bond: fileProvided("bond"),
      });
    });
  }

  expanded.sort((left, right) => left.createdAt - right.createdAt);
  const seen = new Set<string>();
  const rows: Row[] = [];
  for (const row of expanded) {
    const key = normalizeStandKey(row.standNumber || "") || `no-stand:${row.vendorId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(row);
  }
  rows.sort((left, right) => {
    const company = left.companyName.localeCompare(right.companyName, undefined, { sensitivity: "base" });
    if (company) return company;
    return left.standNumber.localeCompare(right.standNumber, undefined, { numeric: true, sensitivity: "base" });
  });

  const counts = {
    power: rows.filter((row) => row.power).length,
    grid: rows.filter((row) => row.grid).length,
    vat: rows.filter((row) => row.vat).length,
    address: rows.filter((row) => row.address).length,
    commercial: rows.filter((row) => row.commercial).length,
    internet: rows.filter((row) => row.internet).length,
    render: rows.filter((row) => row.render).length,
    material: rows.filter((row) => row.material).length,
    bond: rows.filter((row) => row.bond).length,
  };

  const workbook = new ExcelJS.Workbook();
  workbook.creator = "iktva Contractor Portal";
  workbook.created = generatedAt;
  workbook.modified = generatedAt;

  const sheet = workbook.addWorksheet("Contractors", {
    views: [{
      state: "frozen",
      xSplit: 6,
      ySplit: 6,
      topLeftCell: "G7",
      activeCell: "G7",
      showGridLines: false,
      zoomScale: 110,
    }],
    properties: { tabColor: { argb: COLORS.teal }, defaultRowHeight: 18 },
    pageSetup: {
      orientation: "landscape",
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      paperSize: 9,
      horizontalCentered: true,
    },
  });
  sheet.columns = COLUMN_WIDTHS.map((width) => ({ width }));

  sheet.mergeCells(1, 1, 1, HEADERS.length);
  sheet.getCell(1, 1).value = "iktva 2027 — Contractor documents";
  sheet.getCell(1, 1).font = { name: "Calibri", size: 16, bold: true, color: { argb: COLORS.navy } };
  sheet.getCell(1, 1).alignment = { vertical: "middle" };
  sheet.getRow(1).height = 24;

  sheet.mergeCells(2, 1, 2, HEADERS.length);
  sheet.getCell(2, 1).value = `${rows.length} contractors  ·  Generated ${fmtDate(generatedAt)}  ·  Yes = uploaded or entered  ·  No = missing  ·  submitted = uploaded  ·  blank = not uploaded  ·  Freight is left empty`;
  sheet.getCell(2, 1).font = { name: "Calibri", size: 9, color: { argb: COLORS.muted } };
  sheet.getCell(2, 1).alignment = { vertical: "middle" };
  sheet.getRow(2).height = 16;

  for (let col = 1; col <= HEADERS.length; col += 1) {
    sheet.getCell(3, col).fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.teal } };
  }
  sheet.getRow(3).height = 3;

  const summary = [
    ["", "", "", "", "", "Yes", counts.power, counts.grid, counts.vat, counts.address, counts.commercial, "", counts.internet, counts.render, counts.material, counts.bond],
    ["", "", "", "", "", "No", rows.length - counts.power, rows.length - counts.grid, rows.length - counts.vat, rows.length - counts.address, rows.length - counts.commercial, "", rows.length - counts.internet, rows.length - counts.render, rows.length - counts.material, rows.length - counts.bond],
  ];
  summary.forEach((values, index) => {
    const row = sheet.getRow(4 + index);
    row.values = values;
    row.height = 18;
    for (let col = 1; col <= HEADERS.length; col += 1) {
      const cell = row.getCell(col);
      cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.summaryBg } };
      cell.font = { name: "Calibri", size: 9, bold: col >= 6, color: { argb: COLORS.navy } };
      cell.alignment = { vertical: "middle", horizontal: col >= 6 ? "center" : "left" };
    }
    row.getCell(6).alignment = { vertical: "middle", horizontal: "right" };
  });

  const header = sheet.getRow(6);
  header.values = [...HEADERS];
  header.height = 30;
  for (let col = 1; col <= HEADERS.length; col += 1) {
    const cell = header.getCell(col);
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.navy } };
    cell.font = { name: "Calibri", size: 9, bold: true, color: { argb: COLORS.white } };
    cell.alignment = { vertical: "middle", horizontal: col >= 7 ? "center" : "left", wrapText: true };
  }
  sheet.autoFilter = { from: { row: 6, column: 1 }, to: { row: 6, column: HEADERS.length } };

  rows.forEach((item, index) => {
    const row = sheet.getRow(7 + index);
    row.values = [
      item.companyName,
      item.contactName,
      item.email,
      item.phone,
      item.standNumber,
      item.sponsorCompanyName,
      item.power ? "Yes" : "No",
      item.grid ? "Yes" : "No",
      item.vat ? "Yes" : "No",
      item.address ? "Yes" : "No",
      item.commercial ? "Yes" : "No",
      "",
      item.internet ? "submitted" : "",
      item.render ? "submitted" : "",
      item.material ? "submitted" : "",
      item.bond ? "submitted" : "",
    ];
    row.height = 18;
    const zebra = index % 2 === 1;
    for (let col = 1; col <= 6; col += 1) {
      const cell = row.getCell(col);
      cell.font = { name: "Calibri", size: 9, color: { argb: COLORS.ink } };
      cell.alignment = { vertical: "middle", wrapText: false };
      cell.border = { bottom: { style: "hair", color: { argb: COLORS.line } } };
      if (zebra) cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: COLORS.zebra } };
    }
    paintYesNo(row.getCell(7), item.power);
    paintYesNo(row.getCell(8), item.grid);
    paintYesNo(row.getCell(9), item.vat);
    paintYesNo(row.getCell(10), item.address);
    paintYesNo(row.getCell(11), item.commercial);
    paintSubmitted(row.getCell(13), item.internet);
    paintSubmitted(row.getCell(14), item.render);
    paintSubmitted(row.getCell(15), item.material);
    paintSubmitted(row.getCell(16), item.bond);
    row.getCell(4).numFmt = "@";
    row.getCell(12).alignment = { vertical: "middle", horizontal: "center" };
  });

  sheet.pageSetup.printTitlesRow = "1:6";
  sheet.pageSetup.printTitlesColumn = "A:F";
  sheet.headerFooter.oddFooter = "iktva 2027 contractor documents  ·  Page &P of &N";
  sheet.views = [{
    state: "frozen",
    xSplit: 6,
    ySplit: 6,
    topLeftCell: "G7",
    activeCell: "A7",
    showGridLines: false,
    zoomScale: 110,
  }];

  const buffer = Buffer.from(await workbook.xlsx.writeBuffer());
  return {
    buffer,
    filename: contractorDocumentsFilename(generatedAt),
    contractors: rows.length,
    counts,
  };
}
