// The portal's management session. It lives in memory only: no token,
// account ID or email address is written to storage, the URL or a log, and a
// reload or closed tab signs out. Only the service decides what the account
// holds; the inventory query is the single source for every page.
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LocalizedError } from "@/i18n/localized-error";
import {
  AccountError,
  challengeSchema,
  confirmationSchema,
  createAccountClient,
  inventorySchema,
  sessionSchema,
  type AccountClient,
  type AccountPath,
} from "./api";
import { createPasskey, getPasskey } from "./passkey";

// The service treats a passkey session as fresh for five minutes; ask again a
// little early so a slow request does not straddle the boundary.
const FRESH_MS = 270_000;

export interface Session {
  accountId: string;
  token: string;
  expiresAt: number;
  method: "passkey" | "email";
  issuedAt: number;
}

/** Why the last session ended, for the sign-in page. */
export type Ended = "signedOut" | "expired" | "deleted";

interface HostedSessionState {
  client: AccountClient;
  session: Session | null;
  ended: Ended | null;
  /** Creates an account with a new passkey and signs in. With `withEmail`,
   * the portal asks for the address next. */
  register: (withEmail: boolean) => Promise<void>;
  /** Set after an email sign-up until an address is attached or the step is skipped. */
  emailPending: boolean;
  skipEmail: () => void;
  signInWithPasskey: () => Promise<void>;
  /** Sends a sign-in code. Resolves the same way for known and unknown addresses. */
  requestEmailCode: (email: string) => Promise<string>;
  signInWithEmailCode: (challenge: string, code: string) => Promise<void>;
  /** Runs `path` with a passkey session from the last five minutes, asking for the passkey again if needed. */
  sensitive: <T = unknown>(path: AccountPath, body?: Record<string, unknown>) => Promise<T>;
  /** Adds another passkey to this account. */
  addPasskey: () => Promise<void>;
  /** Attaching or changing an email: send a code to the address, then prove it. */
  requestAttachCode: (email: string) => Promise<string>;
  attachEmail: (challenge: string, code: string) => Promise<void>;
  /** A two-step erasure: reset keeps the account, delete removes it. */
  erase: (kind: "reset" | "delete") => Promise<void>;
  signOut: () => Promise<void>;
}

const HostedSessionContext = createContext<HostedSessionState | null>(null);

export const inventoryKey = (accountId: string | undefined) => ["hosted", "inventory", accountId] as const;

