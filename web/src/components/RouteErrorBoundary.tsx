import { useEffect } from "react";
import { useQueryErrorResetBoundary } from "@tanstack/react-query";
import { useRouter, type ErrorComponentProps } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { AlertTriangle, RefreshCw, RotateCw } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { IconActionButton } from "@/components/ui/button";
import { errorText } from "@/i18n/errors";

function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /Failed to fetch dynamically imported module|Importing a module script failed|Loading chunk/i.test(
    error.message,
  );
}

/** Route-scoped error boundary paired with TanStack Query's reset boundary. */
export function RouteErrorFallback({ error, reset }: ErrorComponentProps) {
  const { t } = useTranslation();
  const router = useRouter();
  const queryReset = useQueryErrorResetBoundary();
  const chunkError = isChunkLoadError(error);

  useEffect(() => {
    queryReset.reset();
  }, [queryReset]);

  function handleRetry() {
    queryReset.reset();
    reset();
    void router.invalidate();
  }

  return (
    <section data-xn-section="" className="max-w-xl">
      <div className="xn-glass-panel flex flex-col items-start gap-4 p-6">
        <div className="flex items-center gap-2.5 text-xn-danger">
          <AlertTriangle aria-hidden="true" className="h-5 w-5 shrink-0" />
          <h2 className="m-0 text-base font-semibold text-xn-text">{t("layout.errorTitle")}</h2>
        </div>
        <Alert role="alert" tone="error" className="w-full">
          {errorText(error)}
        </Alert>
        <div data-xn-actions="">
          <IconActionButton label={t("vault.retry")} tone="subtle" onClick={handleRetry}>
            <RefreshCw aria-hidden="true" />
          </IconActionButton>
          {chunkError && (
            <IconActionButton label={t("rulesets.reload")} tone="subtle" onClick={() => window.location.reload()}>
              <RotateCw aria-hidden="true" />
            </IconActionButton>
          )}
        </div>
      </div>
    </section>
  );
}
