import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/i18n";
import { installHandoffReceiver } from "../../design-check/handoff-receiver";
import type { Inventory } from "./api";
import HostedApp from "./App";

// The portal runs against a fake account service at the HTTP boundary: every
// request goes through the real client, so URLs, headers and bodies are what a
// browser would send. WebAuthn is the browser's, stubbed at navigator.

const ORIGIN = "https://accounts.example.test";
const BASE = `${ORIGIN}/api/xenon/v1/accounts/`;
const ACCOUNT = "a".repeat(43);
const TOKEN = "t".repeat(43);
const NEXT_TOKEN = "n".repeat(43);

type Reply = { status?: number; body?: unknown } | Error;
type Handler = (body: Record<string, unknown>) => Reply;
interface Call {
  url: string;
  path: string;
  body: Record<string, unknown>;
  authorization: string | null;
}

const session = (token = TOKEN) => ({
  accountId: ACCOUNT,
  token,
  expiresAt: Date.now() + 15 * 60_000,
  scope: "manage",
});
const inventory = (over: Partial<Inventory> = {}): Inventory => ({
  accountId: ACCOUNT,
  devices: 2,
  enrolled: ["device-1", "device-2"],
  vault: "ready",
  kit: "confirmed",
  deviceLimit: 10,
  remainingBytes: 100_000_000,
  restorePoints: 3,
  remainingPointBytes: 50_000_000,
  email: false,
  passkeys: [{ id: "passkey-1", createdAt: Date.UTC(2026, 0, 1) }],
  ...over,
});

let routes: Record<string, Handler>;
let calls: Call[];
const callsTo = (path: string) => calls.filter((call) => call.path === path);

class FakeCredential {
  toJSON() {
    return { id: "credential" };
  }
}

beforeEach(() => {
  calls = [];
  routes = {
    begin: () => ({ body: { challenge: "options" } }),
    finish: () => ({ body: session() }),
    "email/begin": () => ({ body: { challenge: "challenge", expiresAt: Date.now() + 600_000 } }),
    "email/finish": () => ({ body: session() }),
    inventory: () => ({ body: inventory() }),
    logout: () => ({ body: {} }),
  };
  vi.stubEnv("VITE_XENON_ACCOUNTS_URL", ORIGIN);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
      calls.push({ url, path, body, authorization: new Headers(init.headers).get("Authorization") });
      const reply = routes[path]?.(body) ?? { status: 404 };
      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify(reply.body ?? {}), { status: reply.status ?? 200 });
    }),
  );
  vi.stubGlobal(
    "PublicKeyCredential",
    Object.assign(FakeCredential, {
      parseCreationOptionsFromJSON: (options: unknown) => options,
      parseRequestOptionsFromJSON: (options: unknown) => options,
    }),
  );
  Object.defineProperty(navigator, "credentials", {
    configurable: true,
    value: { create: async () => new FakeCredential(), get: async () => new FakeCredential() },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

function renderPortal(path = "/sign-in") {
  window.history.replaceState(null, "", path);
  return render(<HostedApp />);
}

async function signInWithPasskey(user = userEvent.setup()) {
  await user.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));
  await screen.findByRole("heading", { name: "Overview" });
  return user;
}

async function openPage(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getAllByRole("link", { name })[0]);
  await screen.findByRole("heading", { name: name === "Privacy" ? "What Xenon knows about me" : name });
}

async function confirm(user: ReturnType<typeof userEvent.setup>, label: string) {
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: label }));
}

