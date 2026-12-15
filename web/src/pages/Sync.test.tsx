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
    getSettings: vi.fn(),
    updateSettings: vi.fn(),
  };
});

const INITIAL_SETTINGS: api.UserSettings = {
  syncBookmarks: true,
  syncHistory: true,
  syncTabs: true,
  syncTabGroups: true,
  syncExtensions: false,
  tabRestorePolicy: "ask",
  historyRetention: "90d",
  requireEncryption: true,
  restorePointsAutomatic: true,
};

describe("Sync settings optimistic mutations", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.me).mockResolvedValue({
      id: "u-1",
      email: "alex@example.test",
      recoveryCodeConfirmed: true,
    });
    vi.mocked(api.getSettings).mockResolvedValue(INITIAL_SETTINGS);
  });

  it("toggles a feature optimistically while pending, then rolls back and shows an error toast on rejection", async () => {
    const user = userEvent.setup();
    let rejectUpdate!: (err: Error) => void;
    vi.mocked(api.updateSettings).mockImplementationOnce(
      () =>
        new Promise<api.UserSettings>((_resolve, reject) => {
          rejectUpdate = reject;
        }),
    );

    renderApp("/sync");

    const extensionsSwitch = await screen.findByRole("switch", { name: "Extensions" });
    expect(extensionsSwitch).toHaveAttribute("aria-checked", "false");

    await user.click(extensionsSwitch);

    // Must flip optimistically BEFORE the server responds.
    await waitFor(() => {
      expect(api.updateSettings).toHaveBeenCalledWith({ syncExtensions: true });
      expect(extensionsSwitch).toHaveAttribute("aria-checked", "true");
    });

    rejectUpdate(new api.ApiError("busy", 503, "busy"));

    await waitFor(() => {
      expect(extensionsSwitch).toHaveAttribute("aria-checked", "false");
      expect(screen.getByText("The server is busy. Try again in a moment.")).toBeInTheDocument();
    });
  });
});
