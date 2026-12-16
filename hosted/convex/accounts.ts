import { v } from "convex/values";
import { internalMutation, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { challengeMs, limit, maxPasskeys, signupCapacity, relyingParty, sessionLimit, sessionMs } from "./policy";
import { credential, purpose } from "./schema";
import { available, findAccount, deviceLimit, accountBytes, maxDevices, signedIn } from "./access";
import { maxPoints, pointBytes } from "./points";
import { findEmail, retireFingerprints } from "./email";
import { count } from "./metrics";

// One bounded deployment-wide budget, independent of client-supplied forwarding headers.
export const admit = internalMutation({
  args: {},
  returns: v.boolean(),
  handler: async ({ db }) => {
    const max = limit("REQUESTS_PER_MINUTE", 120, 1000);
    const now = Date.now();
    const window = await db.query("windows").unique();
    const fresh = !window || window.expiresAt <= now;
    const used = fresh ? 0 : window.count;
    // Refusals stay read-only; the admission that fills a window counts it.
    if (used >= max) return false;
    const next = { count: used + 1, expiresAt: fresh ? now + 60_000 : window.expiresAt };
    if (!window) await db.insert("windows", next);
    else await db.replace(window._id, next);
    if (next.count === max) await count(db, "requests.limited_minutes");
    return true;
  },
});

export const begin = internalMutation({
  args: {
    purpose,
    digest: v.string(),
    rpId: v.string(),
    accountId: v.optional(v.string()),
    session: v.optional(v.string()),
  },
  returns: v.union(
    v.literal("closed"),
    v.literal("capacity"),
    v.literal("issued"),
    v.literal("denied"),
    v.literal("passkey_limit"),
  ),
  handler: async ({ db }, args) => {
    if (args.purpose === "register") {
      const admission = await signupCapacity(db);
      if (typeof admission === "string") return admission;
    }
    if (args.purpose === "add") {
      const added = await canAddPasskey(db, args.session, args.accountId);
      if (added !== true) return added;
    }
    await db.insert("challenges", { ...args, expiresAt: Date.now() + challengeMs });
    return "issued" as const;
  },
});

function accountPasskeys(db: DatabaseReader, accountId: string) {
  return db
    .query("passkeys")
    .withIndex("by_account", (q) => q.eq("accountId", accountId))
    .take(maxPasskeys);
}

// Adding a passkey needs a fresh passkey session of the same account, checked
// when the challenge is issued and again when the new credential is stored.
async function canAddPasskey(db: DatabaseReader, session: string | undefined, accountId: string | undefined) {
  const account = session ? await signedIn(db, session, "fresh") : null;
  if (!account || account.accountId !== accountId) return "denied" as const;
  if ((await accountPasskeys(db, accountId)).length >= maxPasskeys) return "passkey_limit" as const;
  return true;
}

function findPasskey(db: DatabaseReader, credentialHash: string) {
  return db
    .query("passkeys")
    .withIndex("by_hash", (q) => q.eq("credentialHash", credentialHash))
    .unique();
}

// Spend the challenge before doing expensive verification, including on failure.
export const consume = internalMutation({
  args: { digest: v.string(), credentialHash: v.string(), rpId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      purpose,
      accountId: v.string(),
      expiresAt: v.number(),
      key: v.optional(v.object(credential)),
      session: v.optional(v.string()),
    }),
  ),
  handler: async ({ db }, { digest, credentialHash, rpId }) => {
    const row = await db
      .query("challenges")
      .withIndex("by_digest", (q) => q.eq("digest", digest))
      .unique();
    if (!row) return null;
    await db.delete(row._id);
    if (row.expiresAt <= Date.now() || row.rpId !== rpId || rpId !== relyingParty()?.id) return null;
    const { purpose, expiresAt } = row;
    if (purpose === "register") return row.accountId ? { purpose, expiresAt, accountId: row.accountId } : null;
    if (purpose === "add")
      return row.accountId && row.session
        ? { purpose, expiresAt, accountId: row.accountId, session: row.session }
        : null;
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
  args: {
    ...credential,
    accountId: v.string(),
    digest: v.string(),
    purpose,
    expiresAt: v.number(),
    rpId: v.string(),
    session: v.optional(v.string()),
  },
  returns: v.union(
    v.literal("denied"),
    v.literal("capacity"),
    v.literal("passkey_limit"),
    v.literal("added"),
    v.number(),
  ),
  handler: async (
    { db },
    { credentialHash, publicKey, counter, accountId, digest, purpose, expiresAt, rpId, session },
  ) => {
    const now = Date.now();
    if (expiresAt <= now || rpId !== relyingParty()?.id) return "denied" as const;
    const key = await findPasskey(db, credentialHash);
    const account = await findAccount(db, accountId);
    if (purpose === "add") {
      if (key) return "denied" as const;
      const added = await canAddPasskey(db, session, accountId);
      if (added !== true) return added;
      await db.insert("passkeys", { accountId, credentialHash, publicKey, counter });
      return "added" as const;
    }
    if (purpose === "register") {
      if (key || account) return "denied" as const;
      const admission = await signupCapacity(db);
      if (admission === "closed") return "denied" as const;
      if (admission === "capacity") return admission;
      const { current, ...counts } = admission;
      if (current) await db.patch(current._id, counts);
      else await db.insert("capacity", { ...counts, usedBytes: 0 });
      await db.insert("accounts", { accountId, generation: 1, usedBytes: 0 });
      await db.insert("passkeys", { accountId, credentialHash, publicKey, counter });
      await count(db, "accounts.created");
    } else if (!account || key?.accountId !== accountId || ((counter || key.counter) && counter <= key.counter))
      return "denied" as const;
    const expiry = await openSession(db, accountId, digest);
    if (expiry !== "capacity" && key && counter) await db.patch(key._id, { counter });
    return expiry;
  },
});

