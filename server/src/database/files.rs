//! Staged publication for files in a separate store (docs/protocol.md
//! §18.4). With `Files::Database` the bytes commit in the row that
//! references them, so nothing here writes.
//!
//! A separate store gets the bytes first, under a reservation recorded in
//! `unreferenced_files`. The transaction that inserts the reference deletes
//! that record, and the delete trigger on each referencing table puts one
//! back when the reference goes. Whatever the record still lists after
//! `expires_at` is unreferenced, and `sweep_files` removes it.
//!
//! Both dialects run this code. SQLite keeps `expires_at` as fixed-width
//! UTC text, and its `'now'` is read once per statement, as PostgreSQL's
//! `clock_timestamp()` is read when the statement asks.
use super::stats::lock_user_stats;
use super::{Database, BEGIN_WRITE};
use crate::error::{AppError, AppResult};
use crate::files::{sha256, Files, Staged};
use crate::housekeeping::DELETE_CHUNK_SIZE;
use std::time::Duration;
use uuid::Uuid;

/// How long staged bytes may wait for their reference to commit.
const STAGE_TTL_SECS: f64 = 60.0 * 60.0;

/// No transfer may run longer than this, whatever its store allows: half a
/// reservation's lifetime, so the record always outlives the transfer.
const MAX_STAGE: Duration = Duration::from_secs(30 * 60);

