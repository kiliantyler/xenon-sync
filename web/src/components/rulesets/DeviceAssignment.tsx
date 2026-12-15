import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Laptop } from "lucide-react";
import type { DevicePublic } from "@/api/client";
import Select from "@/components/Select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { SearchInput } from "@/components/ui/input";
import { VirtualList } from "@/components/ui/virtual-list";
import { formatNumber } from "@/i18n/format";
import { ignoresRulesets } from "@/rulesets/service";

export function matchesDevice(d: DevicePublic, query: string, browser: string, platform: string): boolean {
  if (browser && (d.browser ?? "") !== browser) return false;
  if (platform && (d.platform ?? "") !== platform) return false;
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${d.name} ${d.browser ?? ""} ${d.platform ?? ""}`.toLowerCase();
  return terms.every((term) => hay.includes(term));
}

/** Multi-select over the account's active devices, virtualized with TanStack Virtual for ~1000+ devices. */
export default function DeviceAssignment({
  devices,
  selected,
  onChange,
}: {
  devices: DevicePublic[];
  selected: Set<string>;
  onChange: (next: Set<string>) => void;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [browser, setBrowser] = useState("");
  const [platform, setPlatform] = useState("");

  const browsers = useMemo(() => [...new Set(devices.map((d) => d.browser ?? "").filter(Boolean))].sort(), [devices]);
  const platforms = useMemo(() => [...new Set(devices.map((d) => d.platform ?? "").filter(Boolean))].sort(), [devices]);
  const browserOptions = useMemo(
    () => [
      { value: "", label: `${t("common.browser")}: ${t("rulesets.all")}` },
      ...browsers.map((b) => ({ value: b, label: b })),
    ],
    [browsers, t],
  );
  const platformOptions = useMemo(
    () => [
      { value: "", label: `${t("devices.platform")}: ${t("rulesets.all")}` },
      ...platforms.map((p) => ({ value: p, label: p })),
    ],
    [platforms, t],
  );
  const shown = useMemo(
    () => devices.filter((d) => matchesDevice(d, query, browser, platform)),
    [devices, query, browser, platform],
  );

  function toggle(id: string) {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChange(next);
  }
  function setShown(on: boolean) {
    const next = new Set(selected);
    for (const d of shown) {
      if (on) next.add(d.id);
      else next.delete(d.id);
    }
    onChange(next);
  }

  if (devices.length === 0) {
    return (
      <Empty>
        <EmptyMedia>
          <Laptop aria-hidden="true" />
        </EmptyMedia>
        <EmptyDescription>{t("rulesets.noDevices")}</EmptyDescription>
      </Empty>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchInput
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery("")}
          placeholder={t("rulesets.devicesSearch")}
          aria-label={t("rulesets.devicesSearch")}
          className="min-w-48 flex-1"
        />
        <Select
          size="compact"
          value={browser}
          options={browserOptions}
          onChange={setBrowser}
          ariaLabel={t("common.browser")}
          className="w-44"
        />
        <Select
          size="compact"
          value={platform}
          options={platformOptions}
          onChange={setPlatform}
          ariaLabel={t("devices.platform")}
          className="w-44"
        />
      </div>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <Button variant="secondary" size="sm" onClick={() => setShown(true)}>
          {t("rulesets.selectShown")} ({formatNumber(shown.length)})
        </Button>
        <Button variant="secondary" size="sm" onClick={() => setShown(false)}>
          {t("rulesets.clearShown")}
        </Button>
        <span className="text-xn-text-muted">
          {t("rulesets.selectedCount", { n: formatNumber(selected.size), total: formatNumber(devices.length) })}
        </span>
      </div>
      {shown.length === 0 ? (
        <div className="rounded-xn-lg border border-xn-border bg-xn-surface-glass/50 px-4 py-3 text-sm text-xn-text-muted">
          {t("vault.noResults")}
        </div>
      ) : (
        <VirtualList
          items={shown}
          estimateSize={48}
          getItemKey={(d) => d.id}
          className="max-h-80"
          renderItem={(d) => (
            <div data-xn-row="interactive">
              <div className="flex w-full items-center gap-3">
                <Checkbox
                  id={`assign-device-${d.id}`}
                  checked={selected.has(d.id)}
                  onCheckedChange={() => toggle(d.id)}
                />
                <label
                  htmlFor={`assign-device-${d.id}`}
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-sm text-xn-text"
                >
                  <span className="min-w-0 flex-1 truncate">{d.name}</span>
                  <span className="hidden text-xs text-xn-text-muted sm:inline">
                    {[d.browser, d.platform].filter(Boolean).join(" · ")}
                  </span>
                </label>
                {selected.has(d.id) && ignoresRulesets(d.extensionVersion) && (
                  <Badge tone="warning" title={t("rulesets.tooOldNote")}>
                    {t("rulesets.tooOld")}
                  </Badge>
                )}
              </div>
            </div>
          )}
        />
      )}
    </div>
  );
}
