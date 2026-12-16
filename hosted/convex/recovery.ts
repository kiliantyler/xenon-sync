import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery } from "./_generated/server";
import { fence, findAccount } from "./access";
import { revokeDevice, startOver } from "./vault";

// Operator disaster recovery (deployment.md, Incidents and restore). This is
// not a user's restore point: it never reads or rolls back encrypted content.
const record = {
  erasedAccounts: v.array(v.string()),
  revokedDevices: v.array(v.string()),
  retiredKits: v.array(v.string()),
  resetAccounts: v.array(v.string()),
};

// Export from the live deployment into the operator's independent record:
// every fence set at or after `since`, one page at a time.
export const ledger = internalQuery({
  args: { since: v.number(), cursor: v.union(v.string(), v.null()) },
  returns: v.object({ ...record, cursor: v.string(), done: v.boolean() }),
  handler: async ({ db }, { since, cursor }) => {
    const page = await db
      .query("fences")
      .withIndex("by_at", (q) => q.gte("at", since))
      .paginate({ cursor, numItems: 1000 });
    const ids = (kind: string) => page.page.filter((row) => row.kind === kind).map((row) => row.id);
    return {
      erasedAccounts: ids("account"),
      revokedDevices: ids("device"),
      retiredKits: ids("kit"),
      resetAccounts: ids("reset"),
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
