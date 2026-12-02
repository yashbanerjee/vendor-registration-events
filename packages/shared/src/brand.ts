/** Canonical brand display: lowercase "iktva 2027". */
export const BRAND_NAME = "iktva 2027";

/** Normalize any iktva 2027 spelling to lowercase "iktva 2027". */
export function formatBrandName(value?: string | null) {
  if (!value) return "";
  return value
    .replace(/IKTVA\s*2027/gi, BRAND_NAME)
    .replace(/IKTVA2027/gi, BRAND_NAME)
    .replace(/Iktva Forum 2027/gi, BRAND_NAME)
    .replace(/iktva Forum 2027/g, BRAND_NAME)
    .replace(/Iktva 2027/g, BRAND_NAME);
}

export function isBrandName(value?: string | null) {
  return /iktva\s*2027/i.test(value ?? "");
}
