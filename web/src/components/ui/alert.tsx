import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { AlertCircle, AlertTriangle, CheckCircle2, Info } from "lucide-react";
import { cn } from "@/lib/utils";

const alertVariants = cva(
  "flex items-start gap-3 rounded-xn-md border px-4 py-3 text-sm leading-relaxed backdrop-blur-md",
  {
    variants: {
      tone: {
        info: "border-xn-info-border bg-xn-info-bg/85 text-xn-info",
        success: "border-xn-success-border bg-xn-success-bg/85 text-xn-success",
        warning: "border-xn-warning-border bg-xn-warning-bg/85 text-xn-warning",
        error: "border-xn-danger-border bg-xn-danger-bg/85 text-xn-danger",
      },
      inline: {
        true: "border-0 bg-transparent px-0 py-0 backdrop-blur-none items-center gap-2",
        false: "",
      },
    },
    defaultVariants: {
      tone: "info",
      inline: false,
    },
  },
);

const TONE_ICON = {
  info: Info,
  success: CheckCircle2,
  warning: AlertTriangle,
  error: AlertCircle,
} as const;

export interface AlertProps extends React.HTMLAttributes<HTMLElement>, VariantProps<typeof alertVariants> {
  as?: "div" | "output";
  hideIcon?: boolean;
}

function Alert({
  as = "div",
  className,
  tone = "info",
  inline = false,
  hideIcon = false,
  children,
  ...props
}: AlertProps) {
  const resolvedTone = tone ?? "info";
  const Icon = TONE_ICON[resolvedTone];
  const Comp = as;
  return (
    <Comp
      data-xn-tone={resolvedTone}
      className={cn(alertVariants({ tone: resolvedTone, inline }), className)}
      {...props}
    >
      {!hideIcon && !inline && <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />}
      <div className="min-w-0 flex-1">{children}</div>
    </Comp>
  );
}

export { Alert, alertVariants };
