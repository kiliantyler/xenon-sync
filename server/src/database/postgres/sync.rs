use super::snapshot::{compute_objects, history_retention_cutoff, load_active_tombstones};
use super::stats::lock_user_stats;
use super::Database;
use crate::auth::model::AuthenticatedDevice;
use crate::config::Config;
use crate::error::{AppError, AppResult};
use crate::sync::snapshot::filter_tombstoned;
use crate::sync::{
    batch::{BatchContext, Decision},
    model::{
        DownloadResponse, OperationIn, OperationOut, SnapshotResponse, SnapshotTombstone,
        UploadRejection, UploadResponse,
    },
    vocabulary,
};
use chrono::{DateTime, Utc};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Generic over the executor, so it works with a pool or a transaction.
async fn current_cursor<'e, E>(executor: E, user_id: Uuid) -> AppResult<i64>
where
    E: sqlx::Executor<'e, Database = sqlx::Postgres>,
{
    let cursor: Option<i64> = sqlx::query_scalar!(
        "SELECT cursor_value FROM sync_cursors WHERE user_id = $1 AND device_id IS NULL",
        user_id
    )
    .fetch_optional(executor)
    .await?;
    Ok(cursor.unwrap_or(0))
}

#[derive(sqlx::FromRow)]
struct SizedOpRow {
    server_cursor: i64,
    payload_bytes: i32,
}

/// How `snapshot` starts its transaction. REPEATABLE READ gives all reads
/// one consistent view (docs/protocol.md §10.3), so no object can be newer
/// than `snapshotCursor`. READ ONLY avoids serialization failures. Public so
/// tests can check it.
pub const SNAPSHOT_TX_ISOLATION: &str = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

impl Database {
    pub(crate) async fn append(
        &self,
        device: &AuthenticatedDevice,
        ops: &mut [OperationIn],
        config: &Config,
    ) -> AppResult<UploadResponse> {
        if ops.is_empty() {
            // Empty batch: just return the current cursor, no transaction needed.
            let cursor = current_cursor(&self.pool, device.user_id).await?;
            return Ok(UploadResponse {
                accepted: vec![],
                duplicate: vec![],
                rejected: vec![],
                server_cursor: cursor,
            });
        }

        // The usage read after the account lock must see the batch that held
        // it, whatever isolation level the database role defaults to.
        let mut tx = self
            .pool
            .begin_with("BEGIN ISOLATION LEVEL READ COMMITTED")
            .await?;

        // Account deletion locks the user before cascading to devices.
        // Take the cursor insert's foreign-key lock now, before locking
        // the device, so neither writer can wait on the other in reverse.
        sqlx::query_scalar!(
            "SELECT id FROM users WHERE id = $1 FOR KEY SHARE",
            device.user_id
        )
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::Unauthorized)?;

        // Serialize admission before reading usage, duplicate IDs or ownership.
        // Different devices can otherwise spend the same remaining capacity.
        lock_user_stats(&mut tx, device.user_id).await?;
        // One dedup query for the whole batch. Not scoped to `user_id` in the
        // `WHERE` clause: `operation_id` is globally UNIQUE (migration
        // `0001_init.sql`), so an id owned by another user must still be found
        // here and turned into `operation_id_conflict` below (SEC-08) rather
        // than left to fail the whole batch's INSERT with a 500.
        let op_ids: Vec<Uuid> = ops.iter().map(|o| o.operation_id).collect();
        let existing: HashMap<Uuid, Uuid> = sqlx::query!(
            "SELECT operation_id, user_id FROM sync_operations WHERE operation_id = ANY($1)",
            &op_ids
        )
        .fetch_all(&mut *tx)
        .await?
        .into_iter()
        .map(|r| (r.operation_id, r.user_id))
        .collect();

