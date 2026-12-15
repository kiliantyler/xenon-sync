import { useDeferredValue, useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { AppWindow, Bookmark, ChevronRight, Folder, FolderOpen, History, Lock, RefreshCw, Search } from "lucide-react";
import type { VaultSearch } from "@/api/schemas";
import { PageHeader } from "@/components/PageHeader";
import UnlockForm from "@/components/UnlockForm";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button, IconActionButton } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Empty as EmptyState, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { FilterPopover } from "@/components/ui/filter-popover";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { VirtualList } from "@/components/ui/virtual-list";
import { useLockVaultAction } from "@/hooks/use-session-actions";
import { cleanSearchPatch } from "@/hooks/use-url-table-state";
import { errorText } from "@/i18n/errors";
import { formatDateTime, formatNumber } from "@/i18n/format";
import { devicesQueryOptions } from "@/lib/query";
import { cn } from "@/lib/utils";
import { loadVault, useUnlocked, useVaultState } from "@/vault/store";
import type { VaultBookmark, VaultData, VaultFolder, VaultVisit } from "@/vault/types";
import {
  bookmarkPath,
  buildBookmarkTree,
  filterBookmarks,
  filterHistory,
  groupTabs,
  safeHref,
  searchTerms,
  type BookmarkNode,
} from "@/vault/view";

type VaultTab = "bookmarks" | "history" | "tabs";

const PAGE_SIZE = 200;

/** A title and address that is a link when the address is a web address. */
function Entry({ title, url, meta }: { title: string; url: string; meta?: string }) {
  const { t } = useTranslation();
  const href = safeHref(url);
  const label = title || url || t("vault.untitled");
  return (
    <div data-xn-row-main="">
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          data-xn-link=""
          data-xn-row-title=""
          className="truncate"
        >
          {label}
        </a>
      ) : (
        <span data-xn-row-title="" className="truncate">
          {label}
        </span>
      )}
      <div data-xn-row-meta="ltr" className="truncate">
        {url}
      </div>
      {meta && (
        <div data-xn-row-meta="" className="truncate">
          {meta}
        </div>
      )}
    </div>
  );
}

function Row({ children }: { children: React.ReactNode }) {
  return <li data-xn-row="interactive">{children}</li>;
}

function Empty({ text, icon }: { text: string; icon?: React.ReactNode }) {
  return (
    <EmptyState>
      {icon && <EmptyMedia>{icon}</EmptyMedia>}
      <EmptyDescription>{text}</EmptyDescription>
    </EmptyState>
  );
}

function ShowMore({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }) {
  const { t } = useTranslation();
  if (shown >= total) return null;
  return (
    <div className="border-t border-xn-border-subtle py-3 text-center">
      <Button variant="secondary" onClick={onMore}>
        {t("vault.showMore")} ({formatNumber(total - shown)})
      </Button>
    </div>
  );
}

/** Top-level folders open at first, up to this many, so an account with
 * hundreds of them doesn't build every folder's rows at once. */
const OPEN_TOP_LEVEL_FOLDERS = 3;

function FolderNode({
  node,
  depth,
  position,
}: {
  node: Extract<BookmarkNode, { kind: "folder" }>;
  depth: number;
  /** Index among its siblings. */
  position: number;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(depth === 0 && position < OPEN_TOP_LEVEL_FOLDERS);
  return (
    <li className="border-t border-xn-border-subtle first:border-t-0">
      <Collapsible open={open} onOpenChange={setOpen}>
        <CollapsibleTrigger asChild>
          <button
            type="button"
            className="flex min-h-10 w-full cursor-pointer items-center gap-2 py-2 pe-3 text-start text-sm font-medium text-xn-text transition-colors hover:bg-xn-surface-glass focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)] [@media(pointer:coarse)]:min-h-11"
            style={{ paddingInlineStart: `${0.75 + depth * 1.25}rem` }}
          >
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "h-4 w-4 shrink-0 text-xn-text-muted transition-transform duration-150 motion-reduce:transition-none rtl:rotate-180",
                open && "rotate-90 rtl:rotate-90",
              )}
            />
            {open ? (
              <FolderOpen aria-hidden="true" className="h-4 w-4 shrink-0 text-xn-accent" />
            ) : (
              <Folder aria-hidden="true" className="h-4 w-4 shrink-0 text-xn-text-muted" />
            )}
            <span className="min-w-0 flex-1 truncate">{node.folder.title || t("vault.untitled")}</span>
            <Badge tone="neutral" className="tabular-nums">
              {formatNumber(node.children.length)}
            </Badge>
          </button>
        </CollapsibleTrigger>
        <CollapsibleContent>{open && <Tree nodes={node.children} depth={depth + 1} />}</CollapsibleContent>
      </Collapsible>
    </li>
  );
}

