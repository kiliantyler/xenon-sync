import { useEffect, useState } from "react";
import { QueryClient, queryOptions } from "@tanstack/react-query";
import { ZodError } from "zod";
import * as api from "@/api/client";

let sessionGeneration = 0;

/** Current auth-session generation; increments on every login, register, logout, or account switch. */
export function getSessionGeneration(): number {
  return sessionGeneration;
}

/** Returns true only while a mutation or async callback still belongs to the active auth session. */
export function isCurrentSession(gen: number): boolean {
  return gen === sessionGeneration;
}

/** Cancels in-flight queries, bumps the session generation, and clears cached account data. */
export function resetSessionQueries(client: QueryClient): void {
  sessionGeneration += 1;
  void client.cancelQueries();
  client.clear();
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        gcTime: 5 * 60_000,
        retry: (failureCount, error) => {
          if (error instanceof ZodError) return false;
          if (error instanceof api.ApiError && error.status >= 400 && error.status < 500) {
            return false;
          }
          return failureCount < 1;
        },
        refetchOnWindowFocus: true,
      },
    },
  });
}

export const queryClient = createQueryClient();

export const queryKeys = {
  serverVersion: ["serverVersion"] as const,
  devices: ["devices"] as const,
  syncStats: ["syncStats"] as const,
  settings: ["settings"] as const,
  sessions: ["sessions"] as const,
  restorePoints: ["restorePoints"] as const,
  backups: ["backups"] as const,
};

export const serverVersionQueryOptions = queryOptions({
  queryKey: queryKeys.serverVersion,
  queryFn: () => api.getServerVersion(),
  staleTime: 5 * 60_000,
});

export const devicesQueryOptions = queryOptions({
  queryKey: queryKeys.devices,
  queryFn: () => api.listDevices(),
});

export const syncStatsQueryOptions = queryOptions({
  queryKey: queryKeys.syncStats,
  queryFn: () => api.getSyncStats(),
});

export const settingsQueryOptions = queryOptions({
  queryKey: queryKeys.settings,
  queryFn: () => api.getSettings(),
});

export const sessionsQueryOptions = queryOptions({
  queryKey: queryKeys.sessions,
  queryFn: () => api.listSessions(),
});

export const restorePointsQueryOptions = queryOptions({
  queryKey: queryKeys.restorePoints,
  queryFn: () => api.listRestorePoints(),
});

export const backupsQueryOptions = queryOptions({
  queryKey: queryKeys.backups,
  queryFn: () => api.getBackupStatus(),
});

/** Delays showing a loading skeleton briefly so warm TanStack Query transitions never flash. */
export function useDelayedLoading(loading: boolean, delayMs = 150): boolean {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => {
      clearTimeout(timer);
      setVisible(false);
    };
  }, [loading, delayMs]);

  return loading && visible;
}
