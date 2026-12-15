import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { useAuth } from "@/auth/context";
import { errorText } from "@/i18n/errors";
import { lockVault } from "@/vault/keyring";

/** Locks the in-memory vault key and displays a consistent confirmation toast. */
export function useLockVaultAction(): () => void {
  const { t } = useTranslation();
  return useCallback(() => {
    lockVault();
    toast.success(t("layout.vaultLocked"));
  }, [t]);
}

/** Signs out while surfacing network/server failures in a localized error toast instead of swallowing them. */
export function useSafeLogout(): () => Promise<void> {
  const { logout } = useAuth();
  return useCallback(async () => {
    try {
      await logout();
    } catch (err) {
      toast.error(errorText(err));
    }
  }, [logout]);
}
