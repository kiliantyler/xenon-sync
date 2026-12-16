import {
  createMemoryHistory,
  createRootRouteWithContext,
  createRoute,
  createRouter,
  Outlet,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import * as api from "@/api/client";
import { AppProviders } from "@/components/AppProviders";
import Layout from "@/components/Layout";
import { RouteErrorFallback } from "@/components/RouteErrorBoundary";
import { createQueryClient } from "@/lib/query";
import type { RouterContext } from "@/router";
import { renderApp } from "@/test-utils";
import { lockVault, setAccountKey } from "@/vault/keyring";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ...actual,
    me: vi.fn(),
    logout: vi.fn(),
    listDevices: vi.fn(),
    getServerVersion: vi.fn(),
    getSyncStats: vi.fn(),
  };
});

describe("Layout shell and route error boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.me).mockResolvedValue({
      id: "u-1",
      email: "private.user@example.test",
      recoveryCodeConfirmed: true,
    });
    vi.mocked(api.logout).mockResolvedValue(undefined);
    vi.mocked(api.listDevices).mockResolvedValue([]);
    vi.mocked(api.getServerVersion).mockResolvedValue({
      apiVersion: "v1",
      protocolVersion: 1,
      minimumSupportedProtocolVersion: 1,
      registrationEnabled: true,
    });
    vi.mocked(api.getSyncStats).mockResolvedValue({
      bookmarks: 10,
      historyVisits: 20,
      tabs: 2,
      storageBytes: 1024,
      storageLimitBytes: 1024 * 1024,
    });
  });

  it("hides raw email in the sidebar, keeps accessible link names when collapsed, and opens Account menu to log out", async () => {
    const user = userEvent.setup();
    renderApp("/");

    const accountBtn = await screen.findByRole("button", { name: "Account" });
    const sidebar = document.querySelector("aside[data-sidebar='sidebar']");
    expect(sidebar?.textContent).not.toContain("private.user@example.test");

    // Collapse the sidebar and verify nav links keep their localized accessible names.
    await user.click(screen.getAllByRole("button", { name: "Toggle sidebar" })[0]);
    expect(screen.getByRole("link", { name: "Devices" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Vault" })).toBeInTheDocument();

    await user.click(accountBtn);
    const logoutItem = await screen.findByRole("menuitem", { name: "Log out" });
    await user.click(logoutItem);

    await waitFor(() => {
      expect(api.logout).toHaveBeenCalledTimes(1);
    });
  });

  it("opens the Command Palette and shows the global Lock vault button when unlocked", async () => {
    const user = userEvent.setup();
    setAccountKey(new Uint8Array(32).fill(7));

    try {
      renderApp("/");

      const lockBtn = await screen.findByRole("button", { name: "Lock vault" });
      await user.click(lockBtn);
      await waitFor(() => {
        expect(screen.queryByRole("button", { name: "Lock vault" })).not.toBeInTheDocument();
      });

      const commandBtn = screen.getByRole("button", { name: "Command menu" });
      await user.click(commandBtn);
      expect(await screen.findByPlaceholderText("Jump to a page or action…")).toBeInTheDocument();

      // Closing the triggerless CommandDialog with Escape restores focus to the opener button.
      await user.keyboard("{Escape}");
      await waitFor(() => {
        expect(commandBtn).toHaveFocus();
      });
    } finally {
      lockVault();
    }
  });

  it("returns focus into the mobile sidebar when the Command menu opened over it closes", async () => {
    const user = userEvent.setup();
    const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation(
      (query: string) =>
        ({
          matches: query === "(width < 48rem)",
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );

    try {
      renderApp("/");

      await user.click(await screen.findByRole("button", { name: "Toggle sidebar" }));
      const sheet = await screen.findByRole("dialog", { name: "Dashboard navigation" });
      const devicesLink = within(sheet).getByRole("link", { name: "Devices" });
      devicesLink.focus();

      await user.keyboard("{Control>}k{/Control}");
      expect(await screen.findByPlaceholderText("Jump to a page or action…")).toHaveFocus();

      await user.keyboard("{Escape}");
      await waitFor(() => {
        expect(devicesLink).toHaveFocus();
      });
    } finally {
      matchMedia.mockRestore();
    }
  });

  it("isolates a route render failure inside the inset pane and recovers on Retry", async () => {
    const user = userEvent.setup();
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    let shouldThrow = true;

    function FlakyPage() {
      if (shouldThrow) throw new Error("boom in route");
      return <div>Recovered view</div>;
    }

    const client = createQueryClient();
    const root = createRootRouteWithContext<RouterContext>()({
      component: () => <Outlet />,
    });
    const layout = createRoute({
      getParentRoute: () => root,
      id: "_layout",
      component: () => <Layout />,
    });
    const crashRoute = createRoute({
      getParentRoute: () => layout,
      path: "/",
      component: FlakyPage,
      errorComponent: RouteErrorFallback,
    });
    const testRouter = createRouter({
      routeTree: root.addChildren([layout.addChildren([crashRoute])]),
      context: { queryClient: client, isAuthenticated: true },
      history: createMemoryHistory({ initialEntries: ["/"] }),
    });

    try {
      render(<AppProviders client={client} router={testRouter} delayDuration={0} />);

      expect(await screen.findByText("boom in route")).toBeInTheDocument();
      // Sidebar stays mounted while the child route shows the fallback.
      expect(screen.getByRole("button", { name: "Account" })).toBeInTheDocument();

      shouldThrow = false;
      await user.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByText("Recovered view")).toBeInTheDocument();
    } finally {
      consoleSpy.mockRestore();
    }
  });
});
