import { v, type Infer, type ObjectType } from "convex/values";
import { mutation, query, type DatabaseReader } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { activeGrant, maxDevices, accountBytes, adjustUsage, authenticate, globalBytes } from "./access";
import { positive, uuid, validEnvelope } from "./policy";
import { collection, operation, proof, record, snapshot } from "./schema";

const pageSize = 8;
const batchSize = 16;
const bookmark = ["create", "update", "move", "delete", "restore"];
const vocabulary = new Map<string, string[]>([
  ["bookmark", bookmark],
  ["bookmarkFolder", bookmark],
  ["tab", ["create", "update", "close", "activate", "move"]],
  ["window", ["create", "update", "close"]],
  ["tabGroup", ["create", "update", "delete"]],
  ["settings", ["set", "delete"]],
  ["ruleset", ["set", "delete"]],
]);

function group(type: string) {
  if (type === "bookmark" || type === "bookmarkFolder") return "bookmarks";
  if (type === "settings") return "settings";
  if (type === "ruleset") return "rules";
  return "tabs";
}
function selected(device: Doc<"devices">, type: string) {
  return (device.collections ?? []).includes(group(type));
}

export const select = mutation({
  args: { ...proof, collections: v.array(collection) },
  returns: v.boolean(),
  handler: async ({ db }, { collections, ...args }) => {
    if (collections.length > 4 || new Set(collections).size !== collections.length) return false;
    const auth = await authenticate(db, args);
    if (!auth) return false;
    await db.patch(auth.device._id, { collections });
    return true;
  },
});

type Entry = Infer<typeof record>;
const bytes = (entry: ObjectType<typeof operation>) => JSON.stringify(entry.payload).length;
const terminal = (entry: Entry) => entry.operationType === "delete" || entry.operationType === "close";
const full = (entry: Entry) => ["create", "restore", "set"].includes(entry.operationType);

function invalid(op: ObjectType<typeof operation>, device: Doc<"devices">) {
  if (!vocabulary.get(op.objectType)?.includes(op.operationType) || !selected(device, op.objectType))
    return "unsupported_collection";
  if (
    !uuid.test(op.operationId) ||
    !uuid.test(op.objectId) ||
    op.objectId[14] !== "7" ||
    !positive(op.deviceSequence) ||
    !positive(op.lamportTimestamp)
  )
    return "invalid_operation";
  if (op.objectType === "ruleset" ? !positive(op.revision ?? 0) : op.revision !== undefined) return "invalid_revision";
  if (op.encryptionVersion !== 1 || !validEnvelope(op.payload)) return "invalid_envelope";
  return null;
}

