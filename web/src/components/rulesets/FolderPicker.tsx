import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { SearchInput } from "@/components/ui/input";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { VirtualList } from "@/components/ui/virtual-list";
import type { VaultFolder } from "@/vault/types";

/** Folder names from the top down to `folder`, as one line. */
export function folderLabel(folderId: string, folders: Map<string, VaultFolder>): string | null {
  const names: string[] = [];
  const seen = new Set<string>();
  let current = folders.get(folderId);
  if (!current) return null;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    names.unshift(current.title);
    current = current.parent === null ? undefined : folders.get(current.parent);
  }
  return names.join(" / ");
}

/** Picks a bookmark folder from the decrypted Vault, virtualized via TanStack Virtual. */
export default function FolderPicker({
  folders,
  loading,
  onPick,
}: {
  folders: VaultFolder[];
  loading: boolean;
  onPick: (folderId: string, kind: "excludeFolder" | "includeFolder") => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");

  const entries = useMemo(() => {
    const byId = new Map(folders.map((f) => [f.id, f]));
    return folders
      .map((f) => ({ id: f.id, label: folderLabel(f.id, byId) ?? f.title }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [folders]);

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = entries.filter((e) => terms.every((term) => e.label.toLowerCase().includes(term)));

  if (loading) {
    return <LoadingSkeleton label={t("rulesets.foldersLoading")} rows={2} />;
  }
  if (entries.length === 0) return <p className="m-0 text-sm text-xn-text-muted">{t("rulesets.noFolders")}</p>;

  return (
    <div className="flex flex-col gap-3">
      <SearchInput
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onClear={() => setQuery("")}
        placeholder={t("rulesets.folderSearch")}
        aria-label={t("rulesets.folderSearch")}
      />
      {shown.length === 0 ? (
        <div className="rounded-xn-lg border border-xn-border bg-xn-surface-glass/50 px-4 py-3 text-sm text-xn-text-muted">
          {t("vault.noResults")}
        </div>
      ) : (
        <VirtualList
          items={shown}
          estimateSize={52}
          getItemKey={(e) => e.id}
          className="max-h-64"
          renderItem={(e) => (
            <div data-xn-row="">
              <div data-xn-row-main="">
                <span data-xn-row-title="" className="truncate" title={e.label}>
                  {e.label || t("vault.untitled")}
                </span>
              </div>
              <div data-xn-row-actions="">
                <Button variant="secondary" size="sm" onClick={() => onPick(e.id, "excludeFolder")}>
                  {t("rulesets.folderExclude")}
                </Button>
                <Button variant="secondary" size="sm" onClick={() => onPick(e.id, "includeFolder")}>
                  {t("rulesets.folderInclude")}
                </Button>
              </div>
            </div>
          )}
        />
      )}
    </div>
  );
}