impl Database {
    /// Stages `bytes` for `user_id`. With `budget`, pending reservations
    /// count against it and an upload that would pass it is refused.
    ///
    /// A failure after the reservation commits leaves its record behind, and
    /// the sweep reclaims whatever reached the store. The caller must hold
    /// no transaction: SQLite has one connection.
    pub(super) async fn stage_file(
        &self,
        user_id: Uuid,
        bytes: &[u8],
        budget: Option<i64>,
    ) -> AppResult<Staged> {
        let sha256 = sha256(bytes);
        let Files::Store(store) = &self.files else {
            return Ok(Staged {
                file_id: None,
                sha256,
            });
        };
        let file_id = Uuid::new_v4();
        let reserved = budget.map_or(0, |_| bytes.len() as i64);

        let mut tx = self.pool.begin_with(BEGIN_WRITE).await?;
        if let Some(budget) = budget {
            lock_user_stats(&mut tx, user_id).await?;
            let pending: i64 = sqlx::query_scalar(dialect!(
                "SELECT COALESCE(SUM(reserved_bytes), 0)::bigint FROM unreferenced_files
                 WHERE user_id = $1 AND expires_at > now()",
                "SELECT COALESCE(SUM(reserved_bytes), 0) FROM unreferenced_files
                 WHERE user_id = $1 AND expires_at > strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')"
            ))
            .bind(user_id)
            .fetch_one(&mut *tx)
            .await?;
            // Not `restore_point_limit`: that verdict is final for a client,
            // and this one passes when the other uploads publish or expire.
            if pending + reserved > budget {
                return Err(AppError::Conflict("upload_pending".into()));
            }
        }
        // The lifetime starts now, not when the transaction began: waiting
        // for the account lock must not shorten it.
        sqlx::query(dialect!(
            "INSERT INTO unreferenced_files (file_id, user_id, reserved_bytes, expires_at)
             VALUES ($1, $2, $3, clock_timestamp() + make_interval(secs => $4))",
            "INSERT INTO unreferenced_files (file_id, user_id, reserved_bytes, expires_at)
             VALUES ($1, $2, $3, strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now', '+' || $4 || ' seconds'))"
        ))
        .bind(file_id)
        .bind(user_id)
        .bind(reserved)
        .bind(STAGE_TTL_SECS)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        let deadline = store.stage_deadline().min(MAX_STAGE);
        let staged = tokio::time::timeout(deadline, store.stage(file_id, bytes))
            .await
            .unwrap_or_else(|_| Err(anyhow::anyhow!("a file transfer ran past its deadline")));
        // The deadline keeps a transfer inside its reservation. Should bytes
        // land after the sweep cleared the record all the same, put the
        // cleanup obligation back. While the record is there this is a no-op.
        sqlx::query(dialect!(
            "INSERT INTO unreferenced_files (file_id, user_id, expires_at) VALUES ($1, $2, now())
             ON CONFLICT (file_id) DO NOTHING",
            "INSERT INTO unreferenced_files (file_id, user_id, expires_at)
             VALUES ($1, $2, strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now'))
             ON CONFLICT (file_id) DO NOTHING"
        ))
        .bind(file_id)
        .bind(user_id)
        .execute(&self.pool)
        .await?;
        staged?;
        Ok(Staged {
            file_id: Some(file_id),
            sha256,
        })
    }

    /// Removes the bytes of every file whose record has expired, unless a
    /// row references it after all. A file whose removal fails keeps its
    /// record and is retried on the next pass. Returns the records cleared.
    pub(crate) async fn sweep_files(&self) -> AppResult<u64> {
        let Files::Store(store) = &self.files else {
            return Ok(0);
        };
        let mut cleared = 0;
        // One walk over the due records in id order, so a file whose removal
        // keeps failing cannot hold back the ones after it.
        let mut after = Uuid::nil();
        loop {
            let due: Vec<Uuid> = sqlx::query_scalar(dialect!(
                "SELECT file_id FROM unreferenced_files WHERE expires_at <= now() AND file_id > $1
                 ORDER BY file_id ASC LIMIT $2",
                "SELECT file_id FROM unreferenced_files
                 WHERE expires_at <= strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now') AND file_id > $1
                 ORDER BY file_id ASC LIMIT $2"
            ))
            .bind(after)
            .bind(DELETE_CHUNK_SIZE)
            .fetch_all(&self.pool)
            .await?;
            let Some(last) = due.last() else {
                return Ok(cleared);
            };
            after = *last;
            for file_id in due {
                // ponytail: on SQLite this holds the only connection through
                // the removal; split the check from the removal if a slow
                // store stalls requests.
                let mut tx = self.pool.begin_with(BEGIN_WRITE).await?;
                // Taken first: a publication racing this pass waits for the
                // record and then finds it gone.
                let record: Option<Uuid> = sqlx::query_scalar(dialect!(
                    "DELETE FROM unreferenced_files WHERE file_id = $1 AND expires_at <= now()
                     RETURNING file_id",
                    "DELETE FROM unreferenced_files WHERE file_id = $1
                     AND expires_at <= strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now') RETURNING file_id"
                ))
                .bind(file_id)
                .fetch_optional(&mut *tx)
                .await?;
                if record.is_none() {
                    continue;
                }
                let referenced: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM sync_snapshots WHERE file_id = $1)
                         OR EXISTS(SELECT 1 FROM bookmark_restore_points WHERE file_id = $1)",
                )
                .bind(file_id)
                .fetch_one(&mut *tx)
                .await?;
                if !referenced {
                    if let Err(error) = store.remove(file_id).await {
                        tracing::warn!(%error, "file cleanup failed; the next pass retries it");
                        continue;
                    }
                }
                tx.commit().await?;
                cleared += 1;
            }
        }
    }
}

/// Converts a staged upload into a published one, inside the transaction
/// that inserts its reference. An expired upload cannot publish.
pub(super) async fn publish_file(
    tx: &mut sqlx::Transaction<'_, super::Engine>,
    staged: &Staged,
) -> AppResult<()> {
    let Some(file_id) = staged.file_id else {
        return Ok(());
    };
    // The caller's transaction may have begun before the reservation did,
    // so compare with the clock and not with its start time.
    let live: Option<Uuid> = sqlx::query_scalar(dialect!(
        "DELETE FROM unreferenced_files WHERE file_id = $1 AND expires_at > clock_timestamp()
         RETURNING file_id",
        "DELETE FROM unreferenced_files WHERE file_id = $1
         AND expires_at > strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now') RETURNING file_id"
    ))
    .bind(file_id)
    .fetch_optional(&mut **tx)
    .await?;
    if live.is_none() {
        return Err(AppError::Conflict("upload_expired".into()));
    }
    Ok(())
}
