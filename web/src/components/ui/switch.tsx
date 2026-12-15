import * as React from "react";
import { Switch as SwitchPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

function Switch({ className, ...props }: React.ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      className={cn(
        "peer relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-xn-pill border border-xn-border-strong bg-xn-surface-subtle p-0.5",
        "transition-[background-color,border-color,box-shadow] duration-150 motion-reduce:transition-none",
        "data-[state=checked]:border-xn-accent data-[state=checked]:bg-xn-accent data-[state=checked]:shadow-[var(--xn-shadow-glow)]",
        "focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)]",
        "disabled:cursor-not-allowed disabled:opacity-50",
        "before:absolute before:inset-[-10px] before:content-[''] [@media(pointer:fine)]:before:hidden",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "pointer-events-none block h-4.5 w-4.5 rounded-xn-pill bg-xn-text-secondary shadow-xn-xs",
          "transition-[transform,background-color] duration-150 motion-reduce:transition-none",
          "data-[state=checked]:translate-x-5 rtl:data-[state=checked]:-translate-x-5 data-[state=checked]:bg-xn-accent-text",
        )}
      />
    </SwitchPrimitive.Root>
  );
}

export { Switch };
