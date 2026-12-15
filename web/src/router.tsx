import {
  createRootRouteWithContext,
  createRoute,
  createRouter,
  lazyRouteComponent,
  Outlet,
  type RouterHistory,
} from "@tanstack/react-router";
import type { QueryClient } from "@tanstack/react-query";
import {
  backupsSearchSchema,
  devicesSearchSchema,
  loginSearchSchema,
  restorePointsSearchSchema,
  vaultSearchSchema,
} from "@/api/schemas";
import { DevTools } from "@/components/DevTools";
import Layout from "@/components/Layout";
import ProtectedRoute from "@/components/ProtectedRoute";
import { RouteErrorFallback } from "@/components/RouteErrorBoundary";
import { Toaster } from "@/components/ui/sonner";
import { routerBasename } from "@/design";
import {
  backupsQueryOptions,
  devicesQueryOptions,
  queryClient as defaultQueryClient,
  restorePointsQueryOptions,
  serverVersionQueryOptions,
  sessionsQueryOptions,
  settingsQueryOptions,
  syncStatsQueryOptions,
} from "@/lib/query";
import Dashboard from "@/pages/Dashboard";
import Login from "@/pages/Login";

export interface RouterContext {
  queryClient: QueryClient;
  isAuthenticated: boolean;
}

const rootRoute = createRootRouteWithContext<RouterContext>()({
  component: function RootComponent() {
    return (
      <>
        <Outlet />
        <Toaster />
        <DevTools />
      </>
    );
  },
  errorComponent: RouteErrorFallback,
});

export const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  validateSearch: loginSearchSchema,
  component: Login,
});

export const recoverRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/recover",
  component: lazyRouteComponent(() => import("@/pages/Recover")),
});

export const resetRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/reset",
  component: lazyRouteComponent(() => import("@/pages/ResetWithDevices")),
});

const appLayoutRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "_app",
  component: function ProtectedLayout() {
    return (
      <ProtectedRoute>
        <Layout />
      </ProtectedRoute>
    );
  },
});

export const dashboardRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "/",
  loader: ({ context: { queryClient, isAuthenticated } }) => {
    if (!isAuthenticated) return;
    void queryClient.prefetchQuery(devicesQueryOptions);
    void queryClient.prefetchQuery(serverVersionQueryOptions);
    void queryClient.prefetchQuery(syncStatsQueryOptions);
  },
  component: Dashboard,
});

export const vaultRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "/vault",
  validateSearch: vaultSearchSchema,
  loader: ({ context: { queryClient, isAuthenticated } }) => {
    if (!isAuthenticated) return;
    void queryClient.prefetchQuery(devicesQueryOptions);
  },
  component: lazyRouteComponent(() => import("@/pages/Vault")),
});

export const devicesRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "/devices",
  validateSearch: devicesSearchSchema,
  loader: ({ context: { queryClient, isAuthenticated } }) => {
    if (!isAuthenticated) return;
    void queryClient.prefetchQuery(devicesQueryOptions);
  },
  component: lazyRouteComponent(() => import("@/pages/Devices")),
});

export const syncRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "/sync",
  loader: ({ context: { queryClient, isAuthenticated } }) => {
    if (!isAuthenticated) return;
    void queryClient.prefetchQuery(settingsQueryOptions);
  },
  component: lazyRouteComponent(() => import("@/pages/Sync")),
});

export const rulesetsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "/rulesets",
  loader: ({ context: { queryClient, isAuthenticated } }) => {
    if (!isAuthenticated) return;
    void queryClient.prefetchQuery(devicesQueryOptions);
  },
  component: lazyRouteComponent(() => import("@/pages/Rulesets")),
});

export const restorePointsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "/restore-points",
  validateSearch: restorePointsSearchSchema,
  loader: ({ context: { queryClient, isAuthenticated } }) => {
    if (!isAuthenticated) return;
    void queryClient
      .ensureQueryData(serverVersionQueryOptions)
      .then((version) => {
        if (version.restorePoints === true) {
          void queryClient.prefetchQuery(restorePointsQueryOptions);
          void queryClient.prefetchQuery(settingsQueryOptions);
          void queryClient.prefetchQuery(syncStatsQueryOptions);
        }
      })
      .catch(() => {});
  },
  component: lazyRouteComponent(() => import("@/pages/RestorePoints")),
});

export const backupsRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "/backups",
  validateSearch: backupsSearchSchema,
  loader: ({ context: { queryClient, isAuthenticated } }) => {
    if (!isAuthenticated) return;
    void queryClient
      .ensureQueryData(serverVersionQueryOptions)
      .then((version) => {
        if (version.backups === true) {
          void queryClient.prefetchQuery(backupsQueryOptions);
        }
      })
      .catch(() => {});
  },
  component: lazyRouteComponent(() => import("@/pages/Backups")),
});

export const securityRoute = createRoute({
  getParentRoute: () => appLayoutRoute,
  path: "/security",
  loader: ({ context: { queryClient, isAuthenticated } }) => {
    if (!isAuthenticated) return;
    void queryClient.prefetchQuery(settingsQueryOptions);
    void queryClient.prefetchQuery(sessionsQueryOptions);
  },
  component: lazyRouteComponent(() => import("@/pages/Security")),
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  recoverRoute,
  resetRoute,
  appLayoutRoute.addChildren([
    dashboardRoute,
    vaultRoute,
    devicesRoute,
    syncRoute,
    rulesetsRoute,
    restorePointsRoute,
    backupsRoute,
    securityRoute,
  ]),
]);

export function createAppRouter(queryClient: QueryClient = defaultQueryClient, history?: RouterHistory) {
  return createRouter({
    routeTree,
    context: { queryClient, isAuthenticated: false },
    basepath: history ? undefined : routerBasename(),
    history,
    defaultPreload: "intent",
    defaultPreloadStaleTime: 0,
    defaultErrorComponent: RouteErrorFallback,
  });
}

export const router = createAppRouter(defaultQueryClient);

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
