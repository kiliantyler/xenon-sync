import * as React from "react";
import { Tabs as TabsPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

const Tabs = TabsPrimitive.Root;

function TabsList({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.List>) {
  return (
    <TabsPrimitive.List
      className={cn(
        "inline-flex flex-wrap items-center gap-1 rounded-xn-lg border border-xn-border bg-xn-surface-glass p-1 backdrop-blur-md",
        "shadow-[var(--xn-shadow-inset-highlight)]",
        className,
      )}
      {...props}
    />
  );
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Trigger>) {
  return (
    <TabsPrimitive.Trigger
      className={cn(
        "inline-flex min-h-9 cursor-pointer items-center justify-center gap-2 rounded-xn-md px-3.5 py-1.5 text-sm font-medium text-xn-text-secondary [@media(pointer:coarse)]:min-h-11",
        "transition-[background-color,color,box-shadow] duration-150 motion-reduce:transition-none",
        "hover:text-xn-text data-[state=active]:bg-xn-accent-subtle data-[state=active]:text-xn-text data-[state=active]:shadow-[var(--xn-shadow-inset-highlight)]",
        "focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)]",
        "disabled:pointer-events-none disabled:opacity-50",
        className,
      )}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.Content>) {
  return (
    <TabsPrimitive.Content
      className={cn(
        "mt-4 focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)]",
        className,
      )}
      {...props}
    />
  );
}

export { Tabs, TabsContent, TabsList, TabsTrigger };