export const append = mutation({
  args: { ...proof, operations: v.array(v.object(operation)) },
  returns: v.union(
    v.null(),
    v.object({
      accepted: v.array(v.string()),
      duplicate: v.array(v.string()),
      rejected: v.array(v.object({ operationId: v.string(), reason: v.string() })),
      serverCursor: v.number(),
    }),
  ),
  handler: async ({ db }, { operations, ...args }) => {
    if (!operations.length || operations.length > batchSize) return null;
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const { account, device } = auth;
    const { accountId, deviceId, generation } = args;
    const accepted: string[] = [],
      duplicate: string[] = [],
      rejected: { operationId: string; reason: string }[] = [];
    let head = account.head ?? 0;
    let sequence = device.sequence ?? 0;
    // Never advance the replay ceiling past a retryable refusal.
    let blocked = false;
    for (const op of operations) {
      const { operationId, objectId, objectType, operationType, deviceSequence } = op;
      const reject = (reason: string) =>
        rejected.push({ operationId: uuid.test(operationId) ? operationId : "", reason });
      const error = invalid(op, device);
      if (error) {
        reject(error);
        continue;
      }
      const found = await db
        .query("operations")
        .withIndex("by_operation", (q) => q.eq("accountId", accountId).eq("entry.operationId", operationId))
        .unique();
      if (found) {
        if (found.entry.deviceId === deviceId && found.entry.deviceSequence === deviceSequence)
          duplicate.push(operationId);
        else reject("operation_conflict");
        continue;
      }
      if (deviceSequence <= (device.sequence ?? 0)) {
        duplicate.push(operationId);
        continue;
      }
      if (blocked) {
        reject("batch_blocked");
        continue;
      }
      if (deviceSequence <= sequence) {
        reject("sequence_out_of_order");
        continue;
      }
      const owner = await db
        .query("objects")
        .withIndex("by_object", (q) => q.eq("accountId", accountId).eq("objectId", objectId))
        .unique();
      if (
        owner
          ? owner.objectType !== objectType ||
            operationType === "create" ||
            (group(objectType) === "tabs" && owner.owner !== deviceId)
          : operationType !== "create" && operationType !== "set"
      ) {
        reject("invalid_owner");
        continue;
      }
      if (op.revision !== undefined && op.revision !== (owner?.revision ?? 0) + 1) {
        blocked = true;
        reject("revision_conflict");
        continue;
      }
      if (!positive(head + 1)) {
        reject("cursor_exhausted");
        continue;
      }
      if (!(await adjustUsage(db, accountId, bytes(op)))) {
        blocked = true;
        reject("storage_quota_exceeded");
        continue;
      }
      if (!owner)
        await db.insert("objects", { accountId, objectId, objectType, owner: deviceId, revision: op.revision });
      else if (op.revision !== undefined) await db.patch(owner._id, { revision: op.revision });
      sequence = deviceSequence;
      await db.insert("operations", { accountId, entry: { ...op, deviceId, generation, serverCursor: ++head } });
      accepted.push(operationId);
    }
    if (accepted.length) {
      await db.patch(account._id, { head });
      await db.patch(device._id, { sequence });
    }
    return { accepted, duplicate, rejected, serverCursor: head };
  },
});

function after(db: DatabaseReader, accountId: string, cursor: number) {
  return db
    .query("operations")
    .withIndex("by_cursor", (q) => q.eq("accountId", accountId).gt("entry.serverCursor", cursor))
    .take(pageSize);
}
const cursorArgs = { ...proof, cursor: v.number() };
const validCursor = (n: number) => Number.isSafeInteger(n) && n >= 0;

export const changes = query({
  args: cursorArgs,
  returns: v.union(
    v.null(),
    v.object({
      error: v.union(v.literal("cursor_too_old"), v.literal("cursor_invalid"), v.null()),
      operations: v.array(record),
      nextCursor: v.number(),
      hasMore: v.boolean(),
    }),
  ),
  handler: async ({ db }, { cursor, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const head = auth.account.head ?? 0;
    const error =
      !validCursor(cursor) || cursor > head
        ? ("cursor_invalid" as const)
        : cursor < (auth.account.floor ?? 0)
          ? ("cursor_too_old" as const)
          : null;
    if (error) return { error, operations: [], nextCursor: cursor, hasMore: false };
    const rows = await after(db, args.accountId, cursor);
    const nextCursor = rows.at(-1)?.entry.serverCursor ?? cursor;
    const operations = rows.map((r) => r.entry).filter((entry) => selected(auth.device, entry.objectType));
    return { error, operations, nextCursor, hasMore: nextCursor < head };
  },
});

export const acknowledge = mutation({
  args: cursorArgs,
  returns: v.union(v.null(), v.number()),
  handler: async ({ db }, { cursor, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth || !validCursor(cursor) || cursor > (auth.account.head ?? 0) || cursor < (auth.account.floor ?? 0))
      return null;
    const ack = auth.device.ack ?? 0;
    if (cursor > ack) await db.patch(auth.device._id, { ack: cursor });
    return Math.max(ack, cursor);
  },
});

export const usage = query({
  args: proof,
  returns: v.union(
    v.null(),
    v.object({
      limit: v.number(),
      used: v.number(),
      remaining: v.number(),
      batchSize: v.number(),
      pageSize: v.number(),
    }),
  ),
  handler: async ({ db }, args) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const capacity = await db.query("capacity").unique();
    const limit = accountBytes(),
      used = auth.account.usedBytes;
    const remaining = capacity ? Math.max(0, Math.min(limit - used, globalBytes() - capacity.usedBytes)) : 0;
    return { limit, used, remaining, batchSize, pageSize };
  },
});

