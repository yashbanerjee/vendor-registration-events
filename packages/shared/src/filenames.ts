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
  const original = safePart(input.filename || "") || "filled.pdf";
  const base = original.replace(/\.pdf$/i, "") || "filled";
  const parts = [input.sponsor, input.stand, input.contractor]
    .map((part) => safePart(part || ""))
    .filter(Boolean);
  const name = [...parts, base].join("_");
  return name.toLowerCase().endsWith(".pdf") ? name : `${name}.pdf`;
}
