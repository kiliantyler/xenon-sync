import { useCallback, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { History, Pin, PinOff, Trash2 } from "lucide-react";
import { toast } from "sonner";
import * as api from "@/api/client";
import type { RestorePointsSearch } from "@/api/schemas";
import ConfirmDialog from "@/components/ConfirmDialog";
import { PageHeader } from "@/components/PageHeader";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { IconActionButton } from "@/components/ui/button";
import { DataTable, type DataTableColumnDef } from "@/components/ui/data-table";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { Label } from "@/components/ui/label";
import { Progress } from "@/components/ui/progress";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { cleanSearchPatch, useUrlSorting } from "@/hooks/use-url-table-state";
import { errorText } from "@/i18n/errors";
import { formatDateTime, formatNumber } from "@/i18n/format";
import {
  getSessionGeneration,
  isCurrentSession,
  queryKeys,
  restorePointsQueryOptions,
  serverVersionQueryOptions,
  settingsQueryOptions,
  syncStatsQueryOptions,
  useDelayedLoading,
} from "@/lib/query";
import { formatBytes } from "@/util/format-bytes";

const EMPTY_POINTS: api.RestorePoint[] = [];

export default function RestorePoints() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const search = useSearch({ from: "/_app/restore-points" });
  const navigate = useNavigate({ from: "/restore-points" });

  const versionQuery = useQuery(serverVersionQueryOptions);
  const supported = versionQuery.data ? versionQuery.data.restorePoints === true : undefined;

  const pointsQuery = useQuery({
    ...restorePointsQueryOptions,
    enabled: supported === true,
  });
  const settingsQuery = useQuery({
    ...settingsQueryOptions,
    enabled: supported === true,
  });
  const statsQuery = useQuery({
    ...syncStatsQueryOptions,
    enabled: supported === true,
  });

  const points = pointsQuery.data ?? EMPTY_POINTS;
  const settings = settingsQuery.data;
  const stats = statsQuery.data;
  const loading = versionQuery.isPending || (supported === true && pointsQuery.isPending);
  const showSpinner = useDelayedLoading(loading);

  const [pendingDelete, setPendingDelete] = useState<api.RestorePoint | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());

  const markBusy = useCallback((id: string, busy: boolean) => {
    setBusyIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const updateSearch = useCallback(
    (patch: Partial<RestorePointsSearch>) => {
      void navigate({
        search: (prev) => cleanSearchPatch(prev, patch),
        replace: true,
      });
    },
    [navigate],
  );

  const pinMutation = useMutation({
    mutationKey: ["restorePoints", "pin"],
    mutationFn: (point: api.RestorePoint) => api.setRestorePointPinned(point.id, !point.pinned),
    onMutate: async (point) => {
      const sessionGen = getSessionGeneration();
      markBusy(point.id, true);
      await queryClient.cancelQueries({ queryKey: queryKeys.restorePoints });
      queryClient.setQueryData<api.RestorePoint[]>(queryKeys.restorePoints, (cur) =>
        cur?.map((p) => (p.id === point.id ? { ...p, pinned: !point.pinned } : p)),
      );
      return { sessionGen, pointId: point.id, previousPinned: point.pinned };
    },
    onSuccess: (updated, _point, context) => {
      if (!context || !isCurrentSession(context.sessionGen)) return;
      queryClient.setQueryData<api.RestorePoint[]>(queryKeys.restorePoints, (cur) =>
        cur?.map((p) => (p.id === updated.id ? { ...p, pinned: updated.pinned } : p)),
      );
      toast.success(updated.pinned ? t("restore.pinned") : t("restore.unpinned"));
    },
    onError: (err, _point, context) => {
      if (context && !isCurrentSession(context.sessionGen)) return;
      if (context) {
        queryClient.setQueryData<api.RestorePoint[]>(queryKeys.restorePoints, (cur) =>
          cur?.map((p) => (p.id === context.pointId ? { ...p, pinned: context.previousPinned } : p)),
        );
      }
      toast.error(errorText(err));
    },
    onSettled: (_data, _err, point, context) => {
      markBusy(point.id, false);
      if (context && !isCurrentSession(context.sessionGen)) return;
      if (queryClient.isMutating({ mutationKey: ["restorePoints", "pin"] }) <= 1) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.restorePoints });
      }
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => api.deleteRestorePoint(id),
    onMutate: (id) => {
      markBusy(id, true);
      return { sessionGen: getSessionGeneration() };
    },
    onSuccess: async (_data, _id, context) => {
      if (!context || !isCurrentSession(context.sessionGen)) return;
      setPendingDelete(null);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.restorePoints }),
        queryClient.invalidateQueries({ queryKey: queryKeys.syncStats }),
      ]);
      toast.success(t("restore.deleted"));
    },
    onError: (err, _id, context) => {
      if (context && !isCurrentSession(context.sessionGen)) return;
      toast.error(errorText(err));
    },
    onSettled: (_data, _err, id) => {
      markBusy(id, false);
    },
  });

  const automaticMutation = useMutation({
    mutationKey: ["settings", "restorePointsAutomatic"],
    mutationFn: (enabled: boolean) => api.updateSettings({ restorePointsAutomatic: enabled }),
    onMutate: async (enabled) => {
      const sessionGen = getSessionGeneration();
      await queryClient.cancelQueries({ queryKey: queryKeys.settings });
      const current = queryClient.getQueryData<api.UserSettings>(queryKeys.settings);
      const previousValue = current?.restorePointsAutomatic;
      if (current) {
        queryClient.setQueryData<api.UserSettings>(queryKeys.settings, {
          ...current,
          restorePointsAutomatic: enabled,
        });
      }
      return { sessionGen, previousValue };
    },
    onSuccess: (saved, _enabled, context) => {
      if (!context || !isCurrentSession(context.sessionGen)) return;
      queryClient.setQueryData<api.UserSettings>(queryKeys.settings, (cur) =>
        cur ? { ...cur, restorePointsAutomatic: saved.restorePointsAutomatic } : saved,
      );
      toast.success(t("sync.saved"));
    },
    onError: (err, _enabled, context) => {
      if (context && !isCurrentSession(context.sessionGen)) return;
      if (context) {
        queryClient.setQueryData<api.UserSettings>(queryKeys.settings, (cur) =>
          cur ? { ...cur, restorePointsAutomatic: context.previousValue } : cur,
        );
      }
      toast.error(errorText(err));
    },
    onSettled: (_data, _err, _enabled, context) => {
      if (context && !isCurrentSession(context.sessionGen)) return;
      if (queryClient.isMutating({ mutationKey: ["settings", "restorePointsAutomatic"] }) <= 1) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.settings });
      }
    },
  });

  const kinds = useMemo(() => [...new Set(points.map((p) => p.kind))].sort(), [points]);

  const filteredPoints = useMemo(() => {
    const q = search.q?.trim().toLowerCase() ?? "";
    return points.filter((p) => {
      if (search.kind && p.kind !== search.kind) return false;
      if (search.pinned === "pinned" && !p.pinned) return false;
      if (search.pinned === "unpinned" && p.pinned) return false;
      if (q) {
        const hay = `${p.deviceName ?? ""} ${p.kind}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [points, search.kind, search.pinned, search.q]);

  const { sorting, onSortingChange } = useUrlSorting(search.sort, search.dir, updateSearch);

  const columns = useMemo<DataTableColumnDef<api.RestorePoint>[]>(
    () => [
      {
        id: "createdAt",
        accessorKey: "createdAt",
        header: () => t("restore.created"),
        cell: ({ row }) => {
          const p = row.original;
          return (
            <div className="flex flex-wrap items-center gap-2 tabular-nums">
              <span>{formatDateTime(p.createdAt)}</span>
              {p.pinned && <Badge tone="info">{t("restore.pinned")}</Badge>}
            </div>
          );
        },
      },
      {
        id: "kind",
        accessorKey: "kind",
        header: () => t("restore.kindColumn"),
        cell: ({ row }) => (
          <span className="text-xn-text-muted">
            {t(`restore.kind.${row.original.kind}`, { defaultValue: row.original.kind })}
          </span>
        ),
      },
      {
        id: "deviceName",
        accessorFn: (p) => p.deviceName ?? "",
        header: () => t("restore.device"),
        cell: ({ row }) => (
          <span className="text-xn-text-muted">{row.original.deviceName ?? t("restore.removedDevice")}</span>
        ),
      },
      {
        id: "bookmarkCount",
        accessorKey: "bookmarkCount",
        header: () => t("restore.bookmarks"),
        cell: ({ row }) => (
          <span className="tabular-nums text-xn-text-muted">{formatNumber(row.original.bookmarkCount)}</span>
        ),
      },
      {
        id: "sizeBytes",
        accessorKey: "sizeBytes",
        header: () => t("restore.size"),
        cell: ({ row }) => (
          <span className="tabular-nums text-xn-text-muted">{formatBytes(row.original.sizeBytes)}</span>
        ),
      },
      {
        id: "lastRestoredAt",
        accessorFn: (p) => p.lastRestoredAt ?? "",
        header: () => t("restore.lastRestored"),
        cell: ({ row }) => (
          <span className="tabular-nums text-xn-text-muted">
            {row.original.lastRestoredAt ? formatDateTime(row.original.lastRestoredAt) : t("common.never")}
          </span>
        ),
      },
      {
        id: "actions",
        enableSorting: false,
        header: () => <span className="sr-only">{t("common.actions")}</span>,
        cell: ({ row }) => {
          const p = row.original;
          const pinLabel = p.pinned ? t("restore.unpin") : t("restore.pin");
          const isBusy = busyIds.has(p.id);
          return (
            <div data-xn-row-actions="">
              <IconActionButton label={pinLabel} size="icon-sm" disabled={isBusy} onClick={() => pinMutation.mutate(p)}>
                {p.pinned ? <PinOff aria-hidden="true" /> : <Pin aria-hidden="true" />}
              </IconActionButton>
              <IconActionButton
                label={t("common.delete")}
                tone="danger"
                size="icon-sm"
                tooltipAlign="end"
                disabled={isBusy}
                onClick={() => setPendingDelete(p)}
              >
                <Trash2 aria-hidden="true" />
              </IconActionButton>
            </div>
          );
        },
      },
    ],
    [busyIds, pinMutation, t],
  );

  if (loading) {
    return (
      <section data-xn-section="">
        <PageHeader title={t("restore.title")} />
        {showSpinner && <LoadingSkeleton label={t("common.loading")} rows={4} />}
      </section>
    );
  }

  if (supported === false) {
    return (
      <section data-xn-section="">
        <PageHeader title={t("restore.title")} />
        <Alert tone="info">{t("restore.unsupported")}</Alert>
      </section>
    );
  }

  const queryError = versionQuery.error ?? pointsQuery.error ?? settingsQuery.error;
  const used = stats?.restorePointBytes ?? points.reduce((sum, p) => sum + p.sizeBytes, 0);
  const limit = stats?.restorePointLimitBytes;
  const fraction = limit && limit > 0 ? Math.min(used / limit, 1) : 0;
  const barTone = fraction >= 0.9 ? "danger" : fraction >= 0.7 ? "warning" : "default";

  return (
    <div>
      <section data-xn-section="">
        <PageHeader title={t("restore.title")} description={t("restore.intro")} />
        {queryError && (
          <Alert role="alert" tone="error">
            {errorText(queryError)}
          </Alert>
        )}
      </section>

      <section data-xn-section="">
        <div className="xn-glass-panel max-w-2xl divide-y divide-xn-border-subtle">
          <div className="p-5 sm:p-6">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <Label htmlFor="restore-automatic" className="cursor-pointer">
                  {t("restore.automatic")}
                </Label>
                <p className="m-0 mt-1 text-xs text-xn-text-muted">{t("restore.automaticHelp")}</p>
              </div>
              <Switch
                id="restore-automatic"
                disabled={settingsQuery.isPending || !settings}
                checked={settings ? settings.restorePointsAutomatic !== false : false}
                onCheckedChange={(checked) => automaticMutation.mutate(checked)}
              />
            </div>
          </div>
          <div className="p-5 sm:p-6">
            <div className="text-xs font-medium uppercase tracking-wider text-xn-text-muted">
              {t("restore.spaceUsed")}
            </div>
            <div data-xn-font="display" className="mt-1.5 text-lg font-medium tabular-nums text-xn-text">
              {formatBytes(used)}
              {limit ? (
                <span className="font-sans text-xs font-normal text-xn-text-muted"> / {formatBytes(limit)}</span>
              ) : null}
            </div>
            {limit ? (
              <Progress value={Math.round(fraction * 100)} tone={barTone} aria-hidden="true" className="mt-2.5" />
            ) : null}
          </div>
        </div>
      </section>

      <section data-xn-section="">
        {points.length === 0 ? (
          <Empty>
            <EmptyMedia>
              <History aria-hidden="true" />
            </EmptyMedia>
            <EmptyDescription>{t("restore.none")}</EmptyDescription>
          </Empty>
        ) : (
          <DataTable
            data={filteredPoints}
            columns={columns}
            getRowId={(p) => p.id}
            sorting={sorting}
            onSortingChange={onSortingChange}
            filterConfig={{
              search: search.q ?? "",
              onSearchChange: (q) => updateSearch({ q: q || undefined }),
              facets: [
                {
                  id: "pinned",
                  label: t("restore.pinned"),
                  value: search.pinned ?? "",
                  options: [
                    { value: "pinned", label: t("restore.pinned") },
                    { value: "unpinned", label: t("restore.notPinned") },
                  ],
                  onChange: (val) => updateSearch({ pinned: (val || undefined) as RestorePointsSearch["pinned"] }),
                },
                ...(kinds.length > 0
                  ? [
                      {
                        id: "kind",
                        label: t("restore.kindColumn"),
                        value: search.kind ?? "",
                        options: kinds.map((k) => ({ value: k, label: t(`restore.kind.${k}`, { defaultValue: k }) })),
                        onChange: (val: string) => updateSearch({ kind: val || undefined }),
                      },
                    ]
                  : []),
              ],
              onClearAll: () => updateSearch({ q: undefined, kind: undefined, pinned: undefined }),
            }}
          />
        )}
      </section>

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t("common.delete")}
        message={pendingDelete ? t("restore.deleteConfirm", { date: formatDateTime(pendingDelete.createdAt) }) : ""}
        confirmLabel={t("common.delete")}
        busy={pendingDelete !== null && deleteMutation.isPending}
        onConfirm={() => {
          if (pendingDelete) deleteMutation.mutate(pendingDelete.id);
        }}
        onCancel={() => setPendingDelete(null)}
      />
    </div>
  );
}
