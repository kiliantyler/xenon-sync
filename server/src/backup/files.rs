// Backup file names and the folder they live in.
//
//   xenonsync-backup-v2-20261113T030000Z.sql.zst.age              scheduled
//   xenonsync-backup-v2-20261113T030000Z-manual.sql.zst.age       `backup-now`
//   xenonsync-backup-v2-20261113T030000Z-prerestore.sql.zst.age   safety copy
//
// The folder is the only state the scheduler keeps, so nothing but a name
// that matches exactly is ever read, listed or deleted: foreign files and
// the operator's own copies stay where they are.
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use chrono::{DateTime, NaiveDateTime, Utc};

// Only files in the current format count for catch-up, restore and retention.
static PREFIX: LazyLock<String> = LazyLock::new(|| {
    format!(
        "xenonsync-backup-v{}-",
        crate::database::BACKUP_FORMAT_VERSION
    )
});
pub const SUFFIX: &str = ".sql.zst.age";
pub const PARTIAL_SUFFIX: &str = ".partial";

const TIMESTAMP_FORMAT: &str = "%Y%m%dT%H%M%SZ";
/// `20261113T030000Z`
const TIMESTAMP_LEN: usize = 16;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Written by the scheduler.
    Scheduled,
    /// Written by `backup-now`.
    Manual,
    /// Written by `restore-backup` before it replaced the data.
    PreRestore,
}

impl Kind {
    pub fn label(self) -> &'static str {
        match self {
            Kind::Scheduled => "scheduled",
            Kind::Manual => "manual",
            Kind::PreRestore => "prerestore",
        }
    }

    fn name_marker(self) -> &'static str {
        match self {
            Kind::Scheduled => "",
            Kind::Manual => "-manual",
            Kind::PreRestore => "-prerestore",
        }
    }
}

#[derive(Debug, Clone)]
pub struct BackupFile {
    pub name: String,
    pub path: PathBuf,
    pub created_at: DateTime<Utc>,
    pub kind: Kind,
    pub size: u64,
}

/// Each engine lists, restores and prunes only its own backups.
#[derive(Clone, Copy)]
pub enum Format {
    Postgres,
    Sqlite,
}

impl Format {
    pub fn for_database(url: &str) -> anyhow::Result<Self> {
        Ok(if crate::database::sqlite_path(url)?.is_some() {
            Self::Sqlite
        } else {
            Self::Postgres
        })
    }

    fn pattern(self) -> (&'static str, &'static str) {
        match self {
            Self::Postgres => (PREFIX.as_str(), SUFFIX),
            Self::Sqlite => ("xenonsync-sqlite-v1-", ".sqlite.zst.age"),
        }
    }

    pub fn file_name(self, created_at: DateTime<Utc>, kind: Kind) -> String {
        let (prefix, suffix) = self.pattern();
        format!(
            "{prefix}{}{}{suffix}",
            created_at.format(TIMESTAMP_FORMAT),
            kind.name_marker()
        )
    }
    fn parse(self, name: &str) -> Option<(DateTime<Utc>, Kind)> {
        let (prefix, suffix) = self.pattern();
        let rest = name.strip_prefix(prefix)?.strip_suffix(suffix)?;
        if rest.len() < TIMESTAMP_LEN || !rest.is_char_boundary(TIMESTAMP_LEN) {
            return None;
        }
        let (timestamp, marker) = rest.split_at(TIMESTAMP_LEN);
        let kind = match marker {
            "" => Kind::Scheduled,
            "-manual" => Kind::Manual,
            "-prerestore" => Kind::PreRestore,
            _ => return None,
        };
        let naive = NaiveDateTime::parse_from_str(timestamp, TIMESTAMP_FORMAT).ok()?;
        Some((naive.and_utc(), kind))
    }

    /// All backup files in `dir`, oldest first.
    pub fn list(self, dir: &Path) -> io::Result<Vec<BackupFile>> {
        let mut files = Vec::new();
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let Some(name) = entry.file_name().to_str().map(str::to_owned) else {
                continue;
            };
            let Some((created_at, kind)) = self.parse(&name) else {
                continue;
            };
            let metadata = entry.metadata()?;
            if !metadata.is_file() {
                continue;
            }
            files.push(BackupFile {
                path: entry.path(),
                name,
                created_at,
                kind,
                size: metadata.len(),
            });
        }
        files.sort_by(|a, b| {
            a.created_at
                .cmp(&b.created_at)
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(files)
    }

    /// Call only under the format's backup lock. Leave other engines,
    /// unrelated files, symlinks and completed backups alone.
    pub(crate) fn remove_partials(self, dir: &Path) -> io::Result<usize> {
        let mut removed = 0;
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(base) = name.to_str().and_then(|n| n.strip_suffix(PARTIAL_SUFFIX)) else {
                continue;
            };
            if self.parse(base).is_some() && entry.file_type()?.is_file() {
                fs::remove_file(entry.path())?;
                removed += 1;
            }
        }
        Ok(removed)
    }

