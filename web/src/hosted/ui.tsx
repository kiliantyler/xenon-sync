import { useState, type ComponentType, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { AppWindow, Eraser, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import ConfirmDialog from "@/components/ConfirmDialog";
import { Alert } from "@/components/ui/alert";
import { Button, IconActionButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LoadingSkeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { errorText } from "@/i18n/errors";
import { formatDateTime } from "@/i18n/format";
import type { Inventory } from "./api";
import { openInClient, type HandoffAction, type HandoffResult } from "./handoff";
import { useHostedSession, useInventory } from "./session";

/** An open section heading with optional trailing icon actions. */
export function Section({
  title,
  danger = false,
  actions,
  children,
}: {
  title: string;
  danger?: boolean;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const heading = (
    <h2 className={`m-0 text-base font-semibold ${danger ? "text-xn-danger" : "text-xn-text"}`}>{title}</h2>
  );
  return (
    <section data-xn-section="">
      {actions ? (
        <div data-xn-section-header="">
          {heading}
          <div data-xn-actions="">{actions}</div>
        </div>
      ) : (
        heading
      )}
      {children}
    </section>
  );
}

export function Rows({ children, label }: { children: ReactNode; label?: string }) {
  return (
    <div className="xn-glass-panel max-w-3xl px-5">
      <ul data-xn-list="" aria-label={label}>
        {children}
      </ul>
    </div>
  );
}

export function Row({
  icon: Icon,
  title,
  meta,
  status,
  actions,
}: {
  icon?: ComponentType<{ className?: string }>;
  title: ReactNode;
  meta?: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <li data-xn-row="" className="px-0">
      {Icon && <Icon aria-hidden="true" className="h-5 w-5 shrink-0 text-xn-accent" />}
      <div data-xn-row-main="">
        <div data-xn-row-title="" className="flex flex-wrap items-center gap-2">
          {title}
          {status && <span>{status}</span>}
        </div>
        {meta && <div data-xn-row-meta="">{meta}</div>}
      </div>
      {actions && <div data-xn-row-actions="">{actions}</div>}
    </li>
  );
}

/** Renders the account inventory, or the honest state of fetching it: loading,
 * unavailable, or stale with the time of the last confirmed reply. */
export function InventoryView({ children }: { children: (inventory: Inventory) => ReactNode }) {
  const { t } = useTranslation();
  const query = useInventory();
  const refresh = (
    <IconActionButton
      label={t("hosted.state.refresh")}
      tone="ghost"
      size="icon-sm"
      disabled={query.isFetching}
      aria-busy={query.isFetching || undefined}
      onClick={() => void query.refetch()}
    >
      <RefreshCw aria-hidden="true" className={query.isFetching ? "animate-spin" : undefined} />
    </IconActionButton>
  );
  if (!query.data) {
    if (query.error)
      return (
        <Alert role="alert" tone="error" className="max-w-3xl">
          <span className="flex flex-wrap items-center gap-2">
            {t("hosted.state.unavailable", { reason: errorText(query.error) })}
            {refresh}
          </span>
        </Alert>
      );
    return <LoadingSkeleton label={t("common.loading")} rows={3} className="max-w-3xl" />;
  }
  const updated = formatDateTime(new Date(query.dataUpdatedAt));
  return (
    <>
      {query.error ? (
        <Alert as="output" tone="warning" className="max-w-3xl">
          <span className="flex flex-wrap items-center gap-2">
            {t("hosted.state.stale", { time: updated, reason: errorText(query.error) })}
            {refresh}
          </span>
        </Alert>
      ) : (
        <p className="m-0 flex items-center gap-2 text-xs text-xn-text-muted">
          {t("hosted.state.updated", { time: updated })}
          {refresh}
        </p>
      )}
      {children(query.data)}
    </>
  );
}

/** Opens an installed Xenon app for work this site must not do: creating
 * keys, pairing, recovery and restoring content. */
export function HandoffButton({ action, label }: { action: HandoffAction; label: string }) {
  const { t } = useTranslation();
  const [result, setResult] = useState<HandoffResult | "waiting" | null>(null);
  return (
    <span className="inline-flex flex-col items-end gap-2">
      <IconActionButton
        label={label}
        tooltipAlign="end"
        disabled={result === "waiting"}
        aria-busy={result === "waiting" || undefined}
        onClick={() => {
          setResult("waiting");
          void openInClient(action).then(setResult);
        }}
      >
        <AppWindow aria-hidden="true" />
      </IconActionButton>
      <span aria-live="polite" className="max-w-xs text-start text-xs text-xn-text-secondary">
        {result && result !== "waiting" && t(`hosted.handoff.${result}`)}
      </span>
    </span>
  );
}

/** Two steps: an address, then the six-digit code sent to it. The address
 * stays in this form's state and is cleared once the code is sent. */
export function EmailCodeForm({
  idPrefix,
  requestLabel,
  request,
  verify,
}: {
  idPrefix: string;
  requestLabel: string;
  request: (email: string) => Promise<string>;
  verify: (challenge: string, code: string) => Promise<void>;
}) {
  const { t } = useTranslation();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [challenge, setChallenge] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function run(work: () => Promise<void>) {
    setError(null);
    setBusy(true);
    try {
      await work();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      data-xn-form=""
      className="max-w-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void run(async () => {
          if (!challenge) {
            setChallenge(await request(email));
            setEmail("");
          } else {
            await verify(challenge, code);
          }
        });
      }}
    >
      {!challenge ? (
        <div data-xn-field="">
          <Label htmlFor={`${idPrefix}-email`}>{t("hosted.email.address")}</Label>
          <Input
            id={`${idPrefix}-email`}
            type="email"
            required
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </div>
      ) : (
        <>
          <Alert as="output" tone="info">
            {t("hosted.email.sent")}
          </Alert>
          <div data-xn-field="">
            <Label htmlFor={`${idPrefix}-code`}>{t("hosted.email.code")}</Label>
            <Input
              id={`${idPrefix}-code`}
              required
              inputMode="numeric"
              pattern="[0-9]{6}"
              maxLength={6}
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
            />
          </div>
        </>
      )}
      {error && (
        <Alert role="alert" tone="error">
          {error}
        </Alert>
      )}
      <div data-xn-form-actions="">
        <Button type="submit" variant="primary" disabled={busy} aria-busy={busy || undefined}>
          {challenge ? t("hosted.email.verify") : requestLabel}
        </Button>
        {challenge && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setChallenge(null);
              setCode("");
              setError(null);
            }}
          >
            {t("hosted.email.otherAddress")}
          </Button>
        )}
      </div>
    </form>
  );
}

