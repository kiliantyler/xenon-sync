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
    login: vi.fn(),
    register: vi.fn(),
    getServerVersion: vi.fn(),
  };
});

describe("Login page interactions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(api.me).mockRejectedValue(new api.ApiError("Not authenticated", 401, "unauthorized"));
    vi.mocked(api.getServerVersion).mockResolvedValue({
      apiVersion: "v1",
      protocolVersion: 1,
      minimumSupportedProtocolVersion: 1,
      registrationEnabled: true,
    });
  });

  it("blocks registration with mismatched passwords and links the error to the field", async () => {
    const user = userEvent.setup();
    renderApp("/login?mode=register");

    await screen.findByRole("heading", { name: "Create an account" });
    await user.type(screen.getByLabelText("Email"), "alex@localhost");
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.type(screen.getByLabelText("Confirm password"), "something else entire");
    await user.click(screen.getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Create account" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The passwords don't match.");
    expect(screen.getByLabelText("Confirm password")).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText("Confirm password")).toHaveAttribute("aria-describedby", "login-form-error");
    expect(api.register).not.toHaveBeenCalled();
  });

  it("blocks registration when recovery understanding is unchecked even with a local-domain email", async () => {
    const user = userEvent.setup();
    renderApp("/login?mode=register");

    await screen.findByRole("heading", { name: "Create an account" });
    await user.type(screen.getByLabelText("Email"), "alex@localhost");
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.type(screen.getByLabelText("Confirm password"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Create account" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Please confirm that you understand how your password can be recovered.",
    );
    expect(screen.getByRole("checkbox")).toHaveAttribute("aria-invalid", "true");
    expect(api.register).not.toHaveBeenCalled();
  });

  it("surfaces sign-in authentication errors in an alert", async () => {
    const user = userEvent.setup();
    vi.mocked(api.login).mockRejectedValue(new api.ApiError("Invalid credentials", 401, "unauthorized"));
    renderApp("/login");

    await screen.findByRole("heading", { name: "Sign in to your account" });
    await user.type(screen.getByLabelText("Email"), "alex@example.test");
    await user.type(screen.getByLabelText("Password"), "wrong-password-123");
    await user.click(screen.getByRole("button", { name: "Sign in" }));

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
  });

  it("toggles password visibility via the PasswordInput eye button", async () => {
    const user = userEvent.setup();
    renderApp("/login");

    const input = await screen.findByLabelText("Password");
    expect(input).toHaveAttribute("type", "password");

    await user.click(screen.getByRole("button", { name: "Show password" }));
    expect(input).toHaveAttribute("type", "text");

    await user.click(screen.getByRole("button", { name: "Hide password" }));
    expect(input).toHaveAttribute("type", "password");
  });
});
