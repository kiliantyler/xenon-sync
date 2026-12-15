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
    tx: &mut sqlx::Transaction<'_, super::Engine>,
    user_id: Uuid,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO sync_rulesets (user_id, is_default) VALUES ($1, true)
         ON CONFLICT (user_id) WHERE is_default DO NOTHING",
    )
    .bind(user_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Assigns a new device to its account's Default ruleset. Called by
/// `insert_device`, so every way a device gets created is
/// covered. Creates the Default first if the account somehow has none.
pub(super) async fn assign_to_default(
    tx: &mut sqlx::Transaction<'_, super::Engine>,
    user_id: Uuid,
    device_id: Uuid,
) -> AppResult<()> {
    create_default(tx, user_id).await?;
    sqlx::query(
        "INSERT INTO sync_ruleset_assignments (ruleset_id, device_id)
         SELECT id, $2 FROM sync_rulesets WHERE user_id = $1 AND is_default
         ON CONFLICT DO NOTHING",
    )
    .bind(user_id)
    .bind(device_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Drops every assignment of a revoked device. A revoked row is never deleted,
/// so the `ON DELETE CASCADE` doesn't cover it.
pub(super) async fn unassign_device<'e, E>(executor: E, device_id: Uuid) -> AppResult<()>
where
    E: sqlx::Executor<'e, Database = super::Engine>,
{
    sqlx::query("DELETE FROM sync_ruleset_assignments WHERE device_id = $1")
        .bind(device_id)
        .execute(executor)
        .await?;
    Ok(())
}

async fn assigned_devices<'e, E>(executor: E, ruleset_id: Uuid) -> AppResult<Vec<Uuid>>
where
    E: sqlx::Executor<'e, Database = super::Engine>,
{
    Ok(sqlx::query_scalar(
        "SELECT a.device_id FROM sync_ruleset_assignments a
         JOIN devices d ON d.id = a.device_id
         WHERE a.ruleset_id = $1 AND d.revoked_at IS NULL",
    )
    .bind(ruleset_id)
    .fetch_all(executor)
    .await?)
}

impl Database {
    pub(crate) async fn rulesets(&self, user_id: Uuid) -> AppResult<Vec<RulesetEntry>> {
        let rows = sqlx::query_as::<_, RulesetMeta>(
            "SELECT id, revision, is_default, envelope, created_at, updated_at
             FROM sync_rulesets WHERE user_id = $1
             ORDER BY is_default DESC, created_at ASC, id ASC",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;

        let assignments = sqlx::query_as::<_, (Uuid, Uuid)>(
            "SELECT a.ruleset_id, a.device_id
             FROM sync_ruleset_assignments a
             JOIN sync_rulesets r ON r.id = a.ruleset_id
             JOIN devices d ON d.id = a.device_id
             WHERE r.user_id = $1 AND d.revoked_at IS NULL
             ORDER BY a.assigned_at ASC, a.device_id ASC",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?;

        let mut by_ruleset: HashMap<Uuid, Vec<Uuid>> = HashMap::new();
        for a in assignments {
            by_ruleset.entry(a.0).or_default().push(a.1);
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
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        // Count and insert under a per-user advisory lock (tag 3), so concurrent
        // creates can't exceed the cap.
        dialect!(
            {
                sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 3))")
                    .bind(user_id.to_string())
                    .execute(&mut *tx)
                    .await?;
            },
            {}
        );
        let count =
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM sync_rulesets WHERE user_id = $1")
                .bind(user_id)
                .fetch_one(&mut *tx)
                .await?;
        if count >= MAX_RULESETS_PER_ACCOUNT {
            return Err(AppError::Conflict("ruleset_limit_reached".into()));
        }

        // Same answer whether the id is taken by this account or another one.
        let inserted = sqlx::query_as::<_, RulesetMeta>(
            "INSERT INTO sync_rulesets (id, user_id, envelope) VALUES ($1, $2, $3)
             ON CONFLICT (id) DO NOTHING
             RETURNING id, revision, is_default, envelope, created_at, updated_at",
        )
        .bind(req.id)
        .bind(user_id)
        .bind(req.envelope)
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
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        // The `revision = $4` guard makes this a compare-and-swap: of two
        // concurrent saves from the same base revision, exactly one wins.
        let updated = sqlx::query_as::<_, RulesetMeta>(
            "UPDATE sync_rulesets
             SET envelope = $3, revision = revision + 1, updated_at = CURRENT_TIMESTAMP
             WHERE id = $1 AND user_id = $2 AND revision = $4
             RETURNING id, revision, is_default, envelope, created_at, updated_at",
        )
        .bind(id)
        .bind(user_id)
        .bind(req.envelope)
        .bind(expected)
        .fetch_optional(&mut *tx)
        .await?;

        let Some(updated) = updated else {
            let exists = sqlx::query_scalar::<_,bool>(r#"SELECT EXISTS(SELECT 1 FROM sync_rulesets WHERE id = $1 AND user_id = $2) AS "exists!""#)
            .bind(id)
            .bind(user_id)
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
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        let is_default = sqlx::query_scalar::<_, bool>(dialect!(
            "SELECT is_default FROM sync_rulesets WHERE id = $1 AND user_id = $2 FOR UPDATE",
            "SELECT is_default FROM sync_rulesets WHERE id = $1 AND user_id = $2"
        ))
        .bind(id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::NotFound)?;
        if is_default {
            return Err(AppError::Conflict("default_ruleset_protected".into()));
        }

        let devices = assigned_devices(&mut *tx, id).await?;
        sqlx::query("DELETE FROM sync_rulesets WHERE id = $1 AND user_id = $2")
            .bind(id)
            .bind(user_id)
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
        let mut tx = self.pool.begin_with(super::BEGIN_WRITE).await?;
        sqlx::query_scalar::<_, Uuid>(dialect!(
            "SELECT id FROM sync_rulesets WHERE id = $1 AND user_id = $2 FOR UPDATE",
            "SELECT id FROM sync_rulesets WHERE id = $1 AND user_id = $2"
        ))
        .bind(id)
        .bind(user_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(AppError::NotFound)?;

        // Every id must be an active device of this account. Same answer for
        // another account's device and an unknown one.
        let before: HashSet<Uuid> = assigned_devices(&mut *tx, id).await?.into_iter().collect();
        dialect!(
            {
                let valid = sqlx::query_scalar::<_, i64>(
                    "SELECT COUNT(*) FROM devices
                     WHERE user_id = $1 AND revoked_at IS NULL AND id = ANY($2)",
                )
                .bind(user_id)
                .bind(wanted)
                .fetch_one(&mut *tx)
                .await?;
                if valid != wanted.len() as i64 {
                    return Err(AppError::Validation("unknown device".into()));
                }

                sqlx::query(
                    "DELETE FROM sync_ruleset_assignments
                     WHERE ruleset_id = $1 AND device_id <> ALL($2)",
                )
                .bind(id)
                .bind(wanted)
                .execute(&mut *tx)
                .await?;
                sqlx::query(
                    "INSERT INTO sync_ruleset_assignments (ruleset_id, device_id)
                     SELECT $1, UNNEST($2::uuid[])
                     ON CONFLICT DO NOTHING",
                )
                .bind(id)
                .bind(wanted)
                .execute(&mut *tx)
                .await?;
            },
            {
                let mut seen = HashSet::new();
                for device in wanted {
                    let valid: bool = sqlx::query_scalar(
                        "SELECT EXISTS(SELECT 1 FROM devices WHERE id=$1 AND user_id=$2 AND revoked_at IS
                         NULL)",
                    )
                    .bind(device)
                    .bind(user_id)
                    .fetch_one(&mut *tx)
                    .await?;
                    if !valid || !seen.insert(*device) {
                        return Err(AppError::Validation("unknown device".into()));
                    }
                    sqlx::query(
                        "INSERT INTO sync_ruleset_assignments(ruleset_id,device_id) VALUES ($1,$2) ON
                         CONFLICT DO NOTHING",
                    )
                    .bind(id)
                    .bind(device)
                    .execute(&mut *tx)
                    .await?;
                }
                for device in before.difference(&seen) {
                    sqlx::query(
                        "DELETE FROM sync_ruleset_assignments WHERE ruleset_id=$1 AND device_id=$2",
                    )
                    .bind(id)
                    .bind(device)
                    .execute(&mut *tx)
                    .await?;
                }
            }
        );
        tx.commit().await?;

        Ok(before)
    }

    pub(crate) async fn device_rulesets(
        &self,
        device: &AuthenticatedDevice,
    ) -> AppResult<Vec<DeviceRuleset>> {
        let rulesets = sqlx::query_as::<_, DeviceRuleset>(
            "SELECT r.id, r.revision, r.is_default, r.envelope
             FROM sync_rulesets r
             JOIN sync_ruleset_assignments a ON a.ruleset_id = r.id
             WHERE a.device_id = $1 AND r.user_id = $2
             ORDER BY r.is_default DESC, r.created_at ASC, r.id ASC",
        )
        .bind(device.device_id)
        .bind(device.user_id)
        .fetch_all(&self.pool)
        .await?;

        Ok(rulesets)
    }
}
