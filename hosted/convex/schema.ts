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
export const lookup = { keyVersion: v.number(), fingerprint: v.string() };

export const grant = { ...account, deviceId: v.string(), verifier: v.string(), generation: v.number() };

export const proof = { ...account, deviceId: v.string(), generation: v.number(), token: v.string() };
export const envelope = v.object({
  v: v.number(),
  keyVersion: v.number(),
  alg: v.string(),
  nonce: v.string(),
  ciphertext: v.string(),
});
const orderFields = {
  operationId: v.string(),
  operationType: v.string(),
  lamportTimestamp: v.number(),
  revision: v.optional(v.number()),
};
export const ordering = { ...orderFields, deviceId: v.string() };
export const operation = {
  ...orderFields,
  deviceSequence: v.number(),
  objectType: v.string(),
  objectId: v.string(),
  encryptionVersion: v.number(),
  payload: envelope,
};
export const record = v.object({
  ...operation,
  deviceId: v.string(),
  generation: v.number(),
  serverCursor: v.number(),
});
export const frame = v.object({ id: v.string(), fromDeviceId: v.string(), envelope });
export const collection = v.union(v.literal("bookmarks"), v.literal("tabs"), v.literal("settings"), v.literal("rules"));
export const snapshot = {
  objectId: v.string(),
  objectType: v.string(),
  deleted: v.boolean(),
  hasEarlier: v.boolean(),
  layers: v.array(record),
};
const usage = { usedBytes: v.number(), reservedBytes: v.optional(v.number()), receiptSlots: v.optional(v.number()) };
// Encryption §10: only clients can open these. A kit holds the recovery proof
// verifier and the authenticated wrap of the current root, never the code.
export const kit = { kitId: v.string(), verifier: v.string(), wrap: v.string() };
export const labelled = v.object({ sealed: v.string(), revision: v.number() });
export default defineSchema({
  operations: defineTable({ ...account, entry: record }).index("by_cursor", ["accountId", "entry.serverCursor"]),
  receipts: defineTable({ ...account, identity: v.string(), fingerprint: v.string() }).index("by_operation", [
    "accountId",
    "identity",
  ]),
  objects: defineTable({
    ...account,
    objectId: v.string(),
    objectType: v.string(),
    owner: v.string(),
    winner: v.object(ordering),
    lastCursor: v.number(),
    retired: v.boolean(),
  }).index("by_object", ["accountId", "objectId"]),
  snapshots: defineTable({
    ...account,
    ...snapshot,
    pageKey: v.string(),
    layerEpoch: v.number(),
    cutoff: v.string(),
    sweeping: v.boolean(),
  })
    .index("by_object", ["accountId", "objectId"])
    .index("by_page", ["accountId", "pageKey"])
    .index("by_sweep", ["sweeping"]),
  earlierLayers: defineTable({ ...account, objectId: v.string(), position: v.string(), entry: record }).index(
    "by_position",
    ["accountId", "objectId", "position"],
  ),
  listeners: defineTable({
    ...account,
    deviceId: v.string(),
    enrollment: v.id("devices"),
    generation: v.number(),
    ...expiry,
    frame: v.optional(frame),
    sender: v.optional(v.id("devices")),
    frameExpiry: v.optional(v.number()),
  })
    .index("by_device", ["accountId", "deviceId"])
    .index("by_expiry", ["expiresAt"])
    .index("by_frame", ["frameExpiry"]),
  accounts: defineTable({
    ...account,
    generation: v.number(),
    ...usage,
    head: v.optional(v.number()),
    floor: v.optional(v.number()),
    kit: v.optional(v.object({ ...kit, confirmed: v.boolean() })),
    // Earlier roots, sealed under the current one by the rotating client.
    keyring: v.optional(v.string()),
    profile: v.optional(labelled),
    // A revocation blocks new writes until a fresh root replaces the one the removed device held.
    rotate: v.optional(v.boolean()),
    reset: v.optional(v.object({ digest: v.string(), ...expiry })),
    erasing: v.optional(v.boolean()),
  }).index("by_account", ["accountId"]),
  pairings: defineTable({
    ...account,
    requestId: v.string(),
    deviceId: v.string(),
    generation: v.number(),
    publicKey: v.string(),
    deviceKey: v.string(),
    verifier: v.string(),
    approver: v.optional(v.id("devices")),
    approverKey: v.optional(v.string()),
    grant: v.optional(v.string()),
    denied: v.optional(v.boolean()),
    ...expiry,
  })
    .index("by_request", ["requestId"])
    .index("by_account", ["accountId", "expiresAt"])
    .index("by_expiry", ["expiresAt"]),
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
  // A session opened by an email code carries method "email" and never counts as fresh proof.
  sessions: defineTable({
    ...account,
    digest: v.string(),
    scope: v.literal("manage"),
    method: v.optional(v.literal("email")),
    ...expiry,
  })
    .index("by_digest", ["digest"])
    .index("by_expiry", ["expiresAt"])
    .index("by_account_expiry", ["accountId", "expiresAt"]),
  // Only keyed fingerprints of verified addresses, one per configured key version.
  // A row exists only after proof of the address.
  emails: defineTable({ ...account, ...lookup })
    .index("by_fingerprint", ["fingerprint"])
    .index("by_account", ["accountId"])
    .index("by_version", ["keyVersion"]),
  emailChallenges: defineTable({
    digest: v.string(),
    verifier: v.string(),
    purpose: v.union(v.literal("login"), v.literal("add")),
    accountId: v.optional(v.string()),
    ...lookup,
    older: v.array(v.object(lookup)),
    attempts: v.number(),
    ...expiry,
  })
    .index("by_digest", ["digest"])
    .index("by_fingerprint", ["fingerprint", "expiresAt"])
    .index("by_account", ["accountId", "expiresAt"])
    .index("by_expiry", ["expiresAt"]),
  windows: defineTable({ count: v.number(), ...expiry }),
  capacity: defineTable({ accounts: v.number(), publicSignups: v.optional(v.number()), ...usage }),
  charges: defineTable({ ...account, resourceId: v.string(), bytes: v.number(), deviceId: v.string() }).index(
    "by_account_resource",
    ["accountId", "resourceId"],
  ),
  devices: defineTable({
    ...grant,
    ...expiry,
    sequence: v.optional(v.number()),
    ack: v.optional(v.number()),
    collections: v.optional(v.array(collection)),
    // The device's static P-256 key, so a rotating client can wrap a new root to it.
    publicKey: v.optional(v.string()),
    label: v.optional(labelled),
    rekey: v.optional(v.string()),
  }).index("by_account_device", ["accountId", "deviceId"]),
});
