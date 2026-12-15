import * as React from "react";
import { cn } from "@/lib/utils";

export function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn(
        "animate-pulse rounded-xn-md border border-xn-border-subtle bg-xn-surface-glass/80 motion-reduce:animate-none",
        className,
      )}
      {...props}
    />
  );
}

export function LoadingSkeleton({ label, rows = 3, className }: { label: string; rows?: number; className?: string }) {
  return (
    <div aria-busy="true" className={cn("flex flex-col gap-3", className)}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className={cn("h-12 w-full", i === rows - 1 && "w-3/4")} />
      ))}
    </div>
  );
}
