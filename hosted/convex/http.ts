import { httpRouter } from "convex/server";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import {
  decodeAttestationObject,
  decodeClientDataJSON,
  isoBase64URL,
  isoCBOR,
  convertCOSEtoPKCS,
} from "@simplewebauthn/server/helpers";
import { internal } from "./_generated/api";
import { httpAction, type ActionCtx } from "./_generated/server";
import { challengeMs, digest, random, relyingParty, routes, sessionDigest, vaultPaths } from "./policy";
import { emailRoute } from "./email";
import { requestNames, tallyFrom } from "./metrics";
import { vaultRoute } from "./vault";

const http = httpRouter();
const algorithms = [-7]; // ES256
const base = "/api/xenon/v1/accounts/";
const id = /^[a-zA-Z0-9_-]{43}$/;
const denied = () => Response.json({ error: "denied" }, { status: 401 });

async function readBody(request: Request) {
  const reader = request.body?.getReader();
  if (!reader || request.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json")
    return null;
  const bytes = new Uint8Array(16384);
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.length > bytes.length) {
      await reader.cancel();
      return null;
    }
    bytes.set(value, size);
    size += value.length;
  }
  const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

// An added passkey reuses the account ID as its user handle, so discoverable
// sign-in with either passkey reaches the same account.
async function begin(
  ctx: ActionCtx,
  purpose: "register" | "login" | "add",
  rpID: string,
  add?: { accountId: string; session: string },
) {
  const accountId = purpose === "register" ? random() : add?.accountId;
  const challenge = random();
  const result = await ctx.runMutation(internal.accounts.begin, {
    purpose,
    digest: await digest(challenge),
    accountId,
    rpId: rpID,
    session: add?.session,
  });
  if (result === "denied") return denied();
  if (result !== "issued") return Response.json({ error: result }, { status: result === "closed" ? 403 : 409 });
  const options = { rpID, timeout: challengeMs, challenge: isoBase64URL.toBuffer(challenge) };
  return Response.json(
    accountId
      ? await generateRegistrationOptions({
          ...options,
          rpName: "Xenon Sync",
          userID: isoBase64URL.toBuffer(accountId),
          userName: accountId,
          userDisplayName: "Xenon Account",
          attestationType: "none",
          supportedAlgorithmIDs: algorithms,
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
        })
      : await generateAuthenticationOptions({ ...options, userVerification: "required" }),
  );
}

// With "none" attestation no signature covers the new key. Validate the
// ES256 point now and retain only the five public COSE parameters.
async function enrollmentKey(bytes: Uint8Array<ArrayBuffer>) {
  const key = isoCBOR.decodeFirst<Map<number, number | Uint8Array<ArrayBuffer>>>(bytes);
  const x = key.get(-2),
    y = key.get(-3);
  if (
    key.size !== 5 ||
    key.get(1) !== 2 ||
    key.get(3) !== -7 ||
    key.get(-1) !== 1 ||
    !(x instanceof Uint8Array) ||
    x.length !== 32 ||
    !(y instanceof Uint8Array) ||
    y.length !== 32
  ) {
    throw new Error("Invalid public key");
  }
  const encoded = isoCBOR.encode(key);
  await crypto.subtle.importKey("raw", convertCOSEtoPKCS(encoded), { name: "ECDSA", namedCurve: "P-256" }, false, [
    "verify",
  ]);
  return Uint8Array.from(encoded).buffer;
}

type RelyingParty = NonNullable<ReturnType<typeof relyingParty>>;

// Only digests and verified credential fields cross the HTTP action boundary.
async function finish(
  ctx: ActionCtx,
  response: RegistrationResponseJSON | AuthenticationResponseJSON,
  rp: RelyingParty,
) {
  const { id: rawId } = response;
  if (
    typeof rawId !== "string" ||
    !rawId.length ||
    rawId.length > 1364 ||
    isoBase64URL.fromBuffer(isoBase64URL.toBuffer(rawId)) !== rawId
  )
    return denied();
  const { challenge } = decodeClientDataJSON(response.response.clientDataJSON);
  if (typeof challenge !== "string" || !id.test(challenge)) return denied();
  const credentialHash = await digest(rawId);
  const pending = await ctx.runMutation(internal.accounts.consume, {
    digest: await digest(challenge),
    credentialHash,
    rpId: rp.id,
  });
  if (!pending) return denied();
  const { accountId, purpose, expiresAt, key, session } = pending;
  const expected = {
    expectedChallenge: challenge,
    expectedOrigin: rp.origin,
    expectedRPID: rp.id,
    requireUserVerification: true,
  };
  let publicKey: ArrayBuffer;
  let counter: number;
  if (purpose !== "login") {
    const registration = response as RegistrationResponseJSON;
    if (registration.clientExtensionResults?.credProps?.rk === false) return denied();
    const attestation = decodeAttestationObject(isoBase64URL.toBuffer(registration.response.attestationObject));
    if (attestation.get("fmt") !== "none") return denied();
    const result = await verifyRegistrationResponse({
      ...expected,
      response: registration,
      supportedAlgorithmIDs: algorithms,
    });
    if (!result.verified || result.registrationInfo.credential.id !== rawId) return denied();
    const verified = result.registrationInfo.credential;
    publicKey = await enrollmentKey(verified.publicKey);
    counter = verified.counter;
  } else {
    const assertion = response as AuthenticationResponseJSON;
    if (!key || assertion.response.userHandle !== accountId) return denied();
    publicKey = key.publicKey;
    const result = await verifyAuthenticationResponse({
      ...expected,
      response: assertion,
      credential: { id: rawId, publicKey: new Uint8Array(publicKey), counter: key.counter },
    });
    if (!result.verified) return denied();
    counter = result.authenticationInfo.newCounter;
  }
  const token = random();
  const expiry = await ctx.runMutation(internal.accounts.complete, {
    purpose,
    accountId,
    expiresAt,
    rpId: rp.id,
    credentialHash,
    publicKey,
    counter,
    digest: await sessionDigest(accountId, token),
    session,
  });
  if (expiry === "capacity" || expiry === "passkey_limit") return Response.json({ error: expiry }, { status: 409 });
  if (expiry === "denied") return denied();
  // Adding a passkey opens no session: the one that asked stays in use.
  if (expiry === "added") return Response.json({});
  return Response.json({ accountId, token, scope: "manage", expiresAt: expiry });
}

