import { lazy, Suspense } from "react";

const LazyQueryDevtools = import.meta.env.DEV
  ? lazy(() =>
      import("@tanstack/react-query-devtools").then((m) => ({
        default: m.ReactQueryDevtools,
      })),
    )
  : null;

const LazyRouterDevtools = import.meta.env.DEV
  ? lazy(() =>
      import("@tanstack/react-router-devtools").then((m) => ({
        default: m.TanStackRouterDevtools,
      })),
    )
  : null;

/** Dev-only TanStack Query & Router Devtools — tree-shaken to 0 bytes in production builds. */
export function DevTools() {
  if (!import.meta.env.DEV || !LazyQueryDevtools || !LazyRouterDevtools) return null;
  return (
    <Suspense fallback={null}>
      <LazyQueryDevtools buttonPosition="bottom-left" />
      <LazyRouterDevtools position="bottom-right" />
    </Suspense>
  );
}
