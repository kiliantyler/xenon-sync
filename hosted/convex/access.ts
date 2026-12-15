import { type ObjectType, v } from "convex/values";
import { internalMutation, type DatabaseReader, type DatabaseWriter } from "./_generated/server";
import { limit } from "./policy";
import { grant } from "./schema";

const maxDevices = 100;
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
function findDevice(db: DatabaseReader, { accountId, deviceId }: Grant) {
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

// Run in the transaction that reads or changes the resource. A previous
// authorization result must never authorize a later transaction.
export async function authorizeDevice(db: DatabaseReader, proof: Grant) {
  const device = await findDevice(db, proof);
  if (
    !device ||
    device.expiresAt <= Date.now() ||
    device.verifier !== proof.verifier ||
    device.generation !== proof.generation
  )
    return null;
  const account = await findAccount(db, proof.accountId);
  return account?.generation === proof.generation ? account : null;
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
  const capacity = await db.query("capacity").unique();
  if (
    !capacity ||
    bytes > accountBytes() - account.usedBytes ||
    bytes > limit("GLOBAL_BYTES", 1024 ** 3) - capacity.usedBytes
  )
    return "quota";
  await db.insert("charges", { accountId, deviceId, resourceId, bytes });
  await db.patch(account._id, { usedBytes: account.usedBytes + bytes });
  await db.patch(capacity._id, { usedBytes: capacity.usedBytes + bytes });
  return "accepted";
}