// Every sign-in method shares the per-account session limit.
export async function openSession(db: DatabaseWriter, accountId: string, digest: string, method?: "email") {
  const now = Date.now();
  const sessions = await db
    .query("sessions")
    .withIndex("by_account_expiry", (q) => q.eq("accountId", accountId).gt("expiresAt", now))
    .take(sessionLimit);
  if (sessions.length === sessionLimit) return "capacity" as const;
  const expiresAt = now + sessionMs;
  await db.insert("sessions", { accountId, digest, scope: "manage", expiresAt, ...(method && { method }) });
  await count(db, method ? "sessions.email" : "sessions.passkey");
  return expiresAt;
}

export const manage = internalMutation({
  args: { digest: v.string(), logout: v.boolean() },
  returns: v.union(
    v.null(),
    v.object({}),
    v.object({
      accountId: v.string(),
      devices: v.number(),
      // Device IDs in enrollment order. Outside installed clients show only generic aliases.
      enrolled: v.array(v.string()),
      vault: v.union(v.literal("empty"), v.literal("ready"), v.literal("rotate"), v.literal("erasing")),
      kit: v.union(v.literal("none"), v.literal("unconfirmed"), v.literal("confirmed")),
      deviceLimit: v.number(),
      remainingBytes: v.number(),
      restorePoints: v.number(),
      remainingPointBytes: v.number(),
      email: v.boolean(),
      // Opaque IDs and enrollment times in enrollment order. No credential ID or key.
      passkeys: v.array(v.object({ id: v.string(), createdAt: v.number() })),
    }),
  ),
  handler: async ({ db }, { digest, logout }) => {
    const session = await db
      .query("sessions")
      .withIndex("by_digest", (q) => q.eq("digest", digest))
      .unique();
    if (!session || session.expiresAt <= Date.now()) return null;
    if (logout) {
      await db.delete(session._id);
      return {};
    }
    const { accountId } = session;
    const account = await findAccount(db, accountId);
    if (!account) return null;
    const enrolled = (
      await db
        .query("devices")
        .withIndex("by_account_device", (q) => q.eq("accountId", accountId))
        .take(maxDevices)
    )
      .sort((a, b) => a._creationTime - b._creationTime)
      .map((row) => row.deviceId);
    const { erasing, rotate, kit } = account;
    return {
      accountId,
      devices: enrolled.length,
      enrolled,
      vault: erasing ? "erasing" : rotate ? "rotate" : kit ? "ready" : "empty",
      kit: kit ? (kit.confirmed ? "confirmed" : "unconfirmed") : "none",
      deviceLimit: deviceLimit(),
      remainingBytes: available(account, accountBytes()),
      restorePoints: (
        await db
          .query("files")
          .withIndex("by_created", (q) => q.eq("accountId", accountId).eq("published", true))
          .take(maxPoints())
      ).length,
      remainingPointBytes: Math.max(0, pointBytes() - (account.fileBytes ?? 0)),
      email: !!(await findEmail(db, accountId)),
      passkeys: (await accountPasskeys(db, accountId))
        .sort((a, b) => a._creationTime - b._creationTime)
        .map((row) => ({ id: row._id, createdAt: Math.floor(row._creationTime) })),
    };
  },
});

// Remove one passkey with fresh passkey proof. The last one stays: without it
// the account could be reached only by an email session, which cannot manage it.
export const removePasskey = internalMutation({
  args: { session: v.string(), passkeyId: v.string() },
  returns: v.union(v.literal("denied"), v.literal("last"), v.literal("removed")),
  handler: async ({ db }, { session, passkeyId }) => {
    const account = await signedIn(db, session, "fresh");
    const id = db.normalizeId("passkeys", passkeyId);
    const row = id && (await db.get(id));
    if (!account || !row || row.accountId !== account.accountId) return "denied" as const;
    if ((await accountPasskeys(db, account.accountId)).length <= 1) return "last" as const;
    await db.delete(row._id);
    return "removed" as const;
  },
});

export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async ({ db }) => {
    const now = Date.now();
    for (const table of ["challenges", "sessions", "emailChallenges", "pairings"] as const) {
      const rows = await db
        .query(table)
        .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
        .take(1000);
      for (const row of rows) {
        // A denied request was counted when denied; any other expired unused.
        if (table === "pairings" && !("denied" in row && row.denied)) await count(db, "pairing.expired");
        await db.delete(row._id);
      }
    }
    const window = await db.query("windows").unique();
    if (window && window.expiresAt <= now) await db.delete(window._id);
    await retireFingerprints(db);
    // One per minute the scheduler runs: the service's own availability signal.
    await count(db, "service.heartbeat_minutes");
    // A fence outlives the last backup that could restore what it retired,
    // and an erased account's fence also outlives its erasure.
    const fences = await db
      .query("fences")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
      .take(1000);
    for (const row of fences) if (row.kind !== "account" || !(await findAccount(db, row.id))) await db.delete(row._id);
    return null;
  },
});
