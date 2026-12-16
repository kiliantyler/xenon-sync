import { createContext, useContext, type ComponentType } from "react";
import type { NavGroup, NavItemDef } from "@/lib/navigation";

/** What differs between the self-hosted dashboard and the hosted account portal.
 * Layout renders the same shell, legal footer and brand for both. */
export interface ShellConfig {
  /** Product name in the brand mark and breadcrumb. */
  brand: string;
  /** Brand link target inside the app and on signed-out pages. */
  home: string;
  signIn: string;
  groups: NavGroup[];
  /** The account menu's link to security settings. */
  security: NavItemDef<string>;
  /** Returns the sign-out action. Called as a hook. */
  useSignOut: () => () => void;
  /** Extra account menu items, header actions and a notice above the page. */
  AccountMenuItems?: ComponentType;
  HeaderActions?: ComponentType;
  Notice?: ComponentType;
}

const ShellContext = createContext<ShellConfig | null>(null);

export const ShellProvider = ShellContext.Provider;

export function useShell(): ShellConfig {
  const shell = useContext(ShellContext);
  if (!shell) throw new Error("useShell must be used within a ShellProvider");
  return shell;
}
