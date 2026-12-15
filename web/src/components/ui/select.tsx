import * as React from "react";
import { Select as SelectPrimitive } from "radix-ui";
import { Check, ChevronDown } from "lucide-react";
import { cn } from "@/lib/utils";

const SelectRoot = SelectPrimitive.Root;
const SelectGroup = SelectPrimitive.Group;
const SelectValue = SelectPrimitive.Value;

function SelectTrigger({
  className,
  size = "default",
  children,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> & { size?: "default" | "compact" }) {
  return (
    <SelectPrimitive.Trigger
      className={cn(
        "inline-flex w-full min-w-0 items-center justify-between gap-2 border border-xn-border bg-xn-surface-glass text-start text-sm font-medium text-xn-text backdrop-blur-md",
        "shadow-[var(--xn-shadow-inset-highlight),var(--xn-shadow-xs)]",
        "transition-[border-color,background-color,box-shadow] duration-150 motion-reduce:transition-none",
        "hover:border-xn-border-strong hover:bg-xn-surface-raised",
        "focus-visible:border-[var(--xn-focus-color)] focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)]",
        "disabled:cursor-not-allowed disabled:opacity-55 cursor-pointer",
        "data-[state=open]:border-xn-border-strong data-[state=open]:bg-xn-surface-raised [&[data-state=open]_.xn-chevron]:rotate-180 [&[data-state=open]_.xn-chevron]:text-xn-accent",
        size === "compact"
          ? "min-h-9 rounded-xn-md px-3 py-1 [@media(pointer:coarse)]:min-h-11"
          : "min-h-11 rounded-xn-md px-3.5 py-2",
        className,
      )}
      {...props}
    >
      <span className="flex min-w-0 flex-1 items-center gap-2 truncate">{children}</span>
      <SelectPrimitive.Icon asChild>
        <ChevronDown className="xn-chevron h-4 w-4 shrink-0 text-xn-text-muted transition-transform duration-150 motion-reduce:transition-none" />
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

function SelectContent({
  className,
  children,
  position = "popper",
  sideOffset = 6,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        position={position}
        sideOffset={sideOffset}
        className={cn(
          "z-50 max-h-72 min-w-[var(--radix-select-trigger-width)] origin-(--radix-select-content-transform-origin) overflow-hidden rounded-xn-lg border border-xn-border bg-xn-surface-raised/95 text-xn-text backdrop-blur-xl",
          "shadow-[var(--xn-shadow-inset-highlight),var(--xn-shadow-lg)]",
          "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 motion-reduce:animate-none",
          className,
        )}
        {...props}
      >
        <SelectPrimitive.Viewport className="p-1">{children}</SelectPrimitive.Viewport>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

function SelectItem({ className, children, value, ...props }: React.ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item
      value={value}
      data-value={value}
      className={cn(
        "relative flex w-full cursor-pointer select-none items-center justify-between gap-2 rounded-xn-md px-3 py-2 text-sm font-medium text-xn-text-secondary outline-none",
        "transition-colors duration-100 motion-reduce:transition-none",
        "data-[highlighted]:bg-xn-accent-subtle data-[highlighted]:text-xn-text",
        "data-[state=checked]:font-semibold data-[state=checked]:text-xn-text",
        "data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className,
      )}
      {...props}
    >
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator className="inline-flex shrink-0 items-center text-xn-accent">
        <Check className="h-4 w-4" />
      </SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}

export { SelectContent, SelectGroup, SelectItem, SelectRoot, SelectTrigger, SelectValue };
