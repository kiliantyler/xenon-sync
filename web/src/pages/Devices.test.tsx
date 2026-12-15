import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import * as api from "@/api/client";
import { renderApp } from "@/test-utils";

vi.mock("@/api/client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api/client")>();
  return {
    ...actual,
    me: vi.fn(),
    listDevices: vi.fn(),
    revokeDevice: vi.fn(),
    renameDevice: vi.fn(),
  };
});

const DEVICES: api.DevicePublic[] = [
  {
    id: "dev-1",
    name: "MacBook Pro",
    browser: "Xenon",
    browserVersion: "1.4",
    platform: "macOS",
    extensionVersion: "1.4.0",
    lastSeenAt: "2026-01-15T11:52:00.000Z",
    createdAt: "2025-11-02T09:00:00.000Z",
    revokedAt: null,
  },
  {
    id: "dev-2",
    name: "Retired Linux",
    browser: "Firefox",
    browserVersion: "136",
    platform: "Linux",
    extensionVersion: "1.2.0",
    lastSeenAt: "2025-10-01T08:00:00.000Z",
    createdAt: "2025-08-19T12:00:00.000Z",
    revokedAt: "2025-10-05T16:00:00.000Z",
  },
];

describe("Devices page table, URL filters, rename, and revoke flow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.me).mockResolvedValue({
      id: "u-1",
      email: "alex@example.test",
      recoveryCodeConfirmed: true,
    });
    vi.mocked(api.listDevices).mockResolvedValue(DEVICES);
    vi.mocked(api.revokeDevice).mockResolvedValue({ ...DEVICES[0], revokedAt: "2026-01-16T00:00:00.000Z" });
    vi.mocked(api.renameDevice).mockImplementation(async (id, name) => ({
      ...(DEVICES.find((d) => d.id === id) ?? DEVICES[0]),
      name,
    }));
  });

  it("filters via the filter popover, syncs URL search params, and removes filter chips", async () => {
    const user = userEvent.setup();
    const { router } = renderApp("/devices");

    expect(await screen.findByText("MacBook Pro")).toBeInTheDocument();
    expect(screen.getByText("Retired Linux")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Filter" }));
    const searchBox = await screen.findByPlaceholderText("Search devices");
    await user.type(searchBox, "Linux");

    await waitFor(() => {
      expect(screen.queryByText("MacBook Pro")).not.toBeInTheDocument();
      expect(screen.getByText("Retired Linux")).toBeInTheDocument();
      expect(router.state.location.searchStr).toContain("q=Linux");
    });

    const removeChip = screen.getByRole("button", { name: /Remove filter: Search: Linux/i });
    await user.click(removeChip);

    await waitFor(() => {
      expect(screen.getByText("MacBook Pro")).toBeInTheDocument();
      expect(router.state.location.searchStr).not.toContain("q=Linux");
    });
  });

  it("keeps focus and preserves the rename draft across typing and failed-mutation re-renders", async () => {
    const user = userEvent.setup();
    vi.mocked(api.renameDevice).mockRejectedValueOnce(new api.ApiError("busy", 503, "busy"));
    renderApp("/devices");

    await user.click(await screen.findByRole("button", { name: "MacBook Pro" }));
    const input = await screen.findByRole("textbox", { name: "Name" });
    expect(input).toHaveFocus();

    await user.clear(input);
    for (const ch of "Work Studio") {
      await user.keyboard(ch);
      expect(input).toHaveFocus();
    }
    expect(input).toHaveValue("Work Studio");

    // Failed submit triggers a re-render while keeping the input open with the typed draft intact.
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(api.renameDevice).toHaveBeenCalledWith("dev-1", "Work Studio");
    });
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Work Studio");

    // Second Enter succeeds with the preserved draft.
    await user.keyboard("{Enter}");
    await waitFor(() => {
      expect(api.renameDevice).toHaveBeenCalledTimes(2);
    });
  });

  it("revokes a device after AlertDialog confirmation", async () => {
    const user = userEvent.setup();
    renderApp("/devices");

    await screen.findByText("MacBook Pro");
    await user.click(screen.getByRole("button", { name: "Revoke" }));

    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toBeInTheDocument();

    const confirmButtons = screen.getAllByRole("button", { name: "Revoke" });
    await user.click(confirmButtons[confirmButtons.length - 1]);

    await waitFor(() => {
      expect(api.revokeDevice).toHaveBeenCalledWith("dev-1");
    });
  });
});
