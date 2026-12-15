import { v } from "convex/values";
import { internalMutation, type DatabaseReader } from "./_generated/server";
import { challengeMs, limit, registrationEnabled, relyingParty, sessionLimit, sessionMs } from "./policy";
import { credential, purpose } from "./schema";
import { findAccount, deviceLimit, accountBytes, deviceCount } from "./access";

// One bounded deployment-wide budget, independent of client-supplied forwarding headers.
export const admit = internalMutation({
  args: {},
  returns: v.boolean(),
  handler: async ({ db }) => {
    const max = limit("REQUESTS_PER_MINUTE", 120, 1000);
    const now = Date.now();
    const window = await db.query("windows").unique();
    if (!window || window.expiresAt <= now) {
      const next = { count: 1, expiresAt: now + 60_000 };
      if (window) await db.replace(window._id, next);
      else await db.insert("windows", next);
      return true;
    }
    if (window.count >= max) return false;
    await db.patch(window._id, { count: window.count + 1 });
    return true;
  },
});

export const begin = internalMutation({
  args: { purpose, digest: v.string(), accountId: v.optional(v.string()) },
  returns: v.boolean(),
  handler: async ({ db }, args) => {
    if (args.purpose === "register" && !registrationEnabled()) return false;
    await db.insert("challenges", { ...args, rpId: relyingParty().id, expiresAt: Date.now() + challengeMs });
    return true;
  },
});

function findPasskey(db: DatabaseReader, credentialHash: string) {
  return db
    .query("passkeys")
    .withIndex("by_hash", (q) => q.eq("credentialHash", credentialHash))
    .unique();
}

// Spend the challenge before doing expensive verification, including on failure.
export const consume = internalMutation({
  args: { digest: v.string(), credentialHash: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      purpose,
      accountId: v.string(),
      expiresAt: v.number(),
      key: v.optional(v.object(credential)),
    }),
  ),
  handler: async ({ db }, { digest, credentialHash }) => {
    const row = await db
      .query("challenges")
      .withIndex("by_digest", (q) => q.eq("digest", digest))
      .unique();
    if (!row) return null;
    await db.delete(row._id);
    if (row.expiresAt <= Date.now() || row.rpId !== relyingParty().id) return null;
    const { purpose, expiresAt } = row;
    if (purpose === "register") return row.accountId ? { purpose, expiresAt, accountId: row.accountId } : null;
    const key = await findPasskey(db, credentialHash);
    return key
      ? {
          purpose,
          expiresAt,
          accountId: key.accountId,
          key: { credentialHash, publicKey: key.publicKey, counter: key.counter },
        }
      : null;
  },
});

export const complete = internalMutation({
  args: { ...credential, accountId: v.string(), digest: v.string(), purpose, expiresAt: v.number(), rpId: v.string() },
  returns: v.union(v.literal("denied"), v.literal("capacity"), v.number()),
  handler: async ({ db }, { credentialHash, publicKey, counter, accountId, digest, purpose, expiresAt, rpId }) => {
    const now = Date.now();
    if (expiresAt <= now || rpId !== relyingParty().id) return "denied" as const;
    const key = await findPasskey(db, credentialHash);
    const account = await findAccount(db, accountId);
    if (purpose === "register") {
      if (!registrationEnabled() || key || account) return "denied" as const;
      const capacity = await db.query("capacity").unique();
      const accounts = (capacity?.accounts ?? 0) + 1;
      if (accounts > limit("MAX_ACCOUNTS", 1000)) return "capacity" as const;
      if (capacity) await db.patch(capacity._id, { accounts });
      else await db.insert("capacity", { accounts, usedBytes: 0 });
      await db.insert("accounts", { accountId, generation: 1, usedBytes: 0 });
      await db.insert("passkeys", { accountId, credentialHash, publicKey, counter });
    } else {
      if (!account || key?.accountId !== accountId || ((counter || key.counter) && counter <= key.counter))
        return "denied" as const;
      const sessions = await db
        .query("sessions")
        .withIndex("by_account_expiry", (q) => q.eq("accountId", accountId).gt("expiresAt", now))
        .take(sessionLimit);
      if (sessions.length === sessionLimit) return "capacity" as const;
      if (counter) await db.patch(key._id, { counter });
    }
    const expiry = now + sessionMs;
    await db.insert("sessions", { accountId, digest, scope: "manage", expiresAt: expiry });
    return expiry;
  },
});

export const manage = internalMutation({
  args: { digest: v.string(), logout: v.boolean() },
  returns: v.union(
    v.null(),
    v.object({ accountId: v.string(), devices: v.number(), deviceLimit: v.number(), remainingBytes: v.number() }),
  ),
  handler: async ({ db }, { digest, logout }) => {
    const session = await db
      .query("sessions")
      .withIndex("by_digest", (q) => q.eq("digest", digest))
      .unique();
    if (!session || session.expiresAt <= Date.now()) return null;
    const { accountId } = session;
    const account = await findAccount(db, accountId);
    if (!account) return null;
    if (logout) await db.delete(session._id);
    const devices = await deviceCount(db, accountId);
    return {
      accountId,
      devices,
      deviceLimit: deviceLimit(),
      remainingBytes: Math.max(0, accountBytes() - account.usedBytes),
    };
  },
});

export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async ({ db }) => {
    const now = Date.now();
    for (const table of ["challenges", "sessions"] as const) {
      const rows = await db
        .query(table)
        .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
        .take(1000);
      for (const row of rows) await db.delete(row._id);
    }
    const window = await db.query("windows").unique();
    if (window && window.expiresAt <= now) await db.delete(window._id);
    return null;
  },
});
