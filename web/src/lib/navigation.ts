import type { ComponentType } from "react";
import {
  Database,
  History,
  Laptop,
  LayoutDashboard,
  Lock,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";

export type AppRoutePath =
  | "/"
  | "/vault"
  | "/devices"
  | "/sync"
  | "/rulesets"
  | "/restore-points"
  | "/backups"
  | "/security";

export interface NavItemDef<Path extends string = AppRoutePath> {
  to: Path;
  key: string;
  exact?: boolean;
  icon: ComponentType<{ className?: string }>;
}

export const syncNavItems: NavItemDef[] = [
  { to: "/", key: "nav.dashboard", exact: true, icon: LayoutDashboard },
  { to: "/vault", key: "nav.vault", icon: Lock },
  { to: "/devices", key: "nav.devices", icon: Laptop },
  { to: "/sync", key: "nav.sync", icon: RefreshCw },
  { to: "/rulesets", key: "nav.rulesets", icon: SlidersHorizontal },
];

export const recoveryNavItems: NavItemDef[] = [
  { to: "/restore-points", key: "nav.restorePoints", icon: History },
  { to: "/backups", key: "nav.backups", icon: Database },
  { to: "/security", key: "nav.security", icon: ShieldCheck },
];

export const allNavItems: NavItemDef[] = [...syncNavItems, ...recoveryNavItems];

/** One labelled sidebar group; `label` is a translation key. */
export interface NavGroup {
  label: string;
  items: NavItemDef<string>[];
}
