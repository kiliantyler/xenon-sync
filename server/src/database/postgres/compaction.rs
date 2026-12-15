use super::stats::lock_user_stats;
use super::Database;
use crate::config::Config;
use crate::error::AppResult;
use crate::files::Stored;
use crate::sync::{
    compaction::{DELETE_CHUNK_SIZE, MAX_PRUNED_PER_PASS, PRUNE_COOPERATIVE_DELAY},
    vocabulary,
};
use chrono::Utc;
use sqlx::Acquire;
use uuid::Uuid;

#[derive(sqlx::FromRow)]
struct CompactionCandidate {
    id: i64,
    object_type: String,
    operation_type: String,
    created_at: chrono::DateTime<Utc>,
}

impl Database {
    /// Deletes `sync_operations` rows covered by the snapshot at `ack_boundary`.
    /// The caller must have committed that snapshot already. Each chunk runs in
    /// its own short transaction.
    pub async fn prune_compacted_operations(
        &self,
        config: &Config,
        user_id: Uuid,
        ack_boundary: i64,
    ) -> AppResult<()> {
        // The rows deleted here are the only other copy of what the snapshot
        // holds. A file in a separate store can go missing on its own, so
        // read it back first and keep the log when it cannot be opened.
        // ponytail: one full read per pass; a provider with a cheap integrity
        // probe can replace it.
        let snapshot = sqlx::query!(
            "SELECT file_id, data_sha256 FROM sync_snapshots \
             WHERE user_id = $1 AND file_id IS NOT NULL ORDER BY snapshot_cursor DESC LIMIT 1",
            user_id
        )
        .fetch_optional(&self.pool)
        .await?;
        if let Some(row) = snapshot {
            self.files
                .open(Stored {
                    inline: None,
                    file_id: row.file_id,
                    len: None,
                    sha256: row.data_sha256,
                })
                .await?;
        }

        // Deletes are kept for an extra retention window, for audit only
        // (docs/protocol.md §9, §11).
        let retention_cutoff =
            Utc::now() - chrono::Duration::seconds(config.tombstone_retention_secs);

        // Find the terminal ops still inside their retention window; these
        // survive. Only `delete`/`close` rows are fetched (a loose filter);
        // `is_terminal_operation` does the exact check. Uses the
        // `idx_sync_operations_terminal` partial index.
        let terminal_candidates = sqlx::query_as!(
            CompactionCandidate,
            "SELECT id, object_type, operation_type, created_at FROM sync_operations \
         WHERE user_id = $1 AND server_cursor <= $2 AND operation_type IN ('delete', 'close')",
            user_id,
            ack_boundary
        )
        .fetch_all(&self.pool)
        .await?;

        let survivor_ids: Vec<i64> = terminal_candidates
            .into_iter()
            .filter(|c| {
                vocabulary::is_terminal_operation(&c.object_type, &c.operation_type)
                    && c.created_at > retention_cutoff
            })
            .map(|c| c.id)
            .collect();

        // Delete in chunks, each in its own transaction, so no lock is held for
        // long and uploads never wait on this loop.
        //
        // Ordering by `server_cursor` makes Postgres use the
        // `(user_id, server_cursor)` index. The loop always ends: survivors
        // never match, so every chunk shrinks the set.
        //
        // Survivor ids go into a temp table once, instead of a big array on
        // every chunk. Temp tables are per connection, so we hold one connection
        // for the whole sweep and drop the table at the end.
        //
        // To avoid holding that connection too long:
        // 1. Sleep `PRUNE_COOPERATIVE_DELAY` after each chunk.
        // 2. Stop after `MAX_PRUNED_PER_PASS` rows; the next pass continues.
        let mut conn = self.pool.acquire().await?;

        // Plain `sqlx::query`, since the `query!` macro checks on a separate
        // connection and can't see the temp table.
        sqlx::query(
            "CREATE TEMPORARY TABLE IF NOT EXISTS compaction_survivor_ids (id BIGINT PRIMARY KEY) ON COMMIT PRESERVE ROWS",
        )
        .execute(&mut *conn)
        .await?;

        sqlx::query("TRUNCATE compaction_survivor_ids")
            .execute(&mut *conn)
            .await?;

        if !survivor_ids.is_empty() {
            sqlx::query("INSERT INTO compaction_survivor_ids SELECT unnest($1::bigint[])")
                .bind(&survivor_ids)
                .execute(&mut *conn)
                .await?;
        }

        let sweep_result: AppResult<()> = async {
            let mut total_pruned: i64 = 0;

            loop {
                let mut tx = Acquire::begin(&mut conn).await?;

                // `RETURNING payload_bytes` (F-04): credits `sync_stats.storage_bytes`
                // back exactly what `process_batch` charged each of these rows on
                // insert, so an account's quota usage tracks the operation log's
                // real size instead of only ever growing.
                let deleted_rows = sqlx::query(
                    "DELETE FROM sync_operations WHERE id IN ( \
                        SELECT so.id FROM sync_operations so \
                        WHERE so.user_id = $1 AND so.server_cursor <= $2 \
                          AND NOT EXISTS ( \
                              SELECT 1 FROM compaction_survivor_ids s WHERE s.id = so.id \
                          ) \
                        ORDER BY so.server_cursor ASC \
                        LIMIT $3 \
                     ) RETURNING payload_bytes",
                )
                .bind(user_id)
                .bind(ack_boundary)
                .bind(DELETE_CHUNK_SIZE)
                .fetch_all(&mut *tx)
                .await?;

                let rows_affected = deleted_rows.len() as u64;
                let freed_bytes: i64 = deleted_rows
                    .iter()
                    .map(|row| sqlx::Row::get::<i32, _>(row, "payload_bytes") as i64)
                    .sum();

                if freed_bytes > 0 {
                    lock_user_stats(&mut tx, user_id).await?;
                    sqlx::query!(
                        "UPDATE sync_stats SET storage_bytes = GREATEST(0::bigint, storage_bytes - $2), updated_at = now() WHERE user_id = $1",
                        user_id,
                        freed_bytes
                    )
                    .execute(&mut *tx)
                    .await?;
                }

                tx.commit().await?;

                total_pruned += rows_affected as i64;

                if rows_affected < DELETE_CHUNK_SIZE as u64 {
                    break;
                }

                if total_pruned >= MAX_PRUNED_PER_PASS {
                    tracing::info!(
                        %user_id,
                        total_pruned,
                        max = MAX_PRUNED_PER_PASS,
                        "compaction prune hit per-pass deletion limit; remaining rows deferred to next pass"
                    );
                    break;
                }

                // Let other tasks get connections.
                tokio::time::sleep(PRUNE_COOPERATIVE_DELAY).await;
            }

            Ok(())
        }
        .await;

        // Best effort; the next run copes if the table is left behind.
        let _ = sqlx::query("DROP TABLE IF EXISTS compaction_survivor_ids")
            .execute(&mut *conn)
            .await;

        sweep_result
    }
}
