use super::{Database, BEGIN_WRITE};
use crate::{
    config::Config,
    error::AppResult,
    files::Stored,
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
        let (bytes, digest) = sqlx::query_as::<_, (Vec<u8>, Vec<u8>)>(
            "SELECT data,data_sha256 FROM sync_snapshots WHERE user_id=$1 AND
             snapshot_cursor>=$2 ORDER BY snapshot_cursor DESC LIMIT 1",
        )
        .bind(user)
        .bind(boundary)
        .fetch_one(&self.pool)
        .await?;
        self.files
            .open(Stored {
                inline: Some(bytes),
                sha256: Some(digest),
                len: None,
                file_id: None,
            })
            .await?;
        let cutoff =
            chrono::Utc::now() - chrono::Duration::seconds(config.tombstone_retention_secs);
        for _ in 0..MAX_PRUNED_PER_PASS / DELETE_CHUNK_SIZE {
            let mut tx = self.pool.begin_with(BEGIN_WRITE).await?;
            let sizes = sqlx::query_scalar::<_, i64>(
                "DELETE FROM sync_operations WHERE id IN (
                 SELECT id FROM sync_operations WHERE user_id=$1 AND server_cursor<=$2
                 AND (operation_type NOT IN ('delete','close') OR created_at<=$3)
                 ORDER BY server_cursor LIMIT $4) RETURNING payload_bytes",
            )
            .bind(user)
            .bind(boundary)
            .bind(cutoff)
            .bind(DELETE_CHUNK_SIZE)
            .fetch_all(&mut *tx)
            .await?;
            if !sizes.is_empty() {
                sqlx::query(
                    "UPDATE sync_stats SET
                     storage_bytes=max(0,storage_bytes-$2),updated_at=CURRENT_TIMESTAMP WHERE user_id=$1",
                )
                .bind(user)
                .bind(sizes.iter().sum::<i64>())
                .execute(&mut *tx)
                .await?;
            }
            tx.commit().await?;
            if sizes.len() < DELETE_CHUNK_SIZE as usize {
                break;
            }
            tokio::time::sleep(PRUNE_COOPERATIVE_DELAY).await;
        }
        Ok(())
    }
}
