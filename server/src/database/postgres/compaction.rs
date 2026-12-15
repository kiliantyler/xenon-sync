use super::Database;
use super::{
    files::publish_file,
    snapshot::{compute_objects, history_retention_cutoff, load_active_tombstones},
    stats::lock_user_stats,
};
use crate::config::Config;
use crate::error::AppResult;
use crate::files::Stored;
use crate::sync::{
    compaction::{DELETE_CHUNK_SIZE, MAX_PRUNED_PER_PASS, PRUNE_COOPERATIVE_DELAY},
    snapshot::{compress_snapshot_data_async, filter_tombstoned},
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
    pub(crate) async fn compaction_users(&self) -> AppResult<Vec<Uuid>> {
        let user_ids: Vec<Uuid> = sqlx::query_scalar!("SELECT DISTINCT user_id FROM devices")
            .fetch_all(&self.pool)
            .await?;
        Ok(user_ids)
    }

    pub(crate) async fn compact_user(&self, config: &Config, user_id: Uuid) -> AppResult<()> {
        let mut tx = self.pool.begin().await?;

        // The boundary is the lowest cursor acknowledged by the user's active
        // devices (docs/protocol.md §11(1)).
        //
        // - `COALESCE` per row (not around `MIN`) so a device that never called
        //   `/changes` counts as 0 instead of being ignored.
        // - Joining on `user_id` too lets Postgres use the
        //   `(user_id, device_id)` index.
        // - Devices inactive past `inactive_device_compaction_grace_period_secs`
        //   are skipped, so an abandoned device can't block compaction forever.
        //   New devices age from `created_at`.
        // - Devices that never called `/changes` are skipped after the shorter
        //   `never_synced_device_compaction_grace_period_secs`, since uploads
        //   alone keep them looking active.
        let inactive_device_cutoff = Utc::now()
            - chrono::Duration::seconds(config.inactive_device_compaction_grace_period_secs);
        let never_synced_device_cutoff = Utc::now()
            - chrono::Duration::seconds(config.never_synced_device_compaction_grace_period_secs);

        let ack_boundary: Option<i64> = sqlx::query_scalar!(
            r#"
        SELECT MIN(COALESCE(sc.cursor_value, 0))
        FROM devices d
        LEFT JOIN sync_cursors sc ON sc.user_id = d.user_id AND sc.device_id = d.id
        WHERE d.user_id = $1 AND d.revoked_at IS NULL
          AND COALESCE(d.last_seen_at, d.created_at) > $2
          AND (sc.cursor_value IS NOT NULL OR d.created_at > $3)
        "#,
            user_id,
            inactive_device_cutoff,
            never_synced_device_cutoff
        )
        .fetch_one(&mut *tx)
        .await?;

        let max_op_cursor: i64 = sqlx::query_scalar!(
            r#"SELECT COALESCE(MAX(server_cursor), 0) as "c!" FROM sync_operations WHERE user_id = $1"#,
            user_id
        )
        .fetch_one(&mut *tx)
        .await?;

        // No active devices left, so nothing still needs the raw log.
        // Compact everything.
        let ack_boundary = ack_boundary.unwrap_or(max_op_cursor);

        // Never trust a boundary above the highest real cursor.
        let ack_boundary = ack_boundary.min(max_op_cursor);

        if ack_boundary <= 0 {
            return Ok(()); // nothing universally acknowledged yet
        }

        // Skip rebuilding the snapshot when too few new ops arrived; rebuilding
        // means parsing and rewriting the whole snapshot. Deferring is always
        // safe. A user with no snapshot yet always gets one.
        //
        // Only the rebuild is skipped, never the prune below. Otherwise a quiet
        // account could leave a backlog stuck forever.
        const MIN_NEW_OPERATIONS_TO_COMPACT: i64 = 200;

        let latest_snapshot_cursor: i64 = sqlx::query_scalar!(
            r#"SELECT COALESCE(MAX(snapshot_cursor), 0) as "c!" FROM sync_snapshots WHERE user_id = $1"#,
            user_id
        )
        .fetch_one(&mut *tx)
        .await?;

        if latest_snapshot_cursor > 0
            && ack_boundary - latest_snapshot_cursor < MIN_NEW_OPERATIONS_TO_COMPACT
        {
            // Only reads so far; nothing to commit.
            tx.rollback().await?;
            // Prune up to the existing snapshot, which is already durable.
            // This lets leftover backlog drain on quiet accounts.
            self.prune_compacted_operations(config, user_id, latest_snapshot_cursor)
                .await?;
            return Ok(());
        }

        // A snapshot must cover the boundary before anything is deleted
        // (docs/protocol.md §11(2)). Reuse one from an earlier run if it exists.
        let existing: Option<i64> = sqlx::query_scalar!(
            "SELECT snapshot_cursor FROM sync_snapshots WHERE user_id = $1 AND snapshot_cursor = $2",
            user_id,
            ack_boundary
        )
        .fetch_optional(&mut *tx)
        .await?;

        if existing.is_none() {
            // Old historyVisits are left out of the snapshot here, which is how
            // history retention is applied. Their raw rows get pruned below.
            let history_cutoff = history_retention_cutoff(&mut *tx, user_id).await?;
            let (_, objects_map) = compute_objects(
                &mut tx,
                &self.files,
                user_id,
                Some(ack_boundary),
                history_cutoff,
            )
            .await?;

            let tombstones = load_active_tombstones(&mut *tx, user_id, Some(ack_boundary)).await?;

            let objects = filter_tombstoned(objects_map, &tombstones);

            // Self-heal for bulk history chunks compacted *before*
            // `Database::append`'s permanent-dedup fix was deployed
            // (see the `known_bulk` lookup there): such a chunk's ledger row was
            // never written, and once its `sync_operations` row was deleted by
            // the prune below, the ledger can't be backfilled from SQL alone —
            // its only remaining copy is inside this compressed snapshot blob.
            // So instead: every time an object set is folded into a snapshot
            // here, insert a ledger row for every bulk history object it
            // contains, `ON CONFLICT DO NOTHING` (cheap once already healed).
            // Must run in the same transaction, before `tx.commit()` and before
            // `prune_compacted_operations` below — from the next compaction run
            // on, a bulk object can then never lose both its `sync_operations`
            // row and its ledger row at the same time, closing the gap this
            // fixes. A one-time backfill covered the rows that still existed in
            // `sync_operations` when the ledger was introduced; this covers the
            // rest, one compaction at a time.
            let bulk_ids: Vec<Uuid> = objects
                .iter()
                .filter(|o| o.object_type == "historyVisit" && o.operation_type == "bulkImport")
                .map(|o| o.object_id)
                .collect();
            if !bulk_ids.is_empty() {
                sqlx::query!(
                    r#"
                INSERT INTO sync_objects (user_id, object_type, object_id)
                SELECT $1, 'historyVisit', u.object_id
                FROM UNNEST($2::uuid[]) AS u(object_id)
                ON CONFLICT DO NOTHING
                "#,
                    user_id,
                    &bulk_ids
                )
                .execute(&mut *tx)
                .await?;
            }

            let data = compress_snapshot_data_async(objects).await?;

            // Snapshots have no byte budget. With a separate store the
            // reservation commits on a second pool connection while this
            // transaction stays open.
            let staged = self.stage_file(user_id, &data, None).await?;
            sqlx::query!(
                "INSERT INTO sync_snapshots (user_id, snapshot_cursor, encryption_version, data, file_id, data_sha256) \
                 VALUES ($1, $2, 0, $3, $4, $5)",
                user_id,
                ack_boundary,
                staged.inline(&data),
                staged.file_id(),
                staged.sha256
            )
            .execute(&mut *tx)
            .await?;
            publish_file(&mut tx, &staged).await?;

            // Recount `sync_stats` from scratch (the `sync_stats` table in migrations/0001_init.sql).
            //
            // Objects and tombstones are both read "as of now", so they match.
            // This is usually cheap since `compute_objects` starts from the
            // snapshot just written.
            //
            // Takes the same tag-1 advisory lock as the upload path, so the two
            // can't overwrite each other's counts.
            lock_user_stats(&mut tx, user_id).await?;

            let (_, stats_objects_map) =
                compute_objects(&mut tx, &self.files, user_id, None, history_cutoff).await?;

            // Read tombstones again now that we hold the lock.
            let now_tombstones = load_active_tombstones(&mut *tx, user_id, None).await?;

            let stats_objects = filter_tombstoned(stats_objects_map, &now_tombstones);

            // A full recount, so it can't go negative.
            let mut bookmark_count: i64 = 0;
            let mut tab_count: i64 = 0;
            for obj in &stats_objects {
                match obj.object_type.as_str() {
                    "bookmark" | "bookmarkFolder" => bookmark_count += 1,
                    "tab" => tab_count += 1,
                    _ => {}
                }
            }

            sqlx::query!(
                r#"
            INSERT INTO sync_stats (user_id, bookmark_count, tab_count, updated_at)
            VALUES ($1, $2, $3, now())
            ON CONFLICT (user_id) DO UPDATE SET
                bookmark_count = EXCLUDED.bookmark_count,
                tab_count = EXCLUDED.tab_count,
                updated_at = now()
            "#,
                user_id,
                bookmark_count,
                tab_count
            )
            .execute(&mut *tx)
            .await?;
        }

        // The new snapshot replaces older ones for this user. Small delete, so
        // it's fine in this transaction.
        sqlx::query!(
            "DELETE FROM sync_snapshots WHERE user_id = $1 AND snapshot_cursor < $2",
            user_id,
            ack_boundary
        )
        .execute(&mut *tx)
        .await?;

        // Commit before pruning. Row locks last until commit, so this frees the
        // `sync_stats` lock before the slow delete loop, and uploads don't wait.
        tx.commit().await?;

        // Delete rows the committed snapshot now covers, in separate short
        // transactions. If we crash midway, the rest is picked up next pass.
        self.prune_compacted_operations(config, user_id, ack_boundary)
            .await?;

        Ok(())
    }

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