describe("Xenon Account portal", () => {
  it("creates an account without email and sends the keys work to an installed app", async () => {
    routes.inventory = () => ({ body: inventory({ devices: 0, enrolled: [], vault: "empty", kit: "none" }) });
    const user = userEvent.setup();
    renderPortal();

    await user.click(await screen.findByRole("button", { name: "Create an account without email" }));

    await screen.findByRole("heading", { name: "Overview" });
    expect(await screen.findByText("Not set up")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Set up in Xenon" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Add your email" })).not.toBeInTheDocument();
    expect(callsTo("begin")[0].body).toEqual({ purpose: "register" });
    expect(callsTo("finish")[0].body).toEqual({ id: "credential" });
  });

  it("creates an account with email and attaches the address with the new passkey session", async () => {
    let attached = false;
    routes.inventory = () => ({ body: inventory({ email: attached }) });
    routes["email/finish"] = () => {
      attached = true;
      return { body: {} };
    };
    const user = userEvent.setup();
    renderPortal();

    await user.click(await screen.findByRole("button", { name: "Create an account with email" }));
    await screen.findByRole("heading", { name: "Add your email" });
    await user.type(screen.getByLabelText("Email address"), "alex@example.test");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    await user.type(await screen.findByLabelText("Six-digit code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    await waitFor(() => expect(screen.queryByRole("heading", { name: "Add your email" })).not.toBeInTheDocument());
    expect(await screen.findByText("Attached")).toBeInTheDocument();
    expect(callsTo("email/begin")[0]).toMatchObject({
      body: { accountId: ACCOUNT, email: "alex@example.test" },
      authorization: `Bearer ${TOKEN}`,
    });
    expect(callsTo("email/finish")[0].body).toEqual({ accountId: ACCOUNT, challenge: "challenge", code: "123456" });
  });

  it("signs a returning user in with an email code without claiming that a registered device synced", async () => {
    const user = userEvent.setup();
    renderPortal();

    await user.click(await screen.findByRole("button", { name: "Sign in with an email code" }));
    await user.type(screen.getByLabelText("Email address"), "alex@example.test");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    await user.type(await screen.findByLabelText("Six-digit code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));

    await screen.findByRole("heading", { name: "Overview" });
    expect(await screen.findByText("2 of 10")).toBeInTheDocument();
    expect(screen.getByText("Unknown here")).toBeInTheDocument();
    expect(callsTo("email/finish")[0].body).toEqual({ challenge: "challenge", code: "123456" });
  });

  it("warns that only the recovery kit is left when no device holds the keys", async () => {
    routes.inventory = () => ({ body: inventory({ devices: 0, enrolled: [] }) });
    renderPortal();
    await signInWithPasskey();

    expect(await screen.findByText(/No device holds your keys/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Recover in Xenon" })).toBeInTheDocument();
  });

  it("hands pairing to an installed client without sending it account data", async () => {
    const receiver = installHandoffReceiver({ actions: ["setup", "pair", "recover", "restore"], answer: "opened" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");

      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText(/Xenon is open\. Finish there\./)).toBeInTheDocument();
      expect(receiver.received.map((message) => message.type)).toEqual(["hello", "open"]);
      expect(Object.keys(receiver.received[1]).sort()).toEqual(["action", "channel", "nonce", "type", "v"]);
      expect(receiver.received[1].action).toBe("pair");
      expect(screen.getByText("Enrolled: 2 of 10")).toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("says no app answered when no compatible client is installed", async () => {
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Devices");
    const pair = await screen.findByRole("button", { name: "Add a device in Xenon" });

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.click(pair);
    await act(() => vi.advanceTimersByTimeAsync(800));

    expect(screen.getByText(/No Xenon app answered on this device/)).toBeInTheDocument();
  });

  it("says the installed client didn't start when it declines the handoff", async () => {
    const receiver = installHandoffReceiver({ actions: ["setup", "pair", "recover", "restore"], answer: "declined" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");

      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText(/Xenon didn't start this\./)).toBeInTheDocument();
      expect(screen.queryByText(/Xenon is open/)).not.toBeInTheDocument();
    } finally {
      receiver.stop();
    }
  });

  it("never asks an installed client to open an action it does not offer", async () => {
    const receiver = installHandoffReceiver({ actions: ["setup"], answer: "opened" });
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");

      await user.click(await screen.findByRole("button", { name: "Add a device in Xenon" }));

      expect(await screen.findByText(/No Xenon app answered on this device/)).toBeInTheDocument();
      expect(receiver.received.map((message) => message.type)).toEqual(["hello"]);
    } finally {
      receiver.stop();
    }
  });

  it("says a browser without passkeys can't sign in, and asks the service for no session", async () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    renderPortal();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("This browser can't use passkeys here.");
    expect(callsTo("finish")).toEqual([]);
  });

  it("says a cancelled passkey prompt was cancelled, and asks the service for no session", async () => {
    Object.defineProperty(navigator, "credentials", {
      configurable: true,
      value: { get: () => Promise.reject(new DOMException("The operation was aborted.", "NotAllowedError")) },
    });
    renderPortal();

    await userEvent.setup().click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("The passkey request was cancelled or timed out.");
    expect(callsTo("finish")).toEqual([]);
  });

  it("ignores handoff replies from another origin", async () => {
    const forge = (event: MessageEvent) => {
      const message = event.data as { channel?: string; type?: string; nonce?: string };
      if (event.origin === "https://evil.example" || message?.channel !== "xenon-account-handoff") return;
      if (message.type !== "hello") return;
      window.dispatchEvent(
        new MessageEvent("message", {
          origin: "https://evil.example",
          source: window,
          data: { channel: "xenon-account-handoff", v: 1, type: "ready", nonce: message.nonce, actions: ["pair"] },
        }),
      );
    };
    window.addEventListener("message", forge);
    try {
      renderPortal();
      const user = await signInWithPasskey();
      await openPage(user, "Devices");
      const pair = await screen.findByRole("button", { name: "Add a device in Xenon" });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fireEvent.click(pair);
      await act(() => vi.advanceTimersByTimeAsync(800));

      expect(screen.getByText(/No Xenon app answered on this device/)).toBeInTheDocument();
    } finally {
      window.removeEventListener("message", forge);
    }
  });

  it("says the service is unavailable when the inventory can't be fetched", async () => {
    routes.inventory = () => new TypeError("Failed to fetch");
    renderPortal();
    await signInWithPasskey();

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The account service didn't answer: Couldn't reach the account service.",
    );
    expect(screen.queryByText("Unknown here")).not.toBeInTheDocument();
  });

  it("keeps the last confirmed inventory and marks it stale when a refresh fails", async () => {
    renderPortal();
    const user = await signInWithPasskey();
    await screen.findByText("2 of 10");

    routes.inventory = () => ({ status: 503, body: { error: "unavailable" } });
    await user.click(screen.getByRole("button", { name: "Refresh" }));

    expect(await screen.findByText(/Couldn't refresh \(The account service isn't available/)).toBeInTheDocument();
    expect(screen.getByText("2 of 10")).toBeInTheDocument();
  });

  it("reports a refused device removal and keeps the device listed", async () => {
    routes["devices/revoke"] = () => ({ status: 409, body: { error: "conflict" } });
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Devices");

    await user.click(await screen.findByRole("button", { name: "Remove Device 1" }));
    await confirm(user, "Remove");

    expect(await screen.findByText(/That doesn't match the account's current state/)).toBeInTheDocument();
    expect(screen.getByText("Enrolled: 2 of 10")).toBeInTheDocument();
  });

  it("removes a device and shows the count the service reports afterwards", async () => {
    let revoked = false;
    routes.inventory = () => ({ body: revoked ? inventory({ devices: 1, enrolled: ["device-2"] }) : inventory() });
    routes["devices/revoke"] = () => {
      revoked = true;
      return { body: {} };
    };
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Devices");

    await user.click(await screen.findByRole("button", { name: "Remove Device 1" }));
    await confirm(user, "Remove");

    expect(await screen.findByText("Device 1 removed.")).toBeInTheDocument();
    expect(await screen.findByText("Enrolled: 1 of 10")).toBeInTheDocument();
    expect(callsTo("devices/revoke")[0]).toMatchObject({
      body: { accountId: ACCOUNT, deviceId: "device-1" },
      authorization: `Bearer ${TOKEN}`,
    });
  });

  it("asks for the passkey before a sensitive change from an email-code session", async () => {
    routes["devices/revoke"] = () => ({ body: {} });
    const user = userEvent.setup();
    renderPortal();
    await user.click(await screen.findByRole("button", { name: "Sign in with an email code" }));
    await user.type(screen.getByLabelText("Email address"), "alex@example.test");
    await user.click(screen.getByRole("button", { name: "Send code" }));
    await user.type(await screen.findByLabelText("Six-digit code"), "123456");
    await user.click(screen.getByRole("button", { name: "Verify" }));
    await screen.findByRole("heading", { name: "Overview" });
    routes.finish = () => ({ body: session(NEXT_TOKEN) });
    await openPage(user, "Devices");

    await user.click(await screen.findByRole("button", { name: "Remove Device 1" }));
    await confirm(user, "Remove");

    expect(await screen.findByText("Device 1 removed.")).toBeInTheDocument();
    expect(callsTo("begin")[0].body).toEqual({ purpose: "login" });
    expect(callsTo("devices/revoke")[0].authorization).toBe(`Bearer ${NEXT_TOKEN}`);
    expect(callsTo("logout")[0].authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("deletes the account after confirmation and says so on the sign-in page", async () => {
    routes["delete/begin"] = () => ({ body: { confirmation: "confirmation", expiresAt: Date.now() + 120_000 } });
    routes["delete/finish"] = () => ({ body: {} });
    renderPortal();
    const user = await signInWithPasskey();
    await openPage(user, "Privacy");

    await user.click(screen.getByRole("button", { name: "Delete account" }));
    await confirm(user, "Delete");

    expect(await screen.findByText(/Your account is deleted/)).toBeInTheDocument();
    expect(callsTo("delete/finish")[0].body).toEqual({ accountId: ACCOUNT, confirmation: "confirmation" });
  });

  it("signs out on the service and returns to sign-in", async () => {
    renderPortal();
    const user = await signInWithPasskey();

    await user.click(screen.getByRole("button", { name: "Account" }));
    await user.click(await screen.findByRole("menuitem", { name: "Log out" }));

    expect(await screen.findByText("You signed out.")).toBeInTheDocument();
    await waitFor(() => expect(callsTo("logout")).toHaveLength(1));
    expect(callsTo("logout")[0]).toMatchObject({ body: { accountId: ACCOUNT }, authorization: `Bearer ${TOKEN}` });
  });

  it("returns to sign-in when the service stops accepting the session", async () => {
    routes.inventory = () => ({ status: 401, body: { error: "denied" } });
    const user = userEvent.setup();
    renderPortal();
    await user.click(await screen.findByRole("button", { name: "Sign in with a passkey" }));

    expect(await screen.findByText("Your session ended. Sign in again to continue.")).toBeInTheDocument();
  });

  it("keeps the session secret out of storage, the address bar, request URLs and the console", async () => {
    const logged = (["log", "info", "debug", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation(() => undefined),
    );
    renderPortal();
    const user = await signInWithPasskey();
    for (const page of ["Devices", "Security", "Backups", "Privacy"]) await openPage(user, page);

    const stored = [localStorage, sessionStorage].flatMap((store) =>
      Array.from({ length: store.length }, (_, i) => store.getItem(store.key(i)!)),
    );
    expect(stored.join("\n")).not.toContain(TOKEN);
    expect(window.location.href).not.toContain(TOKEN);
    expect(calls.every((call) => call.url.startsWith(BASE) && !call.url.includes(TOKEN))).toBe(true);
    expect(calls.every((call) => !JSON.stringify(call.body).includes(TOKEN))).toBe(true);
    expect(callsTo("inventory").length).toBeGreaterThan(0);
    for (const spy of logged) expect(JSON.stringify(spy.mock.calls)).not.toContain(TOKEN);
  });
});
