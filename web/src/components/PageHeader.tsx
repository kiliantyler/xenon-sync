import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface PageHeaderProps {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

/** Shared atmospheric page heading with optional trailing icon actions and intro copy. */
export function PageHeader({ title, description, actions, className }: PageHeaderProps) {
  return (
    <div className={cn("flex flex-col gap-2", className)}>
      {actions ? (
        <div data-xn-section-header="">
          <h1 className="xn-page-title m-0 text-2xl sm:text-3xl">{title}</h1>
          <div data-xn-actions="">{actions}</div>
        </div>
      ) : (
        <h1 className="xn-page-title m-0 text-2xl sm:text-3xl">{title}</h1>
      )}
      {description && <p className="m-0 text-sm text-xn-text-secondary">{description}</p>}
    </div>
  );
}
