import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { convexTest } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import schema from "../convex/schema";
import { api, internal } from "../convex/_generated/api";
import * as mutations from "../convex/accounts";
import { authorizeDevice, charge } from "../convex/access";
import vectors from "../../web/src/vault/fixtures/protocol-v1.json";
import fixture from "./relying-party.json";

const origin = fixture.webOrigin;
const rp = new URL(origin).hostname;
const backend = () => convexTest(schema, import.meta.glob("../convex/**/*.ts", { exhaustive: true }));
type Backend = ReturnType<typeof backend>;
const hash = (data: string | Buffer) => createHash("sha256").update(data).digest();
const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("XENON_")) vi.stubEnv(name, undefined);
  }
  vi.stubEnv("XENON_RP_ID", rp);
  vi.stubEnv("XENON_REGISTRATION", "true");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function post(t: Backend, path: string, body: unknown, token?: string, headers: Record<string, string> = {}) {
  return t.fetch("/api/xenon/v1/accounts/" + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      ...(token && { Authorization: "Bearer " + token }),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

async function ok(request: Promise<Response>) {
  const response = await request;
  expect(response.status).toBe(200);
  return response.json();
}

// Synthetic ES256 authenticator. No browser, account, hardware or stored private key.
function passkey(invalidPoint = false) {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array<ArrayBuffer>>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, invalidPoint ? Buffer.alloc(32) : Buffer.from(x!, "base64url")],
      [-3, invalidPoint ? Buffer.alloc(32) : Buffer.from(y!, "base64url")],
    ]),
  );
  const id = randomBytes(32);
  const credential = { id: encode(id), rawId: encode(id), type: "public-key", clientExtensionResults: {} };
  function respond(challenge: string, userHandle?: string, site = origin, flags = 5, domain = rp) {
    const type = userHandle ? "webauthn.get" : "webauthn.create";
    const client = Buffer.from(JSON.stringify({ type, challenge, origin: site }));
    const clientDataJSON = encode(client);
    const data = Buffer.concat([hash(domain), Buffer.from([flags | (userHandle ? 0 : 64), 0, 0, 0, 0])]);
    if (userHandle) {
      const signature = encode(sign("sha256", Buffer.concat([data, hash(client)]), privateKey));
      return { ...credential, response: { clientDataJSON, userHandle, authenticatorData: encode(data), signature } };
    }
    const authData = Buffer.concat([data, Buffer.alloc(16), Buffer.from([0, id.length]), id, cose]);
    const attestationObject = encode(
      isoCBOR.encode(
        new Map<string, string | Uint8Array<ArrayBuffer> | Map<string, string>>([
          ["fmt", "none"],
          ["attStmt", new Map()],
          ["authData", authData],
        ]),
      ),
    );
    return { ...credential, response: { clientDataJSON, attestationObject } };
  }
  return respond;
}

test("registers a discoverable passkey and signs in again", async () => {
  const t = backend();
  const respond = passkey();
  const start = await ok(post(t, "begin", { purpose: "register" }));
  expect(start.rp.id).toBe(rp);
  expect(start.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
  const accountId = start.user.id;
  const first = await ok(post(t, "finish", respond(start.challenge)));
  expect(first).toEqual({ accountId, token: expect.any(String), expiresAt: expect.any(Number), scope: "manage" });
  const login = await ok(post(t, "begin", { purpose: "login" }));
  expect(login.rpId).toBe(rp);
  expect(login.allowCredentials ?? []).toEqual([]);
  const again = await ok(post(t, "finish", respond(login.challenge, accountId)));
  expect(again.accountId).toBe(accountId);
  expect(again.token).not.toBe(first.token);
  expect(await ok(post(t, "inventory", { accountId }, again.token))).toMatchObject({ accountId, devices: 0 });
});

async function signup(t: Backend, respond = passkey()) {
  const start = await ok(post(t, "begin", { purpose: "register" }));
  const session = await ok(post(t, "finish", respond(start.challenge)));
  return {
    respond,
    expiresAt: session.expiresAt as number,
    accountId: session.accountId as string,
    token: session.token as string,
  };
}

test("Apple and web use the same relying party without a browser Origin header on native calls", async () => {
  const t = backend();
  const { apple } = fixture;
  const native = await ok(
    t.fetch("/api/xenon/v1/accounts/begin", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ purpose: "register" }),
    }),
  );
  expect(native.rp.id).toBe(apple.relyingPartyIdentifier);
  expect(apple.associatedDomains).toContain("webcredentials:" + native.rp.id);
  expect(apple.association.webcredentials.apps).toContain(apple.applicationIdentifier);
  expect(native.rp.id).toBe(new URL(origin).hostname);
});

