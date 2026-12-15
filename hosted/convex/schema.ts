import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export const purpose = v.union(v.literal("register"), v.literal("login"));
export const credential = {
  credentialHash: v.string(),
  publicKey: v.bytes(),
  counter: v.number(),
};
const expiry = { expiresAt: v.number() };
const account = { accountId: v.string() };

export const grant = { ...account, deviceId: v.string(), verifier: v.string(), generation: v.number() };

export default defineSchema({
  accounts: defineTable({ ...account, generation: v.number(), usedBytes: v.number() }).index("by_account", [
    "accountId",
  ]),
  passkeys: defineTable({ ...account, ...credential }).index("by_hash", ["credentialHash"]),
  challenges: defineTable({
    digest: v.string(),
    purpose,
    rpId: v.string(),
    accountId: v.optional(v.string()),
    ...expiry,
  })
    .index("by_digest", ["digest"])
    .index("by_expiry", ["expiresAt"]),
  sessions: defineTable({ ...account, digest: v.string(), scope: v.literal("manage"), ...expiry })
    .index("by_digest", ["digest"])
    .index("by_expiry", ["expiresAt"])
    .index("by_account_expiry", ["accountId", "expiresAt"]),
  windows: defineTable({ count: v.number(), ...expiry }),
  capacity: defineTable({ accounts: v.number(), publicSignups: v.optional(v.number()), usedBytes: v.number() }),
  charges: defineTable({ ...account, resourceId: v.string(), bytes: v.number(), deviceId: v.string() }).index(
    "by_account_resource",
    ["accountId", "resourceId"],
  ),
  devices: defineTable({ ...grant, ...expiry }).index("by_account_device", ["accountId", "deviceId"]),
});
