use super::files::publish_file;
use super::stats::lock_user_stats;
use super::Database;
use crate::auth::model::AuthenticatedDevice;
use crate::config::Config;
use crate::error::{AppError, AppResult};
use crate::files::{Files, Stored};
use crate::restore_points::model::{RestorePointMeta, UploadRequest};
use uuid::Uuid;

// Keep the projection shared and the left join nullable even for a
// device whose name is non-null in the devices table.
macro_rules! point_metadata {
    ($clause:literal, $($arg:expr),+) => {
        sqlx::query_as::<_,RestorePointMeta>(concat!(
            r#"SELECT p.id, p.kind, p.bookmark_count, p.encryption_version, p.codec, p.size_bytes,
                      p.pinned, p.created_at, p.last_restored_at, p.device_id, d.name AS device_name
               FROM bookmark_restore_points p
               LEFT JOIN devices d ON d.id = p.device_id
               WHERE p.user_id = $1 "#, $clause))$(.bind($arg))+
    };
}

async fn fetch_meta<'e, E>(
    executor: E,
    user_id: Uuid,
    id: Uuid,
) -> AppResult<Option<RestorePointMeta>>
where
    E: sqlx::Executor<'e, Database = super::Engine>,
{
    Ok(point_metadata!("AND p.id = $2", user_id, id)
        .fetch_optional(executor)
        .await?)
}

/// Adds `delta` (may be negative) to `sync_stats.restore_point_bytes`,
/// creating the row if the account has none yet.
async fn adjust_restore_point_bytes(
    tx: &mut sqlx::Transaction<'_, super::Engine>,
    user_id: Uuid,
    delta: i64,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO sync_stats (user_id,restore_point_bytes)
         VALUES ($1, CASE WHEN CAST($2 AS BIGINT) > 0 THEN $2 ELSE 0 END)
         ON CONFLICT(user_id) DO UPDATE SET
           restore_point_bytes = CASE WHEN sync_stats.restore_point_bytes + $2 > 0
             THEN sync_stats.restore_point_bytes + $2 ELSE 0 END,
           updated_at = CURRENT_TIMESTAMP",
    )
    .bind(user_id)
    .bind(delta)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Answers a retried upload with its existing point (the same id again is the
/// same point), or refuses one the account's settings and limits rule out.
/// `None` admits a new point.
async fn admit(
    conn: &mut <super::Engine as sqlx::Database>::Connection,
    device: &AuthenticatedDevice,
    req: &UploadRequest,
    config: &Config,
) -> AppResult<Option<RestorePointMeta>> {
    // The grant is checked again where the point commits (docs/protocol.md
    // §18.4): staging may have taken a while. The share lock makes a
    // revocation wait for this transaction or be seen by it.
    let active = sqlx::query_scalar::<_, bool>(dialect!(
        "SELECT revoked_at IS NULL FROM devices WHERE id = $1 AND user_id = $2 FOR SHARE",
        "SELECT revoked_at IS NULL FROM devices WHERE id = $1 AND user_id = $2"
    ))
    .bind(device.device_id)
    .bind(device.user_id)
    .fetch_optional(&mut *conn)
    .await?
    .unwrap_or(false);
    if !active {
        return Err(AppError::Unauthorized);
    }

    if let Some(existing) = fetch_meta(&mut *conn, device.user_id, req.id).await? {
        return Ok(Some(existing));
    }

    let (require_encryption, automatic) = sqlx::query_as::<_, (bool, bool)>(
        "SELECT require_encryption, restore_points_automatic FROM user_settings WHERE
         user_id = $1",
    )
    .bind(device.user_id)
    .fetch_optional(&mut *conn)
    .await?
    .ok_or(AppError::NotFound)?;

    if req.encryption_version == 0 && (config.require_encryption || require_encryption) {
        return Err(AppError::Validation("encryption required".into()));
    }
    if req.kind != "manual" && !automatic {
        return Err(AppError::Conflict("restore_points_disabled".into()));
    }
    if req.kind == "scheduled" {
        let recent = sqlx::query_scalar::<_, bool>(
            r#"SELECT EXISTS(
                SELECT 1 FROM bookmark_restore_points
                WHERE user_id = $1 AND kind = 'scheduled'
                  AND created_at > $2
            ) AS "exists!""#,
        )
        .bind(device.user_id)
        .bind(
            chrono::Utc::now()
                - chrono::Duration::seconds(config.restore_points.scheduled_min_interval_secs),
        )
        .fetch_one(&mut *conn)
        .await?;
        if recent {
            return Err(AppError::Conflict("restore_point_recent".into()));
        }
    }
    Ok(None)
}

impl Database {
    pub(crate) async fn save_restore_point(
        &self,
        device: &AuthenticatedDevice,
        req: &UploadRequest,
        config: &Config,
    ) -> AppResult<RestorePointMeta> {
        let limits = &config.restore_points;
        let envelope_text = req.envelope.get();
        let size = envelope_text.len() as i64;

        // A separate store receives the bytes before the reference commits,
        // so answer a retry or a refusal first and stage nothing for it.
        if matches!(self.files, Files::Store(_)) {
            let mut conn = self.pool.acquire().await?;
            if let Some(existing) = admit(&mut conn, device, req, config).await? {
                return Ok(existing);
            }
        }
        let staged = self
            .stage_file(
                device.user_id,
                envelope_text.as_bytes(),
                Some(limits.max_account_bytes),
            )
            .await?;

        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        lock_user_stats(&mut tx, device.user_id).await?;
        if let Some(existing) = admit(&mut tx, device, req, config).await? {
            return Ok(existing);
        }

        sqlx::query(r#"INSERT INTO bookmark_restore_points
            (id, user_id, device_id, kind, bookmark_count, encryption_version, codec, envelope, size_bytes,
             file_id, envelope_sha256)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)"#)
        .bind(req.id)
        .bind(device.user_id)
        .bind(device.device_id)
        .bind(&req.kind)
        .bind(req.bookmark_count as i32)
        .bind(req.encryption_version)
        .bind(&req.codec)
        .bind(staged.inline(envelope_text.as_bytes()))
        .bind(size as i32)
        .bind(staged.file_id())
        .bind(&staged.sha256)
        .execute(&mut *tx)
        .await?;

        let mut delta = size;
        // A victim may vanish to a concurrent prune; re-count once before giving up.
        let mut retried = false;
        loop {
            let (count, used) = sqlx::query_as::<_, (i64, i64)>(
                r#"SELECT COUNT(*), COALESCE(SUM(size_bytes), 0)
               FROM bookmark_restore_points WHERE user_id = $1"#,
            )
            .bind(device.user_id)
            .fetch_one(&mut *tx)
            .await?;
            if count <= limits.max_per_account && used <= limits.max_account_bytes {
                break;
            }
            // Oldest unpinned first, automatic kinds before manual ones. The new
            // point is never its own victim.
            let evicted = sqlx::query_scalar::<_, i32>(
                r#"DELETE FROM bookmark_restore_points
               WHERE (user_id, id) = (
                   SELECT user_id, id FROM bookmark_restore_points
                   WHERE user_id = $1 AND NOT pinned AND id <> $2
                   ORDER BY (kind = 'manual') ASC, created_at ASC, id ASC
                   LIMIT 1
               )
               RETURNING size_bytes"#,
            )
            .bind(device.user_id)
            .bind(req.id)
            .fetch_optional(&mut *tx)
            .await?;
            match evicted {
                Some(evicted_size) => {
                    delta -= i64::from(evicted_size);
                    retried = false;
                }
                None if !retried => retried = true,
                // Only pinned points (and the new one) are left. Dropping `tx`
                // rolls the insert back.
                None => return Err(AppError::Conflict("restore_point_limit".into())),
            }
        }

        adjust_restore_point_bytes(&mut tx, device.user_id, delta).await?;
        publish_file(&mut tx, &staged).await?;
        let meta = fetch_meta(&mut *tx, device.user_id, req.id)
            .await?
            .ok_or(AppError::NotFound)?;
        tx.commit().await?;

        Ok(meta)
    }

    pub(crate) async fn restore_points(&self, user_id: Uuid) -> AppResult<Vec<RestorePointMeta>> {
        let points = point_metadata!("ORDER BY p.created_at DESC, p.id DESC", user_id)
            .fetch_all(&self.pool)
            .await?;

        Ok(points)
    }

    pub(crate) async fn load_restore_point(
        &self,
        user_id: Uuid,
        id: Uuid,
    ) -> AppResult<(RestorePointMeta, Vec<u8>)> {
        let meta = fetch_meta(&self.pool, user_id, id)
            .await?
            .ok_or(AppError::NotFound)?;
        let (inline, file_id, size, sha256) = sqlx::query_as::<
            _,
            (Option<Vec<u8>>, Option<Uuid>, i32, Option<Vec<u8>>),
        >(
            "SELECT envelope, file_id, size_bytes, envelope_sha256 FROM bookmark_restore_points \
             WHERE user_id = $1 AND id = $2",
        )
        .bind(user_id)
        .bind(id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(AppError::NotFound)?;
        let bytes = self
            .files
            .open(Stored {
                inline,
                file_id,
                len: Some(i64::from(size)),
                sha256,
            })
            .await?;

        Ok((meta, bytes))
    }

    pub(crate) async fn pin_restore_point(
        &self,
        user_id: Uuid,
        id: Uuid,
        pin: bool,
        max_pinned: i64,
    ) -> AppResult<(RestorePointMeta, bool)> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        lock_user_stats(&mut tx, user_id).await?;
        let current = fetch_meta(&mut *tx, user_id, id)
            .await?
            .ok_or(AppError::NotFound)?;

        if pin == current.pinned {
            return Ok((current, false));
        }
        if pin {
            let pinned = sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM bookmark_restore_points WHERE user_id = $1 AND pinned",
            )
            .bind(user_id)
            .fetch_one(&mut *tx)
            .await?;
            if pinned >= max_pinned {
                return Err(AppError::Conflict("restore_point_pin_limit".into()));
            }
        }
        sqlx::query(
            "UPDATE bookmark_restore_points SET pinned = $3 WHERE user_id = $1 AND id = $2",
        )
        .bind(user_id)
        .bind(id)
        .bind(pin)
        .execute(&mut *tx)
        .await?;
        let meta = fetch_meta(&mut *tx, user_id, id)
            .await?
            .ok_or(AppError::NotFound)?;
        tx.commit().await?;

        Ok((meta, true))
    }

    pub(crate) async fn delete_restore_point(&self, user_id: Uuid, id: Uuid) -> AppResult<()> {
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        lock_user_stats(&mut tx, user_id).await?;
        let size = sqlx::query_scalar::<_, i32>(
            "DELETE FROM bookmark_restore_points WHERE user_id = $1 AND id = $2 RETURNING
             size_bytes",
        )
        .bind(user_id)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::NotFound)?;
        adjust_restore_point_bytes(&mut tx, user_id, -i64::from(size)).await?;
        tx.commit().await?;

        Ok(())
    }

    pub(crate) async fn mark_restored(&self, user_id: Uuid, id: Uuid) -> AppResult<()> {
        let updated = sqlx::query(
            "UPDATE bookmark_restore_points SET last_restored_at = CURRENT_TIMESTAMP WHERE
             user_id = $1 AND id = $2",
        )
        .bind(user_id)
        .bind(id)
        .execute(&self.pool)
        .await?;
        if updated.rows_affected() == 0 {
            return Err(AppError::NotFound);
        }

        Ok(())
    }
}
