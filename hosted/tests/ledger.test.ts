import { convexTest } from "convex-test";
import { expect, test, vi } from "vitest";
import { internal } from "../convex/_generated/api";
import { internal as archive } from "../ledger/convex/_generated/api";
import schema from "../ledger/convex/schema";
import { backend, secret } from "./backend";

const receiver = () => convexTest(schema, import.meta.glob("../ledger/convex/**/*.ts", { exhaustive: true }));

test("only a complete copy advances recovery coverage, and retrying cannot revive expired entries", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const source = backend();
  const target = receiver();
  const through = Date.now();
  const since = through - 1000;
  const read = () => target.query(archive.ledger.read, { since, cursor: null });
  const key = secret();
  vi.stubEnv("XENON_LEDGER_KEY", key);
  vi.stubEnv("XENON_LEDGER_ORIGIN", "https://independent-test.convex.site");
  await source.run(async ({ db }) => {
    for (let i = 0; i < 101; i++)
      await db.insert("fences", { id: String(i), kind: "account", at: since + i, expiresAt: through + 1000 });
  });
  const requests: RequestInit[] = [];
  const send = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(url).toBe("https://independent-test.convex.site/fences");
    requests.push(init!);
    return new Response(null, { status: requests.length === 2 ? 503 : 204 });
  });
  await expect(source.action(internal.recovery.copyFences, {})).rejects.toThrow("Ledger delivery failed");
  const accept = (index: number) => target.fetch("/fences", requests[index]);
  expect((await accept(0)).status).toBe(204);
  expect((await read()).through).toBeNull();
  expect(await source.action(internal.recovery.copyFences, {})).toBe(101);
  send.mockRestore();
  for (const index of [2, 3]) expect((await accept(index)).status).toBe(204);
  const original = await source.query(internal.recovery.ledger, { since, cursor: null });
  const copy = await read();
  expect(copy.through).toBe(through);
  expect(copy.erasedAccounts).toEqual(original.erasedAccounts);
  vi.setSystemTime(through + 1000);
  expect((await read()).erasedAccounts).toEqual([]);
  await target.mutation(archive.ledger.purge, {});
  expect((await accept(0)).status).toBe(204);
  expect(await target.run(({ db }) => db.query("fences").first())).toBeNull();
});

test("an independent ledger rejects writes from the other environment and keeps the newest fence", async () => {
  const target = receiver();
  const key = secret();
  const at = Date.now();
  const post = (permit: string, time: number) =>
    target.fetch("/fences", {
      method: "POST",
      headers: { Authorization: "Bearer " + permit, "Content-Type": "application/json" },
      body: JSON.stringify({
        rows: [{ kind: "device", id: "device", at: time, expiresAt: at + 60000 }],
        through: time,
      }),
    });
  expect((await post(key, at)).status).toBe(403);
  vi.stubEnv("XENON_LEDGER_KEY", key);
  expect((await post(secret(), at)).status).toBe(403);
  expect((await post(key, at)).status).toBe(204);
  expect((await post(key, at - 1)).status).toBe(204);
  expect(await target.query(archive.ledger.read, { since: at, cursor: null })).toMatchObject({
    through: at,
    revokedDevices: ["device"],
    done: true,
  });
});
