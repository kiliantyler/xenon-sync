import { useCallback, useLayoutEffect, useRef } from "react";

const MODAL_SELECTOR = '[role="dialog"], [role="alertdialog"]';

/**
 * Restores keyboard focus to the last focused opener element when a triggerless controlled Radix modal
 * (CommandDialog, ConfirmDialog, mobile Sheet) closes. Focus inside this modal's own content is never
 * recorded as its opener; focus inside another open modal (such as the mobile Sheet) is.
 */
export function useRestoreFocus(open: boolean) {
  const openerRef = useRef<HTMLElement | null>(null);
  const ownModalRef = useRef<Element | null>(null);

  useLayoutEffect(() => {
    const record = () => {
      const active = document.activeElement;
      if (!(active instanceof HTMLElement)) return;
      const modal = active.closest(MODAL_SELECTOR);
      if (open) {
        // While open, the modal that holds focus is this one (or one stacked above it, which returns focus here).
        if (modal) ownModalRef.current = modal;
      } else if (!modal || modal !== ownModalRef.current) {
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