export function HostedSessionProvider({ children }: { children: ReactNode }) {
  const [client] = useState(createAccountClient);
  const queryClient = useQueryClient();
  const [session, setSession] = useState<Session | null>(null);
  const [ended, setEnded] = useState<Ended | null>(null);
  const [emailPending, setEmailPending] = useState(false);
  const current = useRef<Session | null>(null);

  const replace = useCallback(
    (next: Session | null, why: Ended | null = null) => {
      current.current = next;
      setSession(next);
      setEnded(why);
      if (!next) {
        setEmailPending(false);
        queryClient.removeQueries({ queryKey: ["hosted"] });
      }
    },
    [queryClient],
  );

  const open = useCallback(
    (reply: unknown, method: Session["method"]) => {
      const parsed = sessionSchema.parse(reply);
      const previous = current.current;
      const next = { ...parsed, method, issuedAt: Date.now() };
      replace(next);
      // A replacement session for the same account retires the old handle.
      if (previous && previous.token !== next.token)
        void client.post("logout", { accountId: previous.accountId }, previous.token).catch(() => undefined);
      return next;
    },
    [client, replace],
  );

  // A session ends on the server at expiresAt; end it here at the same moment.
  useEffect(() => {
    if (!session) return;
    const timer = setTimeout(() => replace(null, "expired"), Math.max(0, session.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [session, replace]);

  const passkeySession = useCallback(async () => {
    const options = await client.post<Record<string, unknown>>("begin", { purpose: "login" });
    return client.post("finish", await getPasskey(options));
  }, [client]);

  const register = useCallback(
    async (withEmail: boolean) => {
      const options = await client.post<Record<string, unknown>>("begin", { purpose: "register" });
      open(await client.post("finish", await createPasskey(options)), "passkey");
      setEmailPending(withEmail);
    },
    [client, open],
  );

  const skipEmail = useCallback(() => setEmailPending(false), []);

  const signInWithPasskey = useCallback(async () => {
    open(await passkeySession(), "passkey");
  }, [open, passkeySession]);

  const requestEmailCode = useCallback(
    async (email: string) => challengeSchema.parse(await client.post("email/begin", { email })).challenge,
    [client],
  );

  const signInWithEmailCode = useCallback(
    async (challenge: string, code: string) => {
      open(await client.post("email/finish", { challenge, code }), "email");
    },
    [client, open],
  );

  const fresh = useCallback(async () => {
    const now = current.current;
    if (!now) throw new AccountError("denied", 401);
    if (now.method === "passkey" && Date.now() - now.issuedAt < FRESH_MS) return now;
    const reply = sessionSchema.parse(await passkeySession());
    if (reply.accountId !== now.accountId) {
      // A passkey of another account answered: keep the current session.
      void client.post("logout", { accountId: reply.accountId }, reply.token).catch(() => undefined);
      throw new LocalizedError("hosted.errors.otherAccount");
    }
    return open(reply, "passkey");
  }, [client, open, passkeySession]);

  const refresh = useCallback(
    (accountId: string) => queryClient.invalidateQueries({ queryKey: inventoryKey(accountId) }),
    [queryClient],
  );

  const sensitive = useCallback(
    async <T,>(path: AccountPath, body: Record<string, unknown> = {}) => {
      const proof = await fresh();
      try {
        return await client.post<T>(path, { accountId: proof.accountId, ...body }, proof.token);
      } finally {
        void refresh(proof.accountId);
      }
    },
    [client, fresh, refresh],
  );

  const addPasskey = useCallback(async () => {
    const proof = await fresh();
    const options = await client.post<Record<string, unknown>>(
      "passkeys/begin",
      { accountId: proof.accountId },
      proof.token,
    );
    await client.post("finish", await createPasskey(options));
    void refresh(proof.accountId);
  }, [client, fresh, refresh]);

  const requestAttachCode = useCallback(
    async (email: string) => challengeSchema.parse(await sensitive("email/begin", { email })).challenge,
    [sensitive],
  );

  const attachEmail = useCallback(
    async (challenge: string, code: string) => {
      await sensitive("email/finish", { challenge, code });
      setEmailPending(false);
    },
    [sensitive],
  );

  const erase = useCallback(
    async (kind: "reset" | "delete") => {
      const { confirmation } = confirmationSchema.parse(await sensitive(`${kind}/begin`));
      await sensitive(`${kind}/finish`, { confirmation });
      if (kind === "delete") replace(null, "deleted");
    },
    [replace, sensitive],
  );

  const signOut = useCallback(async () => {
    const now = current.current;
    replace(null, "signedOut");
    if (now) await client.post("logout", { accountId: now.accountId }, now.token).catch(() => undefined);
  }, [client, replace]);

  const value = useMemo(
    () => ({
      client,
      session,
      ended,
      register,
      emailPending,
      skipEmail,
      signInWithPasskey,
      requestEmailCode,
      signInWithEmailCode,
      sensitive,
      addPasskey,
      requestAttachCode,
      attachEmail,
      erase,
      signOut,
    }),
    [
      client,
      session,
      ended,
      register,
      emailPending,
      skipEmail,
      signInWithPasskey,
      requestEmailCode,
      signInWithEmailCode,
      sensitive,
      addPasskey,
      requestAttachCode,
      attachEmail,
      erase,
      signOut,
    ],
  );

  return (
    <HostedSessionContext.Provider value={value}>
      <InventoryWatcher client={client} session={session} onDenied={() => replace(null, "expired")} />
      {children}
    </HostedSessionContext.Provider>
  );
}

export function useHostedSession(): HostedSessionState {
  const ctx = useContext(HostedSessionContext);
  if (!ctx) throw new Error("useHostedSession must be used within a HostedSessionProvider");
  return ctx;
}

/** The signed-in account's inventory, refreshed every 30 seconds while visible. */
export function useInventory() {
  const { client, session } = useHostedSession();
  return useInventoryQuery(client, session);
}

function InventoryWatcher({
  client,
  session,
  onDenied,
}: {
  client: AccountClient;
  session: Session | null;
  onDenied: () => void;
}) {
  const query = useInventoryQuery(client, session);
  const denied = query.error instanceof AccountError && query.error.code === "denied";
  useEffect(() => {
    if (denied) onDenied();
  }, [denied, onDenied]);
  return null;
}

function useInventoryQuery(client: AccountClient, session: Session | null) {
  return useQuery({
    queryKey: inventoryKey(session?.accountId),
    enabled: !!session,
    queryFn: async () =>
      inventorySchema.parse(await client.post("inventory", { accountId: session!.accountId }, session!.token)),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
    // The 30-second poll is the retry; a failed refresh shows as stale at once.
    retry: false,
  });
}
