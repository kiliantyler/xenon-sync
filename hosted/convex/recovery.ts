import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import { internalAction, internalMutation, internalQuery, type DatabaseReader } from "./_generated/server";
import { fence, findAccount } from "./access";
import { revokeDevice, startOver } from "./vault";
import { record, recoveryRecord, retirement } from "../fences";

const bounds = { since: v.number(), cursor: v.union(v.string(), v.null()) };
function readPage(db: DatabaseReader, since: number, cursor: string | null, numItems: number, through: number) {
  return db
    .query("fences")
    .withIndex("by_at", (q) => q.gte("at", since).lte("at", through))
    .paginate({ cursor, numItems });
}

// Export from the live deployment into the operator's independent record:
// every fence set at or after `since`, one page at a time.
export const ledger = internalQuery({
  args: bounds,
  returns: v.object({ ...record, cursor: v.string(), done: v.boolean() }),
  handler: async ({ db }, { since, cursor }) => {
    const page = await readPage(db, since, cursor, 1000, Number.MAX_SAFE_INTEGER);
    return {
      ...recoveryRecord(page.page),
      cursor: page.continueCursor,
      done: page.isDone,
    };
  },
});

const sessionTables = ["sessions", "challenges", "emailChallenges", "pairings", "listeners"] as const;
const page = 256;

// Run on an isolated deployment restored from a backup, with the complete
// record of changes since that backup, until it returns true. Repeating it
// is safe. Nothing issued before the backup authenticates afterwards, erased
// accounts and reset namespaces are retired again, and erasure the backup
// caught halfway resumes, since a backup carries no scheduled work.
export const reconcile = internalMutation({
  args: record,
  returns: v.boolean(),
  handler: async (ctx, { erasedAccounts, revokedDevices, retiredKits, resetAccounts }) => {
    const { db, scheduler } = ctx;
    for (const [ids, deleting] of [
      [erasedAccounts, true],
      [resetAccounts, false],
    ] as const) {
      for (const accountId of ids) {
        const account = await findAccount(db, accountId);
        if (account && !(deleting ? account.deleting : account.erasing)) await startOver(ctx, account, deleting);
      }
    }
    for (const deviceId of revokedDevices) {
      const row = await db
        .query("devices")
        .withIndex("by_device", (q) => q.eq("deviceId", deviceId))
        .unique();
      const account = row && (await findAccount(db, row.accountId));
      if (account) await revokeDevice(db, account, deviceId);
    }
    for (const accountId of retiredKits) {
      const account = await findAccount(db, accountId);
      if (!account?.kit) continue;
      await db.patch(account._id, { kit: undefined });
      await fence(db, "kit", accountId);
    }
    let done = true;
    for (const table of sessionTables) {
      const rows = await db.query(table).take(page);
      for (const row of rows) await db.delete(row._id);
      done &&= rows.length < page;
    }
    const erasing = await db
      .query("accounts")
      .withIndex("by_erasing", (q) => q.eq("erasing", true))
      .take(page);
    for (const { accountId, generation } of erasing)
      await scheduler.runAfter(0, internal.vault.erase, { accountId, generation });
    return done && erasing.length < page;
  },
});

// Send only the four fields in the operator contract. A full pass also
// repairs missed deliveries without depending on a cursor from a backup.
export const copyPage = internalQuery({
  args: { cursor: bounds.cursor, through: v.number() },
  returns: v.object({ rows: v.array(retirement), cursor: v.string(), done: v.boolean() }),
  handler: async ({ db }, { cursor, through }) => {
    const page = await readPage(db, 0, cursor, 100, through);
    return {
      rows: page.page.map(({ kind, id, at, expiresAt }) => ({ kind, id, at, expiresAt })),
      cursor: page.continueCursor,
      done: page.isDone,
    };
  },
});

export const copyFences = internalAction({
  args: {},
  returns: v.number(),
  handler: async (ctx): Promise<number> => {
    const target = process.env.XENON_LEDGER_ORIGIN;
    const key = process.env.XENON_LEDGER_KEY;
    if (!target && !key) return 0;
    if (!target || !/^https:\/\/[a-z0-9-]+\.convex\.site$/.test(target) || !key || !/^[\w-]{43}$/.test(key))
      throw Error("Invalid ledger settings");
    const through = Date.now();
    let copied = 0;
    let cursor: string | null = null;
    while (true) {
      const page: { rows: Infer<typeof retirement>[]; cursor: string; done: boolean } = await ctx.runQuery(
        internal.recovery.copyPage,
        { cursor, through },
      );
      const response = await fetch(target + "/fences", {
        method: "POST",
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ rows: page.rows, through: page.done ? through : null }),
      }).catch(() => null);
      if (response?.status !== 204) throw Error("Ledger delivery failed");
      copied += page.rows.length;
      if (page.done) return copied;
      cursor = page.cursor;
    }
  },
});
