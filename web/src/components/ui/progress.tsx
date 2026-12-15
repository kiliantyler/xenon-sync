import * as React from "react";
import { Progress as ProgressPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

export interface ProgressProps extends React.ComponentProps<typeof ProgressPrimitive.Root> {
  value: number;
  tone?: "default" | "warning" | "danger";
}

function Progress({ className, value, tone = "default", ...props }: ProgressProps) {
  const clamped = Math.max(0, Math.min(100, value));
  return (
    <ProgressPrimitive.Root
      value={clamped}
      className={cn(
        "relative h-2 w-full overflow-hidden rounded-xn-pill border border-xn-border-subtle bg-xn-surface-subtle",
        className,
      )}
      {...props}
    >
      <ProgressPrimitive.Indicator
        className={cn(
          "h-full rounded-xn-pill transition-transform duration-200 motion-reduce:transition-none",
          tone === "danger"
            ? "bg-xn-danger"
            : tone === "warning"
              ? "bg-xn-warning"
              : "[background-image:linear-gradient(90deg,var(--xn-color-accent),var(--xn-color-accent-secondary))]",
        )}
        style={{ transform: `translateX(-${100 - clamped}%)` }}
      />
    </ProgressPrimitive.Root>
  );
}

export { Progress };