// Admission counts each window it fills itself. Every admitted request
// counts once, by route, status class and handling time, never by caller.
async function handle(ctx: ActionCtx, request: Request, path: string, rp: RelyingParty) {
  if (!(await ctx.runMutation(internal.accounts.admit, {})))
    return Response.json({ error: "limited" }, { status: 429 });
  const started = Date.now();
  const response = await route(ctx, request, path, rp).catch(denied);
  await tallyFrom(ctx, requestNames(path, response.status, Date.now() - started));
  return response;
}

async function route(ctx: ActionCtx, request: Request, path: string, rp: RelyingParty) {
  const body = await readBody(request);
  if (!body) return denied();
  if (path === "finish")
    return finish(ctx, body as unknown as RegistrationResponseJSON | AuthenticationResponseJSON, rp);
  const token = request.headers.get("Authorization")?.match(/^Bearer +([a-zA-Z0-9_-]{43})$/i)?.[1];
  if (path.startsWith("email/")) return (await emailRoute(ctx, path, body, token)) ?? denied();
  if (vaultPaths.includes(path)) return (await vaultRoute(ctx, path, body, token)) ?? denied();
  if (path.startsWith("passkeys/")) return (await passkeyRoute(ctx, path, body, token, rp)) ?? denied();
  if (Object.keys(body).length !== 1) return denied();
  if (path === "begin")
    return body.purpose === "register" || body.purpose === "login" ? begin(ctx, body.purpose, rp.id) : denied();
  if (!token || typeof body.accountId !== "string" || !id.test(body.accountId)) return denied();
  const result = await ctx.runMutation(internal.accounts.manage, {
    digest: await sessionDigest(body.accountId, token),
    logout: path === "logout",
  });
  return result ? Response.json(result) : denied();
}

// Passkey management for a fresh passkey session. Returns null for a refused request.
async function passkeyRoute(
  ctx: ActionCtx,
  path: string,
  body: Record<string, unknown>,
  token: string | undefined,
  rp: RelyingParty,
) {
  const { accountId, passkeyId, ...rest } = body;
  if (!token || typeof accountId !== "string" || !id.test(accountId) || Object.keys(rest).length) return null;
  const session = await sessionDigest(accountId, token);
  if (path === "passkeys/begin")
    return passkeyId === undefined ? begin(ctx, "add", rp.id, { accountId, session }) : null;
  if (typeof passkeyId !== "string" || passkeyId.length > 64) return null;
  const result = await ctx.runMutation(internal.accounts.removePasskey, { session, passkeyId });
  if (result === "last") return Response.json({ error: "last" }, { status: 409 });
  return result === "removed" ? Response.json({}) : null;
}

for (const path of routes) {
  for (const method of ["POST", "OPTIONS"] as const) {
    http.route({
      path: base + path,
      method,
      handler: httpAction(async (ctx, request) => {
        const rp = relyingParty();
        const incoming = request.headers.get("Origin");
        if (!rp || (incoming !== null && incoming !== rp.origin)) return denied();
        // Never expose parser or WebAuthn exceptions containing request data.
        const response =
          method === "OPTIONS"
            ? new Response(null, { status: 204 })
            : await handle(ctx, request, path, rp).catch(denied);
        response.headers.set("Access-Control-Allow-Origin", rp.origin);
        response.headers.set("Access-Control-Allow-Headers", "Authorization, Content-Type");
        response.headers.set("Access-Control-Allow-Methods", "POST");
        response.headers.set("Cache-Control", "no-store");
        return response;
      }),
    });
  }
}
export default http;
