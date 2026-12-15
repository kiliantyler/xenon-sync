//! Account deletion, shared by `DELETE /auth/account` and the operator's
//! `xenon-sync-server delete-account <email>` command (docs/security.md §11).

use crate::database::Database;
use uuid::Uuid;

use crate::auth::normalize_email;
use crate::error::AppResult;

/// What the database cascade can't reach: the deleted account's web-session
/// hashes and device ids, so a running server can purge its in-memory caches.
pub struct DeletedAccount {
    pub session_hashes: Vec<String>,
    pub device_ids: Vec<Uuid>,
}

/// The operator command's entry point: deletes the account registered under
/// `email`, audited as `account_deleted_by_operator`. Returns `None` if no
/// account uses that email.
///
/// Runs in its own process, so it can't touch a running server's caches:
/// that server keeps accepting the account's cached sessions and device
/// tokens until their entries expire (`WEB_SESSION_CACHE_TTL` and
/// `DEVICE_REVOCATION_CACHE_TTL`, 30 seconds).
pub async fn delete_user_by_email(db: &Database, email: &str) -> AppResult<Option<DeletedAccount>> {
    let email = normalize_email(email);
    let user_id = db.account_id(&email).await?;
    match user_id {
        Some(user_id) => db.delete_user(user_id, "account_deleted_by_operator").await,
        None => Ok(None),
    }
}
