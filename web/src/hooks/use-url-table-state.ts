import { useCallback, useMemo } from "react";
import type { SortingState, Updater } from "@tanstack/react-table";

/** Merges a search patch and strips empty/default values so URLs stay clean. */
export function cleanSearchPatch<T extends Record<string, unknown>>(
  prev: T,
  patch: Partial<T>,
  defaults?: Partial<T>,
): T {
  const next = { ...prev, ...patch } as Record<string, unknown>;
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined || value === "" || (defaults && defaults[key as keyof T] === value)) {
      delete next[key];
    }
  }
  if ("sort" in next && !next.sort) {
    delete next.sort;
    delete next.dir;
  } else if (!("sort" in next) && "dir" in next) {
    delete next.dir;
  }
  return next as T;
}

/** Bridges TanStack Table sorting state to URL `sort` and `dir` search parameters. */
export function useUrlSorting<TSort extends string>(
  sort: TSort | undefined,
  dir: "asc" | "desc" | undefined,
  onChange: (patch: { sort?: TSort; dir?: "asc" | "desc" }) => void,
) {
  const sorting = useMemo<SortingState>(() => (sort ? [{ id: sort, desc: dir === "desc" }] : []), [dir, sort]);

  const onSortingChange = useCallback(
    (updater: Updater<SortingState>) => {
      const next = typeof updater === "function" ? updater(sorting) : updater;
      const first = next[0];
      onChange({
        sort: first?.id as TSort | undefined,
        dir: first ? (first.desc ? "desc" : "asc") : undefined,
      });
    },
    [onChange, sorting],
  );

  return { sorting, onSortingChange };
}
