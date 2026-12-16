// Portal side of the installed-client handoff, version 1 (docs/protocol.md,
// "Hosted portal handoff"). Messages stay inside this window and carry no
// account ID, session, key or kit: an installed client that answers signs in
// with its own passkey ceremony and does the key work itself.

export const HANDOFF_CHANNEL = "xenon-account-handoff";
export const HANDOFF_VERSION = 1;

export const HANDOFF_ACTIONS = ["setup", "pair", "recover", "restore"] as const;
export type HandoffAction = (typeof HANDOFF_ACTIONS)[number];
export type HandoffResult = "opened" | "declined" | "unavailable";

interface Message {
  channel: typeof HANDOFF_CHANNEL;
  v: number;
  type: "hello" | "ready" | "open" | "opened" | "declined";
  nonce: string;
  actions?: unknown;
  action?: unknown;
}

// Only this origin can answer: the page itself, or an installed client's
// script running in it. A framed or opening page of another origin cannot.
function isReply(event: MessageEvent, nonce: string, types: Message["type"][]): event is MessageEvent<Message> {
  const data = event.data as Partial<Message> | null;
  return (
    event.origin === window.location.origin &&
    !!data &&
    data.channel === HANDOFF_CHANNEL &&
    data.v === HANDOFF_VERSION &&
    data.nonce === nonce &&
    types.includes(data.type as Message["type"])
  );
}

function exchange(
  message: Omit<Message, "channel" | "v" | "nonce">,
  types: Message["type"][],
  timeoutMs: number,
): Promise<Message | null> {
  const nonce = crypto.randomUUID();
  return new Promise((resolve) => {
    const done = (reply: Message | null) => {
      window.removeEventListener("message", listen);
      clearTimeout(timer);
      resolve(reply);
    };
    const listen = (event: MessageEvent) => {
      if (isReply(event, nonce, types)) done(event.data);
    };
    const timer = setTimeout(() => done(null), timeoutMs);
    window.addEventListener("message", listen);
    window.postMessage({ channel: HANDOFF_CHANNEL, v: HANDOFF_VERSION, nonce, ...message }, window.location.origin);
  });
}

/** The actions an installed client on this device offers, or null when none answers. */
export async function detectClient(timeoutMs = 800): Promise<HandoffAction[] | null> {
  const reply = await exchange({ type: "hello" }, ["ready"], timeoutMs);
  if (!reply || !Array.isArray(reply.actions)) return null;
  return HANDOFF_ACTIONS.filter((action) => (reply.actions as unknown[]).includes(action));
}

/** Asks the installed client to open `action`. "opened" only means its own
 * screen is showing: the portal learns the outcome from the service. */
export async function openInClient(action: HandoffAction, timeoutMs = 5000): Promise<HandoffResult> {
  const actions = await detectClient();
  if (!actions?.includes(action)) return "unavailable";
  const reply = await exchange({ type: "open", action }, ["opened", "declined"], timeoutMs);
  if (!reply) return "unavailable";
  return reply.type === "opened" && reply.action === action ? "opened" : "declined";
}
