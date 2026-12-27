/** Strips characters that break downloads on Windows / macOS / browsers. */
function safePart(value: string, max = 80) {
  return value
    .normalize("NFKC")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

/** Normalize stand codes so `TE P04`, `TE-P04`, and `te_p04` compare equal. */
export function normalizeStandKey(value: string) {
  return value
    .normalize("NFKC")
    .trim()
    .toUpperCase()
    .replace(/[_/\\]+/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Compact form used when filenames omit hyphens (`TEP04`). */
export function compactStandKey(value: string) {
  return normalizeStandKey(value).replace(/-/g, "");
}

/** True when a filename is a filled electrical power order, rather than a grid, booth drawing, or certificate. */
export function looksLikePowerOrderFilename(filename: string) {
  const text = filename
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\.pdf$/i, "")
    .replace(/[_./\\-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return false;
  return /\bpower\b/.test(text) && /\b(order|supply|form)\b/.test(text);
}

/** True when a filename / label clearly refers to this stand number. */
export function filenameMentionsStand(filename: string, standNumber: string) {
  const stand = normalizeStandKey(standNumber);
  if (!stand) return false;
  const hay = normalizeStandKey(filename.replace(/\.pdf$/i, ""));
  if (!hay) return false;
  if (hay.includes(stand)) return true;
  const standCompact = compactStandKey(standNumber);
  const hayCompact = compactStandKey(filename.replace(/\.pdf$/i, ""));
  return Boolean(standCompact) && hayCompact.includes(standCompact);
}

/**
 * Pick the vendor stand that matches the uploaded Power Order filename.
 * Prefer exact stand-number matches; fall back to sponsor name in the filename.
 */
export function matchStandFromFilename<T extends { standNumber: string; sponsorCompanyName?: string }>(
  filename: string,
  stands: T[],
): T | null {
  const unique: T[] = [];
  const seen = new Set<string>();
  for (const stand of stands) {
    const key = normalizeStandKey(stand.standNumber) || normalizeStandKey(stand.sponsorCompanyName || "");
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(stand);
  }
  if (!unique.length) return null;

  const byStand = unique.filter((stand) => filenameMentionsStand(filename, stand.standNumber));
  if (byStand.length === 1) return byStand[0];
  if (byStand.length > 1) {
    // Prefer the longest stand code match (more specific).
    return [...byStand].sort((a, b) => normalizeStandKey(b.standNumber).length - normalizeStandKey(a.standNumber).length)[0];
  }

  const hay = normalizeStandKey(filename.replace(/\.pdf$/i, ""));
  const hayCompact = compactStandKey(filename.replace(/\.pdf$/i, ""));
  const weakSponsorTokens = new Set(["SERVICES", "COMPANY", "CORPORATION", "LIMITED", "LLC", "CO", "THE", "AND", "FOR"]);
  const bySponsor = unique.filter((stand) => {
    const sponsor = normalizeStandKey(stand.sponsorCompanyName || "");
    if (!sponsor) return false;
    if (hay.includes(sponsor) || hayCompact.includes(sponsor.replace(/-/g, ""))) return true;
    const tokens = sponsor.split("-").filter((token) => token.length >= 4 && !weakSponsorTokens.has(token));
    return tokens.some((token) => hay.includes(token) || hayCompact.includes(token));
  });
  if (bySponsor.length === 1) return bySponsor[0];

  return unique.length === 1 ? unique[0] : null;
}

/** `sponsor name_stand number_contractor name` (empty parts skipped). */
export function sponsorStandContractorLabel(input: {
  sponsor?: string | null;
  stand?: string | null;
  contractor?: string | null;
}) {
  const parts = [input.sponsor, input.stand, input.contractor]
    .map((part) => safePart(part || ""))
    .filter(Boolean);
  return parts.join("_") || "contractor";
}

/**
 * Download name for a contractor answers zip:
 * `sponsor name_stand number_contractor name.zip`
 */
export function contractorZipDownloadFilename(input: {
  sponsor?: string | null;
  stand?: string | null;
  contractor?: string | null;
}) {
  return `${sponsorStandContractorLabel(input)}.zip`;
}

/**
 * Download name for power-requirement PDFs:
 * `sponsor name_stand number_contractor name_file name.pdf`
 */
export function powerOrderDownloadFilename(input: {
  sponsor?: string | null;
  stand?: string | null;
  contractor?: string | null;
  filename?: string | null;
}) {
  return requirementDownloadFilename({
    sponsor: input.sponsor,
    stand: input.stand,
    company: input.contractor,
    filename: input.filename,
    fallback: "filled",
  });
}

/**
 * Download name for a material specification PDF:
 * `first sponsor name_stand number_company name_file name.pdf`
 */
export function materialSpecificationDownloadFilename(input: {
  sponsor?: string | null;
  stand?: string | null;
  company?: string | null;
  filename?: string | null;
}) {
  return requirementDownloadFilename({
    sponsor: input.sponsor,
    stand: input.stand,
    company: input.company,
    filename: input.filename,
    fallback: "material-specification",
  });
}

/**
 * Download name for a form upload:
 * `sponsor name_stand number_file name.extension`
 */
export function standFileDownloadFilename(input: {
  sponsor?: string | null;
  stand?: string | null;
  filename?: string | null;
  fallbackExtension?: string | null;
}) {
  const original = (input.filename || "").trim();
  const match = /^(.+?)\.([A-Za-z0-9]{1,10})$/.exec(original);
  const base = safePart(match ? match[1]! : original, 100).replace(/[. ]+$/, "") || "file";
  const extension = (match?.[2] || input.fallbackExtension || "").replace(/^\./, "").replace(/[^A-Za-z0-9]/g, "");
  const parts = [input.sponsor, input.stand].map((part) => safePart(part || "")).filter(Boolean);
  const name = [...parts, base].join("_");
  return extension ? `${name}.${extension}` : name;
}

function requirementDownloadFilename(input: {
  sponsor?: string | null;
  stand?: string | null;
  company?: string | null;
  filename?: string | null;
  fallback: string;
}) {
  const original = safePart(input.filename || "") || `${input.fallback}.pdf`;
  const base = original.replace(/\.pdf$/i, "") || input.fallback;
  const parts = [input.sponsor, input.stand, input.company]
    .map((part) => safePart(part || ""))
    .filter(Boolean);
  const name = [...parts, base].join("_");
  return name.toLowerCase().endsWith(".pdf") ? name : `${name}.pdf`;
}
