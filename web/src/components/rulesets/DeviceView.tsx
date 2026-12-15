import { useMemo, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Laptop } from "lucide-react";
import type { DevicePublic } from "@/api/client";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyDescription, EmptyMedia } from "@/components/ui/empty";
import { Input, SearchInput } from "@/components/ui/input";
import { VirtualList } from "@/components/ui/virtual-list";
import { formatNumber } from "@/i18n/format";
import { cn } from "@/lib/utils";
import { findBlockingRule, ignoresRulesets, rulesetsOfDevice, type DecryptedRuleset } from "@/rulesets/service";
import type { VaultFolder } from "@/vault/types";
import { matchesDevice } from "./DeviceAssignment";
import { describeRule } from "./RulesetEditor";

function rulesetTitle(r: DecryptedRuleset, t: TFunction): string {
  return r.isDefault ? t("rulesets.defaultName") : (r.plaintext?.name ?? t("rulesets.unreadableName"));
}

/** Per device: which rulesets it is in, and a box to test which rule (and
 * ruleset) blocks an address on it. */
export default function DeviceView({
  devices,
  rulesets,
  folders,
}: {
  devices: DevicePublic[];
  rulesets: DecryptedRuleset[];
  folders: VaultFolder[];
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [tested, setTested] = useState<string | null>(null);

  const shown = useMemo(() => devices.filter((d) => matchesDevice(d, query, "", "")), [devices, query]);
  const folderMap = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const device = devices.find((d) => d.id === selectedId) ?? null;
  const inRulesets = device ? rulesetsOfDevice(device.id, rulesets) : [];
  const result = device && tested !== null ? findBlockingRule(tested, device.id, rulesets) : null;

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
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
      <div className="flex flex-col gap-3">
        <SearchInput
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onClear={() => setQuery("")}
          placeholder={t("rulesets.devicesSearch")}
          aria-label={t("rulesets.devicesSearch")}
        />
        {shown.length === 0 ? (
          <div className="rounded-xn-lg border border-xn-border bg-xn-surface-glass/50 px-4 py-3 text-sm text-xn-text-muted">
            {t("vault.noResults")}
          </div>
        ) : (
          <VirtualList
            items={shown}
            estimateSize={44}
            getItemKey={(d) => d.id}
            className="max-h-[32rem]"
            renderItem={(d) => {
              const count = rulesetsOfDevice(d.id, rulesets).length;
              const isSelected = d.id === selectedId;
              return (
                <Button
                  variant="ghost"
                  onClick={() => {
                    setSelectedId(d.id);
                    setTested(null);
                  }}
                  aria-pressed={isSelected}
                  className={cn(
                    "w-full justify-between rounded-none px-3.5 py-2.5 text-start",
                    isSelected && "bg-xn-accent-subtle text-xn-text",
                  )}
                >
                  <span className="min-w-0 flex-1 truncate">{d.name}</span>
                  {ignoresRulesets(d.extensionVersion) && count > 0 && (
                    <Badge tone="warning">{t("rulesets.tooOld")}</Badge>
                  )}
                  <Badge tone="neutral" className="tabular-nums">
                    {formatNumber(count)}
                  </Badge>
                </Button>
              );
            }}
          />
        )}
      </div>

      <div>
        {!device ? (
          <Empty>
            <EmptyMedia>
              <Laptop aria-hidden="true" />
            </EmptyMedia>
            <EmptyDescription>{t("rulesets.pickDevice")}</EmptyDescription>
          </Empty>
        ) : (
          <div>
            <section data-xn-section="">
              <h3 className="m-0 text-base font-semibold text-xn-text">{device.name}</h3>
              <p className="m-0 text-xs text-xn-text-muted">
                {[device.browser, device.platform, device.extensionVersion && `v${device.extensionVersion}`]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {ignoresRulesets(device.extensionVersion) && inRulesets.length > 0 && (
                <Alert role="alert" tone="warning">
                  {t("rulesets.tooOldNote")}
                </Alert>
              )}
              <h4 className="m-0 text-sm font-medium text-xn-text">{t("rulesets.deviceRulesets")}</h4>
              {inRulesets.length === 0 ? (
                <p className="m-0 text-sm text-xn-text-muted">{t("rulesets.notInAny")}</p>
              ) : (
                <div className="xn-glass-panel px-5">
                  <ul data-xn-list="">
                    {inRulesets.map((r) => (
                      <li key={r.id} data-xn-row="" className="px-0">
                        <div data-xn-row-main="">
                          <div data-xn-row-title="">{rulesetTitle(r, t)}</div>
                          <ul className="m-0 list-none p-0 text-xs text-xn-text-secondary" dir="auto">
                            {(r.plaintext?.rules ?? []).map((rule) => (
                              <li key={rule.id} className="break-words">
                                {describeRule(rule, folderMap, t)}
                              </li>
                            ))}
                            {(r.plaintext?.rules.length ?? 0) === 0 && <li>{t("rulesets.noRules")}</li>}
                          </ul>
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            <section data-xn-section="">
              <h4 className="m-0 text-sm font-medium text-xn-text">{t("rulesets.testHeading")}</h4>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  if (url.trim()) setTested(url);
                }}
                className="flex flex-wrap gap-2"
              >
                <Input
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder={t("rulesets.testPlaceholder")}
                  aria-label={t("rulesets.testPlaceholder")}
                  dir="ltr"
                  className="min-w-48 flex-1"
                />
                <Button type="submit" variant="secondary">
                  {t("rulesets.testButton")}
                </Button>
              </form>
              {tested !== null && (
                <Alert as="output" tone={result ? "error" : "success"}>
                  {result
                    ? t("rulesets.testBlocked", {
                        rule: describeRule(result.rule, folderMap, t),
                        ruleset: rulesetTitle(result.ruleset, t),
                      })
                    : t("rulesets.testAllowed")}
                </Alert>
              )}
              <p className="m-0 text-xs text-xn-text-muted">{t("rulesets.testFolderNote")}</p>
            </section>
          </div>
        )}
      </div>
    </div>
  );
}
