import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import vectors from "../../web/src/vault/fixtures/protocol-v1.json";
import { convexTest } from "convex-test";
import { beforeEach, afterEach, expect, vi } from "vitest";
import schema from "../convex/schema";
import fixture from "./relying-party.json";

export const backend = () => convexTest(schema, import.meta.glob("../convex/**/*.ts", { exhaustive: true }));
export type Backend = ReturnType<typeof backend>;

beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("XENON_")) vi.stubEnv(name, undefined);
  }
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

export function trace(name: string): {
  limit: number;
  steps: Array<{
    action: string;
    expect: unknown;
    as?: string;
    op?: string;
    abort?: boolean;
    loseReply?: boolean;
    generation?: number;
  }>;
} {
  const row = vectors.traces.find((t) => t.name === name);
  if (vectors.schema !== 1 || !row) throw Error("Missing protocol trace");
  return row;
}

export function stored(t: Backend) {
  return t.run(async ({ db }) =>
    Promise.all([
      db.system.query("_scheduled_functions").take(10),
      ...Object.keys(schema.tables).map((table) => db.query(table as keyof typeof schema.tables).take(10)),
    ]),
  );
}

export const origin = fixture.webOrigin;
export const rp = new URL(origin).hostname;
export const hash = (data: string | Buffer) => createHash("sha256").update(data).digest();
export const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

export function post(t: Backend, path: string, body: unknown, token?: string, headers: Record<string, string> = {}) {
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

export async function ok(request: Promise<Response>) {
  const response = await request;
  expect(response.status).toBe(200);
  return response.json();
}

// Synthetic ES256 authenticator. No browser, account, hardware or stored private key.
export function passkey(invalidPoint = false) {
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

export async function signup(t: Backend, respond = passkey()) {
  const start = await ok(post(t, "begin", { purpose: "register" }));
  const session = await ok(post(t, "finish", respond(start.challenge)));
  return {
    respond,
    expiresAt: session.expiresAt as number,
    accountId: session.accountId as string,
    token: session.token as string,
  };
}

// Spy on every registered mutation of a module, skipping its plain helpers.
export function handlers(module: Record<string, unknown>) {
  return Object.values(module)
    .filter((fn) => typeof fn === "function" && "isMutation" in fn)
    .map((fn) => vi.spyOn(fn as unknown as { _handler(ctx: unknown, args: unknown): unknown }, "_handler"));
}
