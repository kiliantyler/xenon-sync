use std::collections::HashMap;

use chrono::{DateTime, Utc};
use futures::TryStreamExt;
use uuid::Uuid;

use crate::error::AppResult;
use crate::files::{Files, Stored};

use crate::sync::conflict::OrderingKey;
use crate::sync::model::SnapshotObject;
use crate::sync::snapshot::{
    decompress_snapshot_data_async, flush_object_group, SnapshotSourceRow,
};
/// Streams rows grouped by object and merges each group as soon as the next
/// one starts. Only one object's rows are in memory at a time.
async fn fold_new_rows_into_objects(
    mut rows: impl futures::Stream<Item = Result<SnapshotSourceRow, sqlx::Error>> + Unpin,
    objects: &mut HashMap<(String, Uuid), SnapshotObject>,
) -> AppResult<()> {
    let mut current_key: Option<(String, Uuid)> = None;
    let mut group: Vec<SnapshotSourceRow> = Vec::new();

    while let Some(row) = rows.try_next().await? {
        let key = (row.object_type.clone(), row.object_id);
        if current_key.as_ref() != Some(&key) {
            if let Some((object_type, object_id)) = current_key.take() {
                flush_object_group(object_type, object_id, std::mem::take(&mut group), objects);
            }
            current_key = Some(key);
        }
        group.push(row);
    }
    if let Some((object_type, object_id)) = current_key {
        flush_object_group(object_type, object_id, group, objects);
    }
    Ok(())
}

/// Turns the account's `history_retention` setting into a cutoff time for
/// `historyVisit` ops. Returns `None` for "unlimited", unknown values, or no
/// settings (keep data when unsure).
///
/// Visits are encrypted, so the cutoff uses upload time
/// (`sync_operations.created_at`), not the visit's real time.
///
/// [`compute_objects`] applies it twice: in SQL on new rows, and in memory
/// on objects from the saved snapshot.
pub(super) async fn history_retention_cutoff<'e, E>(
    executor: E,
    user_id: Uuid,
) -> AppResult<Option<DateTime<Utc>>>
where
    E: sqlx::PgExecutor<'e>,
{
    let retention: Option<String> = sqlx::query_scalar!(
        "SELECT history_retention FROM user_settings WHERE user_id = $1",
        user_id
    )
    .fetch_optional(executor)
    .await?;

    let days: i64 = match retention.as_deref() {
        Some("7d") => 7,
        Some("30d") => 30,
        Some("90d") => 90,
        Some("1y") => 365,
        _ => return Ok(None),
    };
    Ok(Some(Utc::now() - chrono::Duration::days(days)))
}

