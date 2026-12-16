import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { internal } from "./_generated/api";
import { record, recoveryRecord, retirement } from "../../fences";

// A backup restore never replaces this deployment. Repeated or out-of-order
// copies cannot shorten the life of a newer retirement or remove a record.
export const accept = internalMutation({
  args: { rows: v.array(retirement), through: v.union(v.number(), v.null()) },
  returns: v.null(),
  handler: async ({ db }, { rows, through }) => {
    const now = Date.now();
    if (rows.length > 100) throw Error("Oversized ledger page");
    for (const row of rows) {
      const { id, kind, at, expiresAt } = row;
      if (
        !id ||
        id.length > 64 ||
        !Number.isSafeInteger(at) ||
        !Number.isSafeInteger(expiresAt) ||
        at > now + 60000 ||
        at < 0 ||
        expiresAt <= at ||
        expiresAt - at > 35 * 86400000
      )
        throw Error("Invalid ledger record");
      if (expiresAt <= now) continue;
      const previous = await db
        .query("fences")
        .withIndex("by_kind", (q) => q.eq("kind", kind).eq("id", id))
        .unique();
      if (!previous) await db.insert("fences", row);
      else if (previous.at < at)
        await db.patch(previous._id, { at, expiresAt: Math.max(previous.expiresAt, expiresAt) });
    }
    if (through !== null) {
      if (!Number.isSafeInteger(through) || through < 0 || through > now + 60000) throw Error("Invalid checkpoint");
      const last = await db.query("checkpoint").unique();
      if (!last) await db.insert("checkpoint", { through });
      else if (last.through < through) await db.patch(last._id, { through });
    }
    return null;
  },
});

// Only operators can read the record, in the format recovery:reconcile accepts.
export const read = internalQuery({
  args: { since: v.number(), cursor: v.union(v.string(), v.null()) },
  returns: v.object({ ...record, cursor: v.string(), done: v.boolean(), through: v.union(v.number(), v.null()) }),
  handler: async ({ db }, { since, cursor }) => {
    const page = await db
      .query("fences")
      .withIndex("by_at", (q) => q.gte("at", since))
      .paginate({ cursor, numItems: 500 });
    return {
      ...recoveryRecord(page.page.filter((row) => row.expiresAt > Date.now())),
      cursor: page.continueCursor,
      done: page.isDone,
      through: (await db.query("checkpoint").unique())?.through ?? null,
    };
  },
});

export const purge = internalMutation({
  args: {},
  returns: v.null(),
  handler: async ({ db, scheduler }) => {
    const rows = await db
      .query("fences")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", Date.now()))
      .take(500);
    for (const row of rows) await db.delete(row._id);
    if (rows.length === 500) await scheduler.runAfter(0, internal.ledger.purge, {});
    return null;
  },
});
