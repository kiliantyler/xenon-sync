// Restores a backup file over the database. An operator command only: the
// server has no endpoint for it, and it refuses to run while the server is
// connected.
//
// The order is what keeps data safe:
//   1. the whole file is read and checked (decryption, zstd checksum, header,
//      row counts) before anything is touched;
//   2. if the database has data, the operator confirms and a safety backup
//      of it is written; if that fails, nothing is changed;
//   3. the data is loaded in one transaction. Only a fresh database
//      needs schema creation. Existing tables are never dropped.
use std::path::{Path, PathBuf};

use anyhow::{anyhow, bail, Context};
use chrono::{DateTime, Utc};
use sqlx::postgres::PgConnectOptions;
use sqlx::{AssertSqlSafe, Connection, PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::mpsc;

use super::catalog::{self, Catalog};
use super::dump;
use super::script::{self, Item, Summary};
use crate::backup::files::{self, Kind};
use crate::backup::pipeline;
use crate::config::BackupConfig;

/// Chunks queued between the file reader and the database.
const CHANNEL_DEPTH: usize = 8;

/// What the operator is shown before confirming.
#[derive(Debug)]
pub struct Preview {
    pub file: PathBuf,
    pub summary: Summary,
    /// Rows now in the database, per table: what the restore replaces.
    pub current: Vec<(String, i64)>,
}

#[derive(Debug)]
pub struct Report {
    pub file: PathBuf,
    pub summary: Summary,
    /// The copy of the replaced data, when there was any.
    pub safety_backup: Option<PathBuf>,
    /// True when the target needed its initial schema.
    pub rebuilt_schema: bool,
}

/// Fails if any other client is connected to the database, i.e. the server
/// is still running. `options` opens its own connection, so this is not
/// confused by connections of the caller's pool.
pub async fn ensure_no_other_sessions(options: &PgConnectOptions) -> anyhow::Result<()> {
    let mut conn = PgConnection::connect_with(options)
        .await
        .context("could not connect to the database")?;
    let others: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_stat_activity
         WHERE datname = current_database()
           AND pid <> pg_backend_pid()
           AND backend_type = 'client backend'",
    )
    .fetch_one(&mut conn)
    .await
    .context("could not look for other connections")?;
    let _ = conn.close().await;
    if others > 0 {
        bail!(
            "{others} other connection(s) to the database are open: stop the Xenon Sync server first (for example `docker compose stop server`), then run this again"
        );
    }
    Ok(())
}

/// Reads a backup completely and returns what it holds. Touches nothing.
pub async fn inspect(path: &Path, key: &str) -> anyhow::Result<Summary> {
    let path = path.to_owned();
    let key = key.to_owned();
    tokio::task::spawn_blocking(move || {
        let reader = pipeline::open_file(&path, &key)?;
        script::parse(reader, |_| Ok(()))
            .with_context(|| format!("{} is not a usable backup", path.display()))
    })
    .await
    .map_err(|e| anyhow!("reading the backup stopped unexpectedly: {e}"))?
}

pub(crate) fn resolve_file(
    format: files::Format,
    config: &BackupConfig,
    file: Option<&str>,
) -> anyhow::Result<PathBuf> {
    match file {
        Some(argument) => Ok(files::resolve_argument(&config.dir, argument)),
        None => {
            let all = format
                .list(&config.dir)
                .with_context(|| format!("could not read {}", config.dir.display()))?;
            files::newest_restorable(&all)
                .map(|f| f.path.clone())
                .ok_or_else(|| {
                    anyhow!(
                        "no backup found in {} (a prerestore copy is only used when named)",
                        config.dir.display()
                    )
                })
        }
    }
}

async fn count_rows(conn: &mut PgConnection, table: &str) -> anyhow::Result<i64> {
    // Identifiers only, quoted by `quote_ident`; no data reaches the string.
    let sql = format!("SELECT count(*) FROM public.{}", script::quote_ident(table));
    Ok(sqlx::query_scalar(AssertSqlSafe(sql))
        .fetch_one(&mut *conn)
        .await?)
}

