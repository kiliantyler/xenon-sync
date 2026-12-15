use super::Database;
use crate::auth::model::AuthenticatedDevice;
use crate::error::{AppError, AppResult};
use crate::rulesets::model::{
    CreateRequest, DeviceRuleset, RulesetEntry, RulesetMeta, UpdateRequest,
    MAX_RULESETS_PER_ACCOUNT,
};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Creates the account's Default ruleset (empty: no envelope), if it has none.
/// Called at registration, inside the same transaction as the user row.
pub(super) async fn create_default(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: Uuid,
) -> AppResult<()> {
    sqlx::query!(
        "INSERT INTO sync_rulesets (user_id, is_default) VALUES ($1, true)
         ON CONFLICT (user_id) WHERE is_default DO NOTHING",
        user_id
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Assigns a new device to its account's Default ruleset. Called by
/// `insert_device`, so every way a device gets created is
/// covered. Creates the Default first if the account somehow has none.
pub(super) async fn assign_to_default(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: Uuid,
    device_id: Uuid,
) -> AppResult<()> {
    create_default(tx, user_id).await?;
    sqlx::query!(
        "INSERT INTO sync_ruleset_assignments (ruleset_id, device_id)
         SELECT id, $2 FROM sync_rulesets WHERE user_id = $1 AND is_default
         ON CONFLICT DO NOTHING",
        user_id,
        device_id
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Drops every assignment of a revoked device. A revoked row is never deleted,
/// so the `ON DELETE CASCADE` doesn't cover it.
pub(super) async fn unassign_device<'e, E>(executor: E, device_id: Uuid) -> AppResult<()>
where
    E: sqlx::PgExecutor<'e>,
{
    sqlx::query!(
        "DELETE FROM sync_ruleset_assignments WHERE device_id = $1",
        device_id
    )
    .execute(executor)
    .await?;
    Ok(())
}

async fn assigned_devices<'e, E>(executor: E, ruleset_id: Uuid) -> AppResult<Vec<Uuid>>
where
    E: sqlx::PgExecutor<'e>,
{
    Ok(sqlx::query_scalar!(
        "SELECT a.device_id FROM sync_ruleset_assignments a
         JOIN devices d ON d.id = a.device_id
         WHERE a.ruleset_id = $1 AND d.revoked_at IS NULL",
        ruleset_id
    )
    .fetch_all(executor)
    .await?)
}

impl Database {
    pub(crate) async fn rulesets(&self, user_id: Uuid) -> AppResult<Vec<RulesetEntry>> {
        let rows = sqlx::query!(
            "SELECT id, revision, is_default, envelope, created_at, updated_at
         FROM sync_rulesets WHERE user_id = $1
         ORDER BY is_default DESC, created_at ASC, id ASC",
            user_id
        )
        .fetch_all(&self.pool)
        .await?;

        let assignments = sqlx::query!(
            "SELECT a.ruleset_id, a.device_id
         FROM sync_ruleset_assignments a
         JOIN sync_rulesets r ON r.id = a.ruleset_id
         JOIN devices d ON d.id = a.device_id
         WHERE r.user_id = $1 AND d.revoked_at IS NULL
         ORDER BY a.assigned_at ASC, a.device_id ASC",
            user_id
        )
        .fetch_all(&self.pool)
        .await?;

        let mut by_ruleset: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
        for a in assignments {
            by_ruleset
                .entry(a.ruleset_id)
                .or_default()
                .push(a.device_id);
        }

        let rulesets = rows
            .into_iter()
            .map(|r| RulesetEntry {
                device_ids: by_ruleset.remove(&r.id).unwrap_or_default(),
                id: r.id,
                revision: r.revision,
                is_default: r.is_default,
                envelope: r.envelope,
                created_at: r.created_at,
                updated_at: r.updated_at,
            })
            .collect();

        Ok(rulesets)
    }

    pub(crate) async fn create_ruleset(
        &self,
        user_id: Uuid,
        req: CreateRequest,
    ) -> AppResult<RulesetMeta> {
        let mut tx = self.pool.begin().await?;
        // Count and insert under a per-user advisory lock (tag 3), so concurrent
        // creates can't exceed the cap.
        sqlx::query!(
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 3))",
            user_id.to_string()
        )
        .execute(&mut *tx)
        .await?;
        let count = sqlx::query_scalar!(
            r#"SELECT COUNT(*) AS "count!" FROM sync_rulesets WHERE user_id = $1"#,
            user_id
        )
        .fetch_one(&mut *tx)
        .await?;
        if count >= MAX_RULESETS_PER_ACCOUNT {
            return Err(AppError::Conflict("ruleset_limit_reached".into()));
        }

        // Same answer whether the id is taken by this account or another one.
        let inserted = sqlx::query_as!(
            RulesetMeta,
            "INSERT INTO sync_rulesets (id, user_id, envelope) VALUES ($1, $2, $3)
         ON CONFLICT (id) DO NOTHING
         RETURNING id, revision, is_default, envelope, created_at, updated_at",
            req.id,
            user_id,
            req.envelope
        )
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| AppError::Conflict("ruleset_exists".into()))?;
        tx.commit().await?;

        Ok(inserted)
    }

    pub(crate) async fn update_ruleset(
        &self,
        user_id: Uuid,
        id: Uuid,
        req: UpdateRequest,
        expected: i64,
    ) -> AppResult<(RulesetMeta, Vec<Uuid>)> {
        let mut tx = self.pool.begin().await?;
        // The `revision = $4` guard makes this a compare-and-swap: of two
        // concurrent saves from the same base revision, exactly one wins.
        let updated = sqlx::query_as!(
            RulesetMeta,
            "UPDATE sync_rulesets
         SET envelope = $3, revision = revision + 1, updated_at = now()
         WHERE id = $1 AND user_id = $2 AND revision = $4
         RETURNING id, revision, is_default, envelope, created_at, updated_at",
            id,
            user_id,
            req.envelope,
            expected
        )
        .fetch_optional(&mut *tx)
        .await?;

        let Some(updated) = updated else {
            let exists = sqlx::query_scalar!(
                r#"SELECT EXISTS(SELECT 1 FROM sync_rulesets WHERE id = $1 AND user_id = $2) AS "exists!""#,
                id,
                user_id
            )
            .fetch_one(&mut *tx)
            .await?;
            return Err(if exists {
                AppError::Conflict("revision_conflict".into())
            } else {
                AppError::NotFound
            });
        };

        // Read targets after commit: a device that registered during the edit
        // either appears here or reads the new revision itself.
        tx.commit().await?;
        let devices = assigned_devices(&self.pool, id).await?;
        Ok((updated, devices))
    }

    pub(crate) async fn delete_ruleset(&self, user_id: Uuid, id: Uuid) -> AppResult<Vec<Uuid>> {
        let mut tx = self.pool.begin().await?;
        let is_default = sqlx::query_scalar!(
            "SELECT is_default FROM sync_rulesets WHERE id = $1 AND user_id = $2 FOR UPDATE",
            id,
            user_id
        )
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::NotFound)?;
        if is_default {
            return Err(AppError::Conflict("default_ruleset_protected".into()));
        }

        let devices = assigned_devices(&mut *tx, id).await?;
        sqlx::query!(
            "DELETE FROM sync_rulesets WHERE id = $1 AND user_id = $2",
            id,
            user_id
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        Ok(devices)
    }

    pub(crate) async fn assign_devices(
        &self,
        user_id: Uuid,
        id: Uuid,
        wanted: &[Uuid],
    ) -> AppResult<HashSet<Uuid>> {
        let mut tx = self.pool.begin().await?;
        sqlx::query_scalar!(
            "SELECT id FROM sync_rulesets WHERE id = $1 AND user_id = $2 FOR UPDATE",
            id,
            user_id
        )
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::NotFound)?;

        // Every id must be an active device of this account. Same answer for
        // another account's device and an unknown one.
        let valid = sqlx::query_scalar!(
            r#"SELECT COUNT(*) AS "count!" FROM devices
           WHERE user_id = $1 AND revoked_at IS NULL AND id = ANY($2)"#,
            user_id,
            wanted
        )
        .fetch_one(&mut *tx)
        .await?;
        if valid != wanted.len() as i64 {
            return Err(AppError::Validation("unknown device".into()));
        }

        let before: HashSet<Uuid> = assigned_devices(&mut *tx, id).await?.into_iter().collect();

        sqlx::query!(
            "DELETE FROM sync_ruleset_assignments
         WHERE ruleset_id = $1 AND device_id <> ALL($2)",
            id,
            wanted
        )
        .execute(&mut *tx)
        .await?;
        sqlx::query!(
            "INSERT INTO sync_ruleset_assignments (ruleset_id, device_id)
         SELECT $1, UNNEST($2::uuid[])
         ON CONFLICT DO NOTHING",
            id,
            wanted
        )
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;

        Ok(before)
    }

    pub(crate) async fn device_rulesets(
        &self,
        device: &AuthenticatedDevice,
    ) -> AppResult<Vec<DeviceRuleset>> {
        let rulesets = sqlx::query_as!(
            DeviceRuleset,
            "SELECT r.id, r.revision, r.is_default, r.envelope
         FROM sync_rulesets r
         JOIN sync_ruleset_assignments a ON a.ruleset_id = r.id
         WHERE a.device_id = $1 AND r.user_id = $2
         ORDER BY r.is_default DESC, r.created_at ASC, r.id ASC",
            device.device_id,
            device.user_id
        )
        .fetch_all(&self.pool)
        .await?;

        Ok(rulesets)
    }
}
