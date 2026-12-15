use chrono::{DateTime, Utc};
use serde::Serialize;
use uuid::Uuid;

#[derive(Debug, Serialize)]
pub struct UserPublic {
    pub id: Uuid,
    pub email: String,
}

/// The authenticated web-account principal, extracted from a valid session
/// cookie. See docs/security.md §1.1.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct AuthenticatedUser {
    pub user_id: Uuid,
    pub email: String,
}

/// The authenticated device principal, extracted from a valid device access
/// token. See docs/security.md §1.2 and docs/protocol.md §7.
#[derive(Debug, Clone)]
pub struct AuthenticatedDevice {
    pub device_id: Uuid,
    pub user_id: Uuid,
}

/// Material common to password and approved web logins.
#[derive(sqlx::FromRow)]
pub(crate) struct LoginAccount {
    pub id: Uuid,
    pub email: String,
    pub wrapped_account_key: String,
    pub kdf_salt: String,
    pub kdf_params: serde_json::Value,
    pub account_key_version: i32,
}

/// Only derived verifiers and opaque wraps cross the data boundary.
pub(crate) struct PasswordChange {
    pub password_hash: String,
    pub kdf_salt: String,
    pub kdf_params: serde_json::Value,
    pub wrapped_ak: String,
}

pub(crate) struct PasswordReset {
    pub password: PasswordChange,
    pub recovery_hash: String,
    pub recovery_wrapped_ak: String,
}

#[derive(sqlx::FromRow)]
pub(crate) struct RecoveryAccount {
    pub(crate) id: Uuid,
    pub(crate) recovery_auth_hash: String,
    pub(crate) recovery_wrapped_account_key: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
#[derive(sqlx::FromRow)]
pub(crate) struct WebSessionPublic {
    pub(crate) id: Uuid,
    pub(crate) created_at: DateTime<Utc>,
    pub(crate) expires_at: DateTime<Utc>,
    pub(crate) user_agent: Option<String>,
    pub(crate) ip_address: Option<String>,
    pub(crate) current: bool,
}
