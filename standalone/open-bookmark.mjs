// Opens an encrypted bookmark the server returned, as a client would, with the
// synthetic account key of the cross-client fixture it came from
// (web/src/vault/fixtures/extension-vectors.json, docs/testing.md). Exits 1
// unless it decrypts to the fixture's bookmark. Run by standalone/check.sh:
//
//   node standalone/open-bookmark.mjs '<operation JSON from the server>'
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const require = createRequire(join(root, "web", "package.json"));
const { xchacha20poly1305 } = await import(require.resolve("@noble/ciphers/chacha.js"));
const vectors = require("./src/vault/fixtures/extension-vectors.json");

const b64 = (text) => Buffer.from(text, "base64url");
const { objectType, objectId, operationType, payload } = JSON.parse(process.argv[2]);
const ikm = await crypto.subtle.importKey("raw", b64(vectors.akB64), "HKDF", false, ["deriveBits"]);
const info = new TextEncoder().encode(`xenonsync-sdek-v${payload.keyVersion}`);
const sdek = new Uint8Array(
  await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info }, ikm, 256),
);
const aad = new TextEncoder().encode(JSON.stringify([objectType, objectId, operationType]));
const plaintext = JSON.parse(
  new TextDecoder().decode(xchacha20poly1305(sdek, b64(payload.nonce), aad).decrypt(b64(payload.ciphertext))),
);
if (JSON.stringify(plaintext) !== JSON.stringify(vectors.bookmark.plaintext)) {
  console.error(`opened another bookmark: ${JSON.stringify(plaintext)}`);
  process.exit(1);
}
console.log(JSON.stringify(plaintext));
