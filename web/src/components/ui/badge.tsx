import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

const badgeVariants = cva(
  "inline-flex items-center gap-1.5 rounded-xn-pill border px-2.5 py-0.5 text-xs font-medium whitespace-nowrap",
  {
    variants: {
      tone: {
        neutral: "border-xn-border bg-xn-surface-subtle text-xn-text-secondary",
        success: "border-xn-success-border bg-xn-success-bg text-xn-success",
        warning: "border-xn-warning-border bg-xn-warning-bg text-xn-warning",
        danger: "border-xn-danger-border bg-xn-danger-bg text-xn-danger",
        info: "border-xn-info-border bg-xn-info-bg text-xn-info",
      },
    },
    defaultVariants: {
      tone: "neutral",
    },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

function Badge({ className, tone, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ tone }), className)} {...props} />;
}

export { Badge, badgeVariants };
