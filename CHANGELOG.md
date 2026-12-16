# Xenon Sync changelog

## Unreleased

The desktop extension, dashboard and server now use the Xenon Sync name.

- The web dashboard now uses `@xenonbrowser/design` with shadcn/ui components, an inset viewport-locked sidebar with an account menu, light/dark themes, a `⌘K` command palette, TanStack Router/Query/Table/Virtual, Zod API validation, and a standalone static design bundle (`design:static`) verified offline under production CSP (`design:check`).
- A single self-hosted server can now use SQLite on local persistent disk. Initialize it explicitly with `init-sqlite`. PostgreSQL remains the Compose default. Each backend lists and restores its own encrypted backups. SQLite requires an independent record of erasures, revocations and retired credentials before serving a restore. Large SQLite snapshots are stored in checked parts.
- The extension resynchronizes from a snapshot after a SQLite restore, even if the server reuses a cursor number. Bookmark restores and deletions in one batch now respect their order on both databases.
- Enrolled devices can replicate encrypted changes through Convex subscriptions and recover from compacted cursors. Hosted Send Tab holds one encrypted frame per active listener for up to 30 seconds. Public enrollment remains closed by default.
- A move no longer brings an encrypted bookmark back into a custom server snapshot after a winning delete.
- The separate hosted account backend supports email-free passkey sign-in. Registration defaults to closed. Self-hosted accounts are unchanged.
- Hosted accounts can attach an optional verified email address to find and sign in to the same passkey account on another device. The service keeps only a keyed fingerprint of the address, sends six-digit codes through Resend and keeps email off until an operator configures lookup keys and a sender.
- Send Tab and device presence now exclude closed and expired connections. Reconnecting discards tabs still buffered on the previous socket.
- Concurrent uploads from different devices now share one account quota check at a time. A retry of a committed upload still succeeds as a duplicate when the account is full.
- Prebuilt deployments now use the `ghcr.io/xenonbrowser` image namespace. The installation guide covers building from source until both packages are public.
- Xenon Sync is now licensed under GPL-3.0-only, matching the Xenon browser. The server image, dashboard and extension include `NOTICE.md` alongside `LICENSE`.
- Devices and Restore points keep their action columns reachable on narrow screens and label them for screen readers. Ruleset verdicts and closed-registration notices use live status messages.
- The server's dependencies are current, which clears every RustSec advisory it previously carried as an exception. The server image now builds on Debian 13 (trixie). The password hashing and backup encryption algorithms are unchanged.
- With PostgreSQL or SQLite, snapshots and restore points can be kept in a local directory (`FILE_STORAGE=filesystem`) or an S3-compatible bucket (`FILE_STORAGE=s3`) instead of the database. The server checks the store at startup and refuses a missing setting, a setting of another provider or a directory other users can read. SQLite migration 3 rebuilds the snapshot and restore point tables once and copies their rows unchanged. See "File storage" in docs/deployment.md, which also covers backing up and restoring the files.
- Snapshots and restore points now go through one file storage interface. `FILE_STORAGE` selects the provider and `database`, the default and only one so far, keeps the bytes in PostgreSQL as before. Migration 2 adds file references without rewriting stored data. Reads check a restore point's recorded length, and the SHA-256 of every snapshot and restore point written from this release on. Missing or altered bytes answer `500`. Rows written earlier have no digest and are served as stored. A backup taken before this migration restores only with the release that wrote it.
- Fresh PostgreSQL installs use a single migration. Recreate pre-release development fixtures in a new database. Backups use the `xenonsync-backup-v2-` filename prefix. Update any copy filters. Restore checks the backup and target schema against the server before replacing data.
