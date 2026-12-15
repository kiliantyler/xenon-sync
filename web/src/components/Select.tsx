import type { ReactNode } from "react";
import { SelectContent, SelectItem, SelectRoot, SelectTrigger, SelectValue } from "./ui/select";

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
}

export interface SelectProps<T extends string = string> {
  id?: string;
  value: T;
  options: readonly SelectOption<T>[];
  onChange: (value: T) => void;
  ariaLabel?: string;
  size?: "default" | "compact";
  placement?: "auto" | "top" | "bottom";
  leadingIcon?: ReactNode;
  disabled?: boolean;
  className?: string;
}

// Reversible prefix guarantees every option value (including `""`) is non-empty for Radix Select without collisions.
const VALUE_PREFIX = "v:";
const encode = (v: string) => `${VALUE_PREFIX}${v}`;
const decode = (v: string) => (v.startsWith(VALUE_PREFIX) ? v.slice(VALUE_PREFIX.length) : v);

/** Xenon-themed shadcn/Radix Select with portaled floating menu and collision avoidance. */
export default function Select<T extends string = string>({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  size = "default",
  placement = "auto",
  leadingIcon,
  disabled = false,
  className = "",
}: SelectProps<T>) {
  return (
    <SelectRoot value={encode(value)} onValueChange={(next) => onChange(decode(next) as T)} disabled={disabled}>
      <SelectTrigger id={id} size={size} aria-label={ariaLabel} className={className}>
        {leadingIcon && (
          <span className="inline-flex shrink-0 items-center text-xn-accent [&_svg]:h-4 [&_svg]:w-4">
            {leadingIcon}
          </span>
        )}
        <SelectValue />
      </SelectTrigger>
      <SelectContent side={placement === "top" ? "top" : placement === "bottom" ? "bottom" : undefined}>
        {options.map((opt) => (
          <SelectItem key={encode(opt.value)} value={encode(opt.value)} data-value={opt.value}>
            {opt.label}
          </SelectItem>
        ))}
      </SelectContent>
    </SelectRoot>
  );
}