test("the hosted descriptor and registration endpoint default to closed", async () => {
  vi.stubEnv("XENON_REGISTRATION", undefined);
  const t = backend();
  expect(await t.query(api.version.version, {})).toEqual(vectors.offers.hosted);
  expect((await post(t, "begin", { purpose: "register" })).status).toBe(403);
  expect(await t.run(({ db }) => db.query("challenges").first())).toBeNull();
  vi.stubEnv("XENON_REGISTRATION", "true");
  expect((await t.query(api.version.version, {})).registrationEnabled).toBe(true);
  const pending = await ok(post(t, "begin", { purpose: "register" }));
  vi.stubEnv("XENON_REGISTRATION", "false");
  expect((await post(t, "finish", passkey()(pending.challenge))).status).toBe(401);
  expect(await t.run(({ db }) => db.query("accounts").first())).toBeNull();
});

test.each(["origin", "rp", "verification", "handle", "signature", "purpose", "expiry"] as const)(
  "rejects an invalid assertion (%s) without issuing a session",
  async (fault) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t = backend();
    const { respond, accountId } = await signup(t);
    const { challenge, timeout } = await ok(post(t, "begin", { purpose: fault === "purpose" ? "register" : "login" }));
    const assertion = respond(
      challenge,
      fault === "handle" ? encode(randomBytes(32)) : accountId,
      fault === "origin" ? "https://elsewhere.example.test" : origin,
      fault === "verification" ? 1 : 5,
      fault === "rp" ? "other.example.test" : rp,
    );
    if (fault === "signature") assertion.response.signature = encode(randomBytes(64));
    if (fault === "expiry") vi.setSystemTime(Date.now() + timeout);
    expect((await post(t, "finish", assertion)).status).toBe(401);
    expect(await t.run(({ db }) => db.query("sessions").take(2))).toHaveLength(1);
  },
);

test("a concurrent replay consumes one challenge only once", async () => {
  const t = backend();
  const { respond, accountId } = await signup(t);
  const login = await ok(post(t, "begin", { purpose: "login" }));
  const assertion = respond(login.challenge, accountId);
  const replies = await Promise.all([post(t, "finish", assertion), post(t, "finish", assertion)]);
  expect(replies.map((r) => r.status).sort()).toEqual([200, 401]);
});

test.each(["invalid point", "non-discoverable"])("rejects unusable enrollment (%s)", async (fault) => {
  const t = backend();
  const start = await ok(post(t, "begin", { purpose: "register" }));
  const registration = passkey(fault === "invalid point")(start.challenge);
  if (fault === "non-discoverable") registration.clientExtensionResults = { credProps: { rk: false } };
  expect((await post(t, "finish", registration)).status).toBe(401);
  expect(await t.run(({ db }) => db.query("accounts").first())).toBeNull();
});

test("a reused credential cannot register a second identity", async () => {
  const t = backend();
  const { respond } = await signup(t);
  const next = await ok(post(t, "begin", { purpose: "register" }));
  expect((await post(t, "finish", respond(next.challenge))).status).toBe(401);
  expect(await t.run(({ db }) => db.query("accounts").take(2))).toHaveLength(1);
});

test.each(["XENON_MAX_ACCOUNTS", "XENON_SIGNUP_ALLOWANCE"])(
  "admission ceiling %s checks both pending and new enrollments",
  async (setting) => {
    vi.stubEnv(setting, "1");
    const t = backend();
    const begin = () => post(t, "begin", { purpose: "register" });
    const pending = await Promise.all([ok(begin()), ok(begin())]);
    const attempts = await Promise.all(pending.map(({ challenge }) => post(t, "finish", passkey()(challenge))));
    expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = await attempts.find((r) => r.ok)!.json();
    vi.stubEnv("XENON_REGISTRATION", "false");
    expect((await begin()).status).toBe(403);
    vi.stubEnv("XENON_REGISTRATION", "true");
    expect((await begin()).status).toBe(409);
    expect((await t.query(api.version.version, {})).registrationEnabled).toBe(false);
    expect(await t.run(({ db }) => db.query("challenges").first())).toBeNull();
    await ok(post(t, "begin", { purpose: "login" }));
    vi.stubEnv(setting, "2");
    await ok(begin());
    await t.run(async ({ db }) => {
      for (const table of ["accounts", "sessions", "passkeys"] as const) {
        expect((await db.query(table).take(2)).map((row) => row.accountId)).toEqual([winner.accountId]);
      }
    });
  },
);

