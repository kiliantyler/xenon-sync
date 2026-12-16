import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Clock, KeyRound, Mail, MailX, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { toast } from "sonner";
import ConfirmDialog from "@/components/ConfirmDialog";
import { PageHeader } from "@/components/PageHeader";
import { Badge } from "@/components/ui/badge";
import { IconActionButton } from "@/components/ui/button";
import { errorText } from "@/i18n/errors";
import { formatDate, formatDateTime, formatNumber } from "@/i18n/format";
import type { Inventory } from "../api";
import { useHostedSession } from "../session";
import { EmailCodeForm, EraseRow, HandoffButton, InventoryView, Row, Rows, Section } from "../ui";

type Pending = { kind: "passkey"; id: string; alias: string } | { kind: "email" };

function Passkeys({ inventory, onRemove }: { inventory: Inventory; onRemove: (target: Pending) => void }) {
  const { t } = useTranslation();
  const { addPasskey } = useHostedSession();
  const [busy, setBusy] = useState(false);
  const only = inventory.passkeys.length <= 1;
  return (
    <Section
      title={t("hosted.security.passkeys")}
      actions={
        <IconActionButton
          label={t("hosted.security.addPasskey")}
          tooltipAlign="end"
          disabled={busy}
          aria-busy={busy || undefined}
          onClick={() => {
            setBusy(true);
            void addPasskey()
              .then(() => toast.success(t("hosted.security.passkeyAdded")))
              .catch((err: unknown) => toast.error(errorText(err)))
              .finally(() => setBusy(false));
          }}
        >
          <Plus aria-hidden="true" />
        </IconActionButton>
      }
    >
      <Rows label={t("hosted.security.passkeys")}>
        {inventory.passkeys.map((passkey, index) => {
          const alias = t("hosted.security.passkeyAlias", { number: formatNumber(index + 1) });
          return (
            <Row
              key={passkey.id}
              icon={KeyRound}
              title={alias}
              meta={
                only
                  ? t("hosted.security.onlyPasskey")
                  : t("hosted.security.passkeyAddedOn", { date: formatDate(new Date(passkey.createdAt)) })
              }
              actions={
                !only && (
                  <IconActionButton
                    label={t("hosted.security.removePasskey", { alias })}
                    tone="danger"
                    size="icon-sm"
                    tooltipAlign="end"
                    onClick={() => onRemove({ kind: "passkey", id: passkey.id, alias })}
                  >
                    <Trash2 aria-hidden="true" />
                  </IconActionButton>
                )
              }
            />
          );
        })}
      </Rows>
    </Section>
  );
}

function Email({ inventory, onRemove }: { inventory: Inventory; onRemove: (target: Pending) => void }) {
  const { t } = useTranslation();
  const { requestAttachCode, attachEmail } = useHostedSession();
  const [editing, setEditing] = useState(false);
  return (
    <Section title={t("hosted.security.email")}>
      <Rows label={t("hosted.security.email")}>
        <Row
          icon={Mail}
          title={t("hosted.security.emailAddress")}
          status={
            <Badge tone={inventory.email ? "success" : "neutral"}>
              {t(inventory.email ? "hosted.email.attached" : "hosted.email.none")}
            </Badge>
          }
          meta={t("hosted.security.emailMeta")}
          actions={
            <>
              <IconActionButton
                label={t(inventory.email ? "hosted.security.changeEmail" : "hosted.security.addEmail")}
                size="icon-sm"
                tooltipAlign="end"
                aria-expanded={editing}
                onClick={() => setEditing((open) => !open)}
              >
                <Mail aria-hidden="true" />
              </IconActionButton>
              {inventory.email && (
                <IconActionButton
                  label={t("hosted.security.removeEmail")}
                  tone="danger"
                  size="icon-sm"
                  tooltipAlign="end"
                  onClick={() => onRemove({ kind: "email" })}
                >
                  <MailX aria-hidden="true" />
                </IconActionButton>
              )}
            </>
          }
        />
      </Rows>
      {editing && (
        <EmailCodeForm
          idPrefix="security-email"
          requestLabel={t("hosted.email.send")}
          request={requestAttachCode}
          verify={async (challenge, code) => {
            await attachEmail(challenge, code);
            setEditing(false);
            toast.success(t("hosted.security.emailSaved"));
          }}
        />
      )}
    </Section>
  );
}

export default function Security() {
  const { t } = useTranslation();
  const { session, sensitive } = useHostedSession();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);

  async function confirmRemoval() {
    if (!pending) return;
    setBusy(true);
    try {
      if (pending.kind === "passkey") await sensitive("passkeys/remove", { passkeyId: pending.id });
      else await sensitive("email/remove");
      toast.success(t(pending.kind === "passkey" ? "hosted.security.passkeyRemoved" : "hosted.security.emailRemoved"));
      setPending(null);
    } catch (err) {
      toast.error(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <section data-xn-section="">
        <PageHeader title={t("hosted.nav.security")} description={t("hosted.security.intro")} />
      </section>
      <InventoryView>
        {(inventory) => (
          <>
            <Passkeys inventory={inventory} onRemove={setPending} />
            <Email inventory={inventory} onRemove={setPending} />
            <Section title={t("hosted.security.session")}>
              <Rows label={t("hosted.security.session")}>
                <Row
                  icon={Clock}
                  title={t(`hosted.security.sessionMethod.${session?.method ?? "passkey"}`)}
                  meta={t("hosted.security.sessionEnds", {
                    time: session ? formatDateTime(new Date(session.expiresAt)) : "",
                  })}
                />
              </Rows>
            </Section>
            <Section title={t("hosted.recovery.heading")}>
              <Rows label={t("hosted.recovery.heading")}>
                <Row
                  icon={ShieldAlert}
                  title={t("hosted.recovery.kit")}
                  meta={t("hosted.recovery.kitMeta")}
                  actions={<HandoffButton action="recover" label={t("hosted.handoff.recover")} />}
                />
                <Row icon={Mail} title={t("hosted.recovery.emailHeading")} meta={t("hosted.recovery.emailExplained")} />
              </Rows>
            </Section>
            <Section title={t("hosted.erase.heading")} danger>
              <Rows label={t("hosted.erase.heading")}>
                <EraseRow kind="reset" />
              </Rows>
            </Section>
          </>
        )}
      </InventoryView>
      <ConfirmDialog
        open={!!pending}
        title={
          pending?.kind === "passkey"
            ? t("hosted.security.removePasskeyTitle", { alias: pending.alias })
            : t("hosted.security.removeEmailTitle")
        }
        message={t(
          pending?.kind === "passkey" ? "hosted.security.removePasskeyMessage" : "hosted.security.removeEmailMessage",
        )}
        confirmLabel={t("hosted.security.removeConfirm")}
        busy={busy}
        onConfirm={() => void confirmRemoval()}
        onCancel={() => setPending(null)}
      />
    </div>
  );
}
