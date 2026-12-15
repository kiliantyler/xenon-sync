import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Ban, Laptop, Pencil } from "lucide-react";
import { toast } from "sonner";
import * as api from "@/api/client";
import type { DevicesSearch } from "@/api/schemas";
import ConfirmDialog from "@/components/ConfirmDialog";
import { PageHeader } from "@/components/PageHeader";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, IconActionButton } from "@/components/ui/button";
import { DataTable, type DataTableColumnDef } from "@/components/ui/data-table";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { cleanSearchPatch, useUrlSorting } from "@/hooks/use-url-table-state";
import { errorText } from "@/i18n/errors";
import { formatDate, formatDateTime } from "@/i18n/format";
import { devicesQueryOptions, getSessionGeneration, isCurrentSession, queryKeys, useDelayedLoading } from "@/lib/query";

const EMPTY_DEVICES: api.DevicePublic[] = [];

function DeviceRenameInput({
  deviceId,
  initialName,
  onCancel,
  onSubmit,
}: {
  deviceId: string;
  initialName: string;
  onCancel: () => void;
  onSubmit: (id: string, name: string) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(initialName);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  return (
    <Input
      ref={inputRef}
      aria-label={t("common.name")}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === "Enter") onSubmit(deviceId, draft);
        if (e.key === "Escape") onCancel();
      }}
      onBlur={() => onSubmit(deviceId, draft)}
    />
  );
}

/** Stable inline-rename cell so typing never recreates table columns or drops input focus. */
function DeviceNameCell({
  device,
  isRenaming,
  onStartRename,
  onCancel,
  onSubmit,
}: {
  device: api.DevicePublic;
  isRenaming: boolean;
  onStartRename: (id: string) => void;
  onCancel: () => void;
  onSubmit: (id: string, name: string) => void;
}) {
  if (isRenaming) {
    return <DeviceRenameInput deviceId={device.id} initialName={device.name} onCancel={onCancel} onSubmit={onSubmit} />;
  }

  return (
    <Button
      variant="ghost"
      className="group justify-start gap-2 px-1.5 py-1 text-start font-medium text-xn-text"
      onClick={() => onStartRename(device.id)}
    >
      <span>{device.name}</span>
      <Pencil
        aria-hidden="true"
        className="h-3.5 w-3.5 text-xn-text-muted opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none"
      />
    </Button>
  );
}