    pub fn prune(self, dir: &Path, keep_last: usize) -> io::Result<Vec<String>> {
        let files = self.list(dir)?;
        let mut removed = Vec::new();
        for file in select_prune(&files, keep_last) {
            fs::remove_file(&file.path)?;
            removed.push(file.name.clone());
        }
        Ok(removed)
    }
}

pub fn file_name(created_at: DateTime<Utc>, kind: Kind) -> String {
    Format::Postgres.file_name(created_at, kind)
}
pub fn parse_file_name(name: &str) -> Option<(DateTime<Utc>, Kind)> {
    Format::Postgres.parse(name)
}
pub fn list(dir: &Path) -> io::Result<Vec<BackupFile>> {
    Format::Postgres.list(dir)
}

/// The file `restore-backup` uses when none is named: the newest scheduled
/// or manual one. A safety copy is only ever restored by naming it.
pub fn newest_restorable(files: &[BackupFile]) -> Option<&BackupFile> {
    files.iter().rfind(|f| f.kind != Kind::PreRestore)
}

pub fn newest_scheduled(files: &[BackupFile]) -> Option<&BackupFile> {
    files.iter().rfind(|f| f.kind == Kind::Scheduled)
}

/// Which files to delete: the scheduled ones beyond the newest `keep_last`.
/// Manual backups and safety copies are never pruned: the operator made them
/// on purpose and removes them by hand, and they must not push scheduled
/// backups (which the missed-run check relies on) out of the folder. `files`
/// is oldest first, as [`list`] returns it.
pub fn select_prune(files: &[BackupFile], keep_last: usize) -> Vec<&BackupFile> {
    files
        .iter()
        .rev()
        .filter(|f| f.kind == Kind::Scheduled)
        .skip(keep_last)
        .collect()
}

/// Deletes the files [`select_prune`] picks. Returns the names removed.
pub fn prune(dir: &Path, keep_last: usize) -> io::Result<Vec<String>> {
    Format::Postgres.prune(dir, keep_last)
}

impl Format {
    /// Create exclusively so a failed open never removes another writer's file.
    /// Both dump formats keep the final name invisible until publication.
    pub(crate) fn write_partial<T>(
        self,
        path: &Path,
        target: &Path,
        write: impl FnOnce(fs::File) -> anyhow::Result<T>,
    ) -> anyhow::Result<T> {
        use anyhow::Context;

        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options
            .open(path)
            .with_context(|| format!("could not create {}", path.display()))?;
        let result = write(file).and_then(|value| {
            fs::rename(path, target)
                .with_context(|| format!("could not publish {}", target.display()))?;
            Ok(value)
        });
        if result.is_err() {
            if let Err(error) = fs::remove_file(path) {
                tracing::warn!(%error, "backup: could not remove partial file");
            }
        } else if let Some(parent) = target.parent() {
            // Only a successfully renamed target belongs to this run. If the
            // directory cannot be synced, keep it out of scheduler discovery.
            if let Err(error) = self.sync_directory(parent) {
                if let Err(remove) = fs::remove_file(target) {
                    tracing::error!(%remove, "backup: could not remove unsynced publication");
                }
                return Err(error).context("could not sync the backup directory");
            }
        }
        result
    }

    /// SQLite requires durable safety copies on every host. Preserve the
    /// existing non-Unix PostgreSQL behavior where directory handles are
    /// unavailable.
    pub(crate) fn sync_directory(self, dir: &Path) -> io::Result<()> {
        if cfg!(unix) || matches!(self, Self::Sqlite) {
            fs::File::open(dir)?.sync_all()?;
        }
        Ok(())
    }
}

