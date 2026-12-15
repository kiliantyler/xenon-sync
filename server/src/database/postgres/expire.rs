use super::Database;
use crate::{error::AppResult, housekeeping::DELETE_CHUNK_SIZE};
use chrono::{DateTime, Utc};
impl Database {
    pub(super) async fn expire_tombstones(&self, cutoff: DateTime<Utc>) -> AppResult<u64> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        let count = {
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

            rows_affected
        };
        tx.commit().await?;
        Ok(count)
    }
    pub(super) async fn expire_history(&self) -> AppResult<u64> {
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
    }
    pub(super) async fn expire_points(&self, cutoff: DateTime<Utc>) -> AppResult<u64> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        let count = {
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

            rows_affected
        };
        tx.commit().await?;
        Ok(count)
    }
}