test("a session is scoped to one account and logout cuts off further use", async () => {
  const t = backend();
  const { accountId, token } = await signup(t);
  const other = await signup(t);
  expect(other.accountId).not.toBe(accountId);
  expect((await post(t, "inventory", { accountId: other.accountId }, token)).status).toBe(401);
  expect(await ok(post(t, "inventory", { accountId }, token))).toEqual({
    accountId,
    devices: 0,
    deviceLimit: 8,
    remainingBytes: 10485760,
  });
  await ok(post(t, "logout", { accountId }, token));
  expect((await post(t, "inventory", { accountId }, token)).status).toBe(401);
});

test("expired sessions fail before cleanup and the sweep purges temporary state", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const t = backend();
  const { accountId, token, expiresAt } = await signup(t);
  await ok(post(t, "begin", { purpose: "login" }));
  // Convex timestamps advance across commits even under a frozen JS clock.
  vi.setSystemTime(expiresAt - 2);
  await ok(post(t, "inventory", { accountId }, token));
  vi.setSystemTime(expiresAt);
  expect((await post(t, "inventory", { accountId }, token)).status).toBe(401);
  vi.setSystemTime(Date.now() + 60_000);
  await t.mutation(internal.accounts.sweep, {});
  await t.run(async ({ db }) => {
    for (const table of ["sessions", "challenges", "windows"] as const)
      expect(await db.query(table).first()).toBeNull();
  });
});

test("the shared admission window limits requests despite changed network headers and expires", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("XENON_REQUESTS_PER_MINUTE", "2");
  const t = backend();
  await ok(post(t, "begin", { purpose: "login" }));
  await ok(post(t, "begin", { purpose: "register" }));
  expect((await post(t, "begin", { purpose: "login" }, undefined, { "X-Forwarded-For": "192.0.2.4" })).status).toBe(
    429,
  );
  vi.setSystemTime(Date.now() + 60_000);
  await ok(post(t, "begin", { purpose: "login" }));
});

function mutationHandler(fn: (typeof mutations)[keyof typeof mutations]) {
  return fn as unknown as { _handler(ctx: unknown, args: unknown): unknown };
}

test("request markers and bearer tokens stay out of mutation inputs, state, jobs, errors and logs", async () => {
  const t = backend();
  const marker = "synthetic-private-marker";
  const logs = (["log", "warn", "error", "info", "debug"] as const).map((name) => vi.spyOn(console, name));
  const calls = Object.values(mutations).map((fn) => vi.spyOn(mutationHandler(fn), "_handler"));
  const { accountId, token } = await signup(t);
  const headers = { "User-Agent": marker, "X-Forwarded-For": "192.0.2.99" };
  await ok(post(t, "inventory", { accountId }, token, headers));
  const error = await post(t, "finish", { email: marker, model: marker, id: marker }, token, headers);
  expect(error.status).toBe(401);
  const rows = await t.run(async ({ db }) =>
    Promise.all([
      db.system.query("_scheduled_functions").take(10),
      ...Object.keys(schema.tables).map((table) => db.query(table as keyof typeof schema.tables).take(10)),
    ]),
  );
  const args = calls.flatMap((spy) => spy.mock.calls.map(([, args]) => args));
  expect(args.length).toBeGreaterThan(0);
  const retained = JSON.stringify([args, rows, await error.text(), logs.map((spy) => spy.mock.calls)]);
  for (const forbidden of [marker, token, "192.0.2.99"]) expect(retained).not.toContain(forbidden);
});

function device(accountId: string, deviceId = "a") {
  return { accountId, deviceId, generation: 1, verifier: encode(randomBytes(32)) };
}

function enroll(t: Backend, proof: ReturnType<typeof device>) {
  return t.mutation(internal.access.storeGrant, { ...proof, expiresAt: Date.now() + 60_000 });
}

test("the last device slot is atomic and management sessions cannot assign it", async () => {
  vi.stubEnv("XENON_MAX_DEVICES", "1");
  const t = backend();
  const { accountId, token } = await signup(t);
  const a = device(accountId);
  expect((await post(t, "inventory", a, token)).status).toBe(401);
  expect((await ok(post(t, "inventory", { accountId }, token))).devices).toBe(0);
  const results = await Promise.all([enroll(t, a), enroll(t, device(accountId, "b"))]);
  expect(results.sort()).toEqual(["accepted", "quota"]);
  expect(await ok(post(t, "inventory", { accountId }, token))).toMatchObject({ devices: 1, deviceLimit: 1 });
});