/** One level of the folder tree. */
function Tree({ nodes, depth }: { nodes: BookmarkNode[]; depth: number }) {
  const [limit, setLimit] = useState(PAGE_SIZE);
  return (
    <>
      <ul data-xn-list="">
        {nodes.slice(0, limit).map((node, index) =>
          node.kind === "folder" ? (
            <FolderNode key={node.folder.id} node={node} depth={depth} position={index} />
          ) : (
            <li
              key={node.bookmark.id}
              data-xn-row="interactive"
              style={{ paddingInlineStart: `${0.75 + depth * 1.25 + 1.25}rem` }}
            >
              <Entry title={node.bookmark.title} url={node.bookmark.url} />
            </li>
          ),
        )}
      </ul>
      <ShowMore shown={limit} total={nodes.length} onMore={() => setLimit(limit + PAGE_SIZE)} />
    </>
  );
}

function BookmarksPanel({ data, terms }: { data: VaultData; terms: string[] }) {
  const { t } = useTranslation();
  const tree = useMemo(() => buildBookmarkTree(data.folders, data.bookmarks), [data.folders, data.bookmarks]);
  const folders = useMemo(() => new Map<string, VaultFolder>(data.folders.map((f) => [f.id, f])), [data.folders]);
  const matches = useMemo<VaultBookmark[]>(
    () => (terms.length === 0 ? [] : filterBookmarks(data.bookmarks, terms)),
    [data.bookmarks, terms],
  );

  if (data.bookmarks.length === 0)
    return <Empty text={t("vault.noBookmarks")} icon={<Bookmark aria-hidden="true" />} />;
  if (terms.length === 0) return <Tree nodes={tree} depth={0} />;
  if (matches.length === 0) return <Empty text={t("vault.noResults")} icon={<Search aria-hidden="true" />} />;
  return (
    <VirtualList
      items={matches}
      estimateSize={72}
      getItemKey={(b) => b.id}
      className="max-h-[36rem]"
      renderItem={(b) => (
        <div data-xn-row="interactive">
          <Entry title={b.title} url={b.url} meta={bookmarkPath(b, folders).join(" / ") || undefined} />
        </div>
      )}
    />
  );
}

function HistoryPanel({ history, terms }: { history: VaultVisit[]; terms: string[] }) {
  const { t } = useTranslation();
  const matches = useMemo(() => filterHistory(history, terms), [history, terms]);

  if (history.length === 0) return <Empty text={t("vault.noHistory")} icon={<History aria-hidden="true" />} />;
  if (matches.length === 0) return <Empty text={t("vault.noResults")} icon={<Search aria-hidden="true" />} />;
  return (
    <VirtualList
      items={matches}
      estimateSize={72}
      getItemKey={(v, i) => `${v.t}-${i}`}
      className="max-h-[36rem]"
      renderItem={(v) => (
        <div data-xn-row="interactive">
          <Entry title={v.title} url={v.url} meta={formatDateTime(new Date(v.t))} />
        </div>
      )}
    />
  );
}

