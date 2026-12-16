// WebAuthn ceremonies for the account portal, using the browser's own JSON
// conversions. The private key never leaves the authenticator.
import { LocalizedError } from "@/i18n/localized-error";

type Json = Record<string, unknown>;

function supported() {
  return (
    typeof PublicKeyCredential !== "undefined" &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === "function" &&
    typeof PublicKeyCredential.parseRequestOptionsFromJSON === "function"
  );
}

async function ceremony(run: () => Promise<Credential | null>): Promise<Json> {
  if (!supported() || !navigator.credentials) throw new LocalizedError("hosted.errors.passkeyUnsupported");
  let credential: Credential | null;
  try {
    credential = await run();
  } catch (err) {
    const name = (err as { name?: unknown } | null)?.name;
    if (name === "InvalidStateError") throw new LocalizedError("hosted.errors.passkeyExists");
    throw new LocalizedError("hosted.errors.passkeyCancelled");
  }
  if (!(credential instanceof PublicKeyCredential)) throw new LocalizedError("hosted.errors.passkeyCancelled");
  return credential.toJSON() as unknown as Json;
}

/** Creates a discoverable passkey from the service's registration options. */
export function createPasskey(options: Json): Promise<Json> {
  return ceremony(() =>
    navigator.credentials.create({
      publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(
        options as unknown as PublicKeyCredentialCreationOptionsJSON,
      ),
    }),
  );
}

/** Signs a sign-in challenge with any passkey for this site, on this device or a phone. */
export function getPasskey(options: Json): Promise<Json> {
  return ceremony(() =>
    navigator.credentials.get({
      publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(
        options as unknown as PublicKeyCredentialRequestOptionsJSON,
      ),
    }),
  );
}
