// Opens an encrypted bookmark the server returned, as a client would, with the
// synthetic account key of the cross-client fixture it came from
// (web/src/vault/fixtures/extension-vectors.json, docs/testing.md). Exits 1
// unless it decrypts to the fixture's bookmark. Run by standalone/check.sh:
//
//   node standalone/open-bookmark.mjs '<operation JSON from the server>'
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { open, unb64 } from "../conformance/envelope.mjs";

const vectors = JSON.parse(
  readFileSync(new URL("../web/src/vault/fixtures/extension-vectors.json", import.meta.url), "utf8"),
);
const { objectType, objectId, operationType, payload } = JSON.parse(process.argv[2]);
const plaintext = await open(unb64(vectors.akB64), [objectType, objectId, operationType], payload);
if (!isDeepStrictEqual(plaintext, vectors.bookmark.plaintext)) {
  console.error(`opened another bookmark: ${JSON.stringify(plaintext)}`);
  process.exit(1);
}
console.log(JSON.stringify(plaintext));
