import { api } from "@/lib/api";

/** Load every contractors-list page. The API returns at most 100 companies per request. */
export async function loadAllVendors<T>(query: Record<string, string> = {}) {
  const rows: T[] = [];
  let cursor = "";
  for (let page = 0; page < 40; page += 1) {
    const params = new URLSearchParams({ limit: "100", ...query });
    if (cursor) params.set("cursor", cursor);
    const result = await api<{ data: T[]; nextCursor?: string | null }>(`/vendors?${params}`);
    rows.push(...(result.data ?? []));
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return { data: rows };
}
