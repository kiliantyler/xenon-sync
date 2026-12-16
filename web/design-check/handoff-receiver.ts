// A synthetic installed client for the hosted portal handoff, version 1
// (docs/protocol.md, "Hosted portal handoff"). UI tests call it directly and
// the design checks pass it to Playwright's addInitScript, so it must stay
// self-contained: no imports and no references outside its body.

export interface ReceiverOptions {
  /** Actions the client offers in its `ready` reply. */
  actions: string[];
  /** How the client answers an `open` request. */
  answer: "opened" | "declined";
}

/** Answers the portal's handoff messages in this window. Returns every
 * message it received, for checking what the portal sent, and `stop`. */
export function installHandoffReceiver({ actions, answer }: ReceiverOptions) {
  const received: Record<string, unknown>[] = [];
  const listen = (event: MessageEvent) => {
    const message = event.data as Record<string, unknown> | null;
    if (
      event.origin !== window.location.origin ||
      !message ||
      message.channel !== "xenon-account-handoff" ||
      message.v !== 1
    )
      return;
    if (message.type !== "hello" && message.type !== "open") return;
    received.push(message);
    const reply = (body: Record<string, unknown>) =>
      window.postMessage(
        { channel: "xenon-account-handoff", v: 1, nonce: message.nonce, ...body },
        window.location.origin,
      );
    if (message.type === "hello") reply({ type: "ready", actions });
    else reply({ type: answer, action: message.action });
  };
  window.addEventListener("message", listen);
  return { received, stop: () => window.removeEventListener("message", listen) };
}
