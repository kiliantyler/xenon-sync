use super::Database;
use crate::auth::{
    account::DeletedAccount,
    model::{LoginAccount, PasswordChange, PasswordReset, RecoveryAccount, WebSessionPublic},
};
use crate::error::{AppError, AppResult};
use serde_json::Value;
use uuid::Uuid;

impl Database {
    /// Deletes the account and everything under it, recording `audit_event` in
    /// the same transaction. Returns `None` if the account no longer exists (a
    /// concurrent delete won the race).
    ///
    /// Every other table references `users` with `ON DELETE CASCADE` (audit rows
    /// are `SET NULL`, so the event trail survives without the user id), so
    /// deleting the one row is the whole database cleanup.
    pub(crate) async fn delete_user(
        &self,
        user_id: Uuid,
        audit_event: &str,
    ) -> AppResult<Option<DeletedAccount>> {
        let mut tx = self.pool.begin().await?;

        // Lock the user row first. Inserting a session or device takes a
        // FOR KEY SHARE lock on it through the foreign key, so a login or device
        // registration racing with this delete either lands before the lock (and
        // shows up in the lists below) or waits and then fails its foreign key.
        // Without it, the lists could miss a row that the cascade then deletes.
        let locked = sqlx::query!("SELECT id FROM users WHERE id = $1 FOR UPDATE", user_id)
            .fetch_optional(&mut *tx)
            .await?;
        if locked.is_none() {
            return Ok(None);
        }

        let session_hashes = sqlx::query_scalar!(
            "SELECT session_hash FROM web_sessions WHERE user_id = $1",
            user_id
        )
        .fetch_all(&mut *tx)
        .await?;

        let device_ids = sqlx::query_scalar!("SELECT id FROM devices WHERE user_id = $1", user_id)
            .fetch_all(&mut *tx)
            .await?;

        // Written in the same transaction as the delete, so the event exists
        // exactly when the account is gone. The cascade nulls its `user_id`.
        sqlx::query!(
            "INSERT INTO audit_logs (user_id, device_id, event_type) VALUES ($1, NULL, $2)",
            user_id,
            audit_event
        )
        .execute(&mut *tx)
        .await?;

        sqlx::query!("DELETE FROM users WHERE id = $1", user_id)
            .execute(&mut *tx)
            .await?;

        tx.commit().await?;

        Ok(Some(DeletedAccount {
            session_hashes,
            device_ids,
        }))
    }

    pub(crate) async fn account_id(&self, email: &str) -> AppResult<Option<Uuid>> {
        Ok(
            sqlx::query_scalar!("SELECT id FROM users WHERE email = $1", email)
                .fetch_optional(&self.pool)
                .await?,
        )
    }

    pub(crate) async fn prelogin(&self, email: &str) -> AppResult<Option<(String, Value)>> {
        let user = sqlx::query!(
            "SELECT kdf_salt, kdf_params FROM users WHERE email = $1",
            email
        )
        .fetch_optional(&self.pool)
        .await?;

        Ok(user.map(|u| (u.kdf_salt, u.kdf_params)))
    }

