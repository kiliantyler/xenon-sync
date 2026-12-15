import { useSyncExternalStore } from "react";

export type Theme = "dark" | "light";

const STORAGE_KEY = "xenonsync.theme";
const listeners = new Set<() => void>();

function readStoredTheme(): Theme {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === "light" || raw === "dark") return raw;
  } catch {
    // Private mode or non-browser environment: fall back to default dark indigo theme.
  }
  return "dark";
}

let currentTheme: Theme = readStoredTheme();

function applyTheme(theme: Theme): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.xnTheme = theme;
}

applyTheme(currentTheme);

export function getTheme(): Theme {
  return currentTheme;
}

export function setTheme(next: Theme): void {
  if (currentTheme === next) return;
  currentTheme = next;
  applyTheme(next);
  try {
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Storage unavailable: keep choice for this session only.
  }
  for (const listener of listeners) listener();
}

export function toggleTheme(): void {
  setTheme(currentTheme === "dark" ? "light" : "dark");
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, getTheme, () => "dark");
}
