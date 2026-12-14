"use client";

import { useSession } from "@/components/providers";

/** `can("forms.write")` is true when the signed-in user holds that permission (or any, when several are given). */
export function useCan() {
  const { session } = useSession();
  const held = new Set(session?.permissions ?? []);
  return (...keys: string[]) => keys.some((key) => held.has(key));
}

export function useIsAdmin() {
  const { session } = useSession();
  return Boolean(session?.roles.includes("ORG_ADMIN"));
}