// Ascending protocol §8.1 order. Move changes position only. Neither arrival
// order nor cursor can override the last content edit or terminal marker.
function compare(a: Entry, b: Entry) {
  if (a.revision !== undefined && b.revision !== undefined) return a.revision - b.revision;
  if (a.lamportTimestamp !== b.lamportTimestamp) return a.lamportTimestamp - b.lamportTimestamp;
  const left = a.deviceId + a.operationId,
    right = b.deviceId + b.operationId;
  return left === right ? 0 : left < right ? -1 : 1;
}

function fold(previous: Entry[], entry: Entry) {
  const all = [...previous, entry].sort(compare).reverse();
  const end = all.find(terminal);
  const content = all.find((op) => !terminal(op) && op.operationType !== "move" && op.operationType !== "activate");
  const deleted = !!end && (group(entry.objectType) === "tabs" || !content || compare(end, content) > 0);
  const start = all.findIndex(full);
  const counts = new Map<string, number>();
  // As in §10.3, retain each partial verb independently. Preserve the
  // last deletion candidate even when a concurrent edit wins.
  const layers = all
    .filter((op, i) => {
      if (terminal(op)) return op === end;
      if ((start >= 0 && i > start) || (deleted && group(entry.objectType) === "tabs")) return false;
      const n = counts.get(op.operationType) ?? 0;
      counts.set(op.operationType, n + 1);
      return n < 8;
    })
    .reverse();
  return { layers, deleted };
}

export const compact = mutation({
  args: proof,
  returns: v.union(v.null(), v.number()),
  handler: async ({ db }, args) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const { accountId, generation } = args;
    const devices = await db
      .query("devices")
      .withIndex("by_account_device", (q) => q.eq("accountId", accountId))
      .take(maxDevices);
    const active = devices.filter((d) => activeGrant(d, generation));
    const through = Math.min(...active.map((d) => d.ack ?? 0));
    let floor = auth.account.floor ?? 0;
    let freed = 0;
    for (const row of await after(db, accountId, floor)) {
      const { entry } = row;
      if (entry.serverCursor > through) break;
      const { objectId, objectType } = entry;
      const old = await db
        .query("snapshots")
        .withIndex("by_object", (q) => q.eq("accountId", accountId).eq("objectId", objectId))
        .unique();
      const previous = old?.layers ?? [];
      const state = fold(previous, entry);
      for (const op of [...previous, entry]) if (!state.layers.includes(op)) freed += bytes(op);
      if (old) await db.patch(old._id, state);
      else await db.insert("snapshots", { accountId, objectId, objectType, ...state });
      await db.delete(row._id);
      floor = entry.serverCursor;
    }
    if (freed) await adjustUsage(db, accountId, -freed);
    if (floor !== (auth.account.floor ?? 0)) await db.patch(auth.account._id, { floor });
    return floor;
  },
});

export const readSnapshot = query({
  args: { ...proof, afterId: v.optional(v.string()), floor: v.optional(v.number()) },
  returns: v.union(
    v.null(),
    v.object({
      snapshotCursor: v.number(),
      objects: v.array(v.object(snapshot)),
      nextId: v.union(v.null(), v.string()),
    }),
  ),
  handler: async ({ db }, { afterId, floor, ...args }) => {
    const auth = await authenticate(db, args);
    if (!auth) return null;
    const snapshotCursor = auth.account.floor ?? 0;
    if (
      (afterId !== undefined && (!uuid.test(afterId) || floor === undefined)) ||
      (floor !== undefined && floor !== snapshotCursor)
    )
      return null;
    const rows = await db
      .query("snapshots")
      .withIndex("by_object", (q) => q.eq("accountId", args.accountId).gt("objectId", afterId ?? ""))
      .take(4);
    const objects = rows
      .filter((row) => selected(auth.device, row.objectType))
      .map(({ objectId, objectType, deleted, layers }) => ({ objectId, objectType, deleted, layers }));
    return { snapshotCursor, objects, nextId: rows.length === 4 ? rows[3].objectId : null };
  },
});