function trace(name: string): {
  limit: number;
  steps: Array<{
    action: string;
    expect: unknown;
    as?: string;
    op?: string;
    abort?: boolean;
    generation?: number;
  }>;
} {
  const row = vectors.traces.find((t) => t.name === name);
  if (vectors.schema !== 1 || !row) throw Error("Missing protocol trace");
  return row;
}

test("shared rollback and retry charges commit once through the last byte", async () => {
  const { limit, steps } = trace("rollback and lost append response");
  vi.stubEnv("XENON_ACCOUNT_BYTES", String(limit));
  const t = backend();
  const { accountId, token } = await signup(t);
  const proof = device(accountId);
  expect(await enroll(t, proof)).toBe("accepted");
  const abort = Error("rollback");
  const results = [];
  for (const step of steps) {
    if (step.action === "usage") {
      const remaining = (await ok(post(t, "inventory", { accountId }, token))).remainingBytes;
      expect(limit - remaining).toBe((step.expect as number[])[0]);
    }
    if (step.action !== "append") continue;
    const { op, abort: rollback } = step;
    const result = await t
      .run(async ({ db }) => {
        const { bytes } = vectors.operations[op as keyof typeof vectors.operations];
        const outcome = await charge(db, proof, op!, bytes);
        if (rollback && outcome === "accepted") throw abort;
        return outcome;
      })
      .catch((error) => {
        if (error !== abort) throw error;
        return "aborted";
      });
    expect(result).toBe(step.expect);
    results.push(result);
  }
  expect(results).toHaveLength(5);
  expect((await t.run(({ db }) => db.query("capacity").unique()))?.usedBytes).toBe(limit);
});

test("shared hosted grant checks reject management credentials and stale generations", async () => {
  const { steps } = trace("hosted grant generation fences stale requests");
  const t = backend();
  const { accountId, token } = await signup(t);
  const proof = device(accountId);
  expect(await enroll(t, proof)).toBe("accepted");
  const outcomes = [];
  for (const step of steps) {
    if (step.action === "rotate") {
      await t.run(async ({ db }) => {
        const account = (await db.query("accounts").unique())!;
        const grant = (await db.query("devices").unique())!;
        await db.patch(account._id, { generation: 2 });
        await db.patch(grant._id, { generation: 2 });
      });
    } else if (step.action === "append" || step.action === "pull") {
      const attempt = {
        ...proof,
        generation: step.generation ?? 1,
        verifier: step.as === "session" ? encode(hash(token)) : proof.verifier,
      };
      const outcome = await t.run(async ({ db }) => {
        if (step.action === "pull") return (await authorizeDevice(db, attempt)) ? "allowed" : "denied";
        return charge(db, attempt, step.op!, vectors.operations[step.op as keyof typeof vectors.operations].bytes);
      });
      expect(outcome).toBe(step.expect);
      outcomes.push(outcome);
    }
  }
  expect(outcomes).toHaveLength(5);
});

test("shared account isolation and revocation guard even previously charged resources", async () => {
  const { steps } = trace("account isolation and device revocation");
  const t = backend();
  const { accountId } = await signup(t);
  const a = device(accountId);
  const b = device(accountId, "b");
  const foreign = device((await signup(t)).accountId);
  for (const grant of [a, b, foreign]) expect(await enroll(t, grant)).toBe("accepted");
  const decisions = [];
  for (const step of steps) {
    if (step.action === "revoke") {
      await t.run(async ({ db }) => {
        const grant = await db
          .query("devices")
          .withIndex("by_account_device", (q) => q.eq("accountId", accountId).eq("deviceId", "b"))
          .unique();
        await db.delete(grant!._id);
      });
    } else if (step.action === "append" || step.action === "readFile") {
      const op = step.op as keyof typeof vectors.operations;
      const grant = step.as === "foreign" ? foreign : step.as === "b" || vectors.operations[op]?.device === "b" ? b : a;
      const proof = { ...grant, accountId };
      const result = await t.run(async ({ db }) =>
        step.action === "append"
          ? charge(db, proof, op, vectors.operations[op].bytes)
          : Boolean(await authorizeDevice(db, proof)),
      );
      expect(result).toBe(step.action === "append" ? step.expect : step.expect === "file");
      decisions.push(result);
    }
  }
  expect(decisions).toHaveLength(6);
  expect(await t.run(({ db }) => charge(db, { ...foreign, accountId }, "create", 40))).toBe("denied");
});

