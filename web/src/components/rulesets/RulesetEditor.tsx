import { useMemo, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import * as api from "../../api/client";
import ConfirmDialog from "../ConfirmDialog";
import Select, { type SelectOption } from "../Select";
import { Alert } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button, IconActionButton } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { errorText } from "../../i18n/errors";
import { RulesetTooLargeError } from "../../rulesets/codec";
import { DEFAULT_RULESET_NAME, createRuleset, saveRuleset, type DecryptedRuleset } from "../../rulesets/service";
import {
  MAX_NAME_LENGTH,
  MAX_PATTERN_LENGTH,
  type Rule,
  type RuleKind,
  type RulesetPlaintext,
} from "../../rulesets/types";
import { checkNewRule, checkRuleset, newRuleId, normalizeRule } from "../../rulesets/validate";
import type { VaultFolder } from "../../vault/types";
import DeviceAssignment from "./DeviceAssignment";
import FolderPicker, { folderLabel } from "./FolderPicker";

export function describeRule(rule: Rule, folders: Map<string, VaultFolder>, t: TFunction): string {
  switch (rule.kind) {
    case "excludeFolder":
    case "includeFolder": {
      const folder = folderLabel(rule.folderId, folders) ?? t("rulesets.unknownFolder");
      return t(rule.kind === "excludeFolder" ? "rulesets.ruleExcludeFolder" : "rulesets.ruleIncludeFolder", { folder });
    }
    case "blockDomain":
      return t("rulesets.ruleBlockDomain", { domain: rule.domain });
    case "blockPattern":
      return t("rulesets.ruleBlockPattern", { pattern: rule.pattern });
    case "blockLocal":
      return t("rulesets.ruleBlockLocal");
  }
}

/** Edits one ruleset: its name, its rules and its devices. `ruleset` is null
 * for a ruleset that doesn't exist yet. */
