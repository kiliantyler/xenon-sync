import * as React from "react";
import { cn } from "@/lib/utils";

export function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "inline-flex h-5 items-center gap-0.5 rounded-xn-xs border border-xn-border bg-xn-surface-glass px-1.5 font-mono text-[11px] font-medium text-xn-text-muted",
        className,
      )}
      {...props}
    />
  );
}
