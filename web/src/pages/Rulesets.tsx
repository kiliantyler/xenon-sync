import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import * as api from "../api/client";
import { Plus } from "lucide-react";
import { Alert } from "../components/ui/alert";
import { Button, IconActionButton } from "../components/ui/button";
import { LoadingSkeleton } from "../components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs";
import { cn } from "../lib/utils";
import RulesetEditor from "../components/rulesets/RulesetEditor";
import DeviceView from "../components/rulesets/DeviceView";
import { PageHeader } from "../components/PageHeader";
import UnlockForm from "../components/UnlockForm";
import { errorText } from "../i18n/errors";
import { formatNumber } from "../i18n/format";
import { loadRulesets, ruleCount, type DecryptedRuleset } from "../rulesets/service";
import { getAccountKey } from "../vault/keyring";
import { loadVault, useUnlocked, useVaultState } from "../vault/store";

type Tab = "rulesets" | "devices";
const NEW = "new";

function RulesetsView() {
  const { t } = useTranslation();
  const vault = useVaultState();
  const [rulesets, setRulesets] = useState<DecryptedRuleset[] | null>(null);
  const [devices, setDevices] = useState<api.DevicePublic[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("rulesets");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // The ruleset just created, whose editor opens showing "Saved.".
  const [createdId, setCreatedId] = useState<string | null>(null);
  const select = (id: string | null) => {
    setCreatedId(null);
    setSelectedId(id);
  };

  // The folder picker reads the decrypted bookmarks.
  useEffect(() => {
    if (vault.status === "idle") loadVault();
  }, [vault.status]);

  const reload = useCallback(() => {
    const key = getAccountKey();
    if (!key) return Promise.resolve();
    return Promise.all([loadRulesets(key), api.listDevices()])
      .then(([list, allDevices]) => {
        setRulesets(list);
        setDevices(allDevices.filter((d) => !d.revokedAt));
        setError(null);
      })
      .catch((e) => setError(errorText(e)));
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  const accountKey = getAccountKey();
  if (error && !rulesets) {
    return (
      <div className="flex flex-col items-start gap-3">
        <Alert role="alert" tone="error">
          {error}
        </Alert>
        <Button variant="secondary" onClick={() => void reload()}>
          {t("vault.retry")}
        </Button>
      </div>
    );
  }
  if (!rulesets || !accountKey) {
    return <LoadingSkeleton label={t("common.loading")} rows={4} />;
  }

  const folders = vault.status === "ready" ? vault.data.folders : [];
  const activeId = selectedId ?? rulesets[0]?.id;
  const selected = rulesets.find((r) => r.id === activeId) ?? null;

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 max-w-3xl text-sm text-xn-text-secondary">{t("rulesets.intro")}</p>
      <p className="m-0 max-w-3xl text-xs text-xn-text-muted">{t("rulesets.forwardOnly")}</p>
      {error && (
        <Alert role="alert" tone="error">
          {error}
        </Alert>
      )}

      <Tabs value={tab} onValueChange={(v) => setTab(v as "rulesets" | "devices")}>
        <TabsList>
          <TabsTrigger value="rulesets">{t("rulesets.tabRulesets")}</TabsTrigger>
          <TabsTrigger value="devices">{t("rulesets.tabDevices")}</TabsTrigger>
        </TabsList>

        <TabsContent value="devices">
          <DeviceView devices={devices} rulesets={rulesets} folders={folders} />
        </TabsContent>

        <TabsContent value="rulesets">
          <div className="grid gap-6 lg:grid-cols-[18rem_minmax(0,1fr)]">
            <div className="flex flex-col gap-3">
              <div data-xn-section-header="">
                <span className="text-xs font-medium text-xn-text-muted">{t("rulesets.tabRulesets")}</span>
                <IconActionButton
                  label={t("rulesets.newRuleset")}
                  size="icon-sm"
                  tooltipAlign="end"
                  onClick={() => select(NEW)}
                >
                  <Plus aria-hidden="true" />
                </IconActionButton>
              </div>
              <ul
                data-xn-list=""
                className="overflow-hidden rounded-xn-lg border border-xn-border bg-xn-surface-glass/50"
              >
                {rulesets.map((r) => (
                  <li key={r.id} className="border-t border-xn-border-subtle first:border-t-0">
                    <Button
                      variant="ghost"
                      onClick={() => select(r.id)}
                      aria-pressed={r.id === activeId}
                      className={cn(
                        "h-auto w-full flex-col items-start justify-start rounded-none px-3.5 py-2.5 text-start",
                        r.id === activeId && "bg-xn-accent-subtle text-xn-text",
                      )}
                    >
                      <div className="w-full truncate text-sm font-medium text-xn-text">
                        {r.isDefault ? t("rulesets.defaultName") : (r.plaintext?.name ?? t("rulesets.unreadableName"))}
                      </div>
                      <div className="text-xs font-normal text-xn-text-muted">
                        {t("rulesets.ruleCount", { n: formatNumber(ruleCount(r)) })} ·{" "}
                        {t("rulesets.deviceCount", { n: formatNumber(r.deviceIds.length) })}
                      </div>
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
            <div className="min-w-0">
              {(activeId === NEW || selected) && (
                <RulesetEditor
                  key={activeId}
                  ruleset={selected}
                  accountKey={accountKey}
                  folders={folders}
                  foldersLoading={vault.status === "idle" || vault.status === "loading"}
                  devices={devices}
                  onChanged={reload}
                  onCreated={(id) => {
                    setCreatedId(id);
                    setSelectedId(id);
                  }}
                  onDeleted={() => select(null)}
                  justCreated={createdId !== null && selectedId === createdId}
                />
              )}
            </div>
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

export default function Rulesets() {
  const { t } = useTranslation();
  const unlocked = useUnlocked();
  return (
    <section data-xn-section="">
      <PageHeader title={t("rulesets.title")} />
      {unlocked ? <RulesetsView /> : <UnlockForm />}
    </section>
  );
}
