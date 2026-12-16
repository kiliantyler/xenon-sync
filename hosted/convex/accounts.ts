import { v } from "convex/values";
import { internalMutation, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { challengeMs, limit, signupCapacity, relyingParty, sessionLimit, sessionMs } from "./policy";
import { credential, purpose } from "./schema";
import { available, findAccount, deviceLimit, accountBytes, maxDevices } from "./access";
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
  args: { purpose, digest: v.string(), rpId: v.string(), accountId: v.optional(v.string()) },
  returns: v.union(v.literal("closed"), v.literal("capacity"), v.literal("issued")),
  handler: async ({ db }, args) => {
    if (args.purpose === "register") {
      const admission = await signupCapacity(db);
      if (typeof admission === "string") return admission;
    }
    await db.insert("challenges", { ...args, expiresAt: Date.now() + challengeMs });
    return "issued" as const;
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
  args: { digest: v.string(), credentialHash: v.string(), rpId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      purpose,
      accountId: v.string(),
      expiresAt: v.number(),
      key: v.optional(v.object(credential)),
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
    if (expiresAt <= now || rpId !== relyingParty()?.id) return "denied" as const;
    const key = await findPasskey(db, credentialHash);
    const account = await findAccount(db, accountId);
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
    };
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
