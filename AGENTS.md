# Agent instructions

Before editing anything, read and apply the
[working agreement](https://github.com/MaudeCode/.github/blob/main/REPOSITORIES.md#agent-instructions). This file adds
only what is local to this repository. A change to a shared rule goes to that page, not here.

**Tracker.** Kanvil project `XSYNC`. Scopes:
- `server`: the Rust sync API and WebSocket server, its migrations and SQLx cache (`server/`), and the managed Convex account backend (`hosted/`)
- `extension`: the Manifest V3 browser extension, the sync client (`extension/`)
- `web`: the React dashboard (`web/`)
- `tooling`: CI, release, scripts, Compose files and agent documentation (`.github/`, `docker-compose*.yml`, root files)

**Product scope.** Only Xenon Sync clients, servers and releases are supported.
Use published Xenon Sync releases for examples and upgrade paths. Keep the
changelog specific to Xenon Sync. Preserve required copyright notices.
After the first deployment, treat shipped migrations as append-only.

**Encryption exception.** Xenon Sync is end-to-end encrypted: the server stores operation payloads, rulesets and
wrapped keys as opaque ciphertext and never holds a key that opens them. The working agreement's server-owned state
rule therefore stops at the ciphertext. Whatever must be computed from encrypted content (key derivation, encryption and
decryption, applying operations to the browser, ruleset matching, the dashboard's Vault view) stays in the clients;
where both clients compute the same thing, they must agree. [`docs/encryption.md`](docs/encryption.md) owns that model and
[`docs/protocol.md`](docs/protocol.md) owns the wire format and endpoints; both are normative. Read them before changing
sync behavior, and update them in the same change as the code.

**Validation.** [`CONTRIBUTING.md`](CONTRIBUTING.md) holds the setup and the exact commands CI runs for each directory.
[`docs/testing.md`](docs/testing.md) says where each suite lives: server integration tests on a disposable PostgreSQL,
the extension and dashboard checks, and the cross-client crypto fixtures.