        // The authentication cache can predate a revocation. Hold the grant
        // through commit so revocation and append have a definite order.
        let persisted_last_seq = sqlx::query_scalar!(
            "SELECT last_device_sequence FROM devices \
             WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL FOR UPDATE",
            device.device_id,
            device.user_id
        )
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::Unauthorized)?;
        // Per-user setting to require encryption, even if the server doesn't.
        // Missing row means not required.
        let user_require_encryption: bool = sqlx::query_scalar!(
            "SELECT require_encryption FROM user_settings WHERE user_id = $1",
            device.user_id
        )
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(false);

        // Pre-batch storage usage (F-04). Read once, like `last_seq` above: a
        // batch that's already under the cap when this is read may still push
        // slightly over it, but the next batch is then rejected, and compaction
        // keeps this figure honest as old operations are pruned. Missing row
        // means a brand-new account with nothing stored yet.
        let storage_bytes_before: i64 = sqlx::query_scalar!(
            "SELECT storage_bytes FROM sync_stats WHERE user_id = $1",
            device.user_id
        )
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(0);
        let storage_quota_exceeded = storage_bytes_before >= config.max_account_storage_bytes;

        // One query to check that every object referenced by a non-create op
        // exists. Objects created earlier in this batch are tracked in
        // `originated_in_batch` instead.
        //
        // Uses `sync_objects`, which compaction never prunes. `sync_operations`
        // loses its `create` rows to compaction, so it can't be used here.
        let mut lookup_types: Vec<String> = Vec::new();
        let mut lookup_ids: Vec<Uuid> = Vec::new();
        for op in ops.iter() {
            if existing.contains_key(&op.operation_id) {
                continue;
            }
            if !vocabulary::is_origination_operation(&op.object_type, &op.operation_type) {
                lookup_types.push(op.object_type.clone());
                lookup_ids.push(op.object_id);
            }
        }
        let owned: HashSet<(String, Uuid)> = if lookup_ids.is_empty() {
            HashSet::new()
        } else {
            sqlx::query!(
                r#"
            SELECT so.object_type, so.object_id
            FROM sync_objects so
            JOIN UNNEST($1::text[], $2::uuid[]) AS lookup(object_type, object_id)
              ON so.object_type = lookup.object_type AND so.object_id = lookup.object_id
            WHERE so.user_id = $3
            "#,
                &lookup_types,
                &lookup_ids,
                device.user_id
            )
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .map(|r| (r.object_type, r.object_id))
            .collect()
        };

        // Permanent dedup for bulk history imports (docs/protocol.md §8.3): a
        // `historyVisit`/`bulkImport` op whose `object_id` was ever accepted
        // must read as `Duplicate` forever, even after `sync::compaction` has
        // deleted its `sync_operations` row (so it no longer matches `existing`
        // above) and even if the client reserves a *fresh* `device_sequence` for
        // the retry (so the sequence-replay check below doesn't catch it
        // either). `sync_objects` is the right table to check against: unlike
        // `sync_operations`, it is never pruned by compaction (see the
        // `sync_objects` table in `0001_init.sql`), and §3 of the fix backfills/maintains a
        // `historyVisit` row per accepted bulk object there specifically so this
        // lookup has something to find. Only bulk ops are looked up — a
        // single-visit `historyVisit`/`visit` op is intentionally cheap to
        // replay (see the ledger-insert filter below) and has no ledger row to
        // match against.
        let mut bulk_lookup_ids: Vec<Uuid> = Vec::new();
        for op in ops.iter() {
            if existing.contains_key(&op.operation_id) {
                continue;
            }
            if op.is_bulk_history_import() {
                bulk_lookup_ids.push(op.object_id);
            }
        }
        let known_bulk: HashSet<Uuid> = if bulk_lookup_ids.is_empty() {
            HashSet::new()
        } else {
            sqlx::query_scalar!(
                r#"
            SELECT object_id FROM sync_objects
            WHERE user_id = $1 AND object_type = 'historyVisit' AND object_id = ANY($2)
            "#,
                device.user_id,
                &bulk_lookup_ids
            )
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .collect()
        };

        let (decisions, last_seq) = BatchContext {
            user_id: device.user_id,
            existing,
            known_bulk,
            owned,
            persisted_last_seq,
            require_encryption: config.require_encryption || user_require_encryption,
            storage_quota_exceeded,
        }
        .decide(ops);
        let accepted_indices: Vec<usize> = decisions
            .iter()
            .filter_map(|d| match d {
                Decision::Accept(i) => Some(*i),
                _ => None,
            })
            .collect();

        let mut server_cursor = 0i64;

        if !accepted_indices.is_empty() {
            // Reserve a block of cursors for all accepted ops in one update.
            // The account lock already serializes uploads across devices.
            let count = accepted_indices.len() as i64;
            let end_cursor: i64 = sqlx::query_scalar!(
                r#"
            INSERT INTO sync_cursors (user_id, device_id, cursor_value)
            VALUES ($1, NULL, $2)
            ON CONFLICT (user_id, device_id)
            DO UPDATE SET cursor_value = sync_cursors.cursor_value + $2, updated_at = now()
            RETURNING cursor_value
            "#,
                device.user_id,
                count
            )
            .fetch_one(&mut *tx)
            .await?;
            let start_cursor = end_cursor - count + 1;
            server_cursor = end_cursor;

            let mut operation_ids = Vec::with_capacity(accepted_indices.len());
            let mut device_sequences = Vec::with_capacity(accepted_indices.len());
            let mut lamport_timestamps = Vec::with_capacity(accepted_indices.len());
            let mut cursors = Vec::with_capacity(accepted_indices.len());
            let mut object_types = Vec::with_capacity(accepted_indices.len());
            let mut object_ids = Vec::with_capacity(accepted_indices.len());
            let mut operation_types = Vec::with_capacity(accepted_indices.len());
            let mut encryption_versions = Vec::with_capacity(accepted_indices.len());
            let mut payloads: Vec<String> = Vec::with_capacity(accepted_indices.len());
            let mut payload_byte_lens: Vec<i32> = Vec::with_capacity(accepted_indices.len());
            let mut visit_counts: Vec<Option<i32>> = Vec::with_capacity(accepted_indices.len());

            // One entry per object: a single upsert can't touch the same
            // tombstone row twice, so keep the last (highest-cursor) op.
            let mut tombstones: HashMap<(String, Uuid), (i64, i64, Uuid)> = HashMap::new();
            let mut restores: HashSet<(String, Uuid)> = HashSet::new();
            // Objects created in this batch, deduped. The value is the visit
            // count (bulkImport's visitCount, else 1) so history stats count
            // visits, not rows (docs/protocol.md §8.3).
            let mut originations: HashMap<(String, Uuid), i64> = HashMap::new();
            // Bulk history objects accepted in this batch, so the ledger-insert
            // filter below can keep their `historyVisit` row (permanent dedup,
            // see `known_bulk` above) while still dropping every other
            // `historyVisit` row, same as before.
            let mut bulk_object_ids: HashSet<Uuid> = HashSet::new();
            // Hourly visit buckets (docs/protocol.md §8.3.2): aggregated across
            // every accepted historyVisit op in this batch, in Rust, so the write
            // below is one UPSERT per distinct hour rather than one per op.
            let mut hour_buckets: HashMap<DateTime<Utc>, i64> = HashMap::new();

            for (i, &op_index) in accepted_indices.iter().enumerate() {
                let cursor = start_cursor + i as i64;
                let op = &mut ops[op_index];
                operation_ids.push(op.operation_id);
                device_sequences.push(op.device_sequence);
                lamport_timestamps.push(op.lamport_timestamp);
                cursors.push(cursor);
                object_types.push(op.object_type.clone());
                object_ids.push(op.object_id);
                operation_types.push(op.operation_type.clone());
                encryption_versions.push(op.encryption_version);
                // `payload` is raw JSON text (`RawValue`, SEC-02), so this is a
                // single byte-for-byte copy of the original wire bytes, bound
                // below as `text[]` and cast `::jsonb` in SQL — the server never
                // builds a `Value` DOM for it.
                let payload_text = op.payload.get();
                // Charged against `sync_stats.storage_bytes` (F-04): the exact
                // wire size of what's actually being stored, checked to
                // `MAX_BULK_HISTORY_PAYLOAD_BYTES`/`MAX_PAYLOAD_BYTES` above, so
                // this always fits comfortably in an `i32` column.
                payload_byte_lens.push(payload_text.len() as i32);
                payloads.push(payload_text.to_string());
                // NULL means one visit; readers use unwrap_or(1).
                let visit_count_i32: Option<i32> = if op.is_bulk_history_import() {
                    op.visit_count.map(|n| n as i32)
                } else {
                    None
                };
                visit_counts.push(visit_count_i32);
                if op.is_bulk_history_import() {
                    bulk_object_ids.insert(op.object_id);
                }
                if op.object_type == "historyVisit" {
                    // Validated present on every `historyVisit` op above.
                    for (hour, count) in op.visit_hours.take().into_iter().flatten() {
                        *hour_buckets.entry(hour).or_insert(0) += count;
                    }
                }

                if vocabulary::is_terminal_operation(&op.object_type, &op.operation_type) {
                    tombstones.insert(
                        (op.object_type.clone(), op.object_id),
                        (cursor, op.lamport_timestamp, op.operation_id),
                    );
                } else if vocabulary::is_restore_operation(&op.object_type, &op.operation_type) {
                    restores.insert((op.object_type.clone(), op.object_id));
                }
                if vocabulary::is_origination_operation(&op.object_type, &op.operation_type) {
                    let count = visit_count_i32.map(|n| n as i64).unwrap_or(1);
                    // Duplicate create in one batch: keep the largest count.
                    originations
                        .entry((op.object_type.clone(), op.object_id))
                        .and_modify(|v| *v = (*v).max(count))
                        .or_insert(count);
                }
            }

            // Incremental `sync_stats` update (the `sync_stats` table in migrations/0001_init.sql).
            // Computed now, before the sets below are moved into the writes.
            //
            // These are net changes, not op counts. An object created and
            // deleted in the same batch nets to 0. An update to an existing
            // object counts 0.
            //
            // historyVisit is create-only, so it only adds. Tabs can close but
            // never restore, so the tab restore term is always 0 today.
            let bookmark_types: &[&str] = &["bookmark", "bookmarkFolder"];
            let tab_types: &[&str] = &["tab"];

            // Objects this batch will tombstone or restore, so we can read their
            // current state before writing. Cloned since the sets are used again.
            let tombstone_keys: HashSet<(String, Uuid)> = tombstones.keys().cloned().collect();
            let restore_keys: HashSet<(String, Uuid)> = restores.clone();
            let touched_keys: Vec<(String, Uuid)> = tombstone_keys
                .iter()
                .cloned()
                .chain(restore_keys.iter().cloned())
                .collect::<HashSet<_>>()
                .into_iter()
                .collect();
            let pre_active: HashSet<(String, Uuid)> = if touched_keys.is_empty() {
                HashSet::new()
            } else {
                let (touched_types, touched_ids): (Vec<String>, Vec<Uuid>) =
                    touched_keys.iter().cloned().unzip();
                sqlx::query!(
                    r#"
                SELECT object_type, object_id FROM tombstones
                WHERE user_id = $1 AND active = true
                AND (object_type, object_id) IN (SELECT * FROM UNNEST($2::text[], $3::uuid[]))
                "#,
                    device.user_id,
                    &touched_types,
                    &touched_ids
                )
                .fetch_all(&mut *tx)
                .await?
                .into_iter()
                .map(|r| (r.object_type, r.object_id))
                .collect()
            };

            sqlx::query!(
                r#"
            INSERT INTO sync_operations
                (operation_id, user_id, device_id, device_sequence, lamport_timestamp,
                 server_cursor, object_type, object_id, operation_type, encryption_version, payload, visit_count, payload_bytes)
            SELECT u.operation_id, $1, $2, u.device_sequence, u.lamport_timestamp,
                   u.server_cursor, u.object_type, u.object_id, u.operation_type,
                   u.encryption_version, u.payload::jsonb, u.visit_count, u.payload_bytes
            FROM UNNEST(
                $3::uuid[], $4::bigint[], $5::bigint[], $6::bigint[],
                $7::text[], $8::uuid[], $9::text[], $10::int[], $11::text[], $12::int[], $13::int[]
            ) AS u(operation_id, device_sequence, lamport_timestamp, server_cursor,
                   object_type, object_id, operation_type, encryption_version, payload, visit_count, payload_bytes)
            "#,
                device.user_id,
                device.device_id,
                &operation_ids,
                &device_sequences,
                &lamport_timestamps,
                &cursors,
                &object_types,
                &object_ids,
                &operation_types,
                &encryption_versions,
                &payloads,
                &visit_counts as &[Option<i32>],
                &payload_byte_lens
            )
            .execute(&mut *tx)
            .await?;

            let batch_storage_bytes: i64 = payload_byte_lens.iter().map(|&b| b as i64).sum();

            // Objects actually new to the ledger this batch (from `RETURNING`).
            // Used instead of `originations` so replayed creates don't count.
            let mut newly_originated: HashSet<(String, Uuid)> = HashSet::new();

            // Write the ledger in the same transaction as the ops, so an accepted
            // `create` always has its ledger row. Re-creates are not an error.
            if !originations.is_empty() {
                // Only keys go to the ledger; the counts were for stats.
                //
                // `historyVisit` is filtered out here *except* for bulk imports,
                // which is the opposite of this filter's original shape. A
                // single-visit `historyVisit`/`visit` op is still dropped: the
                // ownership pre-check above only looks up `sync_objects` for
                // *non-origination* ops, and `visit`'s entire vocabulary is
                // origination-only, so its ledger row could never be read by
                // anything — since the `sync_objects` table (`0001_init.sql`)
                // is never pruned, every synced single visit would
                // otherwise leave one permanent, structurally-unread row here
                // forever. `bulkImport`, by contrast, now needs its row read
                // back by the `known_bulk` lookup above, specifically so a
                // retry (after `sync::compaction` has deleted the original
                // `sync_operations` row) still resolves to `Duplicate` instead
                // of double-counting the visit buckets. One row
                // per accepted bulk chunk is bounded (an import produces a
                // handful of chunks, not one per visit), unlike one row per
                // visit. Every other object type has at least one
                // non-origination op that depends on its ledger row
                // (bookmark/bookmarkFolder: update/move/delete/restore; tab:
                // update/close/activate/move; window: update/close; tabGroup:
                // update/delete; extensionStorageEntry: delete), so they must
                // keep writing it regardless. This filters at the insert site
                // rather than changing `is_origination_operation`'s return
                // value, which other correctness paths (the ownership
                // pre-check skip above) still rely on.
                let (types, ids): (Vec<String>, Vec<Uuid>) = originations
                    .into_keys()
                    .filter(|(object_type, id)| {
                        object_type != "historyVisit" || bulk_object_ids.contains(id)
                    })
                    .unzip();
                if !types.is_empty() {
                    // `RETURNING` only gives back rows that were really inserted,
                    // so a replayed or raced create counts nothing.
                    let rows = sqlx::query!(
                        r#"
                    INSERT INTO sync_objects (user_id, object_type, object_id)
                    SELECT $1, u.object_type, u.object_id
                    FROM UNNEST($2::text[], $3::uuid[]) AS u(object_type, object_id)
                    ON CONFLICT DO NOTHING
                    RETURNING object_type, object_id
                    "#,
                        device.user_id,
                        &types,
                        &ids
                    )
                    .fetch_all(&mut *tx)
                    .await?;
                    newly_originated = rows
                        .into_iter()
                        .map(|r| (r.object_type, r.object_id))
                        .collect();
                }
            }

            if !tombstones.is_empty() {
                let mut types = Vec::with_capacity(tombstones.len());
                let mut ids = Vec::with_capacity(tombstones.len());
                let mut tomb_cursors = Vec::with_capacity(tombstones.len());
                let mut tomb_lamport_timestamps = Vec::with_capacity(tombstones.len());
                let mut tomb_operation_ids = Vec::with_capacity(tombstones.len());
                for ((t, id), (cursor, lamport_timestamp, operation_id)) in tombstones {
                    types.push(t);
                    ids.push(id);
                    tomb_cursors.push(cursor);
                    tomb_lamport_timestamps.push(lamport_timestamp);
                    tomb_operation_ids.push(operation_id);
                }
                // Store the delete op's ordering key so `filter_tombstoned` can
                // compare it with the object's latest update.
                sqlx::query!(
                    r#"
                INSERT INTO tombstones
                    (user_id, object_type, object_id, deleted_at_cursor, active,
                     lamport_timestamp, device_id, operation_id)
                SELECT $1, u.object_type, u.object_id, u.cursor, true, u.lamport_timestamp, $6, u.operation_id
                FROM UNNEST($2::text[], $3::uuid[], $4::bigint[], $5::bigint[], $7::uuid[])
                    AS u(object_type, object_id, cursor, lamport_timestamp, operation_id)
                ON CONFLICT (user_id, object_type, object_id)
                DO UPDATE SET deleted_at_cursor = EXCLUDED.deleted_at_cursor, active = true,
                    lamport_timestamp = EXCLUDED.lamport_timestamp,
                    device_id = EXCLUDED.device_id,
                    operation_id = EXCLUDED.operation_id
                "#,
                    device.user_id,
                    &types,
                    &ids,
                    &tomb_cursors,
                    &tomb_lamport_timestamps,
                    device.device_id,
                    &tomb_operation_ids
                )
                .execute(&mut *tx)
                .await?;
            }

            if !restores.is_empty() {
                let (types, ids): (Vec<String>, Vec<Uuid>) = restores.into_iter().unzip();
                sqlx::query!(
                    r#"
                UPDATE tombstones SET active = false
                WHERE user_id = $1
                AND (object_type, object_id) IN (SELECT * FROM UNNEST($2::text[], $3::uuid[]))
                "#,
                    device.user_id,
                    &types,
                    &ids
                )
                .execute(&mut *tx)
                .await?;
            }

            // Compare each tombstoned/restored object's state before and after
            // this batch. Tombstones are written before restores, so delete then
            // restore in one batch ends inactive.
            //
            // If two batches delete the same object, the second sees it already
            // inactive and counts nothing.
            let now_active = |key: &(String, Uuid)| -> bool {
                !restore_keys.contains(key) && tombstone_keys.contains(key)
            };
            let transition_delta = |types: &[&str]| -> i64 {
                touched_keys
                    .iter()
                    .filter(|k| types.contains(&k.0.as_str()))
                    .map(|k| {
                        let was = pre_active.contains(k);
                        let now = now_active(k);
                        match (was, now) {
                            (false, true) => -1,
                            (true, false) => 1,
                            _ => 0,
                        }
                    })
                    .sum::<i64>()
            };
            let new_origination_delta = |types: &[&str]| -> i64 {
                newly_originated
                    .iter()
                    .filter(|k| types.contains(&k.0.as_str()))
                    .count() as i64
            };

            let bookmark_delta =
                new_origination_delta(bookmark_types) + transition_delta(bookmark_types);
            let tab_delta = new_origination_delta(tab_types) + transition_delta(tab_types);

            // Apply the deltas. Skipped if all are zero.
            //
            // Counts are clamped at zero. The insert clamps the delta itself (it
            // can be negative). The update clamps the sum, using the raw `$2..$4`
            // params, not `EXCLUDED` (which is already clamped). Columns are
            // BIGINT, so no upper clamp is needed.
            //
            // The tag-1 lock taken above is still held here.
            //
            //
            // History visit counts live in `history_visit_hours`, written below.
            if bookmark_delta != 0 || tab_delta != 0 || batch_storage_bytes != 0 {
                sqlx::query!(
                    r#"
                INSERT INTO sync_stats (user_id, bookmark_count, tab_count, storage_bytes)
                VALUES ($1, GREATEST(0::bigint, $2), GREATEST(0::bigint, $3), GREATEST(0::bigint, $4))
                ON CONFLICT (user_id) DO UPDATE SET
                    bookmark_count = GREATEST(0::bigint, sync_stats.bookmark_count + $2),
                    tab_count = GREATEST(0::bigint, sync_stats.tab_count + $3),
                    storage_bytes = GREATEST(0::bigint, sync_stats.storage_bytes + $4),
                    updated_at = now()
                "#,
                    device.user_id,
                    bookmark_delta,
                    tab_delta,
                    batch_storage_bytes
                )
                .execute(&mut *tx)
                .await?;
            }

            // Hourly visit buckets (docs/protocol.md §8.3.2): folded into the
            // same transaction, under the same tag-1 advisory lock acquired
            // above for the `sync_stats` upsert — every accepted historyVisit op
            // is itself an origination (`vocabulary::is_origination_operation`),
            // so `touches_stats` (and therefore the lock) is already guaranteed
            // true whenever `hour_buckets` is non-empty.
            if !hour_buckets.is_empty() {
                let (hours, counts): (Vec<DateTime<Utc>>, Vec<i64>) =
                    hour_buckets.into_iter().unzip();
                sqlx::query!(
                    r#"
                INSERT INTO history_visit_hours (user_id, hour, visits)
                SELECT $1, u.hour, u.visits
                FROM UNNEST($2::timestamptz[], $3::bigint[]) AS u(hour, visits)
                ON CONFLICT (user_id, hour) DO UPDATE SET visits = history_visit_hours.visits + EXCLUDED.visits
                "#,
                    device.user_id,
                    &hours,
                    &counts
                )
                .execute(&mut *tx)
                .await?;
            }

            // Save the new `last_seq` on the device. A plain assignment is safe:
            // the per-device advisory lock is held until commit.
            sqlx::query!(
                "UPDATE devices SET last_device_sequence = $1 WHERE id = $2",
                last_seq,
                device.device_id
            )
            .execute(&mut *tx)
            .await?;
        }

        // Nothing accepted: return the account's current cursor, like the
        // empty-batch case.
        if accepted_indices.is_empty() {
            server_cursor = current_cursor(&mut *tx, device.user_id).await?;
        }

        tx.commit().await?;

        let mut accepted = Vec::new();
        let mut duplicate = Vec::new();
        let mut rejected = Vec::new();
        for (op, decision) in ops.iter().zip(decisions.iter()) {
            match decision {
                Decision::Accept(_) => accepted.push(op.operation_id),
                Decision::Duplicate => duplicate.push(op.operation_id),
                Decision::Rejected(reason) => rejected.push(UploadRejection {
                    operation_id: op.operation_id,
                    reason: reason.to_string(),
                }),
            }
        }

        Ok(UploadResponse {
            accepted,
            duplicate,
            rejected,
            server_cursor,
        })
    }

    pub(crate) async fn changes(
        &self,
        device: &AuthenticatedDevice,
        cursor: i64,
        limit: i64,
        max_payload_bytes: usize,
    ) -> AppResult<DownloadResponse> {
        // One query that reads the cursor bounds and saves the device's cursor.
        //
        // - The upsert only writes when the cursor moved forward, so idle polls
        //   don't write at all.
        // - When it doesn't write, `upsert` returns no rows. That's why we use
        //   `bounds LEFT JOIN upsert ON true`: `bounds` always has one row.
        //   Don't change this to `FROM bounds, upsert`, or idle polls fail
        //   with `RowNotFound`.
        // - The client's cursor is capped at the highest cursor really handed
        //   out (`LEAST($3, allocated.max_allocated)`), so a bad value can't
        //   push compaction's boundary too high.
        let bounds = sqlx::query!(
            r#"
        WITH bounds AS (
            SELECT
                (SELECT MIN(server_cursor) FROM sync_operations WHERE user_id = $1) AS min_cursor,
                (SELECT MAX(snapshot_cursor) FROM sync_snapshots WHERE user_id = $1) AS max_snapshot
        ),
        allocated AS (
            SELECT COALESCE(
                (SELECT cursor_value FROM sync_cursors WHERE user_id = $1 AND device_id IS NULL),
                0
            ) AS max_allocated
        ),
        upsert AS (
            INSERT INTO sync_cursors (user_id, device_id, cursor_value)
            SELECT $1, $2, LEAST($3, allocated.max_allocated)
            FROM allocated
            ON CONFLICT (user_id, device_id)
            DO UPDATE SET cursor_value = EXCLUDED.cursor_value, updated_at = now()
            WHERE sync_cursors.cursor_value < EXCLUDED.cursor_value
            RETURNING 1 AS ok
        )
        SELECT bounds.min_cursor, bounds.max_snapshot, allocated.max_allocated
        FROM bounds
        CROSS JOIN allocated
        LEFT JOIN upsert ON true
        "#,
            device.user_id,
            device.device_id,
            cursor
        )
        .fetch_one(&self.pool)
        .await?;

        // After compaction, a device can only resume from the latest snapshot
        // cursor or later (docs/protocol.md §11). Older cursors, including 0
        // for a new device, must resync from a snapshot (§10.3).
        let raw_floor = bounds.min_cursor.map(|m| m - 1).unwrap_or(0);
        let snapshot_floor = bounds.max_snapshot.unwrap_or(0);
        let floor_cursor = raw_floor.max(snapshot_floor);

        if cursor < floor_cursor {
            return Err(AppError::Conflict("cursor_too_old".into()));
        }

        // A cursor above the highest one ever handed out can't be real. This
        // happens after a DB restore. Without this check, the device would get
        // empty pages forever and miss ops. Send it to `/snapshot` instead.
        if cursor > bounds.max_allocated.unwrap_or(0) {
            return Err(AppError::Conflict("cursor_invalid".into()));
        }

        // Two-phase fetch (SEC-03): first read only cursor + byte size for up to
        // `limit + 1` rows, sized from the stored `payload_bytes`, so no payload
        // reaches Rust yet. Bulk-import payloads are legitimately tens of MB, and
        // pulling every row's full payload before applying the byte cap let an
        // attacker force the server to materialize hundreds of megabytes in one
        // request.
        let fetch_limit = limit + 1;
        let sized_rows = sqlx::query_as::<_, SizedOpRow>(
            r#"
        SELECT server_cursor, payload_bytes
        FROM sync_operations
        WHERE user_id = $1 AND server_cursor > $2
        ORDER BY server_cursor ASC
        LIMIT $3
        "#,
        )
        .bind(device.user_id)
        .bind(cursor)
        .bind(fetch_limit)
        .fetch_all(&self.pool)
        .await?;

        let has_more_by_count = sized_rows.len() as i64 > limit;
        let mut page = sized_rows;
        if has_more_by_count {
            page.truncate(limit as usize);
        }

        // Cap the page by payload bytes. The first row is always kept so paging
        // can't get stuck on a single oversized row.
        let mut accumulated_bytes: i32 = 0;
        let mut byte_cutoff = page.len();
        for (i, row) in page.iter().enumerate() {
            if i > 0 && accumulated_bytes + row.payload_bytes > max_payload_bytes as i32 {
                byte_cutoff = i;
                break;
            }
            accumulated_bytes += row.payload_bytes;
        }
        let has_more_by_bytes = byte_cutoff < page.len();
        if has_more_by_bytes {
            page.truncate(byte_cutoff);
        }

        let has_more = has_more_by_count || has_more_by_bytes;
        let next_cursor = page.last().map(|r| r.server_cursor).unwrap_or(cursor);

        // Only now fetch full rows, scoped to exactly the page just decided.
        let rows = sqlx::query_as!(
            OperationOut,
            r#"
        SELECT operation_id, device_id, device_sequence, lamport_timestamp, object_type,
               object_id, operation_type, encryption_version, payload, server_cursor, created_at
        FROM sync_operations
        WHERE user_id = $1 AND server_cursor > $2 AND server_cursor <= $3
        ORDER BY server_cursor ASC
        "#,
            device.user_id,
            cursor,
            next_cursor
        )
        .fetch_all(&self.pool)
        .await?;

        Ok(DownloadResponse {
            operations: rows,
            next_cursor,
            has_more,
        })
    }

    pub(crate) async fn snapshot(&self, user_id: Uuid) -> AppResult<SnapshotResponse> {
        // Read settings before opening the transaction, to keep it short.
        let history_cutoff = history_retention_cutoff(&self.pool, user_id).await?;

        // Objects and tombstones are read in one REPEATABLE READ transaction so
        // they match (docs/protocol.md §10.3). Committed right after to keep it short.
        let mut tx = self.pool.begin_with(SNAPSHOT_TX_ISOLATION).await?;
        let (snapshot_cursor, objects_map) =
            compute_objects(&mut tx, &self.files, user_id, None, history_cutoff).await?;
        let tombstones = load_active_tombstones(&mut *tx, user_id, None).await?;
        tx.commit().await?;
        let objects = filter_tombstoned(objects_map, &tombstones);

        // Highest encryption version the client needs (docs/protocol.md §10.3).
        let encryption_version = objects
            .iter()
            .map(|o| o.encryption_version)
            .max()
            .unwrap_or(0);

        let tombstones = tombstones
            .into_keys()
            .map(|(object_type, object_id)| SnapshotTombstone {
                object_type,
                object_id,
            })
            .collect();
        Ok(SnapshotResponse {
            snapshot_cursor,
            encryption_version,
            objects,
            tombstones,
        })
    }
}
