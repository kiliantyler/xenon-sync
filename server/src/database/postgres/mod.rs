use std::time::Duration;

use sqlx::postgres::PgPoolOptions;
use sqlx::PgPool;

use crate::config::Config;
use crate::files::Files;

/// How long a request waits for a free connection. Long enough to ride out
/// bursts, short enough to fail before the reverse proxy times out.
const ACQUIRE_TIMEOUT: Duration = Duration::from_secs(15);

/// Close idle connections so the pool shrinks after a burst.
const IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

/// Replace connections after this long, even busy ones.
const MAX_LIFETIME: Duration = Duration::from_secs(30 * 60);

pub async fn connect(config: &Config) -> anyhow::Result<Database> {
    let pool = PgPoolOptions::new()
        .max_connections(config.database_max_connections)
        .acquire_timeout(ACQUIRE_TIMEOUT)
        .idle_timeout(IDLE_TIMEOUT)
        .max_lifetime(MAX_LIFETIME)
        .connect(&config.database_url)
        .await?;
    Ok(pool.into())
}

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations");

async fn run_migrations(pool: &PgPool) -> anyhow::Result<()> {
    MIGRATOR.run(pool).await?;
    Ok(())
}

/// Backups identify the exact SQLx schema, even when two builds used the same version.
pub fn backup_schema() -> (i64, String) {
    use base64::prelude::*;
    let current = MIGRATOR
        .iter()
        .next_back()
        .expect("missing baseline migration");
    (current.version, BASE64_STANDARD.encode(&current.checksum))
}

mod access;
mod accounts;
mod backups;
pub mod catalog;
mod cleanup;
mod compaction;
mod devices;
pub mod dump;
mod files;
mod requests;
pub mod restore;
mod restore_points;
mod rulesets;
pub mod script;
mod snapshot;
mod stats;
pub mod sync;

pub use backups::restore_backup;
pub(crate) use backups::AuditRow;

#[derive(Clone)]
pub struct Database {
    pool: PgPool,
    files: Files,
}

impl From<PgPool> for Database {
    fn from(pool: PgPool) -> Self {
        Self {
            pool,
            files: Files::default(),
        }
    }
}

impl Database {
    /// Selects where new snapshots and restore points keep their bytes.
    /// Bytes already stored inline stay readable under every provider.
    pub fn with_files(mut self, files: Files) -> Self {
        self.files = files;
        self
    }

    pub async fn migrate(&self) -> anyhow::Result<()> {
        run_migrations(&self.pool).await
    }

    pub async fn close(&self) {
        self.pool.close().await;
    }

    pub(crate) fn pool_usage(&self) -> (u32, usize) {
        (self.pool.size(), self.pool.num_idle())
    }

    pub(crate) async fn ping(&self) -> crate::error::AppResult<()> {
        sqlx::query("SELECT 1").execute(&self.pool).await?;
        Ok(())
    }
}

impl From<sqlx::Error> for crate::error::AppError {
    fn from(err: sqlx::Error) -> Self {
        let missing_row = match &err {
            sqlx::Error::RowNotFound => true,
            sqlx::Error::Database(db) => db.is_foreign_key_violation(),
            _ => false,
        };
        Self::Database {
            source: err.into(),
            missing_row,
        }
    }
}
