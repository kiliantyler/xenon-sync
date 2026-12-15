import * as React from "react";
import { cn } from "@/lib/utils";

export function Empty({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="empty"
      className={cn(
        "flex flex-col items-center justify-center gap-3 rounded-xn-lg border border-dashed border-xn-border bg-xn-surface-glass/45 px-6 py-10 text-center",
        className,
      )}
      {...props}
    />
  );
}

export function EmptyMedia({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="empty-media"
      className={cn(
        "flex h-11 w-11 items-center justify-center rounded-xn-lg border border-xn-border bg-xn-surface-glass text-xn-accent shadow-[var(--xn-shadow-inset-highlight)] [&_svg]:h-5 [&_svg]:w-5",
        className,
      )}
      {...props}
    />
  );
}

export function EmptyDescription({ className, ...props }: React.ComponentProps<"p">) {
  return (
    <p data-slot="empty-description" className={cn("m-0 max-w-md text-sm text-xn-text-muted", className)} {...props} />
  );
}