/** An icon link to another portal page, with a tooltip and accessible name. */
export function LinkIconButton({ to, label, children }: { to: string; label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button asChild variant="icon-subtle" size="icon">
          <Link to={to as never} aria-label={label}>
            {children}
          </Link>
        </Button>
      </TooltipTrigger>
      <TooltipContent side="top" align="end">
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

/** Reset (erase encrypted data, keep the account) or delete the account. Both
 * need fresh passkey proof and the service's own two-minute confirmation. */
export function EraseRow({ kind }: { kind: "reset" | "delete" }) {
  const { t } = useTranslation();
  const { erase } = useHostedSession();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Row
        icon={kind === "delete" ? Trash2 : Eraser}
        title={t(`hosted.erase.${kind}`)}
        meta={t(`hosted.erase.${kind}Meta`)}
        actions={
          <IconActionButton
            label={t(`hosted.erase.${kind}Action`)}
            tone="danger"
            size="icon-sm"
            tooltipAlign="end"
            onClick={() => setOpen(true)}
          >
            {kind === "delete" ? <Trash2 aria-hidden="true" /> : <Eraser aria-hidden="true" />}
          </IconActionButton>
        }
      />
      <ConfirmDialog
        open={open}
        title={t(`hosted.erase.${kind}Title`)}
        message={t(`hosted.erase.${kind}Message`)}
        confirmLabel={t(`hosted.erase.${kind}Confirm`)}
        busy={busy}
        onCancel={() => setOpen(false)}
        onConfirm={() => {
          setBusy(true);
          void erase(kind)
            .then(() => {
              setOpen(false);
              if (kind === "reset") toast.success(t("hosted.erase.resetDone"));
            })
            .catch((err: unknown) => toast.error(errorText(err)))
            .finally(() => setBusy(false));
        }}
      />
    </>
  );
}
