// How decrypted data crosses from the worker to the page. Structured clone of
// hundreds of thousands of small objects freezes the main thread (273 ms for
// 300k history entries in Chromium, several seconds on a phone); the same
// entries as three parallel columns clone about five times faster, and the
// times are transferred, not copied.
import type { VaultData, VaultVisit } from "./types";

export interface PackedHistory {
  urls: string[];
  titles: string[];
  /** Epoch milliseconds. */
  times: Float64Array;
}

export type WireVaultData = Omit<VaultData, "history"> & { history: PackedHistory };

export function packHistory(history: VaultVisit[]): PackedHistory {
  return {
    urls: history.map((visit) => visit.url),
    titles: history.map((visit) => visit.title),
    times: Float64Array.from(history, (visit) => visit.t),
  };
}

export function unpackHistory(packed: PackedHistory): VaultVisit[] {
  return Array.from(packed.times, (t, i) => ({ url: packed.urls[i], title: packed.titles[i], t }));
}

export function packVaultData(data: VaultData): WireVaultData {
  return { ...data, history: packHistory(data.history) };
}

export function unpackVaultData(wire: WireVaultData): VaultData {
  return { ...wire, history: unpackHistory(wire.history) };
}
