use super::Database;
use crate::config::Config;
use crate::error::AppResult;
use crate::housekeeping::{DELETE_CHUNK_SIZE, MAX_PRUNED_PER_PASS, PRUNE_COOPERATIVE_DELAY};
use chrono::Utc;
use std::future::Future;

/// Runs `delete_chunk` repeatedly until a chunk deletes fewer than
/// `DELETE_CHUNK_SIZE` rows or `MAX_PRUNED_PER_PASS` is reached, pausing
/// `PRUNE_COOPERATIVE_DELAY` between chunks. Returns the rows deleted.
/// `table` only names the table in the log line.
async fn delete_in_chunks<F, Fut>(table: &str, mut delete_chunk: F) -> AppResult<u64>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = AppResult<u64>>,
{
    let mut total_rows: u64 = 0;
    loop {
        let rows_affected = delete_chunk().await?;
        total_rows += rows_affected;
        if rows_affected < DELETE_CHUNK_SIZE as u64 {
            break;
        }
        if total_rows >= MAX_PRUNED_PER_PASS as u64 {
            tracing::info!(
                total_pruned = total_rows,
                max = MAX_PRUNED_PER_PASS,
                "housekeeping: {table} prune hit per-pass deletion limit; remaining rows deferred to next pass"
            );
            break;
        }
        tokio::time::sleep(PRUNE_COOPERATIVE_DELAY).await;
    }
    Ok(total_rows)
}

