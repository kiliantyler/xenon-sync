import { useTranslation } from "react-i18next";
import { Archive, Building2, Clock, Download, EyeOff, Fingerprint, KeyRound, Laptop, Lock, Mail } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { formatNumber } from "@/i18n/format";
import { IconActionButton } from "@/components/ui/button";
import { formatBytes } from "@/util/format-bytes";
import type { Inventory } from "../api";
import { EraseRow, InventoryView, Row, Rows, Section } from "../ui";

/** Saves the inventory the service just reported. Encrypted records and files
 * export from an installed app, which can decrypt them. */
function download(inventory: Inventory) {
  const body = JSON.stringify({ exportedAt: new Date().toISOString(), inventory }, null, 2);
  const url = URL.createObjectURL(new Blob([body], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "xenon-account-inventory.json";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const PROVIDERS = ["convex", "resend", "vercel", "posthog"] as const;

/** "What Xenon knows about me": the service's own account inventory, with what
 * each item is for, how long it stays and which provider holds it. */
export default function Privacy() {
  const { t } = useTranslation();
  return (
    <div>
      <section data-xn-section="">
        <PageHeader title={t("hosted.privacy.title")} />
      </section>
      <InventoryView>
        {(inventory) => (
          <>
            <Section
              title={t("hosted.privacy.known")}
              actions={
                <IconActionButton
                  label={t("hosted.privacy.export")}
                  tooltipAlign="end"
                  onClick={() => download(inventory)}
                >
                  <Download aria-hidden="true" />
                </IconActionButton>
              }
            >
              <Rows label={t("hosted.privacy.known")}>
                <Row
                  icon={Fingerprint}
                  title={t("hosted.privacy.accountId")}
                  meta={
                    <>
                      <span dir="ltr" className="block font-mono break-all">
                        {inventory.accountId}
                      </span>
                      {t("hosted.privacy.accountIdMeta")}
                    </>
                  }
                />
                <Row
                  icon={KeyRound}
                  title={t("hosted.privacy.passkeys", { n: formatNumber(inventory.passkeys.length) })}
                  meta={t("hosted.privacy.passkeysMeta")}
                />
                <Row
                  icon={Mail}
                  title={t(inventory.email ? "hosted.privacy.emailKept" : "hosted.privacy.emailNone")}
                  meta={t(inventory.email ? "hosted.privacy.emailKeptMeta" : "hosted.privacy.emailNoneMeta")}
                />
                <Row icon={Clock} title={t("hosted.privacy.sessions")} meta={t("hosted.privacy.sessionsMeta")} />
                <Row
                  icon={Laptop}
                  title={t("hosted.privacy.devices", { n: formatNumber(inventory.devices) })}
                  meta={t("hosted.privacy.devicesMeta")}
                />
                <Row
                  icon={Lock}
                  title={t("hosted.privacy.content")}
                  meta={t("hosted.privacy.contentMeta", { size: formatBytes(inventory.remainingBytes) })}
                />
                <Row
                  icon={Archive}
                  title={t("hosted.overview.pointsCount", { n: formatNumber(inventory.restorePoints) })}
                  meta={t("hosted.privacy.pointsMeta")}
                />
              </Rows>
            </Section>
            <Section title={t("hosted.privacy.unknown")}>
              <Rows label={t("hosted.privacy.unknown")}>
                <Row icon={EyeOff} title={t("hosted.privacy.unknownTitle")} meta={t("hosted.privacy.unknownMeta")} />
              </Rows>
            </Section>
            <Section title={t("hosted.privacy.providers")}>
              <Rows label={t("hosted.privacy.providers")}>
                {PROVIDERS.map((name) => (
                  <Row
                    key={name}
                    icon={Building2}
                    title={t(`hosted.privacy.provider.${name}`)}
                    meta={t(`hosted.privacy.provider.${name}Meta`)}
                  />
                ))}
              </Rows>
            </Section>
            <Section title={t("hosted.erase.deleteHeading")} danger>
              <Rows label={t("hosted.erase.deleteHeading")}>
                <EraseRow kind="delete" />
              </Rows>
            </Section>
          </>
        )}
      </InventoryView>
    </div>
  );
}