test("simultaneous account charges respect the deployment ceiling", async () => {
  vi.stubEnv("XENON_GLOBAL_BYTES", "40");
  const t = backend();
  const proofs = [device((await signup(t)).accountId), device((await signup(t)).accountId)];
  for (const proof of proofs) expect(await enroll(t, proof)).toBe("accepted");
  const results = await Promise.all(proofs.map((proof) => t.run(({ db }) => charge(db, proof, "create", 40))));
  expect(results.sort()).toEqual(["accepted", "quota"]);
  expect((await t.run(({ db }) => db.query("capacity").unique()))?.usedBytes).toBe(40);
});

test("closing registration preserves login and the session limit frees a slot on logout", async () => {
  const t = backend();
  const { accountId, token, respond } = await signup(t);
  vi.stubEnv("XENON_REGISTRATION", "false");
  async function login() {
    const options = await ok(post(t, "begin", { purpose: "login" }));
    return post(t, "finish", respond(options.challenge, accountId));
  }
  for (let i = 1; i < 8; i++) await ok(login());
  expect((await login()).status).toBe(409);
  await ok(post(t, "logout", { accountId }, token));
  expect((await ok(login())).accountId).toBe(accountId);
});

test("a challenge issued for one relying party cannot follow a configuration change", async () => {
  const t = backend();
  const { challenge } = await ok(post(t, "begin", { purpose: "register" }));
  const replacement = "another.example.test";
  vi.stubEnv("XENON_RP_ID", replacement);
  const changed = "https://" + replacement;
  const register = (nonce: string) =>
    post(t, "finish", passkey()(nonce, undefined, changed, 5, replacement), undefined, { Origin: changed });
  expect((await register(challenge)).status).toBe(401);
  const fresh = await ok(post(t, "begin", { purpose: "register" }, undefined, { Origin: changed }));
  await ok(register(fresh.challenge));
});

test("invalid inventory limits cannot roll back logout", async () => {
  const t = backend();
  const { accountId, token } = await signup(t);
  vi.stubEnv("XENON_MAX_DEVICES", "101");
  const logout = await post(t, "logout", { accountId }, token);
  vi.stubEnv("XENON_MAX_DEVICES", "8");
  expect((await post(t, "inventory", { accountId }, token)).status).toBe(401);
  expect(logout.status).toBe(200);
  expect(await logout.json()).toEqual({});
});

test.each(["Content-Type", "Authorization"])("HTTP token casing in %s preserves the credential", async (header) => {
  const t = backend();
  const { accountId, token } = await signup(t);
  const value = header === "Content-Type" ? "Application/JSON ; charset=utf-8" : "bearer " + token;
  expect((await ok(post(t, "inventory", { accountId }, token, { [header]: value }))).accountId).toBe(accountId);
});

test("sanitized parse errors are readable only by the configured origin", async () => {
  const t = backend();
  const malformed = (site: string) =>
    t.fetch("/api/xenon/v1/accounts/begin", {
      method: "POST",
      headers: { Origin: site, "Content-Type": "application/json" },
      body: "{private-marker",
    });
  const refusal = await malformed(origin);
  expect(refusal.status).toBe(401);
  expect(await refusal.json()).toEqual({ error: "denied" });
  expect(refusal.headers.get("Access-Control-Allow-Origin")).toBe(origin);
  expect(refusal.headers.get("Cache-Control")).toBe("no-store");
  const other = await malformed("https://elsewhere.example.test");
  expect(other.status).toBe(401);
  expect(other.headers.has("Access-Control-Allow-Origin")).toBe(false);
});

test("the RP snapshot used by the HTTP action owns the issued challenge", async () => {
  const t = backend();
  const mutation = mutationHandler(mutations.begin);
  const begin = mutation._handler;
  vi.spyOn(mutation, "_handler").mockImplementationOnce(async (ctx, args) => {
    vi.stubEnv("XENON_RP_ID", "another.example.test");
    try {
      return await begin(ctx, args);
    } finally {
      vi.stubEnv("XENON_RP_ID", rp);
    }
  });
  const options = await ok(post(t, "begin", { purpose: "register" }));
  expect(options.rp.id).toBe(rp);
  await ok(post(t, "finish", passkey()(options.challenge)));
});

test("an explicit admission 429 leaves finish usable in the next window", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("XENON_REQUESTS_PER_MINUTE", "1");
  const t = backend();
  const { challenge, user } = await ok(post(t, "begin", { purpose: "register" }));
  const proof = passkey()(challenge);
  expect((await post(t, "finish", proof)).status).toBe(429);
  vi.setSystemTime(Date.now() + 60_000);
  expect((await ok(post(t, "finish", proof))).accountId).toBe(user.id);
});
