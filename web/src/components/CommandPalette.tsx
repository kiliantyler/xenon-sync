import { useEffect } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { Globe, Lock, LogOut, Moon, Sun } from "lucide-react";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import { useRestoreFocus } from "@/hooks/use-restore-focus";
import { useLockVaultAction, useSafeLogout } from "@/hooks/use-session-actions";
import { setLanguage } from "@/i18n";
import { LANGUAGES } from "@/i18n/languages";
import { allNavItems } from "@/lib/navigation";
import { toggleTheme, useTheme } from "@/theme";
import { useUnlocked } from "@/vault/store";

export function CommandPalette({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const safeLogout = useSafeLogout();
  const handleLockVault = useLockVaultAction();
  const theme = useTheme();
  const unlocked = useUnlocked();
  const onCloseAutoFocus = useRestoreFocus(open);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        onOpenChange(!open);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onOpenChange, open]);

  function run(fn: () => void) {
    onOpenChange(false);
    fn();
  }

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t("layout.commandMenu")}
      description={t("layout.commandPlaceholder")}
    >
      <Command>
        <CommandInput placeholder={t("layout.commandPlaceholder")} />
        <CommandList>
          <CommandEmpty>{t("layout.noMatches")}</CommandEmpty>
          <CommandGroup heading={t("layout.navigation")}>
            {allNavItems.map((item) => {
              const Icon = item.icon;
              return (
                <CommandItem key={item.to} onSelect={() => run(() => void navigate({ to: item.to }))}>
                  <Icon aria-hidden="true" />
                  <span>{t(item.key)}</span>
                </CommandItem>
              );
            })}
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading={t("layout.actions")}>
            <CommandItem onSelect={() => run(() => toggleTheme())}>
              {theme === "dark" ? <Sun aria-hidden="true" /> : <Moon aria-hidden="true" />}
              <span>{theme === "dark" ? t("layout.switchToLight") : t("layout.switchToDark")}</span>
            </CommandItem>
            {unlocked && (
              <CommandItem onSelect={() => run(handleLockVault)}>
                <Lock aria-hidden="true" />
                <span>{t("layout.lockVault")}</span>
              </CommandItem>
            )}
            <CommandItem onSelect={() => run(() => void safeLogout())}>
              <LogOut aria-hidden="true" className="!text-xn-danger" />
              <span>{t("layout.logOut")}</span>
            </CommandItem>
          </CommandGroup>
          <CommandSeparator />
          <CommandGroup heading={t("common.language")}>
            {LANGUAGES.map((lang) => (
              <CommandItem key={lang.code} onSelect={() => run(() => void setLanguage(lang.code))}>
                <Globe aria-hidden="true" />
                <span>{lang.name}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