    pub(crate) async fn register(
        &self,
        email: &str,
        reset: PasswordReset,
    ) -> AppResult<Option<LoginAccount>> {
        let mut tx = self.pool.begin().await?;

        let insert_result = sqlx::query_as!(
            LoginAccount,
            r#"
        INSERT INTO users (
            email, password_hash, kdf_salt, kdf_params, wrapped_account_key,
            recovery_auth_hash, recovery_wrapped_account_key
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING id, email, kdf_salt, kdf_params, wrapped_account_key, account_key_version
        "#,
            email,
            reset.password.password_hash,
            reset.password.kdf_salt,
            reset.password.kdf_params,
            reset.password.wrapped_ak,
            reset.recovery_hash,
            reset.recovery_wrapped_ak,
        )
        .fetch_one(&mut *tx)
        .await;

        let user = match insert_result {
            Ok(user) => user,
            Err(sqlx::Error::Database(db_err)) if db_err.is_unique_violation() => {
                tx.rollback().await?;
                return Ok(None);
            }
            Err(other) => return Err(other.into()),
        };
        sqlx::query!("INSERT INTO user_settings (user_id) VALUES ($1)", user.id)
            .execute(&mut *tx)
            .await?;

        // Every account has a Default ruleset (docs/protocol.md §17).
        super::rulesets::create_default(&mut tx, user.id).await?;

        tx.commit().await?;

        Ok(Some(user))
    }

    pub(crate) async fn login_account(
        &self,
        email: &str,
    ) -> AppResult<Option<(LoginAccount, String)>> {
        let user = sqlx::query!(
            "SELECT id, email, password_hash, wrapped_account_key, kdf_salt, kdf_params, account_key_version FROM users WHERE email = $1",
            email
        )
        .fetch_optional(&self.pool)
        .await?;

        Ok(user.map(|r| {
            (
                LoginAccount {
                    id: r.id,
                    email: r.email,
                    wrapped_account_key: r.wrapped_account_key,
                    kdf_salt: r.kdf_salt,
                    kdf_params: r.kdf_params,
                    account_key_version: r.account_key_version,
                },
                r.password_hash,
            )
        }))
    }

    pub(crate) async fn password_hash(&self, user_id: Uuid) -> AppResult<String> {
        let row = sqlx::query!("SELECT password_hash FROM users WHERE id = $1", user_id)
            .fetch_one(&self.pool)
            .await?;

        Ok(row.password_hash)
    }

    pub(crate) async fn account_details(
        &self,
        user_id: Uuid,
    ) -> AppResult<(String, String, Value, i32, bool)> {
        let details = sqlx::query_as::<_, (String, String, serde_json::Value, i32, bool)>(
            r#"
            SELECT wrapped_account_key, kdf_salt, kdf_params, account_key_version,
                   recovery_code_confirmed_at IS NOT NULL
            FROM users WHERE id = $1
            "#,
        )
        .bind(user_id)
        .fetch_one(&self.pool)
        .await?;

        Ok(details)
    }

    pub(crate) async fn change_password(
        &self,
        user_id: Uuid,
        password: PasswordChange,
        current_session_hash: Option<String>,
    ) -> AppResult<Vec<String>> {
        let mut tx = self.pool.begin().await?;

        sqlx::query!(
            r#"
        UPDATE users
        SET password_hash = $1, kdf_salt = $2, kdf_params = $3, wrapped_account_key = $4, updated_at = now()
        WHERE id = $5
        "#,
            password.password_hash,
            password.kdf_salt,
            password.kdf_params,
            password.wrapped_ak,
            user_id
        )
        .execute(&mut *tx)
        .await?;

        let revoked_sessions = sqlx::query!(
            r#"
        UPDATE web_sessions
        SET revoked_at = now()
        WHERE user_id = $1 AND revoked_at IS NULL AND session_hash IS DISTINCT FROM $2
        RETURNING session_hash
        "#,
            user_id,
            current_session_hash
        )
        .fetch_all(&mut *tx)
        .await?;

        tx.commit().await?;

        Ok(revoked_sessions
            .into_iter()
            .map(|row| row.session_hash)
            .collect())
    }

    pub(crate) async fn replace_recovery(
        &self,
        user_id: Uuid,
        hash: String,
        wrapped: &str,
    ) -> AppResult<()> {
        sqlx::query(
            r#"
        UPDATE users
        SET recovery_auth_hash = $1, recovery_wrapped_account_key = $2,
            recovery_code_confirmed_at = NULL, updated_at = now()
        WHERE id = $3
        "#,
        )
        .bind(hash)
        .bind(wrapped)
        .bind(user_id)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub(crate) async fn recovery_hash(&self, user_id: Uuid) -> AppResult<String> {
        let hash =
            sqlx::query_scalar::<_, String>("SELECT recovery_auth_hash FROM users WHERE id = $1")
                .bind(user_id)
                .fetch_one(&self.pool)
                .await?;

        Ok(hash)
    }

    pub(crate) async fn confirm_recovery(&self, user_id: Uuid, hash: String) -> AppResult<()> {
        sqlx::query(
            "UPDATE users SET recovery_code_confirmed_at = now() WHERE id = $1 AND recovery_auth_hash = $2",
        )
        .bind(user_id)
        .bind(&hash)
        .execute(&self.pool)
        .await?;

        Ok(())
    }

    pub(crate) async fn recovery_account(&self, email: &str) -> AppResult<Option<RecoveryAccount>> {
        let account = sqlx::query_as!(
            RecoveryAccount,
            "SELECT id, recovery_auth_hash, recovery_wrapped_account_key FROM users WHERE email = $1",
            email
        )
        .fetch_optional(&self.pool)
        .await?;

        Ok(account)
    }

    pub(crate) async fn recover(
        &self,
        account: &RecoveryAccount,
        reset: PasswordReset,
    ) -> AppResult<Vec<String>> {
        let mut tx = self.pool.begin().await?;
        let revoked_sessions = replace_password(
            &mut tx,
            account.id,
            reset,
            Some(&account.recovery_auth_hash),
        )
        .await?;
        tx.commit().await?;

        Ok(revoked_sessions)
    }

    pub(crate) async fn web_sessions(
        &self,
        user_id: Uuid,
        current_hash: Option<String>,
    ) -> AppResult<Vec<WebSessionPublic>> {
        let rows = sqlx::query!(
            r#"
        SELECT id, session_hash, created_at, expires_at, user_agent, ip_address
        FROM web_sessions
        WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()
        ORDER BY created_at DESC
        "#,
            user_id
        )
        .fetch_all(&self.pool)
        .await?;

        let sessions = rows
            .into_iter()
            .map(|r| WebSessionPublic {
                id: r.id,
                created_at: r.created_at,
                expires_at: r.expires_at,
                user_agent: r.user_agent,
                ip_address: r.ip_address,
                current: current_hash.as_deref() == Some(r.session_hash.as_str()),
            })
            .collect();

        Ok(sessions)
    }

    pub(crate) async fn revoke_web_session(&self, user_id: Uuid, id: Uuid) -> AppResult<String> {
        let row = sqlx::query!(
            "UPDATE web_sessions SET revoked_at = now() WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL RETURNING session_hash",
            id,
            user_id
        )
        .fetch_optional(&self.pool)
        .await?;

        let row = row.ok_or(AppError::NotFound)?;

        Ok(row.session_hash)
    }
}

pub(super) async fn replace_password(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user_id: Uuid,
    reset: PasswordReset,
    previous_hash: Option<&str>,
) -> AppResult<Vec<String>> {
    // Matching on the old recovery hash makes the code single-use even when
    // two completions race: only the first one finds the row.
    let updated = sqlx::query(
        r#"
        UPDATE users
        SET password_hash = $1, kdf_salt = $2, kdf_params = $3, wrapped_account_key = $4,
            recovery_auth_hash = $5, recovery_wrapped_account_key = $6,
            recovery_code_confirmed_at = NULL, updated_at = now()
        WHERE id = $7 AND ($8::text IS NULL OR recovery_auth_hash = $8)
        "#,
    )
    .bind(reset.password.password_hash)
    .bind(reset.password.kdf_salt)
    .bind(reset.password.kdf_params)
    .bind(reset.password.wrapped_ak)
    .bind(reset.recovery_hash)
    .bind(reset.recovery_wrapped_ak)
    .bind(user_id)
    .bind(previous_hash)
    .execute(&mut **tx)
    .await?;
    if updated.rows_affected() == 0 {
        return Err(AppError::Unauthorized);
    }

    let revoked_sessions = sqlx::query_scalar!(
        r#"
        UPDATE web_sessions
        SET revoked_at = now()
        WHERE user_id = $1 AND revoked_at IS NULL
        RETURNING session_hash
        "#,
        user_id
    )
    .fetch_all(&mut **tx)
    .await?;
    Ok(revoked_sessions)
}
