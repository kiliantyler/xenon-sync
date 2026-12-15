import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * Restores keyboard focus to the last focused opener element outside any modal
 * when a triggerless controlled Radix modal (CommandDialog, ConfirmDialog, mobile Sheet) closes.
 */
export function useRestoreFocus(open: boolean) {
  const openerRef = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    if (open) return;
    const record = () => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && !active.closest('[role="dialog"], [role="alertdialog"]')) {
        openerRef.current = active;
      }
    };
    record();
    document.addEventListener("focusin", record, true);
    return () => document.removeEventListener("focusin", record, true);
  }, [open]);

  return useCallback((event: Event) => {
    const opener = openerRef.current;
    openerRef.current = null;
    if (opener && opener.isConnected) {
      event.preventDefault();
      opener.focus();
    }
  }, []);
}