function TabsPanel({
  data,
  terms,
  deviceNames,
}: {
  data: VaultData;
  terms: string[];
  deviceNames: Map<string, string>;
}) {
  const { t } = useTranslation();
  const devices = useMemo(() => groupTabs(data, terms), [data, terms]);

  if (data.tabs.length === 0) return <Empty text={t("vault.noTabs")} icon={<AppWindow aria-hidden="true" />} />;
  if (devices.length === 0) return <Empty text={t("vault.noResults")} icon={<Search aria-hidden="true" />} />;
  return (
    <div>
      {devices.map((device) => (
        <section key={device.deviceId} data-xn-section="">
          <h3 className="m-0 text-sm font-semibold text-xn-text">
            {deviceNames.get(device.deviceId) ?? t("vault.unknownDevice", { id: device.deviceId.slice(0, 8) })}
          </h3>
          {device.windows.map((win, n) => (
            <div key={win.windowId} className="flex flex-col gap-2">
              <h4 className="m-0 text-xs font-medium text-xn-text-muted">
                {t(win.window?.focused ? "vault.windowFocused" : "vault.window", { n: n + 1 })}
              </h4>
              {win.groups.map((group, g) => (
                <div key={group.group?.id ?? `none-${g}`}>
                  {group.group && (
                    <div className="mb-1 text-xs font-medium text-xn-text-secondary">
                      {group.group.title || t("vault.unnamedGroup")}
                    </div>
                  )}
                  <ul data-xn-list="">
                    {group.tabs.map((tab) => (
                      <Row key={tab.id}>
                        <Entry title={tab.title} url={tab.url} meta={tab.pinned ? t("vault.pinned") : undefined} />
                      </Row>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

function VaultView({ data, loadedAt }: { data: VaultData; loadedAt: number }) {
  const { t } = useTranslation();
  const search = useSearch({ from: "/_app/vault" });
  const navigate = useNavigate({ from: "/vault" });
  const tab: VaultTab = search.tab ?? "bookmarks";
  // Plaintext decrypted-vault searches stay strictly in component memory (never URL/history/logs).
  const [query, setQuery] = useState("");
  const deferred = useDeferredValue(query);
  const terms = useMemo(() => searchTerms(deferred), [deferred]);

  const devicesQuery = useQuery(devicesQueryOptions);
  const deviceNames = useMemo(() => new Map((devicesQuery.data ?? []).map((d) => [d.id, d.name])), [devicesQuery.data]);

  function updateTab(nextTab: VaultTab) {
    void navigate({
      search: (prev) => cleanSearchPatch<VaultSearch>(prev, { tab: nextTab }, { tab: "bookmarks" }),
      replace: true,
    });
  }

  const tabs: Array<{ id: VaultTab; label: string; count: number }> = [
    { id: "bookmarks", label: t("vault.tabBookmarks"), count: data.bookmarks.length },
    { id: "history", label: t("vault.tabHistory"), count: data.history.length },
    { id: "tabs", label: t("vault.tabTabs"), count: data.tabs.length },
  ];

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-xs text-xn-text-muted">
        {t("vault.readOnly")} {t("vault.loadedAt", { when: formatDateTime(new Date(loadedAt)) })}
      </p>
      {data.unreadable > 0 && (
        <Alert tone="warning">{t("vault.unreadableNote", { n: formatNumber(data.unreadable) })}</Alert>
      )}
      {data.incomplete > 0 && (
        <Alert tone="warning">{t("vault.incompleteNote", { n: formatNumber(data.incomplete) })}</Alert>
      )}
      <FilterPopover
        config={{
          search: query,
          searchPlaceholder: t("vault.searchPlaceholder"),
          onSearchChange: setQuery,
          onClearAll: () => setQuery(""),
        }}
      />
      <Tabs value={tab} onValueChange={(v) => updateTab(v as VaultTab)}>
        <TabsList>
          {tabs.map((item) => (
            <TabsTrigger key={item.id} value={item.id}>
              <span>{item.label}</span>
              <span className="text-xs tabular-nums text-xn-text-muted">{formatNumber(item.count)}</span>
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="bookmarks">
          <BookmarksPanel data={data} terms={terms} />
        </TabsContent>
        <TabsContent value="history">
          <HistoryPanel history={data.history} terms={terms} />
        </TabsContent>
        <TabsContent value="tabs">
          <TabsPanel data={data} terms={terms} deviceNames={deviceNames} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

export default function Vault() {
  const { t } = useTranslation();
  const unlocked = useUnlocked();
  const state = useVaultState();
  const handleLockVault = useLockVaultAction();

  // Unlocked with nothing loaded yet (just signed in, or just unlocked).
  useEffect(() => {
    if (unlocked && state.status === "idle") loadVault();
  }, [unlocked, state.status]);

  return (
    <section data-xn-section="">
      <PageHeader
        title={t("vault.title")}
        actions={
          unlocked ? (
            <>
              <IconActionButton
                label={t("vault.refresh")}
                disabled={state.status === "loading"}
                aria-busy={state.status === "loading" || undefined}
                onClick={() => loadVault()}
              >
                <RefreshCw aria-hidden="true" />
              </IconActionButton>
              <IconActionButton label={t("vault.lock")} tooltipAlign="end" onClick={handleLockVault}>
                <Lock aria-hidden="true" />
              </IconActionButton>
            </>
          ) : undefined
        }
      />

      {!unlocked ? (
        <UnlockForm />
      ) : state.status === "ready" ? (
        <VaultView data={state.data} loadedAt={state.loadedAt} />
      ) : state.status === "unsupported" ? (
        <Alert role="alert" tone="warning">
          {t("vault.unsupported")}
        </Alert>
      ) : state.status === "error" ? (
        <div className="flex flex-col items-start gap-3">
          <Alert role="alert" tone="error">
            {errorText(state.error)}
          </Alert>
          <IconActionButton label={t("vault.retry")} tone="subtle" onClick={() => loadVault()}>
            <RefreshCw aria-hidden="true" />
          </IconActionButton>
        </div>
      ) : (
        <LoadingSkeleton label={t("vault.loading")} rows={4} />
      )}
    </section>
  );
}
