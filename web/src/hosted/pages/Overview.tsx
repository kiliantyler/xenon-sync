import { useTranslation } from "react-i18next";
import { Archive, ArrowRight, HardDrive, KeyRound, Laptop, Lock, Mail, RefreshCw, X } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { IconActionButton } from "@/components/ui/button";
import { formatNumber } from "@/i18n/format";
import { formatBytes } from "@/util/format-bytes";
import type { Inventory } from "../api";
import { useHostedSession } from "../session";
import { EmailCodeForm, HandoffButton, InventoryView, LinkIconButton, Row, Rows, Section } from "../ui";

const VAULT_TONE = { empty: "warning", ready: "success", rotate: "warning", erasing: "info" } as const;
const KIT_TONE = { none: "warning", unconfirmed: "warning", confirmed: "success" } as const;

function AttachEmail() {
  const { t } = useTranslation();
  const { requestAttachCode, attachEmail, skipEmail } = useHostedSession();
  return (
    <Section
      title={t("hosted.overview.addEmail")}
      actions={
        <IconActionButton label={t("hosted.overview.skipEmail")} tone="ghost" tooltipAlign="end" onClick={skipEmail}>
          <X aria-hidden="true" />
        </IconActionButton>
      }
    >
      <p className="m-0 max-w-3xl text-sm text-xn-text-secondary">{t("hosted.overview.addEmailMeta")}</p>
      <EmailCodeForm
        idPrefix="attach"
        requestLabel={t("hosted.email.send")}
        request={requestAttachCode}
        verify={attachEmail}
      />
    </Section>
  );
}

function Status({ inventory }: { inventory: Inventory }) {
  const { t } = useTranslation();
  const { vault, kit } = inventory;
  // Keys exist but no device holds them: only the recovery kit can bring them back.
  const lastDeviceLost = vault !== "empty" && vault !== "erasing" && inventory.devices === 0;
  return (
    <>
      {lastDeviceLost && (
        <Alert as="output" tone="warning" className="max-w-3xl">
          {t("hosted.overview.noDevicesLeft")}
        </Alert>
      )}
      <Rows label={t("hosted.overview.statusHeading")}>
        <Row
          icon={RefreshCw}
          title={t("hosted.overview.sync")}
          status={<Badge tone="neutral">{t("hosted.overview.syncUnknown")}</Badge>}
          meta={t("hosted.overview.syncMeta")}
        />
        <Row
          icon={Lock}
          title={t("hosted.overview.encryption")}
          status={<Badge tone={VAULT_TONE[vault]}>{t(`hosted.vault.${vault}`)}</Badge>}
          meta={t(`hosted.vault.${vault}Meta`)}
          actions={
            (vault === "empty" || vault === "rotate") && (
              <HandoffButton action="setup" label={t("hosted.handoff.setup")} />
            )
          }
        />
        <Row
          icon={KeyRound}
          title={t("hosted.overview.kit")}
          status={<Badge tone={KIT_TONE[kit]}>{t(`hosted.kit.${kit}`)}</Badge>}
          meta={t(lastDeviceLost ? "hosted.kit.recoverMeta" : `hosted.kit.${kit}Meta`)}
          actions={
            lastDeviceLost ? (
              <HandoffButton action="recover" label={t("hosted.handoff.recover")} />
            ) : (
              kit === "unconfirmed" && <HandoffButton action="setup" label={t("hosted.handoff.confirmKit")} />
            )
          }
        />
        <Row
          icon={Laptop}
          title={t("hosted.overview.devices")}
          status={t("hosted.overview.devicesCount", {
            n: formatNumber(inventory.devices),
            limit: formatNumber(inventory.deviceLimit),
          })}
          meta={t("hosted.overview.devicesMeta")}
          actions={
            <LinkIconButton to="/devices" label={t("hosted.overview.openDevices")}>
              <ArrowRight aria-hidden="true" className="rtl:rotate-180" />
            </LinkIconButton>
          }
        />
        <Row
          icon={HardDrive}
          title={t("hosted.overview.storage")}
          status={t("hosted.overview.left", { size: formatBytes(inventory.remainingBytes) })}
          meta={t("hosted.overview.storageMeta")}
        />
        <Row
          icon={Archive}
          title={t("hosted.overview.restorePoints")}
          status={formatNumber(inventory.restorePoints)}
          meta={t("hosted.overview.left", { size: formatBytes(inventory.remainingPointBytes) })}
          actions={
            <LinkIconButton to="/backups" label={t("hosted.overview.openBackups")}>
              <ArrowRight aria-hidden="true" className="rtl:rotate-180" />
            </LinkIconButton>
          }
        />
        <Row
          icon={Mail}
          title={t("hosted.overview.email")}
          status={
            <Badge tone={inventory.email ? "success" : "neutral"}>
              {t(inventory.email ? "hosted.email.attached" : "hosted.email.none")}
            </Badge>
          }
          meta={t("hosted.recovery.emailShort")}
          actions={
            <LinkIconButton to="/security" label={t("hosted.overview.openSecurity")}>
              <ArrowRight aria-hidden="true" className="rtl:rotate-180" />
            </LinkIconButton>
          }
        />
      </Rows>
    </>
  );
}

export default function Overview() {
  const { t } = useTranslation();
  const { emailPending } = useHostedSession();
  return (
    <div>
      <section data-xn-section="">
        <PageHeader title={t("hosted.nav.overview")} />
      </section>
      <InventoryView>
        {(inventory) => (
          <>
            {emailPending && !inventory.email && <AttachEmail />}
            <Section title={t("hosted.overview.statusHeading")}>
              <Status inventory={inventory} />
            </Section>
          </>
        )}
      </InventoryView>
    </div>
  );
}