/// Resolves the `<file>` argument of `restore-backup`: a bare name is looked
/// up in `dir`, anything with a path separator is used as given.
pub fn resolve_argument(dir: &Path, argument: &str) -> PathBuf {
    if argument.contains('/') || argument.contains(std::path::MAIN_SEPARATOR) {
        PathBuf::from(argument)
    } else {
        dir.join(argument)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;

    fn at(h: u32, m: u32, s: u32) -> DateTime<Utc> {
        Utc.with_ymd_and_hms(2026, 11, 13, h, m, s).unwrap()
    }

    fn file(created_at: DateTime<Utc>, kind: Kind) -> BackupFile {
        let name = file_name(created_at, kind);
        BackupFile {
            path: PathBuf::from(&name),
            name,
            created_at,
            kind,
            size: 1,
        }
    }

    #[test]
    fn names_round_trip() {
        for kind in [Kind::Scheduled, Kind::Manual, Kind::PreRestore] {
            let name = file_name(at(3, 0, 7), kind);
            assert_eq!(parse_file_name(&name), Some((at(3, 0, 7), kind)), "{name}");
        }
        assert_eq!(
            file_name(at(3, 0, 0), Kind::Scheduled),
            "xenonsync-backup-v2-20261113T030000Z.sql.zst.age"
        );
    }

    #[test]
    fn foreign_and_partial_names_are_not_backups() {
        for name in [
            "notes.txt",
            "xenonsync-backup-v2-20261113T030000Z.sql.zst.age.partial",
            "xenonsync-backup-v2-20261113T030000Z.sql.zst",
            "xenonsync-backup-v2-20261113T030000Z-other.sql.zst.age",
            "xenonsync-backup-v2-2026-11-13.sql.zst.age",
            "xenonsync-backup-v2-20261313T030000Z.sql.zst.age",
            "xenonsync-backup-v2-.sql.zst.age",
            "xenonsync-backup-v2-éééééééééééééééé.sql.zst.age",
            "other-backup-20261113T030000Z.sql.zst.age",
        ] {
            assert_eq!(parse_file_name(name), None, "{name}");
        }
    }

    #[test]
    fn prune_only_counts_and_removes_scheduled_backups() {
        let files = vec![
            file(at(1, 0, 0), Kind::PreRestore),
            file(at(2, 0, 0), Kind::PreRestore),
            file(at(3, 0, 0), Kind::Scheduled),
            file(at(4, 0, 0), Kind::Scheduled),
            file(at(5, 0, 0), Kind::Manual),
            file(at(6, 0, 0), Kind::Scheduled),
            file(at(7, 0, 0), Kind::Manual),
            file(at(8, 0, 0), Kind::Manual),
        ];
        let doomed: Vec<_> = select_prune(&files, 2)
            .into_iter()
            .map(|f| f.name.as_str())
            .collect();
        // The newest two scheduled (04:00, 06:00) stay; manual backups and
        // safety copies are never pruned and don't count.
        assert_eq!(doomed, vec![file_name(at(3, 0, 0), Kind::Scheduled)]);
    }

    #[test]
    fn prune_does_nothing_within_the_limit() {
        let files = vec![
            file(at(1, 0, 0), Kind::Scheduled),
            file(at(2, 0, 0), Kind::Manual),
        ];
        assert!(select_prune(&files, 2).is_empty());
        assert!(select_prune(&files, 7).is_empty());
    }

    #[test]
    fn default_restore_target_skips_safety_copies() {
        let files = vec![
            file(at(1, 0, 0), Kind::Scheduled),
            file(at(2, 0, 0), Kind::Manual),
            file(at(3, 0, 0), Kind::PreRestore),
        ];
        assert_eq!(newest_restorable(&files).unwrap().kind, Kind::Manual);
        assert_eq!(newest_scheduled(&files).unwrap().created_at, at(1, 0, 0));
        assert!(newest_restorable(&files[2..]).is_none());
    }

    #[test]
    fn arguments_resolve_inside_the_backup_folder_unless_a_path() {
        let dir = Path::new("/backups");
        assert_eq!(
            resolve_argument(dir, "a.sql.zst.age"),
            PathBuf::from("/backups/a.sql.zst.age")
        );
        assert_eq!(
            resolve_argument(dir, "/elsewhere/a.sql.zst.age"),
            PathBuf::from("/elsewhere/a.sql.zst.age")
        );
        assert_eq!(
            resolve_argument(dir, "./a.sql.zst.age"),
            PathBuf::from("./a.sql.zst.age")
        );
    }
}
