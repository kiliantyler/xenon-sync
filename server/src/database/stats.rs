use super::snapshot::history_retention_cutoff;
use super::Database;
use crate::error::{AppError, AppResult};
use crate::sync::settings::{UpdateSettingsRequest, UserSettings};
use crate::sync::stats::SyncStats;
use chrono::{DateTime, Utc};
type Pool = sqlx::Pool<super::Engine>;
use uuid::Uuid;

/// Sums `history_visit_hours` buckets at or after `cutoff`'s hour (`None` —
/// unlimited retention or no settings row, matching
/// `history_retention_cutoff`'s own convention — sums every bucket). This
/// is what `stats` below returns as `historyVisits` — see docs/protocol.md §8.3.2 for why: it follows real
/// visit time, not upload time, and survives its originating operation
/// being compacted away. Read-only, no lock needed. Bucket precision is one
/// hour, so a visit right at the edge of the retention window may count for
/// up to an hour longer or shorter than the exact cutoff.
async fn history_visit_hours_sum<'e, E>(
    executor: E,
    user_id: Uuid,
    cutoff: Option<DateTime<Utc>>,
) -> AppResult<i64>
where
    E: sqlx::Executor<'e, Database = super::Engine>,
{
    // Cast to bigint explicitly: Postgres's `SUM(bigint)` widens to NUMERIC
    // by default (overflow safety for a plain aggregate), which sqlx can
    // only decode with the `bigdecimal` feature enabled — casting here keeps
    // the column type sqlx already expects everywhere else `visits`/BIGINT
    // counters are summed in this codebase.
    let sum: Option<i64> = sqlx::query_scalar(dialect!(
        "SELECT SUM(visits)::bigint FROM history_visit_hours WHERE user_id=$1 AND ($2::timestamptz IS NULL OR hour >= date_trunc('hour',$2::timestamptz))",
        "SELECT SUM(visits) FROM history_visit_hours WHERE user_id=$1 AND ($2 IS NULL OR hour >= strftime('%Y-%m-%dT%H:00:00+00:00',$2))"
    ))
            .bind(user_id)
            .bind(cutoff)
            .fetch_one(executor)
            .await?;
    Ok(sum.unwrap_or(0))
}

/// `history_visit_hours_sum` over the account's current retention window
/// (`history_retention_cutoff`). What `stats` returns as `historyVisits`.
async fn history_visits_in_retention(db: &Pool, user_id: Uuid) -> AppResult<i64> {
    let history_cutoff = history_retention_cutoff(db, user_id).await?;
    history_visit_hours_sum(db, user_id, history_cutoff).await
}

/// Takes the per-user tag-1 advisory lock that serializes every
/// `sync_stats` / `history_visit_hours` writer: upload (`process_batch`)
/// and compaction's recount. Held until `tx` ends.
pub(super) async fn lock_user_stats(
    tx: &mut sqlx::Transaction<'_, super::Engine>,
    user_id: Uuid,
) -> AppResult<()> {
    dialect!(
        {
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,1))")
                .bind(user_id.to_string())
                .execute(&mut **tx)
                .await?;
        },
        {
            let _ = (tx, user_id);
        }
    );
    Ok(())
}

impl Database {
    pub(crate) async fn stats(
        &self,
        user_id: Uuid,
        config: &crate::config::Config,
    ) -> AppResult<SyncStats> {
        let row = sqlx::query_as::<_, (i64, i64, i64, i64)>(
            "SELECT bookmark_count, tab_count, storage_bytes, restore_point_bytes FROM
             sync_stats WHERE user_id = $1",
        )
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?;

        let storage_limit_bytes = config.max_account_storage_bytes;

        // No `sync_stats` row means no upload has ever changed a count or charged
        // storage for this account, so everything is zero.
        let (bookmarks, tabs, storage_bytes, restore_point_bytes) = row.unwrap_or_default();
        let restore_point_count =
            sqlx::query_scalar("SELECT COUNT(*) FROM bookmark_restore_points WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&self.pool)
                .await?;
        let history_visits = history_visits_in_retention(&self.pool, user_id).await?;
        let stats = SyncStats {
            bookmarks,
            history_visits,
            tabs,
            storage_bytes,
            storage_limit_bytes,
            restore_point_count,
            restore_point_bytes,
            restore_point_limit_bytes: config.restore_points.max_account_bytes,
        };
        Ok(stats)
    }

    pub(crate) async fn settings(&self, user_id: Uuid) -> AppResult<UserSettings> {
        let settings = sqlx::query_as::<_, UserSettings>(
            r#"
        SELECT sync_bookmarks, sync_history, sync_tabs, sync_tab_groups, sync_extensions,
               tab_restore_policy, history_retention, require_encryption,
               extension_storage_allowlist, extension_storage_denylist,
               restore_points_automatic
        FROM user_settings WHERE user_id = $1
        "#,
        )
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(AppError::NotFound)?;
        Ok(settings)
    }

    pub(crate) async fn update_settings(
        &self,
        user_id: Uuid,
        req: UpdateSettingsRequest,
    ) -> AppResult<UserSettings> {
        let settings = sqlx::query_as::<_, UserSettings>(
            r#"
        UPDATE user_settings SET
            sync_bookmarks = COALESCE($2, sync_bookmarks),
            sync_history = COALESCE($3, sync_history),
            sync_tabs = COALESCE($4, sync_tabs),
            sync_tab_groups = COALESCE($5, sync_tab_groups),
            sync_extensions = COALESCE($6, sync_extensions),
            tab_restore_policy = COALESCE($7, tab_restore_policy),
            history_retention = COALESCE($8, history_retention),
            restore_points_automatic = COALESCE($9, restore_points_automatic),
            updated_at = CURRENT_TIMESTAMP
        WHERE user_id = $1
        RETURNING sync_bookmarks, sync_history, sync_tabs, sync_tab_groups, sync_extensions,
                  tab_restore_policy, history_retention, require_encryption,
                  extension_storage_allowlist, extension_storage_denylist,
                  restore_points_automatic
        "#,
        )
        .bind(user_id)
        .bind(req.sync_bookmarks)
        .bind(req.sync_history)
        .bind(req.sync_tabs)
        .bind(req.sync_tab_groups)
        .bind(req.sync_extensions)
        .bind(req.tab_restore_policy)
        .bind(req.history_retention)
        .bind(req.restore_points_automatic)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(AppError::NotFound)?;
        Ok(settings)
    }
}
