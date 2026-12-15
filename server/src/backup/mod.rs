// Scheduled, encrypted backups of the whole database, written into a folder
// on the host (the `xenon-backup` volume). Copying the files elsewhere is the
// operator's business; the server talks to no storage provider.
//
//   database   PostgreSQL catalog, dump, script and restore operations
//   scheduler  the cron schedule, missed-run catch-up, retry
//   cli        the `backup-now` / `list-backups` / `restore-backup` commands
//   status     the read-only `GET /api/xenon/v1/backups` for the dashboard
//
// See docs/deployment.md, "Backups".
use std::fs;
use std::path::Path;

pub mod cli;
pub mod files;
pub mod pipeline;
pub mod scheduler;
pub mod status;

/// Startup check when backups are enabled: the folder exists and the server
/// can write to it. Fails with what to fix instead of letting the first
/// scheduled run find out at 03:00.
pub fn check_dir_writable(dir: &Path) -> anyhow::Result<()> {
    let probe = dir.join(format!(".xenonsync-write-test-{}", std::process::id()));
    let result = fs::write(&probe, b"ok")
        .and_then(|()| fs::remove_file(&probe))
        .and_then(|()| files::Format::Postgres.sync_directory(dir));
    result.map_err(|e| {
        anyhow::anyhow!(
            "BACKUP_DIR {} is not writable or cannot be synced ({e}). Mount a volume there that the server user (uid 10001) can write to, or set BACKUP_ENABLED=false",
            dir.display()
        )
    })
}
