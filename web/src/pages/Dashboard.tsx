import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Laptop, RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { Alert } from "@/components/ui/alert";
import { IconActionButton } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { Progress } from "@/components/ui/progress";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { errorText } from "@/i18n/errors";
import { formatNumber, timeAgo } from "@/i18n/format";
import { devicesQueryOptions, serverVersionQueryOptions, syncStatsQueryOptions, useDelayedLoading } from "@/lib/query";
import { formatBytes } from "@/util/format-bytes";

function MetricItem({
  label,
  value,
  sub,
  statusDot,
}: {
  label: string;
  value: string;
  sub?: string;
  statusDot?: "success" | "muted";
}) {
  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium uppercase tracking-wider text-xn-text-muted">{label}</dt>
      <dd
        data-xn-font="display"
        className="m-0 mt-1.5 flex items-center gap-2 break-words text-xl font-medium tabular-nums text-xn-text sm:text-2xl"
      >
        {statusDot && <span className="xn-status-dot" data-tone={statusDot} aria-hidden="true" />}
        <span className="min-w-0 break-words">{value}</span>
      </dd>
      {sub && <dd className="m-0 mt-1 text-xs text-xn-text-muted">{sub}</dd>}
    </div>
  );
}

function StorageMetric({ usedBytes, limitBytes }: { usedBytes: number; limitBytes: number }) {
  const { t } = useTranslation();
  const fraction = limitBytes > 0 ? Math.min(usedBytes / limitBytes, 1) : 0;
  const percent = Math.round(fraction * 100);
  const tone = fraction >= 0.9 ? "danger" : fraction >= 0.7 ? "warning" : "default";

  return (
    <div className="min-w-0">
      <dt className="text-xs font-medium uppercase tracking-wider text-xn-text-muted">{t("dashboard.storageUsed")}</dt>
      <dd data-xn-font="display" className="m-0 mt-1.5 text-xl font-medium tabular-nums text-xn-text sm:text-2xl">
        {formatBytes(usedBytes)}
        <span className="whitespace-nowrap font-sans text-xs font-normal text-xn-text-muted">
          {" "}
          / {formatBytes(limitBytes)}
        </span>
      </dd>
      <dd className="m-0 mt-2.5">
        <Progress value={percent} tone={tone} aria-hidden="true" />
        <div className="mt-1.5 text-xs text-xn-text-muted">{t("dashboard.percentOfLimit", { percent })}</div>
      </dd>
    </div>
  );
}

export default function Dashboard() {
  const { t } = useTranslation();
  const devicesQuery = useQuery({
    ...devicesQueryOptions,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });
  const versionQuery = useQuery(serverVersionQueryOptions);
  const statsQuery = useQuery({
    ...syncStatsQueryOptions,
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  });

  const devices = devicesQuery.data;
  const version = versionQuery.data;
  const stats = statsQuery.data;
  const firstError = devicesQuery.error ?? versionQuery.error ?? statsQuery.error;
  const isRefreshing = devicesQuery.isFetching || statsQuery.isFetching || versionQuery.isFetching;
  const showDevicesSpinner = useDelayedLoading(devicesQuery.isPending);

  function refreshAll() {
    void Promise.all([devicesQuery.refetch(), statsQuery.refetch(), versionQuery.refetch()]);
  }

  const activeDevices = devices?.filter((d) => !d.revokedAt) ?? [];
  const mostRecentSync = activeDevices
    .map((d) => d.lastSeenAt)
    .filter((v): v is string => !!v)
    .sort()
    .at(-1);

  return (
    <div>
      <section data-xn-section="">
        <PageHeader
          title={t("dashboard.title")}
          actions={
            <IconActionButton
              label={t("backups.refresh")}
              tooltipAlign="end"
              disabled={isRefreshing}
              aria-busy={isRefreshing || undefined}
              onClick={refreshAll}
            >
              <RefreshCw aria-hidden="true" className={isRefreshing ? "animate-spin" : undefined} />
            </IconActionButton>
          }
        />
        {firstError && (
          <Alert role="alert" tone="error">
            {errorText(firstError)}
          </Alert>
        )}

        <div className="xn-glass-panel divide-y divide-xn-border-subtle">
          <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(min(11rem,100%),1fr))] gap-x-6 gap-y-5 p-5 sm:p-6">
            <MetricItem
              label={t("dashboard.connection")}
              value={versionQuery.error ? t("dashboard.disconnected") : version ? t("dashboard.connected") : "…"}
              sub={version ? t("dashboard.protocol", { version: version.protocolVersion }) : undefined}
              statusDot={!versionQuery.error && version ? "success" : "muted"}
            />
            <MetricItem label={t("dashboard.lastSync")} value={mostRecentSync ? timeAgo(mostRecentSync) : "—"} />
            <MetricItem label={t("dashboard.devices")} value={formatNumber(activeDevices.length)} />
            <MetricItem
              label={t("dashboard.syncHealth")}
              value={activeDevices.length > 0 ? t("dashboard.healthy") : t("dashboard.noDevices")}
              statusDot={activeDevices.length > 0 ? "success" : "muted"}
            />
          </dl>

          <dl className="m-0 grid grid-cols-[repeat(auto-fit,minmax(min(11rem,100%),1fr))] gap-x-6 gap-y-5 p-5 sm:p-6">
            <MetricItem label={t("dashboard.bookmarksSynced")} value={stats ? formatNumber(stats.bookmarks) : "…"} />
            <MetricItem label={t("dashboard.historySynced")} value={stats ? formatNumber(stats.historyVisits) : "…"} />
            <MetricItem label={t("dashboard.tabsSynced")} value={stats ? formatNumber(stats.tabs) : "…"} />
            {stats && <StorageMetric usedBytes={stats.storageBytes} limitBytes={stats.storageLimitBytes} />}
          </dl>
        </div>
      </section>

      <section data-xn-section="">
        <h2 className="m-0 text-base font-semibold text-xn-text">{t("dashboard.recentDevices")}</h2>
        {!devices ? (
          showDevicesSpinner ? (
            <LoadingSkeleton label={t("common.loading")} rows={3} />
          ) : null
        ) : activeDevices.length === 0 ? (
          <Empty>
            <EmptyMedia>
              <Laptop aria-hidden="true" />
            </EmptyMedia>
            <EmptyDescription>{t("dashboard.noneRegistered")}</EmptyDescription>
          </Empty>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("common.name")}</TableHead>
                <TableHead>{t("common.browser")}</TableHead>
                <TableHead>{t("dashboard.lastSeen")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {activeDevices.slice(0, 5).map((d) => (
                <TableRow key={d.id}>
                  <TableCell className="font-medium text-xn-text">{d.name}</TableCell>
                  <TableCell className="text-xn-text-muted">{d.browser ?? "—"}</TableCell>
                  <TableCell className="tabular-nums text-xn-text-muted">{timeAgo(d.lastSeenAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </section>
    </div>
  );
}
