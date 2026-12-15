import * as React from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "@/lib/utils";

export interface VirtualListProps<T> {
  items: T[];
  estimateSize: number;
  getItemKey: (item: T, index: number) => string | number;
  renderItem: (item: T, index: number) => React.ReactNode;
  overscan?: number;
  /** Maximum rows rendered on the first pre-measurement pass (and in non-layout DOM tests). */
  initialRenderCount?: number;
  className?: string;
  listClassName?: string;
}

/** Smooth virtualized list backed by @tanstack/react-virtual for large Vault, device, and folder lists. */
export function VirtualList<T>({
  items,
  estimateSize,
  getItemKey,
  renderItem,
  overscan = 10,
  initialRenderCount = 50,
  className,
  listClassName,
}: VirtualListProps<T>) {
  const parentRef = React.useRef<HTMLDivElement>(null);

  // oxlint-disable-next-line react/incompatible-library -- TanStack Virtual returns an imperative virtualizer instance by design.
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => estimateSize,
    getItemKey: (index) => getItemKey(items[index], index),
    overscan,
  });

  const virtualItems = virtualizer.getVirtualItems();

  // Keep the first pre-measurement render (and non-layout DOM tests) bounded with valid <li> rows.
  if (virtualItems.length === 0 && items.length > 0) {
    return (
      <div
        ref={parentRef}
        className={cn("overflow-y-auto rounded-xn-lg border border-xn-border bg-xn-surface-glass/50", className)}
      >
        <ul data-xn-list="" className={cn("m-0 list-none p-0", listClassName)}>
          {items.slice(0, initialRenderCount).map((item, index) => (
            <li key={getItemKey(item, index)} className="border-t border-xn-border-subtle first:border-t-0">
              {renderItem(item, index)}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div
      ref={parentRef}
      className={cn("overflow-y-auto rounded-xn-lg border border-xn-border bg-xn-surface-glass/50", className)}
    >
      <ul
        data-xn-list=""
        className={cn("relative m-0 w-full list-none p-0", listClassName)}
        style={{ height: `${virtualizer.getTotalSize()}px` }}
      >
        {virtualItems.map((virtualRow) => {
          const item = items[virtualRow.index];
          return (
            <li
              key={virtualRow.key}
              data-index={virtualRow.index}
              ref={virtualizer.measureElement}
              className="absolute top-0 start-0 w-full border-t border-xn-border-subtle first:border-t-0"
              style={{ transform: `translateY(${virtualRow.start}px)` }}
            >
              {renderItem(item, virtualRow.index)}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
