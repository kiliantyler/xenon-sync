import { defineTable } from "convex/server";
import { v, type Infer } from "convex/values";

// The complete operator export allowlist. Keep the storage and recovery
// formats identical in the account service and the independent ledger.
export const fence = v.union(v.literal("account"), v.literal("device"), v.literal("kit"), v.literal("reset"));
export const retirement = v.object({ kind: fence, id: v.string(), at: v.number(), expiresAt: v.number() });
export const fenceTable = () =>
  defineTable(retirement).index("by_kind", ["kind", "id"]).index("by_at", ["at"]).index("by_expiry", ["expiresAt"]);

export const record = {
  erasedAccounts: v.array(v.string()),
  revokedDevices: v.array(v.string()),
  retiredKits: v.array(v.string()),
  resetAccounts: v.array(v.string()),
};

export function recoveryRecord(rows: Infer<typeof retirement>[]) {
  const ids = (kind: Infer<typeof fence>) => rows.filter((row) => row.kind === kind).map((row) => row.id);
  return {
    erasedAccounts: ids("account"),
    revokedDevices: ids("device"),
    retiredKits: ids("kit"),
    resetAccounts: ids("reset"),
  };
}
