import { v, type Infer } from "convex/values";
import type { PaginationResult } from "convex/server";
import { query } from "./_generated/server";
import { authenticate } from "./access";
import { proof, record, snapshot } from "./schema";

// The encrypted half of a user export (encryption §10.4). Only an installed
// client with a current grant reads it, a page at a time, and only it can
// decrypt. Together with vault:state, points:list and points:read it covers
// every record and file the service keeps for the account, whatever the
// device's collection opt-ins. No verifier, wrap or storage location.
const page = 16;
const earlier = v.object({ objectId: v.string(), entry: record });
const row = v.union(record, v.object(snapshot), earlier);

export const read = query({
  args: {
    ...proof,
    table: v.union(v.literal("operations"), v.literal("snapshots"), v.literal("earlierLayers")),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.union(
    v.null(),
    v.object({
      rows: v.array(row),
      cursor: v.string(),
      done: v.boolean(),
    }),
  ),
  handler: async ({ db }, { table, cursor, ...args }) => {
    if (!(await authenticate(db, args))) return null;
    const { accountId } = args;
    const opts = { cursor, numItems: page };
    const paged = <T>({ page, continueCursor, isDone }: PaginationResult<T>, pick: (item: T) => Infer<typeof row>) => ({
      rows: page.map(pick),
      cursor: continueCursor,
      done: isDone,
    });
    if (table === "operations")
      return paged(
        await db
          .query("operations")
          .withIndex("by_cursor", (q) => q.eq("accountId", accountId))
          .paginate(opts),
        (r) => r.entry,
      );
    if (table === "snapshots")
      return paged(
        await db
          .query("snapshots")
          .withIndex("by_object", (q) => q.eq("accountId", accountId))
          .paginate(opts),
        ({ objectId, objectType, deleted, hasEarlier, layers }) => ({
          objectId,
          objectType,
          deleted,
          hasEarlier,
          layers,
        }),
      );
    return paged(
      await db
        .query("earlierLayers")
        .withIndex("by_position", (q) => q.eq("accountId", accountId))
        .paginate(opts),
      ({ objectId, entry }) => ({ objectId, entry }),
    );
  },
});
