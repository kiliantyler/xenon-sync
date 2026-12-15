//! One process per persistent database. A single SQLx connection serializes
//! callers. BEGIN IMMEDIATE also takes the SQLite write lock before any
//! read/modify/write decision, with a bounded wait for other local writers.
use crate::{config::Config, error::AppResult, files::Files};
use anyhow::{ensure, Context};
use sqlx::{
    sqlite::{SqliteConnectOptions, SqlitePoolOptions, SqliteSynchronous},
    SqlitePool,
};
use std::{fs::File, path::Path, sync::Arc, time::Duration};

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./sqlite-migrations");
const APPLICATION_ID: i64 = 1481529678;

#[derive(Clone)]
pub struct Database {
    pub(super) pool: SqlitePool,
    pub(super) files: Files,
    lease: Arc<std::sync::Mutex<Option<File>>>,
}

pub(crate) fn path(url: &str) -> anyhow::Result<Option<&Path>> {
    if url.starts_with("postgres://") || url.starts_with("postgresql://") {
        return Ok(None);
    }
    let raw = url
        .strip_prefix("sqlite://")
        .context("DATABASE_URL must use postgres://, postgresql:// or sqlite:///")?;
    let path = Path::new(raw);
    ensure!(
        path.is_absolute()
            && path.file_name().is_some()
            && !raw.starts_with("//")
            && !raw.contains(['?', '#', '%', '\0'])
            && !raw.ends_with('/'),
        "SQLite needs an absolute local filename without URL options"
    );
    Ok(Some(path))
}

pub async fn initialize(config: &Config) -> anyhow::Result<()> {
    let path = path(&config.database_url)?.context("init-sqlite requires a SQLite DATABASE_URL")?;
    let db = open(path, true).await?;
    db.migrate().await?;
    db.close().await;
    Ok(())
}

pub(super) async fn open(path: &Path, create: bool) -> anyhow::Result<Database> {
    let mut options = File::options();
    options.read(true).write(true).create_new(create);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options
        .open(path)
        .context("cannot open SQLite database (use init-sqlite only for a new installation)")?;
    ensure!(file.metadata()?.is_file(), "SQLite requires a regular file");
    let path = path.canonicalize()?;
    let lease = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path.with_added_extension("lock"))?;
    lease
        .try_lock()
        .context("another instance owns this SQLite database")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        ensure!(
            file.metadata()?.nlink() == 1,
            "SQLite does not support hard-linked databases"
        );
    }
    drop(file);
    let opts = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(false)
        .foreign_keys(true)
        .busy_timeout(Duration::from_secs(2))
        .synchronous(SqliteSynchronous::Full)
        .pragma("trusted_schema", "OFF");
    let pool = SqlitePoolOptions::new()
        .max_connections(1)
        .min_connections(1)
        .max_lifetime(None)
        .idle_timeout(None)
        .acquire_timeout(Duration::from_secs(5))
        .connect_with(opts)
        .await?;
    if !create {
        verify(&mut *pool.acquire().await?).await?;
    }
    let mode: String = sqlx::query_scalar("PRAGMA journal_mode=WAL")
        .fetch_one(&pool)
        .await?;
    ensure!(mode == "wal", "SQLite volume does not support WAL");
    Ok(Database {
        pool,
        files: Files::Database,
        lease: Arc::new(std::sync::Mutex::new(Some(lease))),
    })
}

async fn verify(conn: &mut sqlx::SqliteConnection) -> anyhow::Result<()> {
    let id: i64 = sqlx::query_scalar("PRAGMA application_id")
        .fetch_one(&mut *conn)
        .await?;
    ensure!(
        id == APPLICATION_ID,
        "not an initialized Xenon Sync database"
    );
    let history: Vec<(i64, Vec<u8>, bool)> =
        sqlx::query_as("SELECT version,checksum,success FROM _sqlx_migrations ORDER BY version")
            .fetch_all(&mut *conn)
            .await?;
    ensure!(
        !history.is_empty()
            && history.len() <= MIGRATOR.iter().count()
            && history
                .iter()
                .zip(MIGRATOR.iter())
                .all(|((version, checksum, ok), m)| *ok
                    && *version == m.version
                    && checksum.as_slice() == m.checksum.as_ref()),
        "incompatible SQLite migration history"
    );
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' AND
         name <> '_sqlx_migrations'",
    )
    .fetch_all(&mut *conn)
    .await?;
    ensure!(
        tables.len() == dump::TABLES.len()
            && tables
                .iter()
                .all(|name| dump::TABLES.contains(&name.as_str())),
        "incompatible SQLite tables"
    );
    let check: String = sqlx::query_scalar("PRAGMA integrity_check")
        .fetch_one(&mut *conn)
        .await?;
    ensure!(check == "ok", "SQLite integrity check failed");
    ensure!(
        sqlx::query("PRAGMA foreign_key_check")
            .fetch_optional(&mut *conn)
            .await?
            .is_none(),
        "SQLite foreign key check failed"
    );
    Ok(())
}

impl Database {
    pub async fn migrate(&self) -> anyhow::Result<()> {
        MIGRATOR.run(&self.pool).await?;
        verify(&mut *self.pool.acquire().await?).await
    }
    pub async fn close(&self) {
        self.pool.close().await;
        // A stopped router may still hold clones. None can acquire from
        // this closed pool, so the next instance can safely take the lease.
        self.lease.lock().unwrap().take();
    }
    pub(crate) async fn ping(&self) -> AppResult<()> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }
}

// Compile the shared transactions against concrete SQLx types. Only
// statements whose syntax or locking differs need a dialect choice.
macro_rules! dialect {
    ($pg:expr, $sqlite:expr $(,)?) => {
        $sqlite
    };
}
type Engine = sqlx::Sqlite;
const BEGIN_WRITE: &str = "BEGIN IMMEDIATE";
#[path = "../access.rs"]
mod access;
#[path = "../accounts.rs"]
mod accounts;
#[path = "../cleanup.rs"]
mod cleanup;
mod compaction;
#[path = "../devices.rs"]
mod devices;
mod dump;
mod expire;
mod files;
#[path = "../requests.rs"]
mod requests;
#[path = "../restore_points.rs"]
mod restore_points;
#[path = "../rulesets.rs"]
mod rulesets;
#[path = "../snapshot.rs"]
mod snapshot;
#[path = "../stats.rs"]
mod stats;
mod sync;
pub(super) use dump::restore;
#[path = "../backups.rs"]
mod backup_jobs;

#[path = "../download.rs"]
mod download;
use super::receipt;

#[path = "../compact.rs"]
mod compact;
