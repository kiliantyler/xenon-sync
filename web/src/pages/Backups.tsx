import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Check, Clock, Copy, Database, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import type * as api from "@/api/client";
import type { BackupsSearch } from "@/api/schemas";
import { PageHeader } from "@/components/PageHeader";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { IconActionButton } from "@/components/ui/button";
import { DataTable, type DataTableColumnDef } from "@/components/ui/data-table";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { cleanSearchPatch } from "@/hooks/use-url-table-state";
import { errorText } from "@/i18n/errors";
import { formatDateTime } from "@/i18n/format";
import { backupsQueryOptions, serverVersionQueryOptions, useDelayedLoading } from "@/lib/query";
import { formatBytes } from "@/util/format-bytes";

const EVENT_TONE: Record<string, "success" | "danger" | "info"> = {
  completed: "success",
  failed: "danger",
  restored: "info",
};

// Operator commands, as in docs/deployment.md "Backups > Commands".
const COMMANDS: { key: string; command: string }[] = [
  { key: "backupNow", command: "docker compose run --rm server backup-now" },
  { key: "listBackups", command: "docker compose run --rm server list-backups" },
  { key: "stop", command: "docker compose stop server" },
  { key: "restoreNewest", command: "docker compose run --rm server restore-backup" },
  { key: "restoreFile", command: "docker compose run --rm server restore-backup <file>" },
  { key: "start", command: "docker compose up -d server" },
];