export default function RulesetEditor({
  ruleset,
  accountKey,
  folders,
  foldersLoading,
  devices,
  onChanged,
  onCreated,
  onDeleted,
  justCreated = false,
}: {
  ruleset: DecryptedRuleset | null;
  accountKey: Uint8Array;
  folders: VaultFolder[];
  foldersLoading: boolean;
  /** Active devices. */
  devices: api.DevicePublic[];
  /** The server changed (saved, assigned): reload the list. */
  onChanged: () => Promise<void>;
  onCreated: (id: string) => void;
  onDeleted: () => void;
  /** Mounted for a ruleset just created in the editor before it: shows "Saved.". */
  justCreated?: boolean;
}) {
  const { t } = useTranslation();
  const isNew = ruleset === null;
  const isDefault = ruleset?.isDefault ?? false;
  const readable = isNew || ruleset.plaintext !== null;

  const [name, setName] = useState(ruleset?.plaintext?.name ?? "");
  const [rules, setRules] = useState<Rule[]>(ruleset?.plaintext?.rules ?? []);
  const [selected, setSelected] = useState<Set<string>>(new Set(ruleset?.deviceIds ?? []));
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [status, setStatus] = useState<string | null>(justCreated ? t("rulesets.saved") : null);
  const [busy, setBusy] = useState(false);

  const [kind, setKind] = useState<RuleKind>("blockDomain");
  const [text, setText] = useState("");
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);

  const kindOptions = useMemo<SelectOption<RuleKind>[]>(
    () => [
      { value: "blockDomain", label: t("rulesets.kindBlockDomain") },
      { value: "blockPattern", label: t("rulesets.kindBlockPattern") },
      { value: "blockLocal", label: t("rulesets.kindBlockLocal") },
      { value: "excludeFolder", label: t("rulesets.kindFolder") },
    ],
    [t],
  );

  // A fresh server copy resets the draft but keeps the save confirmation.
  const [previousRuleset, setPreviousRuleset] = useState(ruleset);
  if (previousRuleset !== ruleset) {
    setPreviousRuleset(ruleset);
    setName(ruleset?.plaintext?.name ?? "");
    setRules(ruleset?.plaintext?.rules ?? []);
    setSelected(new Set(ruleset?.deviceIds ?? []));
    setError(null);
    setConflict(false);
    setText("");
    setRuleError(null);
  }

  const folderMap = useMemo(() => new Map(folders.map((f) => [f.id, f])), [folders]);
  const savedRules = ruleset?.plaintext?.rules;
  const rulesDirty = isNew
    ? rules.length > 0 || name !== ""
    : JSON.stringify(rules) !== JSON.stringify(savedRules) || (!isDefault && name !== ruleset?.plaintext?.name);
  const devicesDirty = useMemo(() => {
    const saved = new Set(ruleset?.deviceIds ?? []);
    return saved.size !== selected.size || [...selected].some((id) => !saved.has(id));
  }, [ruleset, selected]);

  function addRule(rule: Rule): boolean {
    const problem = checkNewRule(rules, rule);
    if (problem) {
      setRuleError(t(`rulesets.problem.${problem}`));
      return false;
    }
    setRuleError(null);
    setRules([...rules, normalizeRule(rule)]);
    return true;
  }

  function onAddText(e: React.FormEvent) {
    e.preventDefault();
    const rule: Rule =
      kind === "blockPattern"
        ? { id: newRuleId(), kind: "blockPattern", pattern: text }
        : { id: newRuleId(), kind: "blockDomain", domain: text };
    if (addRule(rule)) setText("");
  }

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      await action();
    } catch (e) {
      if (e instanceof api.ApiError && e.code === "revision_conflict") setConflict(true);
      else if (e instanceof RulesetTooLargeError) setError(t("rulesets.problem.tooLarge"));
      else setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  function onSave() {
    const plaintext: RulesetPlaintext = { v: 1, name: isDefault ? DEFAULT_RULESET_NAME : name.trim(), rules };
    const problem = checkRuleset(plaintext);
    if (problem) {
      setError(t(`rulesets.problem.${problem}`));
      return;
    }
    void run(async () => {
      if (ruleset) {
        await saveRuleset(accountKey, ruleset, plaintext);
        await onChanged();
      } else {
        const id = await createRuleset(accountKey, plaintext);
        await onChanged();
        onCreated(id);
      }
      setStatus(t("rulesets.saved"));
      toast.success(t("rulesets.saved"));
    });
  }

  function onSaveDevices() {
    if (!ruleset) return;
    void run(async () => {
      await api.setRulesetDevices(ruleset.id, [...selected]);
      await onChanged();
      setStatus(t("rulesets.devicesSaved"));
      toast.success(t("rulesets.devicesSaved"));
    });
  }

  function confirmDelete() {
    if (!ruleset || ruleset.isDefault) return;
    setConfirmDeleteOpen(false);
    void run(async () => {
      await api.deleteRuleset(ruleset.id);
      await onChanged();
      onDeleted();
    });
  }

  if (!readable) {
    return (
      <Alert role="alert" tone="warning">
        {t("rulesets.unreadable")}
      </Alert>
    );
  }

  return (
    <div>
      {conflict && (
        <Alert role="alert" tone="warning" className="mb-4">
          {t("rulesets.conflict")}{" "}
          <Button variant="ghost" size="sm" className="h-auto px-1 underline" onClick={() => void onChanged()}>
            {t("rulesets.reload")}
          </Button>
        </Alert>
      )}

      <section data-xn-section="">
        <div data-xn-field="" className="max-w-md">
          <Label htmlFor="ruleset-name">{t("common.name")}</Label>
          {isDefault ? (
            <>
              <div className="text-sm font-medium text-xn-text">{t("rulesets.defaultName")}</div>
              <p data-xn-hint="">{t("rulesets.defaultNote")}</p>
            </>
          ) : (
            <Input
              id="ruleset-name"
              value={name}
              maxLength={MAX_NAME_LENGTH}
              onChange={(e) => setName(e.target.value)}
            />
          )}
        </div>

        <h3 className="m-0 text-sm font-semibold text-xn-text">{t("rulesets.rulesHeading")}</h3>
        {rules.length === 0 ? (
          <p className="m-0 text-sm text-xn-text-muted">{t("rulesets.noRules")}</p>
        ) : (
          <ul data-xn-list="" className="border-y border-xn-border-subtle">
            {rules.map((r) => (
              <li key={r.id} data-xn-row="">
                <div data-xn-row-main="">
                  <span data-xn-row-title="" className="break-words" dir="auto">
                    {describeRule(r, folderMap, t)}
                  </span>
                </div>
                <div data-xn-row-actions="">
                  <IconActionButton
                    label={t("rulesets.remove")}
                    tone="danger"
                    size="icon-sm"
                    tooltipAlign="end"
                    onClick={() => setRules(rules.filter((x) => x.id !== r.id))}
                  >
                    <Trash2 aria-hidden="true" />
                  </IconActionButton>
                </div>
              </li>
            ))}
          </ul>
        )}

        <h3 className="m-0 text-sm font-semibold text-xn-text">{t("rulesets.addRule")}</h3>
        <form onSubmit={onAddText} className="flex flex-wrap items-center gap-2">
          <Select
            size="compact"
            value={kind}
            options={kindOptions}
            onChange={(next) => {
              setKind(next);
              setRuleError(null);
            }}
            ariaLabel={t("rulesets.addRule")}
            className="w-56"
          />
          {(kind === "blockDomain" || kind === "blockPattern") && (
            <>
              <Input
                value={text}
                onChange={(e) => setText(e.target.value)}
                maxLength={kind === "blockPattern" ? MAX_PATTERN_LENGTH + 1 : 300}
                placeholder={t(kind === "blockPattern" ? "rulesets.patternPlaceholder" : "rulesets.domainPlaceholder")}
                aria-label={t(kind === "blockPattern" ? "rulesets.patternPlaceholder" : "rulesets.domainPlaceholder")}
                dir="ltr"
                className="min-w-56 flex-1"
              />
              <Button type="submit" variant="secondary">
                {t("rulesets.add")}
              </Button>
            </>
          )}
          {kind === "blockLocal" && (
            <Button variant="secondary" onClick={() => addRule({ id: newRuleId(), kind: "blockLocal" })}>
              {t("rulesets.add")}
            </Button>
          )}
        </form>
        {kind === "blockLocal" && <p data-xn-hint="">{t("rulesets.localNote")}</p>}
        {kind === "blockPattern" && <p data-xn-hint="">{t("rulesets.patternNote")}</p>}
        {ruleError && (
          <Alert role="alert" tone="error">
            {ruleError}
          </Alert>
        )}
        {kind === "excludeFolder" && (
          <div className="flex flex-col gap-2">
            <p data-xn-hint="">{t("rulesets.folderNote")}</p>
            <FolderPicker
              folders={folders}
              loading={foldersLoading}
              onPick={(folderId, folderKind) => addRule({ id: newRuleId(), kind: folderKind, folderId })}
            />
          </div>
        )}

        <div data-xn-form-actions="">
          <Button
            variant="primary"
            onClick={onSave}
            disabled={busy || (!isNew && !rulesDirty)}
            aria-busy={busy || undefined}
          >
            {busy ? t("rulesets.saving") : isNew ? t("rulesets.create") : t("rulesets.save")}
          </Button>
          {ruleset && !isDefault && (
            <IconActionButton
              label={t("rulesets.deleteRuleset")}
              tone="danger"
              onClick={() => setConfirmDeleteOpen(true)}
              disabled={busy}
            >
              <Trash2 aria-hidden="true" />
            </IconActionButton>
          )}
          {status && (
            <Badge tone="success" aria-live="polite">
              {status}
            </Badge>
          )}
        </div>
        {error && (
          <Alert role="alert" tone="error">
            {error}
          </Alert>
        )}
      </section>

      {ruleset && (
        <section data-xn-section="">
          <h3 className="m-0 text-sm font-semibold text-xn-text">{t("rulesets.devicesHeading")}</h3>
          <DeviceAssignment devices={devices} selected={selected} onChange={setSelected} />
          <div data-xn-form-actions="">
            <Button
              variant="primary"
              onClick={onSaveDevices}
              disabled={busy || !devicesDirty}
              aria-busy={busy || undefined}
            >
              {t("rulesets.devicesSave")}
            </Button>
          </div>
        </section>
      )}
      <ConfirmDialog
        open={confirmDeleteOpen}
        title={t("rulesets.deleteRuleset")}
        message={t("rulesets.deleteConfirm")}
        confirmLabel={t("common.delete")}
        busy={busy}
        onConfirm={confirmDelete}
        onCancel={() => setConfirmDeleteOpen(false)}
      />
    </div>
  );
}
