import { useTranslation } from "react-i18next";
import { Archive, CalendarClock, HardDrive, ServerCog } from "lucide-react";
import { PageHeader } from "@/components/PageHeader";
import { formatNumber } from "@/i18n/format";
import { formatBytes } from "@/util/format-bytes";
import { HandoffButton, InventoryView, Row, Rows, Section } from "../ui";

/** Restore point metadata. The points are encrypted: only installed apps open or restore them. */
export default function Backups() {
  const { t } = useTranslation();
  return (
    <div>
      <section data-xn-section="">
        <PageHeader title={t("hosted.nav.backups")} description={t("hosted.backups.intro")} />
      </section>
      <InventoryView>
        {(inventory) => (
          <>
            <Section
              title={t("hosted.backups.points")}
              actions={<HandoffButton action="restore" label={t("hosted.handoff.restore")} />}
            >
              <Rows label={t("hosted.backups.points")}>
                <Row
                  icon={Archive}
                  title={t("hosted.overview.pointsCount", { n: formatNumber(inventory.restorePoints) })}
                  meta={t("hosted.backups.pointsMeta")}
                />
                <Row
                  icon={HardDrive}
                  title={t("hosted.overview.left", { size: formatBytes(inventory.remainingPointBytes) })}
                  meta={t("hosted.backups.budgetMeta")}
                />
                <Row
                  icon={CalendarClock}
                  title={t("hosted.backups.retention")}
                  meta={t("hosted.backups.retentionMeta")}
                />
              </Rows>
            </Section>
            <Section title={t("hosted.backups.operator")}>
              <Rows label={t("hosted.backups.operator")}>
                <Row
                  icon={ServerCog}
                  title={t("hosted.backups.operatorTitle")}
                  meta={t("hosted.backups.operatorMeta")}
                />
              </Rows>
            </Section>
          </>
        )}
      </InventoryView>
    </div>
  );
}