export default function Backups() {
  const { t } = useTranslation();
  const search = useSearch({ from: "/_app/backups" });
  const navigate = useNavigate({ from: "/backups" });

  const versionQuery = useQuery(serverVersionQueryOptions);
  const supported = versionQuery.data ? versionQuery.data.backups === true : undefined;
  const backupsQuery = useQuery({
    ...backupsQueryOptions,
    enabled: supported === true,
  });

  const status = backupsQuery.data;
  const loading = versionQuery.isPending || (supported === true && backupsQuery.isPending);
  const showSpinner = useDelayedLoading(loading);
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const updateSearch = useCallback(
    (patch: Partial<BackupsSearch>) => {
      void navigate({
        search: (prev) => cleanSearchPatch(prev, patch),
        replace: true,
      });
    },
    [navigate],
  );

  async function copyCommand(key: string, command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCmd(key);
      toast.success(t("notice.copied"));
      setTimeout(() => setCopiedCmd((current) => (current === key ? null : current)), 1500);
    } catch {
      // Clipboard unavailable; command text remains selectable.
    }
  }

  const fileColumns = useMemo<DataTableColumnDef<api.BackupFile>[]>(
    () => [
      {
        id: "createdAt",
        accessorKey: "createdAt",
        header: () => t("backups.created"),
        cell: ({ row }) => <span className="tabular-nums">{formatDateTime(row.original.createdAt)}</span>,
      },
      {
        id: "kind",
        accessorKey: "kind",
        header: () => t("backups.kindColumn"),
        cell: ({ row }) => (
          <span className="text-xn-text-muted">
            {t(`backups.kind.${row.original.kind}`, { defaultValue: row.original.kind })}
          </span>
        ),
      },
      {
        id: "sizeBytes",
        accessorKey: "sizeBytes",
        header: () => t("backups.size"),
        cell: ({ row }) => (
          <span className="tabular-nums text-xn-text-muted">{formatBytes(row.original.sizeBytes)}</span>
        ),
      },
      {
        id: "name",
        accessorKey: "name",
        header: () => t("backups.file"),
        cell: ({ row }) => <span className="break-all font-mono text-xs text-xn-text-muted">{row.original.name}</span>,
      },
    ],
    [t],
  );

  const historyColumns = useMemo<DataTableColumnDef<api.BackupEvent>[]>(
    () => [
      {
        id: "at",
        accessorKey: "at",
        header: () => t("backups.time"),
        cell: ({ row }) => <span className="tabular-nums">{formatDateTime(row.original.at)}</span>,
      },
      {
        id: "event",
        accessorKey: "event",
        header: () => t("backups.result"),
        cell: ({ row }) => (
          <Badge tone={EVENT_TONE[row.original.event] ?? "info"}>
            {t(`backups.event.${row.original.event}`, { defaultValue: row.original.event })}
          </Badge>
        ),
      },
      {
        id: "kind",
        accessorFn: (h) => h.kind ?? "",
        header: () => t("backups.kindColumn"),
        cell: ({ row }) => (
          <span className="text-xn-text-muted">
            {row.original.kind ? t(`backups.kind.${row.original.kind}`, { defaultValue: row.original.kind }) : "–"}
          </span>
        ),
      },
      {
        id: "bytes",
        accessorFn: (h) => h.bytes ?? 0,
        header: () => t("backups.size"),
        cell: ({ row }) => (
          <span className="tabular-nums text-xn-text-muted">
            {row.original.bytes != null ? formatBytes(row.original.bytes) : "–"}
          </span>
        ),
      },
    ],
    [t],
  );

  const fileKinds = useMemo(() => [...new Set((status?.files ?? []).map((f) => f.kind))].sort(), [status?.files]);

  const filteredFiles = useMemo(() => {
    const files = status?.files ?? [];
    const fq = search.fq?.trim().toLowerCase() ?? "";
    return files.filter((f) => {
      if (search.fkind && f.kind !== search.fkind) return false;
      if (fq && !`${f.name} ${f.kind}`.toLowerCase().includes(fq)) return false;
      return true;
    });
  }, [search.fkind, search.fq, status?.files]);

  const filteredHistory = useMemo(() => {
    const history = status?.history ?? [];
    const q = search.q?.trim().toLowerCase() ?? "";
    return history.filter((h) => {
      if (search.event && h.event !== search.event) return false;
      if (q) {
        const hay = `${h.event} ${h.kind ?? ""} ${h.file ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [search.event, search.q, status?.history]);

  if (loading) {
    return (
      <section data-xn-section="">
        <PageHeader title={t("backups.title")} />
        {showSpinner && <LoadingSkeleton label={t("common.loading")} rows={4} />}
      </section>
    );
  }

  if (supported === false) {
    return (
      <section data-xn-section="">
        <PageHeader title={t("backups.title")} />
        <Alert tone="info">{t("backups.unsupported")}</Alert>
      </section>
    );
  }

  const queryError = versionQuery.error ?? backupsQuery.error;

  const isRefreshing = versionQuery.isFetching || backupsQuery.isFetching;

  async function handleRefresh() {
    if (versionQuery.error || !versionQuery.data) {
      const next = await versionQuery.refetch();
      if (next.data?.backups === true) {
        await backupsQuery.refetch();
      }
      return;
    }
    await backupsQuery.refetch();
  }

  return (
    <div>
      <section data-xn-section="">
        <PageHeader
          title={t("backups.title")}
          description={t("backups.intro")}
          actions={
            <IconActionButton
              label={t("backups.refresh")}
              tooltipAlign="end"
              disabled={isRefreshing}
              aria-busy={isRefreshing || undefined}
              onClick={() => void handleRefresh()}
            >
              <RefreshCw aria-hidden="true" className={isRefreshing ? "animate-spin" : undefined} />
            </IconActionButton>
          }
        />
        {queryError && (
          <Alert role="alert" tone="error">
            {errorText(queryError)}
          </Alert>
        )}
      </section>

      {status && !status.enabled && (
        <section data-xn-section="">
          <Alert tone="info">
            {status.offReason === "missingKey"
              ? t("backups.offMissingKey")
              : status.offReason === "invalidKey"
                ? t("backups.offInvalidKey")
                : t("backups.off")}
          </Alert>
        </section>
      )}

      {status?.enabled && (
        <>
          <section data-xn-section="">
            <div className="xn-glass-panel p-5 sm:p-6">
              <dl className="m-0 grid gap-6 sm:grid-cols-3">
                <div>
                  <dt className="text-xs font-medium uppercase tracking-wider text-xn-text-muted">
                    {t("backups.schedule")}
                  </dt>
                  <dd dir="ltr" className="m-0 mt-1.5 text-start font-mono text-sm text-xn-text">
                    {t("backups.cronValue", { cron: status.cron })}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-medium uppercase tracking-wider text-xn-text-muted">
                    {t("backups.nextRun")}
                  </dt>
                  <dd className="m-0 mt-1.5 tabular-nums text-sm text-xn-text">
                    {status.nextRunAt ? formatDateTime(status.nextRunAt) : "–"}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs font-medium uppercase tracking-wider text-xn-text-muted">
                    {t("backups.keepLast")}
                  </dt>
                  <dd data-xn-font="display" className="m-0 mt-1.5 tabular-nums text-lg font-medium text-xn-text">
                    {status.keepLast}
                  </dd>
                </div>
              </dl>
            </div>
          </section>

          <section data-xn-section="">
            <h2 className="m-0 text-base font-semibold text-xn-text">{t("backups.recentTitle")}</h2>
            {status.files.length === 0 ? (
              <Empty>
                <EmptyMedia>
                  <Database aria-hidden="true" />
                </EmptyMedia>
                <EmptyDescription>{t("backups.noFiles")}</EmptyDescription>
              </Empty>
            ) : (
              <DataTable
                data={filteredFiles}
                columns={fileColumns}
                getRowId={(f) => f.name}
                filterConfig={{
                  search: search.fq ?? "",
                  onSearchChange: (fq) => updateSearch({ fq: fq || undefined }),
                  facets:
                    fileKinds.length > 0
                      ? [
                          {
                            id: "fkind",
                            label: t("backups.kindColumn"),
                            value: search.fkind ?? "",
                            options: fileKinds.map((k) => ({
                              value: k,
                              label: t(`backups.kind.${k}`, { defaultValue: k }),
                            })),
                            onChange: (val) => updateSearch({ fkind: val || undefined }),
                          },
                        ]
                      : undefined,
                  onClearAll: () => updateSearch({ fq: undefined, fkind: undefined }),
                }}
              />
            )}
          </section>

          <section data-xn-section="">
            <h2 className="m-0 text-base font-semibold text-xn-text">{t("backups.historyTitle")}</h2>
            {status.history.length === 0 ? (
              <Empty>
                <EmptyMedia>
                  <Clock aria-hidden="true" />
                </EmptyMedia>
                <EmptyDescription>{t("backups.noHistory")}</EmptyDescription>
              </Empty>
            ) : (
              <DataTable
                data={filteredHistory}
                columns={historyColumns}
                getRowId={(h, i) => `${h.at}-${i}`}
                filterConfig={{
                  search: search.q ?? "",
                  onSearchChange: (q) => updateSearch({ q: q || undefined }),
                  facets: [
                    {
                      id: "event",
                      label: t("backups.result"),
                      value: search.event ?? "",
                      options: [
                        { value: "completed", label: t("backups.event.completed") },
                        { value: "failed", label: t("backups.event.failed") },
                        { value: "restored", label: t("backups.event.restored") },
                      ],
                      onChange: (val) => updateSearch({ event: (val || undefined) as BackupsSearch["event"] }),
                    },
                  ],
                  onClearAll: () => updateSearch({ q: undefined, event: undefined }),
                }}
              />
            )}
            {status.history.some((h) => h.event === "failed") && (
              <p className="m-0 text-xs text-xn-text-muted">{t("backups.failedHelp")}</p>
            )}
          </section>

          <section data-xn-section="">
            <h2 className="m-0 text-base font-semibold text-xn-text">{t("backups.commandsTitle")}</h2>
            <p className="m-0 text-sm text-xn-text-secondary">{t("backups.commandsIntro")}</p>
            <div className="xn-glass-panel px-5">
              <ul data-xn-list="">
                {COMMANDS.map((c) => {
                  const isCopied = copiedCmd === c.key;
                  return (
                    <li key={c.key} data-xn-row="" className="px-0">
                      <div data-xn-row-main="">
                        <div data-xn-row-title="">{t(`backups.cmd.${c.key}`)}</div>
                        <code dir="ltr" className="block break-all text-start text-xs text-xn-text-secondary">
                          {c.command}
                        </code>
                      </div>
                      <div data-xn-row-actions="">
                        <IconActionButton
                          label={isCopied ? t("notice.copied") : t("notice.copy")}
                          size="icon-sm"
                          tooltipAlign="end"
                          onClick={() => void copyCommand(c.key, c.command)}
                        >
                          {isCopied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
                        </IconActionButton>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          </section>
        </>
      )}
    </div>
  );
}
