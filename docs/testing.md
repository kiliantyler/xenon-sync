# Testing

Where each test suite lives and how to run it. Setup and the full command list CI runs are in
[CONTRIBUTING.md](../CONTRIBUTING.md); this page points into it.

## Server (`server/`)

Integration tests are in `server/tests/`, one file per flow, with shared helpers in `server/tests/common/`. `cargo test
--locked` runs each test in its own throwaway database, so it needs a PostgreSQL 16 role that can create databases and
`DATABASE_URL` set. See [Server](../CONTRIBUTING.md#server) for starting a disposable PostgreSQL and applying the schema,
and [The SQLx offline cache](../CONTRIBUTING.md#the-sqlx-offline-cache) for the check the image build runs. Queries in
`server/tests/` use the live database and are not cached.

CI uses [cargo-nextest](https://nexte.st/) to run unit and integration tests across binaries in parallel.
It verifies the pinned Linux archive before installation and runs doctests separately. To reproduce that
split in `server/` with the version pinned in [CI](../.github/workflows/ci.yml), run
`cargo nextest run --locked` followed by `cargo test --locked --doc`. The regular local command
`cargo test --locked` still works without nextest. The per-test duration check only applies to Vitest.

## Extension (`extension/`) and dashboard (`web/`)

Unit tests sit beside the code as `*.test.ts` and run with `pnpm test` (Vitest). Each client also runs `pnpm run
typecheck` and `pnpm run build`, and `pnpm lint` and `pnpm fmt:check` at the repository root check both; see [Extension](../CONTRIBUTING.md#extension) and
[Web dashboard](../CONTRIBUTING.md#web-dashboard). The translation tests in both clients fail when a language's keys,
placeholders or plural forms differ from English ([Translations](../CONTRIBUTING.md#translations)).

`pnpm run test:e2e` in `extension/` drives the built extension in two throwaway browser profiles against a local Compose
stack of its own. CI does not run it; the steps are in [Extension](../CONTRIBUTING.md#extension).

## Test checks

The pre-push hook and CI use the same [shared test rules](https://github.com/MaudeCode/.github/blob/main/CI.md#test-checks).
From the repository root, set `suite` to `extension`, `web` or `server` and run
`pnpm exec maudecode-ci rules --config ".github/test-rules/$suite.json"`.
The extension includes both browsers and the local end-to-end test sources.
The Rust check covers integration tests under `server/tests` and flags
both imported and qualified `sleep(...)` calls.
Each baseline records matches already present when the check was introduced.
After removing one, run the same command with `--update` to lower its count.

- For waits and elapsed-time assertions, await the event or assert the work performed.
  Use Vitest fake timers for controlled time and restore them after each test.
- Restore original property descriptors after replacing built-ins. Avoid test retries.
- For an oversized test, split independent behavior or test it at a cheaper boundary.

The client CI jobs check each Vitest case against the 30-second budget in
[`.github/test-durations.json`](../.github/test-durations.json). Each job writes
one JUnit report from its normal run. Empty and missing reports fail. To reproduce
from the root, choose the client and run:

```bash
suite=extension  # or web
report=$(mktemp)
pnpm --dir "$suite" test --reporter=default --reporter=junit --outputFile.junit="$report" &&
  pnpm exec maudecode-ci test-durations --config .github/test-durations.json "$report"
```

A release that needs fresh checks on a commit from before the first test-rule
configuration runs the selected suites without the later rules and budgets.
CI checks the selected commit’s history. Removing a configuration from a
newer revision fails the check.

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
