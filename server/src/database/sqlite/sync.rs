use super::{Database, BEGIN_WRITE};
use crate::{
    auth::model::AuthenticatedDevice,
    config::Config,
    error::{AppError, AppResult},
    sync::{
        batch::{BatchContext, Decision},
        model::{OperationIn, UploadResponse},
        vocabulary,
    },
};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

impl Database {
    pub(crate) async fn append(
        &self,
        device: &AuthenticatedDevice,
        ops: &mut [OperationIn],
        config: &Config,
    ) -> AppResult<UploadResponse> {
        let mut tx = self.pool.begin_with(BEGIN_WRITE).await?;
        let user = device.user_id;
        let (persisted_last_seq, encryption, usage, mut cursor) =
            sqlx::query_as::<_, (i64, bool, i64, i64)>(
            "SELECT
             d.last_device_sequence,s.require_encryption,coalesce(t.storage_bytes,0),coalesce(c.cursor_value,0)
             FROM devices d JOIN user_settings s ON s.user_id=d.user_id
             LEFT JOIN sync_stats t ON t.user_id=d.user_id
             LEFT JOIN sync_cursors c ON c.user_id=d.user_id AND c.device_id IS NULL
             WHERE d.id=$1 AND d.user_id=$2 AND d.revoked_at IS NULL",
        )
        .bind(device.device_id)
        .bind(user)
        .fetch_optional(&mut *tx)
        .await?.ok_or(AppError::Unauthorized)?;
        let mut existing = HashMap::new();
        let mut owned = HashSet::new();
        let mut known_bulk = HashSet::new();
        for op in ops.iter() {
            if let Some(owner) = sqlx::query_scalar::<_, Uuid>(
                "SELECT user_id FROM sync_operations WHERE operation_id=$1",
            )
            .bind(op.operation_id)
            .fetch_optional(&mut *tx)
            .await?
            {
                existing.insert(op.operation_id, owner);
                continue;
            }
            if !op.is_bulk_history_import()
                && vocabulary::is_origination_operation(&op.object_type, &op.operation_type)
            {
                continue;
            }
            let known: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM sync_objects
                 WHERE user_id=$1 AND object_type=$2 AND object_id=$3)",
            )
            .bind(user)
            .bind(&op.object_type)
            .bind(op.object_id)
            .fetch_one(&mut *tx)
            .await?;
            if known {
                owned.insert((op.object_type.clone(), op.object_id));
                if op.is_bulk_history_import() {
                    known_bulk.insert(op.object_id);
                }
            }
        }
        let (decisions, last_seq) = BatchContext {
            user_id: user,
            existing,
            owned,
            known_bulk,
            persisted_last_seq,
            require_encryption: config.require_encryption || encryption,
            storage_quota_exceeded: usage >= config.max_account_storage_bytes,
        }
        .decide(ops);
        let mut bookmarks = 0i64;
        let mut tabs = 0i64;
        let mut bytes = 0i64;
        let mut hours = HashMap::new();
        for decision in &decisions {
            let Decision::Accept(index) = decision else {
                continue;
            };
            let op = &ops[*index];
            cursor = cursor
                .checked_add(1)
                .ok_or_else(|| anyhow::anyhow!("cursor exhausted"))?;
            let payload = op.payload.get();
            let size = payload.len() as i64;
            bytes += size;
            let visits = if op.is_bulk_history_import() {
                op.visit_count
            } else {
                None
            };
            sqlx::query(
                "INSERT INTO sync_operations
                 (operation_id,user_id,device_id,device_sequence,lamport_timestamp,server_cursor,object_type,
                 object_id,operation_type,encryption_version,payload,visit_count,payload_bytes)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
            )
            .bind(op.operation_id)
            .bind(user)
            .bind(device.device_id)
            .bind(op.device_sequence)
            .bind(op.lamport_timestamp)
            .bind(cursor)
            .bind(&op.object_type)
            .bind(op.object_id)
            .bind(&op.operation_type)
            .bind(op.encryption_version)
            .bind(payload)
            .bind(visits)
            .bind(size)
            .execute(&mut *tx)
            .await?;
            let kind = op.object_type.as_str();
            let action = op.operation_type.as_str();
            if kind == "historyVisit" {
                for (&hour, &count) in op.visit_hours.iter().flatten() {
                    *hours.entry(hour).or_insert(0i64) += count;
                }
            }
            let mut delta = 0;
            if vocabulary::is_origination_operation(kind, action)
                && (kind != "historyVisit" || op.is_bulk_history_import())
            {
                delta = sqlx::query(
                    "INSERT INTO sync_objects(user_id,object_type,object_id) VALUES($1,$2,$3) ON
                     CONFLICT DO NOTHING",
                )
                .bind(user)
                .bind(kind)
                .bind(op.object_id)
                .execute(&mut *tx)
                .await?
                .rows_affected() as i64;
            }
            if vocabulary::is_terminal_operation(kind, action) {
                let active: bool = sqlx::query_scalar(
                    "SELECT active FROM tombstones WHERE user_id=$1 AND object_type=$2 AND object_id=$3",
                )
                .bind(user)
                .bind(kind)
                .bind(op.object_id)
                .fetch_optional(&mut *tx)
                .await?.unwrap_or(false);
                sqlx::query(
                    "INSERT INTO
                     tombstones(user_id,object_type,object_id,deleted_at_cursor,lamport_timestamp,device_id,operation_id)
                     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(user_id,object_type,object_id)
                     DO UPDATE SET
                     active=true,deleted_at_cursor=$4,lamport_timestamp=$5,device_id=$6,operation_id=$7",
                )
                .bind(user)
                .bind(kind)
                .bind(op.object_id)
                .bind(cursor)
                .bind(op.lamport_timestamp)
                .bind(device.device_id)
                .bind(op.operation_id)
                .execute(&mut *tx)
                .await?;
                delta -= i64::from(!active);
            } else if vocabulary::is_restore_operation(kind, action) {
                delta += sqlx::query(
                    "UPDATE tombstones SET active=false WHERE user_id=$1 AND object_type=$2 AND
                     object_id=$3 AND active",
                )
                .bind(user)
                .bind(kind)
                .bind(op.object_id)
                .execute(&mut *tx)
                .await?
                .rows_affected() as i64;
            }
            match kind {
                "bookmark" | "bookmarkFolder" => bookmarks += delta,
                "tab" => tabs += delta,
                _ => {}
            }
        }
        if last_seq != persisted_last_seq {
            for (hour, count) in hours {
                sqlx::query(
                    "INSERT INTO history_visit_hours(user_id,hour,visits) VALUES($1,$2,$3)
                     ON CONFLICT(user_id,hour) DO UPDATE SET visits=visits+$3",
                )
                .bind(user)
                .bind(hour)
                .bind(count)
                .execute(&mut *tx)
                .await?;
            }
            sqlx::query(
                "INSERT INTO sync_stats(user_id,bookmark_count,tab_count,storage_bytes)
                 VALUES($1,max(0,$2),max(0,$3),$4)
                 ON CONFLICT(user_id) DO UPDATE SET bookmark_count=max(0,bookmark_count+$2),
                 tab_count=max(0,tab_count+$3),storage_bytes=storage_bytes+$4,updated_at=CURRENT_TIMESTAMP",
            )
            .bind(user)
            .bind(bookmarks)
            .bind(tabs)
            .bind(bytes)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "INSERT INTO sync_cursors(user_id,cursor_value) VALUES($1,$2)
                 ON CONFLICT(user_id) WHERE device_id IS NULL DO UPDATE SET
                 cursor_value=$2,updated_at=CURRENT_TIMESTAMP",
            )
            .bind(user)
            .bind(cursor)
            .execute(&mut *tx)
            .await?;
            sqlx::query("UPDATE devices SET last_device_sequence=$1 WHERE id=$2")
                .bind(last_seq)
                .bind(device.device_id)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        super::receipt(ops, &decisions, cursor)
    }
}
