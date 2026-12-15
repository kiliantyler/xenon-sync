import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import * as api from "@/api/client";
import { PageHeader } from "@/components/PageHeader";
import Select, { type SelectOption } from "@/components/Select";
import { Alert } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { errorText } from "@/i18n/errors";
import {
  getSessionGeneration,
  isCurrentSession,
  queryKeys,
  settingsQueryOptions,
  useDelayedLoading,
} from "@/lib/query";

const FEATURE_TOGGLES: Array<{ key: keyof api.UserSettings; label: string }> = [
  { key: "syncBookmarks", label: "sync.bookmarks" },
  { key: "syncHistory", label: "sync.history" },
  { key: "syncTabs", label: "sync.tabs" },
  { key: "syncTabGroups", label: "sync.tabGroups" },
  { key: "syncExtensions", label: "sync.extensions" },
];

export default function Sync() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const settingsQuery = useQuery(settingsQueryOptions);
  const settings = settingsQuery.data;
  const showSpinner = useDelayedLoading(settingsQuery.isPending);

  const tabPolicyOptions = useMemo<SelectOption<api.UserSettings["tabRestorePolicy"]>[]>(
    () => [
      { value: "disabled", label: t("sync.policyDisabled") },
      { value: "ask", label: t("sync.policyAsk") },
      { value: "automatic", label: t("sync.policyAutomatic") },
    ],
    [t],
  );

  const retentionOptions = useMemo<SelectOption<api.UserSettings["historyRetention"]>[]>(
    () => [
      { value: "7d", label: t("sync.d7") },
      { value: "30d", label: t("sync.d30") },
      { value: "90d", label: t("sync.d90") },
      { value: "1y", label: t("sync.y1") },
      { value: "unlimited", label: t("sync.unlimited") },
    ],
    [t],
  );

  const saveMutation = useMutation({
    mutationKey: ["settings", "update"],
    mutationFn: (patch: Partial<api.UserSettings>) => api.updateSettings(patch),
    onMutate: async (patch) => {
      const sessionGen = getSessionGeneration();
      await queryClient.cancelQueries({ queryKey: queryKeys.settings });
      const current = queryClient.getQueryData<api.UserSettings>(queryKeys.settings);
      const rollbackPatch: Partial<api.UserSettings> = {};
      if (current) {
        for (const key of Object.keys(patch) as Array<keyof api.UserSettings>) {
          (rollbackPatch as Record<string, unknown>)[key] = current[key];
        }
        queryClient.setQueryData<api.UserSettings>(queryKeys.settings, { ...current, ...patch });
      }
      return { sessionGen, rollbackPatch };
    },
    onSuccess: (saved, patch, context) => {
      if (!context || !isCurrentSession(context.sessionGen)) return;
      // Apply only the mutated fields while concurrent updates are still in flight; full snapshot syncs on settle.
      queryClient.setQueryData<api.UserSettings>(queryKeys.settings, (cur) => {
        if (!cur) return saved;
        const next = { ...cur };
        for (const key of Object.keys(patch) as Array<keyof api.UserSettings>) {
          (next as Record<string, unknown>)[key] = saved[key];
        }
        return next;
      });
      toast.success(t("sync.saved"));
    },
    onError: (err, _patch, context) => {
      if (context && !isCurrentSession(context.sessionGen)) return;
      if (context?.rollbackPatch && Object.keys(context.rollbackPatch).length > 0) {
        queryClient.setQueryData<api.UserSettings>(queryKeys.settings, (cur) =>
          cur ? { ...cur, ...context.rollbackPatch } : cur,
        );
      }
      toast.error(errorText(err));
    },
    onSettled: (_data, _err, _patch, context) => {
      if (context && !isCurrentSession(context.sessionGen)) return;
      if (queryClient.isMutating({ mutationKey: ["settings", "update"] }) <= 1) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.settings });
      }
    },
  });

  if (settingsQuery.error && !settings) {
    return (
      <section data-xn-section="">
        <PageHeader title={t("sync.title")} />
        <Alert role="alert" tone="error">
          {errorText(settingsQuery.error)}
        </Alert>
      </section>
    );
  }

  if (!settings) {
    return (
      <section data-xn-section="">
        <PageHeader title={t("sync.title")} />
        {showSpinner && <LoadingSkeleton label={t("common.loading")} rows={4} className="max-w-2xl" />}
      </section>
    );
  }

  return (
    <div>
      <section data-xn-section="">
        <PageHeader title={t("sync.title")} />
      </section>

      <section data-xn-section="">
        <h2 className="m-0 text-base font-semibold text-xn-text">{t("sync.features")}</h2>
        <div className="xn-glass-panel max-w-2xl px-5">
          <ul data-xn-list="">
            {FEATURE_TOGGLES.map((f) => (
              <li key={f.key} data-xn-row="" className="px-0">
                <div className="flex w-full items-center justify-between gap-4 py-1">
                  <Label htmlFor={`sync-feature-${f.key}`} className="cursor-pointer">
                    {t(f.label)}
                  </Label>
                  <Switch
                    id={`sync-feature-${f.key}`}
                    checked={settings[f.key] as boolean}
                    onCheckedChange={(checked) => saveMutation.mutate({ [f.key]: checked })}
                  />
                </div>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section data-xn-section="">
        <div className="xn-glass-panel grid max-w-2xl gap-6 p-5 sm:grid-cols-2 sm:p-6">
          <div data-xn-field="">
            <Label htmlFor="sync-tab-policy">{t("sync.tabPolicy")}</Label>
            <Select
              id="sync-tab-policy"
              ariaLabel={t("sync.tabPolicy")}
              value={settings.tabRestorePolicy}
              options={tabPolicyOptions}
              onChange={(val) => saveMutation.mutate({ tabRestorePolicy: val })}
            />
          </div>

          <div data-xn-field="">
            <Label htmlFor="sync-history-retention">{t("sync.retention")}</Label>
            <Select
              id="sync-history-retention"
              ariaLabel={t("sync.retention")}
              value={settings.historyRetention}
              options={retentionOptions}
              onChange={(val) => saveMutation.mutate({ historyRetention: val })}
            />
          </div>
        </div>
      </section>
    </div>
  );
}