export default function Devices() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const search = useSearch({ from: "/_app/devices" });
  const navigate = useNavigate({ from: "/devices" });

  const devicesQuery = useQuery(devicesQueryOptions);
  const devices = devicesQuery.data ?? EMPTY_DEVICES;
  const devicesRef = useRef(devices);
  useEffect(() => {
    devicesRef.current = devices;
  }, [devices]);
  const showSpinner = useDelayedLoading(devicesQuery.isPending);

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [pendingRevokeId, setPendingRevokeId] = useState<string | null>(null);

  const updateSearch = useCallback(
    (patch: Partial<DevicesSearch>) => {
      void navigate({
        search: (prev) => cleanSearchPatch(prev, patch),
        replace: true,
      });
    },
    [navigate],
  );

  const renameMutation = useMutation({
    mutationFn: ({ id, name }: { id: string; name: string }) => api.renameDevice(id, name),
    onMutate: () => ({ sessionGen: getSessionGeneration() }),
    onSuccess: async (_saved, _vars, context) => {
      if (!context || !isCurrentSession(context.sessionGen)) return;
      setRenamingId(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.devices });
      toast.success(t("sync.saved"));
    },
    onError: (err, _vars, context) => {
      if (context && !isCurrentSession(context.sessionGen)) return;
      toast.error(errorText(err));
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (id: string) => api.revokeDevice(id),
    onMutate: () => ({ sessionGen: getSessionGeneration() }),
    onSuccess: async (_revoked, _id, context) => {
      if (!context || !isCurrentSession(context.sessionGen)) return;
      setPendingRevokeId(null);
      await queryClient.invalidateQueries({ queryKey: queryKeys.devices });
      toast.success(t("devices.revoked"));
    },
    onError: (err, _id, context) => {
      if (context && !isCurrentSession(context.sessionGen)) return;
      toast.error(errorText(err));
    },
  });

  const renameMutate = renameMutation.mutate;

  const handleRenameSubmit = useCallback(
    (id: string, draft: string) => {
      const trimmed = draft.trim();
      const existing = devicesRef.current.find((d) => d.id === id);
      if (!trimmed || trimmed === existing?.name) {
        setRenamingId(null);
        return;
      }
      renameMutate({ id, name: trimmed });
    },
    [renameMutate],
  );

  const handleRenameCancel = useCallback(() => setRenamingId(null), []);

  const browsers = useMemo(() => [...new Set(devices.map((d) => d.browser ?? "").filter(Boolean))].sort(), [devices]);

  const filteredDevices = useMemo(() => {
    const q = search.q?.trim().toLowerCase() ?? "";
    return devices.filter((d) => {
      if (search.status === "active" && d.revokedAt) return false;
      if (search.status === "revoked" && !d.revokedAt) return false;
      if (search.browser && (d.browser ?? "") !== search.browser) return false;
      if (q) {
        const hay = `${d.name} ${d.browser ?? ""} ${d.platform ?? ""} ${d.extensionVersion ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [devices, search.browser, search.q, search.status]);

  const { sorting, onSortingChange } = useUrlSorting(search.sort, search.dir, updateSearch);

  const columns = useMemo<DataTableColumnDef<api.DevicePublic>[]>(
    () => [
      {
        id: "name",
        accessorKey: "name",
        header: () => t("common.name"),
        cell: ({ row }) => (
          <DeviceNameCell
            device={row.original}
            isRenaming={renamingId === row.original.id}
            onStartRename={setRenamingId}
            onCancel={handleRenameCancel}
            onSubmit={handleRenameSubmit}
          />
        ),
      },
      {
        id: "browser",
        accessorFn: (d) => d.browser ?? "",
        header: () => t("common.browser"),
        cell: ({ row }) => <span className="text-xn-text-muted">{row.original.browser ?? "—"}</span>,
      },
      {
        id: "platform",
        accessorFn: (d) => d.platform ?? "",
        header: () => t("devices.platform"),
        cell: ({ row }) => <span className="text-xn-text-muted">{row.original.platform ?? "—"}</span>,
      },
      {
        id: "extensionVersion",
        accessorFn: (d) => d.extensionVersion ?? "",
        enableSorting: false,
        header: () => t("devices.extension"),
        cell: ({ row }) => <span className="text-xn-text-muted">{row.original.extensionVersion ?? "—"}</span>,
      },
      {
        id: "lastSeenAt",
        accessorFn: (d) => d.lastSeenAt ?? "",
        header: () => t("devices.lastSeen"),
        cell: ({ row }) => (
          <span className="tabular-nums text-xn-text-muted">
            {row.original.lastSeenAt ? formatDateTime(row.original.lastSeenAt) : t("common.never")}
          </span>
        ),
      },
      {
        id: "createdAt",
        accessorKey: "createdAt",
        header: () => t("devices.created"),
        cell: ({ row }) => (
          <span className="tabular-nums text-xn-text-muted">{formatDate(row.original.createdAt)}</span>
        ),
      },
      {
        id: "status",
        accessorFn: (d) => (d.revokedAt ? "revoked" : "active"),
        header: () => t("devices.status"),
        cell: ({ row }) =>
          row.original.revokedAt ? (
            <Badge tone="danger">{t("devices.revoked")}</Badge>
          ) : (
            <Badge tone="success">{t("devices.active")}</Badge>
          ),
      },
      {
        id: "actions",
        enableSorting: false,
        header: () => <span className="sr-only">{t("common.actions")}</span>,
        cell: ({ row }) =>
          !row.original.revokedAt ? (
            <IconActionButton
              label={t("common.revoke")}
              tone="danger"
              size="icon-sm"
              tooltipAlign="end"
              onClick={() => setPendingRevokeId(row.original.id)}
            >
              <Ban aria-hidden="true" />
            </IconActionButton>
          ) : null,
      },
    ],
    [handleRenameCancel, handleRenameSubmit, renamingId, t],
  );

  return (
    <section data-xn-section="">
      <PageHeader title={t("devices.title")} />
      {devicesQuery.error && (
        <Alert role="alert" tone="error">
          {errorText(devicesQuery.error)}
        </Alert>
      )}
      {devicesQuery.isPending ? (
        showSpinner ? (
          <LoadingSkeleton label={t("common.loading")} rows={4} />
        ) : null
      ) : devices.length === 0 ? (
        <Empty>
          <EmptyMedia>
            <Laptop aria-hidden="true" />
          </EmptyMedia>
          <EmptyDescription>{t("devices.none")}</EmptyDescription>
        </Empty>
      ) : (
        <DataTable
          data={filteredDevices}
          columns={columns}
          getRowId={(d) => d.id}
          sorting={sorting}
          onSortingChange={onSortingChange}
          filterConfig={{
            search: search.q ?? "",
            searchPlaceholder: t("rulesets.devicesSearch"),
            onSearchChange: (q) => updateSearch({ q: q || undefined }),
            facets: [
              {
                id: "status",
                label: t("devices.status"),
                value: search.status ?? "",
                options: [
                  { value: "active", label: t("devices.active") },
                  { value: "revoked", label: t("devices.revoked") },
                ],
                onChange: (val) => updateSearch({ status: (val || undefined) as DevicesSearch["status"] }),
              },
              ...(browsers.length > 0
                ? [
                    {
                      id: "browser",
                      label: t("common.browser"),
                      value: search.browser ?? "",
                      options: browsers.map((b) => ({ value: b, label: b })),
                      onChange: (val: string) => updateSearch({ browser: val || undefined }),
                    },
                  ]
                : []),
            ],
            onClearAll: () => updateSearch({ q: undefined, status: undefined, browser: undefined }),
          }}
        />
      )}
      <ConfirmDialog
        open={pendingRevokeId !== null}
        title={t("common.revoke")}
        message={t("devices.revokeConfirm")}
        confirmLabel={t("common.revoke")}
        busy={revokeMutation.isPending}
        onConfirm={() => {
          if (pendingRevokeId) revokeMutation.mutate(pendingRevokeId);
        }}
        onCancel={() => setPendingRevokeId(null)}
      />
    </section>
  );
}
