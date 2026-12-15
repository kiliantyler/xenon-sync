import * as React from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { PanelLeft } from "lucide-react";
import { useIsMobile } from "@/hooks/use-mobile";
import { useRestoreFocus } from "@/hooks/use-restore-focus";
import { useLogicalSide } from "@/lib/direction";
import { cn } from "@/lib/utils";
import { IconActionButton } from "./button";
import { Kbd } from "./kbd";
import { Separator } from "./separator";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "./sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "./tooltip";

interface SidebarContextValue {
  open: boolean;
  setOpen: (open: boolean) => void;
  openMobile: boolean;
  setOpenMobile: (open: boolean) => void;
  isMobile: boolean;
  state: "expanded" | "collapsed";
  toggleSidebar: () => void;
}

const SidebarContext = React.createContext<SidebarContextValue | null>(null);

export function useSidebar(): SidebarContextValue {
  const ctx = React.useContext(SidebarContext);
  if (!ctx) throw new Error("useSidebar must be used within a SidebarProvider");
  return ctx;
}

export function SidebarProvider({
  defaultOpen = true,
  className,
  children,
}: {
  defaultOpen?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const isMobile = useIsMobile();
  const [open, setOpen] = React.useState(defaultOpen);
  const [openMobile, setOpenMobile] = React.useState(false);

  const toggleSidebar = React.useCallback(() => {
    if (isMobile) setOpenMobile((v) => !v);
    else setOpen((v) => !v);
  }, [isMobile]);

  React.useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleSidebar();
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar]);

  const state: "expanded" | "collapsed" = open ? "expanded" : "collapsed";

  const value = React.useMemo(
    () => ({ open, setOpen, openMobile, setOpenMobile, isMobile, state, toggleSidebar }),
    [open, openMobile, isMobile, state, toggleSidebar],
  );

  return (
    <SidebarContext.Provider value={value}>
      <div
        data-slot="sidebar-wrapper"
        data-xn-surface="marketing"
        data-sidebar-state={state}
        className={cn("xn-sidebar-wrapper group/sidebar-wrapper flex h-dvh w-full overflow-hidden", className)}
      >
        {children}
      </div>
    </SidebarContext.Provider>
  );
}

/** Xenon-styled shadcn inset sidebar: viewport-locked rail on desktop, Radix Sheet on mobile. */
export function Sidebar({
  className,
  navigationLabel,
  navigationDescription,
  closeLabel,
  children,
}: {
  className?: string;
  navigationLabel: string;
  navigationDescription?: string;
  closeLabel?: string;
  children: React.ReactNode;
}) {
  const { open, isMobile, openMobile, setOpenMobile, state } = useSidebar();
  const onCloseAutoFocus = useRestoreFocus(openMobile);

  if (isMobile) {
    return (
      <Sheet open={openMobile} onOpenChange={setOpenMobile}>
        <SheetContent closeLabel={closeLabel} onCloseAutoFocus={onCloseAutoFocus} className={cn("p-0", className)}>
          <SheetTitle>{navigationLabel}</SheetTitle>
          <SheetDescription>{navigationDescription ?? navigationLabel}</SheetDescription>
          <div className="flex h-full min-h-0 flex-col">{children}</div>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <aside
      data-slot="sidebar"
      data-sidebar="sidebar"
      data-variant="inset"
      data-state={state}
      className={cn(
        "group/sidebar relative hidden h-dvh shrink-0 flex-col transition-[width] duration-200 ease-out motion-reduce:transition-none md:flex",
        open ? "w-60" : "w-16",
        className,
      )}
    >
      <div className="flex h-full min-h-0 flex-col overflow-x-hidden overflow-y-auto">{children}</div>
    </aside>
  );
}

/** Subtle desktop edge handle to toggle sidebar expansion on click. */
export function SidebarRail({ label, className }: { label: string; className?: string }) {
  const { toggleSidebar } = useSidebar();
  return (
    <button
      type="button"
      data-slot="sidebar-rail"
      aria-label={label}
      title={label}
      tabIndex={-1}
      onClick={toggleSidebar}
      className={cn(
        "absolute inset-y-4 -end-1.5 z-20 hidden w-3 cursor-col-resize items-center justify-center bg-transparent p-0 after:h-12 after:w-0.5 after:rounded-xn-pill after:bg-transparent after:transition-colors hover:after:bg-xn-accent/70 md:flex [@media(pointer:coarse)]:hidden",
        className,
      )}
    />
  );
}

export function SidebarHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-header"
      data-sidebar="header"
      className={cn("flex shrink-0 flex-col gap-2 px-3 pt-4 pb-2", className)}
      {...props}
    />
  );
}

