# Xenon Sync changelog

## Unreleased

The desktop extension, dashboard and server now use the Xenon Sync name.

- Prebuilt deployments now use the `ghcr.io/xenonbrowser` image namespace. The installation guide covers building from source until both packages are public.
- Xenon Sync is now licensed under GPL-3.0-only, matching the Xenon browser. The server image, dashboard and extension include `NOTICE.md` alongside `LICENSE`.
- Devices and Restore points keep their action columns reachable on narrow screens and label them for screen readers. Ruleset verdicts and closed-registration notices use live status messages.
- The server's dependencies are current, which clears every RustSec advisory it previously carried as an exception. The server image now builds on Debian 13 (trixie). Existing Xenon Sync passwords and backups continue to work.
