import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { RouterProvider, type AnyRouter } from "@tanstack/react-router";
import { Direction } from "radix-ui";
import { useTranslation } from "react-i18next";
import { AuthProvider, useAuth } from "@/auth/context";
import { TooltipProvider } from "@/components/ui/tooltip";

function AuthBoundRouter({ router, queryClient }: { router: AnyRouter; queryClient: QueryClient }) {
  const { user, loading } = useAuth();
  return <RouterProvider router={router} context={{ queryClient, isAuthenticated: !loading && Boolean(user) }} />;
}

/** Shared application provider stack used by both production `App` and UI tests. */
export function AppProviders({
  client,
  router,
  delayDuration = 250,
}: {
  client: QueryClient;
  router: AnyRouter;
  delayDuration?: number;
}) {
  const { i18n } = useTranslation();
  const dir = i18n.dir() === "rtl" ? "rtl" : "ltr";

  return (
    <Direction.Provider dir={dir}>
      <QueryClientProvider client={client}>
        <AuthProvider>
          <TooltipProvider delayDuration={delayDuration}>
            <AuthBoundRouter router={router} queryClient={client} />
          </TooltipProvider>
        </AuthProvider>
      </QueryClientProvider>
    </Direction.Provider>
  );
}
