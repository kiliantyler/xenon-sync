use super::Database;
use crate::backup::files;
use crate::config::BackupConfig;
use crate::database::postgres::dump;
use crate::database::AuditRow;
use chrono::{DateTime, Utc};

impl Database {
    /// Writes a backup, records the outcome (log and `audit_logs`) and, on
    /// success, prunes scheduled files beyond `BACKUP_KEEP_LAST`.
    pub async fn run_backup(
        &self,
        config: &BackupConfig,
        kind: files::Kind,
        now: DateTime<Utc>,
    ) -> anyhow::Result<dump::Outcome> {
        let started = std::time::Instant::now();
        match super::dump::run(&self.pool, config, kind, now).await {
            Ok(outcome) => {
                let name = outcome
                    .path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .unwrap_or_default()
                    .to_string();
                tracing::info!(
                    file = %name,
                    bytes = outcome.size,
                    tables = outcome.tables,
                    rows = outcome.rows,
                    elapsed_ms = started.elapsed().as_millis() as u64,
                    "backup completed"
                );
                super::access::record(
                    &self.pool,
                    "backup_completed",
                    serde_json::json!({
                        "file": name,
                        "kind": kind.label(),
                        "bytes": outcome.size,
                        "rows": outcome.rows,
                    }),
                )
                .await;
                match dialect!(files::Format::Postgres, files::Format::Sqlite)
                    .prune(&config.dir, config.keep_last)
                {
                    Ok(removed) if !removed.is_empty() => {
                        tracing::info!(count = removed.len(), "backup: removed old backups");
                    }
                    Ok(_) => {}
                    Err(e) => tracing::warn!(error = %e, "backup: could not remove old backups"),
                }
                Ok(outcome)
            }
            Err(e) => {
                tracing::error!(error = %format!("{e:#}"), "backup failed");
                // Two runs at once is not a failure of the data; the other one
                // reports its own outcome.
                if e.downcast_ref::<dump::AlreadyRunning>().is_none() {
                    super::access::record(
                        &self.pool,
                        "backup_failed",
                        serde_json::json!({ "kind": kind.label() }),
                    )
                    .await;
                }
                Err(e)
            }
        }
    }
}

impl Database {
    pub(crate) async fn backup_history(
        &self,
        limit: i64,
    ) -> crate::error::AppResult<Vec<AuditRow>> {
        let history = sqlx::query_as::<_, AuditRow>(
            "SELECT event_type, metadata, created_at FROM audit_logs
             WHERE user_id IS NULL
             AND event_type IN ('backup_completed', 'backup_failed', 'backup_restored')
             ORDER BY created_at DESC, id DESC
             LIMIT $1",
        )
        .bind(limit)
        .fetch_all(&self.pool)
        .await?;
        Ok(history)
    }
}
