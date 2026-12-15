import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Globe } from "lucide-react";
import { LANGUAGES, isSupportedLanguage } from "../i18n/languages";
import { setLanguage } from "../i18n";
import Select from "./Select";

/** Picks the interface language; the choice is kept in this browser. */
export default function LanguageSelect({
  className = "",
  placement = "auto",
}: {
  className?: string;
  placement?: "auto" | "top" | "bottom";
}) {
  const { t, i18n } = useTranslation();
  const current = isSupportedLanguage(i18n.resolvedLanguage) ? i18n.resolvedLanguage : "en";
  const options = useMemo(() => LANGUAGES.map((l) => ({ value: l.code, label: l.name })), []);

  return (
    <Select
      size="compact"
      placement={placement}
      ariaLabel={t("common.language")}
      leadingIcon={<Globe aria-hidden="true" />}
      value={current}
      options={options}
      onChange={(next) => {
        if (isSupportedLanguage(next)) void setLanguage(next);
      }}
      className={className}
    />
  );
}
