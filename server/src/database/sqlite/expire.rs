use super::Database;
use crate::{error::AppResult, housekeeping::DELETE_CHUNK_SIZE};
use chrono::{DateTime, Utc};
impl Database {
    pub(super) async fn expire_tombstones(&self, cutoff: DateTime<Utc>) -> AppResult<u64> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        let count = {
            sqlx::query(
                "DELETE FROM tombstones WHERE id IN (
                 SELECT id FROM tombstones WHERE object_type IN ('tab','window') AND created_at < $1
                 ORDER BY created_at LIMIT $2)",
            )
            .bind(cutoff)
            .bind(DELETE_CHUNK_SIZE)
            .execute(&mut *tx)
            .await?
            .rows_affected()
        };
        tx.commit().await?;
        Ok(count)
    }
    pub(super) async fn expire_history(&self) -> AppResult<u64> {
        let result = sqlx::query(
            "DELETE FROM history_visit_hours WHERE rowid IN (
             SELECT h.rowid FROM history_visit_hours h JOIN user_settings u ON
             u.user_id=h.user_id
             WHERE julianday(h.hour)<julianday('now')-CASE u.history_retention
             WHEN '7d' THEN 8 WHEN '30d' THEN 31 WHEN '90d' THEN 91 WHEN '1y' THEN 366 END
             ORDER BY h.hour LIMIT $1)",
        )
        .bind(DELETE_CHUNK_SIZE)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected())
    }
    pub(super) async fn expire_points(&self, cutoff: DateTime<Utc>) -> AppResult<u64> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        let count = {
            let rows = sqlx::query_as::<_, (uuid::Uuid, i64)>(
                "DELETE FROM bookmark_restore_points WHERE rowid IN (
                 SELECT old.rowid FROM bookmark_restore_points old WHERE NOT old.pinned AND
                 old.created_at < $1
                 AND EXISTS(SELECT 1 FROM bookmark_restore_points newer WHERE
                 newer.user_id=old.user_id
                 AND (newer.created_at,newer.id)>(old.created_at,old.id))
                 ORDER BY old.created_at LIMIT $2) RETURNING user_id,size_bytes",
            )
            .bind(cutoff)
            .bind(DELETE_CHUNK_SIZE)
            .fetch_all(&mut *tx)
            .await?;
            let mut totals = std::collections::HashMap::<uuid::Uuid, i64>::new();
            for &(user, bytes) in &rows {
                *totals.entry(user).or_default() += bytes;
            }
            for (user, bytes) in totals {
                sqlx::query(
                    "UPDATE sync_stats SET
                     restore_point_bytes=max(restore_point_bytes-$2,0),updated_at=CURRENT_TIMESTAMP
                     WHERE user_id=$1",
                )
                .bind(user)
                .bind(bytes)
                .execute(&mut *tx)
                .await?;
            }
            rows.len() as u64
        };
        tx.commit().await?;
        Ok(count)
    }
}
