# Testing

Where each test suite lives and how to run it. Setup and the full command list CI runs are in
[CONTRIBUTING.md](../CONTRIBUTING.md); this page points into it.

## Server (`server/`)

Integration tests are in `server/tests/`, one file per flow, with shared helpers in `server/tests/common/`. `cargo test
--locked` runs each test in its own throwaway database, so it needs a PostgreSQL 16 role that can create databases and
`DATABASE_URL` set. See [Server](../CONTRIBUTING.md#server) for starting a disposable PostgreSQL and applying the schema,
and [The SQLx offline cache](../CONTRIBUTING.md#the-sqlx-offline-cache) for the check the image build runs. Queries in
`server/tests/` use the live database and are not cached.

## Extension (`extension/`) and dashboard (`web/`)

Unit tests sit beside the code as `*.test.ts` and run with `pnpm test` (Vitest). Each client also runs `pnpm run
typecheck` and `pnpm run build`, and `pnpm lint` and `pnpm fmt:check` at the repository root check both; see [Extension](../CONTRIBUTING.md#extension) and
[Web dashboard](../CONTRIBUTING.md#web-dashboard). The translation tests in both clients fail when a language's keys,
placeholders or plural forms differ from English ([Translations](../CONTRIBUTING.md#translations)).

`pnpm run test:e2e` in `extension/` drives the built extension in two throwaway browser profiles against a local Compose
stack of its own. CI does not run it; the steps are in [Extension](../CONTRIBUTING.md#extension).

## Cross-client crypto fixtures

Both clients must derive, encrypt and match exactly as [encryption.md](encryption.md) specifies, so these fixtures pin
one client's real output and test the other against it:

| Fixture | Produced by | Tested in |
| --- | --- | --- |
| `web/src/vault/fixtures/extension-vectors.json` | the extension's `encryptWithSdek` / `encryptBytesWithSdek` | `web/src/crypto/*.test.ts`, `web/src/vault/decode.test.ts`, `web/src/rulesets/*.test.ts` |
| `rulesets/fixtures/ruleset-vector.json` in `web/src/` and `extension/src/` | the dashboard's `encryptRuleset` | `web/src/rulesets/vector.test.ts`, `extension/src/rulesets/fetch.test.ts` |
| `rulesets/fixtures/matcher-vectors.json` in `web/src/` and `extension/src/` | shared matcher cases both clients must agree on | `web/src/rulesets/match.test.ts`, `extension/src/rulesets/match.test.ts` |

Each fixture's `_comment` says how it was produced. Change a fixture only together with the encryption or matching
behavior it pins, and keep the web and extension copies identical.