async fn current_counts(
    conn: &mut PgConnection,
    catalog: &Catalog,
) -> anyhow::Result<Vec<(String, i64)>> {
    let mut counts = Vec::with_capacity(catalog.tables.len());
    for table in &catalog.tables {
        counts.push((table.name.clone(), count_rows(conn, &table.name).await?));
    }
    Ok(counts)
}

fn validate_schema(header: &script::Header) -> anyhow::Result<()> {
    let backup_version = header.migration_version;
    let (version, checksum) = super::backup_schema();
    if backup_version != version {
        bail!(
            "this backup has schema version {backup_version}, but this server requires {version}"
        );
    }
    if header.migration_checksum != checksum {
        bail!("backup migration checksum mismatch at version {version}");
    }
    Ok(())
}

/// Restores `file` (the newest scheduled or manual one when `None`).
/// `confirm` is asked once, only when the database holds data; returning
/// `Ok(false)` stops with nothing changed.
pub async fn run(
    pool: &PgPool,
    config: &BackupConfig,
    file: Option<&str>,
    now: DateTime<Utc>,
    confirm: impl FnOnce(&Preview) -> anyhow::Result<bool>,
) -> anyhow::Result<Report> {
    let key = config.key()?.to_owned();
    let path = resolve_file(files::Format::Postgres, config, file)?;

    // 1. Check the file completely before touching anything.
    let summary = inspect(&path, &key).await?;
    validate_schema(&summary.header)?;

    // 2. Verify the target before asking for confirmation or writing anything.
    let (rebuilt_schema, current) = {
        let mut conn = pool.acquire().await?;
        let fresh = catalog::migration_version(&mut conn).await?.is_none();
        let catalog = catalog::discover(&mut conn).await?;
        if fresh && !catalog.tables.is_empty() {
            bail!("the database has tables but no migration history; refusing to replace it");
        }
        (fresh, current_counts(&mut conn, &catalog).await?)
    };
    let has_data = current.iter().any(|(_, rows)| *rows > 0);

    if has_data {
        let preview = Preview {
            file: path.clone(),
            summary: summary.clone(),
            current,
        };
        if !confirm(&preview)? {
            bail!("not confirmed, nothing was restored");
        }
    }

    // 3. A copy of what is about to be replaced. If it cannot be written,
    //    stop: the restore has not changed anything yet.
    let safety_backup = if has_data {
        let outcome = dump::run(pool, config, Kind::PreRestore, now)
            .await
            .context(
                "could not write the safety backup of the current data; nothing was changed",
            )?;
        Some(outcome.path)
    } else {
        None
    };

    // 4. Load.
    if rebuilt_schema {
        super::run_migrations(pool)
            .await
            .context("could not initialize the database")?;
    }
    load(pool, &path, &key, !rebuilt_schema).await?;

    super::access::record(
        pool,
        "backup_restored",
        serde_json::json!({
            "file": path.file_name().and_then(|n| n.to_str()).unwrap_or_default(),
            "rows": summary.total_rows(),
        }),
    )
    .await;

    Ok(Report {
        file: path,
        summary,
        safety_backup,
        rebuilt_schema,
    })
}

/// Loads the script into the database in one transaction. With `truncate`,
/// the current rows are replaced.
async fn load(pool: &PgPool, path: &Path, key: &str, truncate: bool) -> anyhow::Result<()> {
    let (items, mut received) = mpsc::channel::<Item>(CHANNEL_DEPTH);
    let parser = tokio::task::spawn_blocking({
        let path = path.to_owned();
        let key = key.to_owned();
        move || -> anyhow::Result<Summary> {
            let reader = pipeline::open_file(&path, &key)?;
            script::parse(reader, |item| {
                items
                    .blocking_send(item)
                    .map_err(|_| anyhow!("the restore stopped"))
            })
        }
    });

    let applied = apply(pool, truncate, &mut received).await;
    drop(received);
    let parsed = parser
        .await
        .map_err(|e| anyhow!("reading the backup stopped unexpectedly: {e}"))?;

    // Commit only when the file also read through to its end marker; any
    // earlier return drops the transaction, which rolls it back.
    let tx = applied?;
    parsed?;
    tx.commit().await.context("could not commit the restore")?;
    Ok(())
}

