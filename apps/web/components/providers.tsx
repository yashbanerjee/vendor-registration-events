"use client";

import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo, useState } from "react";
import { FlagProvider } from "@/components/flags";
import { api } from "@/lib/api";

type Session = {
  id: string;
  organizationId: string;
  email: string;
  name: string;
  vendorId: string | null;
  roles: string[];
  permissions: string[];
  mustChangePassword: boolean;
};

const SessionContext = createContext<{ session?: Session; loading: boolean; refresh: () => Promise<void> }>({
  loading: true,
  refresh: async () => undefined,
});

export function useSession() {
  return useContext(SessionContext);
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            // One or two retries for flaky mobile Safari "Load failed" / dropped GETs.
            retry: (failureCount, error) => {
              if (failureCount >= 2) return false;
              const status = typeof error === "object" && error && "status" in error ? Number((error as { status?: number }).status) : 0;
              const code = typeof error === "object" && error && "code" in error ? String((error as { code?: string }).code || "") : "";
              return status === 0 || code === "NETWORK" || status >= 502;
            },
            retryDelay: (attempt) => 400 * (attempt + 1),
            refetchOnWindowFocus: false,
          },
        },
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <FlagProvider>
        <SessionBoundary>{children}</SessionBoundary>
      </FlagProvider>
    </QueryClientProvider>
  );
}

function SessionBoundary({ children }: { children: React.ReactNode }) {
  const query = useQuery({
    queryKey: ["me"],
    queryFn: () => api<{ data: Session }>("/auth/me"),
  });
  const value = useMemo(
    () => ({
      session: query.data?.data,
      loading: query.isLoading,
      refresh: async () => {
        await query.refetch();
      },
    }),
    [query],
  );
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