export function SidebarContent({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-content"
      data-sidebar="content"
      className={cn("flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-2.5 py-2", className)}
      {...props}
    />
  );
}

export function SidebarFooter({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-footer"
      data-sidebar="footer"
      className={cn("mt-auto flex shrink-0 flex-col gap-1 border-t border-xn-border-subtle px-2.5 py-2.5", className)}
      {...props}
    />
  );
}

export function SidebarSeparator({ className, ...props }: React.ComponentProps<typeof Separator>) {
  return <Separator data-slot="sidebar-separator" className={cn("mx-2 w-auto", className)} {...props} />;
}

export function SidebarGroup({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="sidebar-group" className={cn("flex flex-col gap-1", className)} {...props} />;
}

export function SidebarGroupLabel({ className, ...props }: React.ComponentProps<"div">) {
  const { open, isMobile } = useSidebar();
  if (!open && !isMobile) return null;
  return (
    <div
      data-slot="sidebar-group-label"
      className={cn(
        "px-3 pb-0.5 pt-1 text-[11px] font-semibold uppercase tracking-wider text-xn-text-muted",
        className,
      )}
      {...props}
    />
  );
}

export function SidebarGroupContent({ className, ...props }: React.ComponentProps<"div">) {
  return <div data-slot="sidebar-group-content" className={cn("w-full", className)} {...props} />;
}

export function SidebarMenu({ className, ...props }: React.ComponentProps<"ul">) {
  return <ul data-slot="sidebar-menu" className={cn("m-0 flex list-none flex-col gap-1 p-0", className)} {...props} />;
}

export function SidebarMenuItem({ className, ...props }: React.ComponentProps<"li">) {
  return <li data-slot="sidebar-menu-item" className={cn("relative", className)} {...props} />;
}

const sidebarMenuButtonVariants = cva(
  [
    "peer/menu-button group flex w-full cursor-pointer items-center gap-2.5 rounded-xn-md text-start text-sm font-medium no-underline",
    "transition-[background-color,color,box-shadow] duration-150 motion-reduce:transition-none",
    "focus-visible:outline-2 focus-visible:outline-transparent focus-visible:shadow-[var(--xn-focus-ring)]",
    "text-xn-text-secondary hover:bg-xn-surface-glass hover:text-xn-text",
    "data-[active=true]:bg-xn-accent-subtle data-[active=true]:text-xn-text data-[active=true]:shadow-[var(--xn-shadow-inset-highlight)]",
    "data-[state=open]:bg-xn-surface-glass data-[state=open]:text-xn-text",
    "[&>svg]:h-4 [&>svg]:w-4 [&>svg]:shrink-0",
  ].join(" "),
  {
    variants: {
      size: {
        default: "min-h-10 px-3 py-2 [@media(pointer:coarse)]:min-h-11",
        lg: "min-h-12 px-2.5 py-2 [@media(pointer:coarse)]:min-h-12",
      },
    },
    defaultVariants: {
      size: "default",
    },
  },
);

export function SidebarMenuButton({
  asChild = false,
  isActive = false,
  size = "default",
  tooltip,
  className,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof sidebarMenuButtonVariants> & {
    asChild?: boolean;
    isActive?: boolean;
    tooltip?: string;
  }) {
  const { open, isMobile } = useSidebar();
  const endSide = useLogicalSide("end");
  const collapsed = !open && !isMobile;
  const Comp = asChild ? Slot.Root : "button";

  const button = (
    <Comp
      data-slot="sidebar-menu-button"
      data-active={isActive ? "true" : undefined}
      className={cn(sidebarMenuButtonVariants({ size }), collapsed && "justify-center px-0", className)}
      {...props}
    />
  );

  if (!tooltip || !collapsed) return button;

  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side={endSide} sideOffset={8}>
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

/** Floating inset main workspace panel; only its internal scroll container scrolls. */
export function SidebarInset({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="sidebar-inset"
      data-sidebar="inset"
      className={cn(
        "xn-sidebar-inset relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
        "md:m-2.5 md:ms-0 md:rounded-xn-xl md:border md:border-xn-border md:bg-xn-surface-glass/65 md:shadow-[var(--xn-shadow-inset-highlight),var(--xn-shadow-lg)] md:backdrop-blur-md",
        className,
      )}
      {...props}
    />
  );
}

export function SidebarTrigger({ label, className }: { label: string; className?: string }) {
  const { toggleSidebar } = useSidebar();
  return (
    <IconActionButton
      label={label}
      tone="ghost"
      tooltipAlign="start"
      tooltipExtra={<Kbd>⌘B</Kbd>}
      onClick={toggleSidebar}
      className={className}
    >
      <PanelLeft aria-hidden="true" />
    </IconActionButton>
  );
}
