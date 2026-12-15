use axum::extract::State;
use axum::routing::get;
use axum::{Json, Router};
use serde::{Deserialize, Serialize};

use crate::auth::extractors::AnyAuthenticatedUser;
use crate::error::{AppError, AppResult};
use crate::middleware::rate_limit::{enforce, SYNC_SETTINGS_LIMIT};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new().route("/", get(get_settings).patch(update_settings))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[derive(sqlx::FromRow)]
pub struct UserSettings {
    pub sync_bookmarks: bool,
    pub sync_history: bool,
    pub sync_tabs: bool,
    pub sync_tab_groups: bool,
    pub sync_extensions: bool,
    pub tab_restore_policy: String,
    pub history_retention: String,
    pub require_encryption: bool,
    pub extension_storage_allowlist: serde_json::Value,
    pub extension_storage_denylist: serde_json::Value,
    pub restore_points_automatic: bool,
}

async fn get_settings(
    user: AnyAuthenticatedUser,
    State(state): State<AppState>,
) -> AppResult<Json<UserSettings>> {
    enforce(
        &state.rate_limiter,
        SYNC_SETTINGS_LIMIT,
        &user.rate_limit_key,
    )?;

    let settings = state.db.settings(user.user_id).await?;

    Ok(Json(with_effective_encryption(settings, &state)))
}

/// The per-user `require_encryption` column has no API to set it, so on its
/// own it would always read false. What uploads are actually checked against
/// is the server-wide flag OR the column (`sync::routes::process_batch`);
/// report that, so clients see whether plaintext would be rejected.
fn with_effective_encryption(mut settings: UserSettings, state: &AppState) -> UserSettings {
    settings.require_encryption |= state.config.require_encryption;
    settings
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSettingsRequest {
    pub sync_bookmarks: Option<bool>,
    pub sync_history: Option<bool>,
    pub sync_tabs: Option<bool>,
    pub sync_tab_groups: Option<bool>,
    pub sync_extensions: Option<bool>,
    pub tab_restore_policy: Option<String>,
    pub history_retention: Option<String>,
    pub restore_points_automatic: Option<bool>,
}

const VALID_RESTORE_POLICIES: &[&str] = &["disabled", "ask", "automatic"];
const VALID_RETENTIONS: &[&str] = &["7d", "30d", "90d", "1y", "unlimited"];

async fn update_settings(
    user: crate::auth::extractors::AnyAuthorizedMutator,
    State(state): State<AppState>,
    Json(req): Json<UpdateSettingsRequest>,
) -> AppResult<Json<UserSettings>> {
    enforce(
        &state.rate_limiter,
        SYNC_SETTINGS_LIMIT,
        &user.rate_limit_key,
    )?;

    if let Some(ref p) = req.tab_restore_policy {
        if !VALID_RESTORE_POLICIES.contains(&p.as_str()) {
            return Err(AppError::Validation("invalid tab restore policy".into()));
        }
    }
    if let Some(ref r) = req.history_retention {
        if !VALID_RETENTIONS.contains(&r.as_str()) {
            return Err(AppError::Validation("invalid history retention".into()));
        }
    }

    let settings = state.db.update_settings(user.user_id, req).await?;

    crate::audit::log(&state, Some(user.user_id), None, "settings_updated").await;

    Ok(Json(with_effective_encryption(settings, &state)))
}