async fn apply(
    pool: &PgPool,
    truncate: bool,
    received: &mut mpsc::Receiver<Item>,
) -> anyhow::Result<Transaction<'static, Postgres>> {
    // The file is reopened after confirmation. Check the new stream before
    // truncating any tables, even if the original file passed inspection.
    let Some(Item::Header(header)) = received.recv().await else {
        bail!("missing backup header during restore");
    };
    validate_schema(&header)?;
    let mut tx = pool.begin().await?;
    let catalog = catalog::discover(&mut tx).await?;

    if truncate && !catalog.tables.is_empty() {
        let tables: Vec<String> = catalog
            .tables
            .iter()
            .map(|t| format!("public.{}", script::quote_ident(&t.name)))
            .collect();
        // Quoted identifiers only.
        sqlx::query(AssertSqlSafe(format!(
            "TRUNCATE TABLE {}",
            tables.join(", ")
        )))
        .execute(&mut *tx)
        .await
        .context("could not empty the current tables")?;
    }

    let mut loaded: Vec<(String, u64)> = Vec::new();
    while let Some(item) = received.recv().await {
        match item {
            Item::CopyStart { table, columns } => {
                let known = catalog.table(&table).ok_or_else(|| {
                    anyhow!("the backup has table {table:?}, which the database does not")
                })?;
                if let Some(unknown) = columns.iter().find(|c| !known.columns.contains(c)) {
                    bail!("the backup has column {unknown:?} in {table:?}, which the database does not");
                }
                let statement = script::copy_in_statement(&table, &columns);
                let rows = copy_table(&mut tx, received, &statement)
                    .await
                    .with_context(|| format!("could not load table {table}"))?;
                loaded.push((table, rows));
            }
            Item::Setval {
                sequence,
                value,
                is_called,
            } => {
                if !catalog.has_sequence(&sequence) {
                    bail!(
                        "the backup sets sequence {sequence:?}, which the database does not have"
                    );
                }
                sqlx::query("SELECT pg_catalog.setval($1::regclass, $2, $3)")
                    .bind(script::sequence_regclass(&sequence))
                    .bind(value)
                    .bind(is_called)
                    .execute(&mut *tx)
                    .await
                    .with_context(|| format!("could not set sequence {sequence}"))?;
            }
            Item::Header(_) | Item::CopyData(_) | Item::CopyEnd => {
                bail!("the backup is out of order");
            }
        }
    }

    // Every table must have come from the backup: a table it lacks would
    // have been emptied by the TRUNCATE with nothing loaded back.
    let loaded_names: std::collections::BTreeSet<&str> =
        loaded.iter().map(|(t, _)| t.as_str()).collect();
    if let Some(missing) = catalog
        .tables
        .iter()
        .find(|t| !loaded_names.contains(t.name.as_str()))
    {
        bail!(
            "the database has table {:?}, which the backup does not hold",
            missing.name
        );
    }

    // What is in the tables now must be what the backup said it holds.
    for (table, rows) in &loaded {
        let present = count_rows(&mut tx, table).await?;
        if present as u64 != *rows {
            bail!("table {table} holds {present} rows after loading, but the backup has {rows}");
        }
    }
    Ok(tx)
}

/// Streams one table's rows into a COPY. The sender ends it with `CopyEnd`.
async fn copy_table(
    conn: &mut PgConnection,
    received: &mut mpsc::Receiver<Item>,
    statement: &str,
) -> anyhow::Result<u64> {
    let mut copy = conn.copy_in_raw(statement).await?;
    loop {
        match received.recv().await {
            Some(Item::CopyData(data)) => {
                copy.send(data).await?;
            }
            Some(Item::CopyEnd) => break,
            _ => {
                let _ = copy.abort("backup is out of order").await;
                bail!("the backup ended in the middle of a table");
            }
        }
    }
    Ok(copy.finish().await?)
}