impl Database {
    pub(crate) async fn delete_expired_device_credentials(&self, config: &Config) -> AppResult<()> {
        let cutoff =
            Utc::now() - chrono::Duration::seconds(config.device_credential_retention_secs);
        let total_rows = delete_in_chunks("device_credentials", || async move {
            let result = sqlx::query!(
                "DELETE FROM device_credentials WHERE id IN ( \
                    SELECT id FROM device_credentials WHERE expires_at < $1 ORDER BY expires_at ASC LIMIT $2 \
                 )",
                cutoff,
                DELETE_CHUNK_SIZE
            )
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned device_credentials");
        Ok(())
    }

    // Expired sessions are deleted right away; no grace period needed.
    pub(crate) async fn delete_expired_web_sessions(&self) -> AppResult<()> {
        let now = Utc::now();
        let total_rows = delete_in_chunks("web_sessions", || async move {
            let result = sqlx::query!(
                "DELETE FROM web_sessions WHERE id IN ( \
                SELECT id FROM web_sessions WHERE expires_at < $1 ORDER BY expires_at ASC LIMIT $2 \
             )",
                now,
                DELETE_CHUNK_SIZE
            )
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned web_sessions");
        Ok(())
    }

    // Login-with-device requests are useless once expired, answered or not.
    pub(crate) async fn delete_expired_auth_requests(&self) -> AppResult<()> {
        let now = Utc::now();
        let total_rows = delete_in_chunks("auth_requests", || async move {
            let result = sqlx::query!(
                "DELETE FROM auth_requests WHERE id IN ( \
                    SELECT id FROM auth_requests WHERE expires_at < $1 ORDER BY expires_at ASC LIMIT $2 \
                 )",
                now,
                DELETE_CHUNK_SIZE
            )
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned auth_requests");
        Ok(())
    }

    pub(crate) async fn delete_old_audit_logs(&self, config: &Config) -> AppResult<()> {
        let cutoff = Utc::now() - chrono::Duration::seconds(config.audit_log_retention_secs);
        let total_rows = delete_in_chunks("audit_logs", || async move {
            let result = sqlx::query!(
                "DELETE FROM audit_logs WHERE id IN ( \
                SELECT id FROM audit_logs WHERE created_at < $1 ORDER BY created_at ASC LIMIT $2 \
             )",
                cutoff,
                DELETE_CHUNK_SIZE
            )
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned audit_logs");
        Ok(())
    }

    // Deletes old `tab` / `window` tombstones. These can't be restored and their
    // ids are never reused, so they're safe to drop. Bookmark tombstones are
    // never touched: they stay until a `restore`, and `/snapshot` needs them.
    //
    // The matching `sync_objects` ledger rows are deleted in the same
    // transaction. Afterwards, any new op on that tab/window id is rejected as
    // `object_not_found`, which is fine since the id is dead. Closed tabs still
    // stay out of snapshots (`filter_tombstoned` drops them anyway), and replay
    // detection uses `devices.last_device_sequence`, not this table.
    pub(crate) async fn delete_old_ephemeral_tombstones(&self, config: &Config) -> AppResult<()> {
        let cutoff =
            Utc::now() - chrono::Duration::seconds(config.ephemeral_tombstone_retention_secs);
        let total_rows = delete_in_chunks("tombstones", || async move {
            let mut tx = self.pool.begin().await?;
            let deleted = sqlx::query!(
                "DELETE FROM tombstones WHERE id IN ( \
                    SELECT id FROM tombstones \
                    WHERE object_type IN ('tab', 'window') AND created_at < $1 \
                    ORDER BY created_at ASC LIMIT $2 \
                 ) RETURNING user_id, object_type, object_id",
                cutoff,
                DELETE_CHUNK_SIZE
            )
            .fetch_all(&mut *tx)
            .await?;
            let rows_affected = deleted.len() as u64;

            if !deleted.is_empty() {
                let mut user_ids = Vec::with_capacity(deleted.len());
                let mut object_types = Vec::with_capacity(deleted.len());
                let mut object_ids = Vec::with_capacity(deleted.len());
                for row in &deleted {
                    user_ids.push(row.user_id);
                    object_types.push(row.object_type.clone());
                    object_ids.push(row.object_id);
                }
                // Only the ledger rows for the tombstones just deleted.
                sqlx::query!(
                    "DELETE FROM sync_objects so \
                     USING UNNEST($1::uuid[], $2::text[], $3::uuid[]) AS u(user_id, object_type, object_id) \
                     WHERE so.user_id = u.user_id AND so.object_type = u.object_type AND so.object_id = u.object_id",
                    &user_ids,
                    &object_types,
                    &object_ids
                )
                .execute(&mut *tx)
                .await?;
            }

            tx.commit().await?;

            Ok(rows_affected)
        })
        .await?;
        tracing::debug!(
            rows = total_rows,
            "housekeeping: pruned ephemeral tombstones and their sync_objects ledger rows"
        );
        Ok(())
    }

    // `history_visit_hours` (the table in `migrations/0001_init.sql`,
    // docs/protocol.md §8.3.2) buckets visit COUNTS by real visit time,
    // independent of `sync_operations`/`sync::compaction`'s upload-time-based
    // pruning — so unlike every other table this module prunes, its retention
    // cutoff is per-user (each account's own `user_settings.history_retention`),
    // not one fixed interval from `Config`. Users with `history_retention`
    // `'unlimited'`, an unrecognized value, or no `user_settings` row at all are
    // never pruned here (the `IN (...)` list below only ever matches the four
    // finite values) — matching `sync::snapshot::history_retention_cutoff`'s own
    // "falls open" convention for those same cases.
    //
    // The extra day of slack mirrors `sync::stats::stats`'s own documented
    // imprecision (`history_visit_hours_sum`'s doc comment): bucket granularity
    // is one hour, and a dashboard read racing this sweep right at the boundary
    // should never see a count dip below what the account's retention window
    // actually promises. Pruning a day late costs a handful of extra small rows
    // per account, not a correctness problem.
    pub(crate) async fn delete_old_history_visit_hours(&self) -> AppResult<()> {
        let total_rows = delete_in_chunks("history_visit_hours", || async move {
            let result = sqlx::query!(
                r#"
            DELETE FROM history_visit_hours
            WHERE (user_id, hour) IN (
                SELECT hvh.user_id, hvh.hour
                FROM history_visit_hours hvh
                JOIN user_settings us ON us.user_id = hvh.user_id
                WHERE us.history_retention IN ('7d', '30d', '90d', '1y')
                  AND hvh.hour < now() - (
                      CASE us.history_retention
                          WHEN '7d' THEN INTERVAL '7 days'
                          WHEN '30d' THEN INTERVAL '30 days'
                          WHEN '90d' THEN INTERVAL '90 days'
                          WHEN '1y' THEN INTERVAL '365 days'
                      END + INTERVAL '1 day'
                  )
                ORDER BY hvh.hour ASC
                LIMIT $1
            )
            "#,
                DELETE_CHUNK_SIZE
            )
            .execute(&self.pool)
            .await?;
            Ok(result.rows_affected())
        })
        .await?;
        tracing::debug!(
            rows = total_rows,
            "housekeeping: pruned history_visit_hours"
        );
        Ok(())
    }

    // Deletes unpinned restore points older than `RESTORE_POINT_RETENTION_DAYS`
    // (docs/protocol.md §16), never an account's newest point. Each chunk also
    // credits exactly the deleted `size_bytes` back to
    // `sync_stats.restore_point_bytes` in the same transaction, so the counter
    // cannot drift.
    pub(crate) async fn prune_restore_points(&self, config: &Config) -> AppResult<()> {
        let cutoff = Utc::now() - chrono::Duration::seconds(config.restore_points.retention_secs);
        let total_rows = delete_in_chunks("bookmark_restore_points", || async move {
            let mut tx = self.pool.begin().await?;
            let deleted = sqlx::query!(
                r#"
            DELETE FROM bookmark_restore_points p
            WHERE (p.user_id, p.id) IN (
                SELECT old.user_id, old.id FROM bookmark_restore_points old
                WHERE NOT old.pinned
                  AND old.created_at < $1
                  AND EXISTS (
                      SELECT 1 FROM bookmark_restore_points newer
                      WHERE newer.user_id = old.user_id
                        AND (newer.created_at, newer.id) > (old.created_at, old.id)
                  )
                ORDER BY old.created_at ASC
                LIMIT $2
            )
            RETURNING p.user_id, p.size_bytes
            "#,
                cutoff,
                DELETE_CHUNK_SIZE
            )
            .fetch_all(&mut *tx)
            .await?;
            let rows_affected = deleted.len() as u64;

            if !deleted.is_empty() {
                let mut per_user: std::collections::HashMap<uuid::Uuid, i64> =
                    std::collections::HashMap::new();
                for row in &deleted {
                    *per_user.entry(row.user_id).or_default() += i64::from(row.size_bytes);
                }
                let (user_ids, bytes): (Vec<_>, Vec<_>) = per_user.into_iter().unzip();
                sqlx::query!(
                    "UPDATE sync_stats s \
                     SET restore_point_bytes = GREATEST(s.restore_point_bytes - u.bytes, 0), updated_at = now() \
                     FROM UNNEST($1::uuid[], $2::bigint[]) AS u(user_id, bytes) \
                     WHERE s.user_id = u.user_id",
                    &user_ids,
                    &bytes
                )
                .execute(&mut *tx)
                .await?;
            }

            tx.commit().await?;
            Ok(rows_affected)
        })
        .await?;
        tracing::debug!(rows = total_rows, "housekeeping: pruned restore points");
        Ok(())
    }
}
