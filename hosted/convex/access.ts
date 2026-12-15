import { type ObjectType, v } from "convex/values";
import { internalMutation, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import type { Doc } from "./_generated/dataModel";
import { limit } from "./policy";
import { grant, proof } from "./schema";

export const maxDevices = 100;
export const deviceLimit = () => limit("MAX_DEVICES", 8, maxDevices);
export const accountBytes = () => limit("ACCOUNT_BYTES", 10 * 1024 * 1024);
export const findAccount = (db: DatabaseReader, accountId: string) =>
  db
    .query("accounts")
    .withIndex("by_account", (q) => q.eq("accountId", accountId))
    .unique();

export async function deviceCount(db: DatabaseReader, accountId: string) {
  // An expired grant stops access but the enrollment still occupies a slot until removed.
  return (
    await db
      .query("devices")
      .withIndex("by_account_device", (q) => q.eq("accountId", accountId))
      .take(maxDevices)
  ).length;
}

type Grant = ObjectType<typeof grant>;
export function findDevice(db: DatabaseReader, { accountId, deviceId }: Pick<Grant, "accountId" | "deviceId">) {
  return db
    .query("devices")
    .withIndex("by_account_device", (q) => q.eq("accountId", accountId).eq("deviceId", deviceId))
    .unique();
}

// Internal storage boundary for an independently approved enrollment. No public
// endpoint accepts a verifier or converts account authentication into a grant.
export const storeGrant = internalMutation({
  args: { ...grant, expiresAt: v.number() },
  returns: v.union(v.literal("accepted"), v.literal("denied"), v.literal("quota")),
  handler: async ({ db }, args) => {
    const account = await findAccount(db, args.accountId);
    if (
      !account ||
      account.generation !== args.generation ||
      !Number.isSafeInteger(args.expiresAt) ||
      args.expiresAt <= Date.now() ||
      (await findDevice(db, args))
    )
      return "denied" as const;
    if ((await deviceCount(db, args.accountId)) >= deviceLimit()) return "quota" as const;
    await db.insert("devices", args);
    return "accepted" as const;
  },
});

export function activeGrant(device: Doc<"devices"> | null, generation: number): device is Doc<"devices"> {
  return !!device && device.generation === generation && device.expiresAt > Date.now();
}

// Run in the transaction that reads or changes the resource. A previous
// authorization result must never authorize a later transaction.
export async function authorizeDevice(db: DatabaseReader, proof: Grant) {
  const device = await findDevice(db, proof);
  if (!activeGrant(device, proof.generation) || device.verifier !== proof.verifier) return null;
  const account = await findAccount(db, proof.accountId);
  return account?.generation === proof.generation ? { account, device } : null;
}

export async function digest(value: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}

// Public callers prove possession. The stored verifier is never a bearer credential.
export async function authenticate(db: DatabaseReader, { token, ...identity }: ObjectType<typeof proof>) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || identity.accountId.length > 64 || identity.deviceId.length > 64)
    return null;
  const verifier = await digest(token);
  return authorizeDevice(db, { ...identity, verifier });
}

export const globalBytes = () => limit("GLOBAL_BYTES", 1024 ** 3);

export function available(row: Doc<"accounts"> | Doc<"capacity">, limit: number) {
  return Math.max(0, limit - row.usedBytes - (row.reservedBytes ?? 0));
}

export function receiptBudget(account: Doc<"accounts">, capacity: Doc<"capacity">) {
  const receiptLimit = limit("ACCOUNT_RECEIPTS", 100_000);
  const receiptSlots = account.receiptSlots ?? 0;
  const remainingReceipts = Math.max(
    0,
    Math.min(receiptLimit - receiptSlots, limit("GLOBAL_RECEIPTS", 10_000_000) - (capacity.receiptSlots ?? 0)),
  );
  return { receiptLimit, receiptSlots, remainingReceipts };
}

export async function adjustUsage(db: DatabaseWriter, accountId: string, delta: number, reserve = 0, slots = 0) {
  const account = await findAccount(db, accountId);
  const capacity = await db.query("capacity").unique();
  if (!account || !capacity) throw Error("Missing usage");
  const change = (row: typeof account | typeof capacity) => {
    const usedBytes = row.usedBytes + delta,
      reservedBytes = (row.reservedBytes ?? 0) + reserve;
    if (!Number.isSafeInteger(usedBytes) || !Number.isSafeInteger(reservedBytes) || usedBytes < 0 || reservedBytes < 0)
      throw Error("Invalid usage");
    return { usedBytes, reservedBytes, receiptSlots: (row.receiptSlots ?? 0) + slots };
  };
  if (slots > 0 && slots > receiptBudget(account, capacity).remainingReceipts) return false;
  const required = delta + reserve;
  if (required > available(account, accountBytes()) || required > available(capacity, globalBytes())) return false;
  await db.patch(account._id, change(account));
  await db.patch(capacity._id, change(capacity));
  return true;
}

// The caller supplies the canonical resource identity and measured size, and
// commits the corresponding resource in this same Convex transaction.
export async function charge(db: DatabaseWriter, proof: Grant, resourceId: string, bytes: number) {
  const account = await authorizeDevice(db, proof);
  if (!account || !Number.isSafeInteger(bytes) || bytes <= 0) return "denied";
  const { accountId, deviceId } = proof;
  const receipt = await db
    .query("charges")
    .withIndex("by_account_resource", (q) => q.eq("accountId", accountId).eq("resourceId", resourceId))
    .unique();
  if (receipt) return receipt.bytes === bytes && receipt.deviceId === deviceId ? "duplicate" : "denied";
  if (!(await adjustUsage(db, accountId, bytes))) return "quota";
  await db.insert("charges", { accountId, deviceId, resourceId, bytes });
  return "accepted";
}