/// Computes every object's current state as of `ceiling` (or now). Starts
/// from the latest saved snapshot at or below the ceiling and merges newer
/// ops on top, so deleted old rows aren't needed.
///
/// `history_cutoff` drops older `historyVisit` ops (`None` disables it).
///
/// Returns `(resolved_cursor, objects_by_key)`. Callers filter tombstones
/// themselves.
pub(super) async fn compute_objects(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    files: &Files,
    user_id: Uuid,
    ceiling: Option<i64>,
    history_cutoff: Option<DateTime<Utc>>,
) -> AppResult<(i64, HashMap<(String, Uuid), SnapshotObject>)> {
    let stored = |cursor, inline, file_id, sha256| {
        let stored = Stored {
            inline,
            file_id,
            len: None,
            sha256,
        };
        (cursor, stored)
    };
    let base_row: Option<(i64, Stored)> = match ceiling {
        Some(c) => sqlx::query!(
            "SELECT snapshot_cursor, data, file_id, data_sha256 FROM sync_snapshots \
             WHERE user_id = $1 AND snapshot_cursor <= $2 ORDER BY snapshot_cursor DESC LIMIT 1",
            user_id,
            c
        )
        .fetch_optional(&mut **tx)
        .await?
        .map(|r| stored(r.snapshot_cursor, r.data, r.file_id, r.data_sha256)),
        None => sqlx::query!(
            "SELECT snapshot_cursor, data, file_id, data_sha256 FROM sync_snapshots \
             WHERE user_id = $1 ORDER BY snapshot_cursor DESC LIMIT 1",
            user_id
        )
        .fetch_optional(&mut **tx)
        .await?
        .map(|r| stored(r.snapshot_cursor, r.data, r.file_id, r.data_sha256)),
    };

    let (base_cursor, mut objects): (i64, HashMap<(String, Uuid), SnapshotObject>) = match base_row
    {
        Some((cursor, stored)) => {
            // An unreadable snapshot stops here: it is never treated as empty.
            let data = files.open(stored).await?;
            let parsed: Vec<SnapshotObject> = decompress_snapshot_data_async(data).await?;
            let map = parsed
                .into_iter()
                .filter(|o| {
                    history_cutoff
                        .is_none_or(|c| o.object_type != "historyVisit" || o.created_at >= c)
                })
                .map(|o| ((o.object_type.clone(), o.object_id), o))
                .collect();
            (cursor, map)
        }
        None => (0, HashMap::new()),
    };

    let max_op_cursor: i64 = match ceiling {
        Some(c) => sqlx::query_scalar!(
            r#"SELECT COALESCE(MAX(server_cursor), 0) as "c!" FROM sync_operations WHERE user_id = $1 AND server_cursor <= $2"#,
            user_id,
            c
        )
        .fetch_one(&mut **tx)
        .await?,
        None => sqlx::query_scalar!(
            r#"SELECT COALESCE(MAX(server_cursor), 0) as "c!" FROM sync_operations WHERE user_id = $1"#,
            user_id
        )
        .fetch_one(&mut **tx)
        .await?,
    };
    let resolved_cursor = base_cursor.max(max_op_cursor);

    // The history filter only affects historyVisit rows, and does nothing
    // when `history_cutoff` is None.
    //
    // Rows are streamed and ordered by object (not cursor), so only one
    // object's rows are held at a time. The `(user_id, object_type,
    // object_id)` index gives this order without a sort. Per-object
    // `OrderingKey` order is restored in `flush_object_group`.
    match ceiling {
        Some(c) => {
            // Keep encrypted bookmark content separate from its deletion
            // marker until load_active_tombstones checks the suffix. Folding
            // the delete as a terminal winner here would erase the layers.
            let rows = sqlx::query_as!(
                SnapshotSourceRow,
                r#"
                SELECT object_type, object_id, operation_type, encryption_version, payload,
                       lamport_timestamp, device_id, operation_id, created_at, visit_count
                FROM sync_operations
                WHERE user_id = $1 AND server_cursor > $2 AND server_cursor <= $3
                  AND NOT (object_type IN ('bookmark','bookmarkFolder')
                           AND operation_type = 'delete' AND encryption_version > 0)
                  AND (object_type <> 'historyVisit' OR $4::timestamptz IS NULL OR created_at >= $4::timestamptz)
                ORDER BY object_type ASC, object_id ASC
                "#,
                user_id,
                base_cursor,
                c,
                history_cutoff
            )
            .fetch(&mut **tx);
            fold_new_rows_into_objects(rows, &mut objects).await?;
        }
        None => {
            let rows = sqlx::query_as!(
                SnapshotSourceRow,
                r#"
                SELECT object_type, object_id, operation_type, encryption_version, payload,
                       lamport_timestamp, device_id, operation_id, created_at, visit_count
                FROM sync_operations
                WHERE user_id = $1 AND server_cursor > $2
                  AND (object_type <> 'historyVisit' OR $3::timestamptz IS NULL OR created_at >= $3::timestamptz)
                ORDER BY object_type ASC, object_id ASC
                "#,
                user_id,
                base_cursor,
                history_cutoff
            )
            .fetch(&mut **tx);
            fold_new_rows_into_objects(rows, &mut objects).await?;
        }
    }

    // Apply retention to historyVisits that came from the saved snapshot.
    // They never show up in `new_rows` again, so the SQL filter can't catch
    // them. Done after the merge so recent ones get merged first.
    if let Some(cutoff) = history_cutoff {
        objects.retain(|_, obj| obj.object_type != "historyVisit" || obj.created_at >= cutoff);
    }

    Ok((resolved_cursor, objects))
}

/// Active tombstones for `user_id`, keyed by object and valued by the delete
/// op's ordering key (what `filter_tombstoned` compares against).
pub(super) async fn load_active_tombstones<'e, E>(
    executor: E,
    user_id: Uuid,
    ceiling: Option<i64>,
) -> AppResult<HashMap<(String, Uuid), OrderingKey>>
where
    E: sqlx::PgExecutor<'e>,
{
    // A stored prefix must not discard the base of a later committed
    // partial edit. Live reads and stats resolve the entire log.
    let tombstones = sqlx::query!(
        r#"
        SELECT object_type, object_id, lamport_timestamp, device_id, operation_id
        FROM tombstones t
        WHERE user_id = $1 AND active
          AND ($2::bigint IS NULL OR (
            deleted_at_cursor <= $2 AND
            (object_type NOT IN ('bookmark','bookmarkFolder') OR NOT EXISTS (
              SELECT 1 FROM sync_operations o
              WHERE o.user_id = t.user_id AND o.object_type = t.object_type
                AND o.object_id = t.object_id AND o.server_cursor > $2
            ))
          ))
        "#,
        user_id,
        ceiling
    )
    .fetch_all(executor)
    .await?
    .into_iter()
    .map(|r| {
        (
            (r.object_type, r.object_id),
            OrderingKey {
                lamport_timestamp: r.lamport_timestamp,
                device_id: r.device_id,
                operation_id: r.operation_id,
            },
        )
    })
    .collect();
    Ok(tombstones)
}
