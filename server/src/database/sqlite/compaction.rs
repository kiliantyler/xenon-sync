use super::{Database, BEGIN_WRITE};
use crate::{
    config::Config,
    error::AppResult,
    sync::compaction::{DELETE_CHUNK_SIZE, MAX_PRUNED_PER_PASS, PRUNE_COOPERATIVE_DELAY},
};
use uuid::Uuid;

impl Database {
    pub async fn prune_compacted_operations(
        &self,
        config: &Config,
        user: Uuid,
        boundary: i64,
    ) -> AppResult<()> {
        // Verify every part before deleting the only other copy of the log.
        let mut read = self.pool.begin().await?;
        let (cursor, _) =
            super::snapshot::load_base(&mut read, &self.files, user, i64::MAX, None, false).await?;
        if cursor < boundary {
            return Err(anyhow::anyhow!("no snapshot covers the prune boundary").into());
        }
        read.commit().await?;
        let mut after = 0i64;
        let cutoff =
            chrono::Utc::now() - chrono::Duration::seconds(config.tombstone_retention_secs);
        for _ in 0..MAX_PRUNED_PER_PASS / DELETE_CHUNK_SIZE {
            let mut tx = self.pool.begin_with(BEGIN_WRITE).await?;
            let deleted = sqlx::query_as::<_, (i64, i64)>(
                "DELETE FROM sync_operations WHERE id IN (
                 SELECT id FROM sync_operations WHERE user_id=$1 AND server_cursor<=$2 AND server_cursor>$5
                 AND (operation_type NOT IN ('delete','close') OR created_at<=$3)
                 ORDER BY server_cursor LIMIT $4) RETURNING server_cursor,payload_bytes",
            )
            .bind(user)
            .bind(boundary)
            .bind(cutoff)
            .bind(DELETE_CHUNK_SIZE)
            .bind(after)
            .fetch_all(&mut *tx)
            .await?;
            if let Some(last) = deleted.iter().map(|row| row.0).max() {
                // RETURNING has no guaranteed row order.
                after = last;
                sqlx::query(
                    "UPDATE sync_stats SET
                     storage_bytes=max(0,storage_bytes-$2),updated_at=CURRENT_TIMESTAMP WHERE user_id=$1",
                )
                .bind(user)
                .bind(deleted.iter().map(|row| row.1).sum::<i64>())
                .execute(&mut *tx)
                .await?;
            }
            tx.commit().await?;
            if deleted.len() < DELETE_CHUNK_SIZE as usize {
                break;
            }
            tokio::time::sleep(PRUNE_COOPERATIVE_DELAY).await;
        }
        Ok(())
    }
}
