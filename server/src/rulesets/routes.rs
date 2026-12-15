//! Selective-sync rulesets (docs/protocol.md §17).
//!
//! The dashboard creates and edits rulesets and assigns devices to them; a
//! device reads the ones assigned to it and enforces them itself. The server
//! stores each ruleset's encrypted `envelope` and the assignments, and never
//! reads the ciphertext.
use std::collections::HashSet;

use axum::extract::{DefaultBodyLimit, Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, put};
use axum::{Json, Router};
use uuid::Uuid;

use crate::auth::extractors::{AuthenticatedUser, CsrfProtectedUser};
use crate::auth::model::AuthenticatedDevice;
use crate::error::{AppError, AppResult};
use crate::middleware::rate_limit::{
    enforce, RULESET_DEVICE_READ_LIMIT, RULESET_READ_LIMIT, RULESET_WRITE_LIMIT,
};
use crate::state::AppState;

use super::model::{
    validate_envelope, AssignRequest, AssignResponse, CreateRequest, ListResponse, RulesetMeta,
    SelfResponse, UpdateRequest, MAX_ASSIGNED_DEVICES,
};

/// Raw body cap: the biggest body is an envelope (64 KB) or a few thousand
/// device ids.
const MAX_BODY_BYTES: usize = 512 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(list).post(create))
        // Static segment: wins over `/{id}`, so "self" is never a ruleset id.
        .route("/self", get(self_rulesets))
        .route("/{id}", put(update).delete(delete_ruleset))
        .route("/{id}/devices", put(assign_devices))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
}

async fn list(
    user: AuthenticatedUser,
    State(state): State<AppState>,
) -> AppResult<Json<ListResponse>> {
    enforce(
        &state.rate_limiter,
        RULESET_READ_LIMIT,
        &format!("user:{}", user.user_id),
    )?;

    let rulesets = state.db.rulesets(user.user_id).await?;
    Ok(Json(ListResponse { rulesets }))
}

async fn create(
    CsrfProtectedUser(user): CsrfProtectedUser,
    State(state): State<AppState>,
    Json(req): Json<CreateRequest>,
) -> AppResult<(StatusCode, Json<RulesetMeta>)> {
    enforce(
        &state.rate_limiter,
        RULESET_WRITE_LIMIT,
        &format!("user:{}", user.user_id),
    )?;
    validate_envelope(&req.envelope)?;

    let inserted = state.db.create_ruleset(user.user_id, req).await?;

    crate::audit::log(&state, Some(user.user_id), None, "ruleset_created").await;
    Ok((StatusCode::CREATED, Json(inserted)))
}

/// Parses `If-Match`: the revision the client last saw, bare or quoted.
fn if_match_revision(headers: &HeaderMap) -> AppResult<i64> {
    headers
        .get(axum::http::header::IF_MATCH)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.trim().trim_matches('"'))
        .and_then(|v| v.parse::<i64>().ok())
        .ok_or_else(|| AppError::Validation("If-Match revision is required".into()))
}

async fn update(
    CsrfProtectedUser(user): CsrfProtectedUser,
    State(state): State<AppState>,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
    Json(req): Json<UpdateRequest>,
) -> AppResult<Json<RulesetMeta>> {
    enforce(
        &state.rate_limiter,
        RULESET_WRITE_LIMIT,
        &format!("user:{}", user.user_id),
    )?;
    let expected = if_match_revision(&headers)?;
    validate_envelope(&req.envelope)?;

    let (updated, devices) = state
        .db
        .update_ruleset(user.user_id, id, req, expected)
        .await?;
    state
        .notifications()
        .notify_ruleset_changed(user.user_id, &devices);

    crate::audit::log(&state, Some(user.user_id), None, "ruleset_updated").await;
    Ok(Json(updated))
}

async fn delete_ruleset(
    CsrfProtectedUser(user): CsrfProtectedUser,
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
) -> AppResult<StatusCode> {
    enforce(
        &state.rate_limiter,
        RULESET_WRITE_LIMIT,
        &format!("user:{}", user.user_id),
    )?;

    let devices = state.db.delete_ruleset(user.user_id, id).await?;

    state
        .notifications()
        .notify_ruleset_changed(user.user_id, &devices);
    crate::audit::log(&state, Some(user.user_id), None, "ruleset_deleted").await;
    Ok(StatusCode::NO_CONTENT)
}

/// Replaces a ruleset's device list with exactly `deviceIds`.
async fn assign_devices(
    CsrfProtectedUser(user): CsrfProtectedUser,
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Json(req): Json<AssignRequest>,
) -> AppResult<Json<AssignResponse>> {
    enforce(
        &state.rate_limiter,
        RULESET_WRITE_LIMIT,
        &format!("user:{}", user.user_id),
    )?;
    if req.device_ids.len() > MAX_ASSIGNED_DEVICES {
        return Err(AppError::Validation("too many devices".into()));
    }
    let mut seen = HashSet::new();
    let wanted: Vec<Uuid> = req
        .device_ids
        .into_iter()
        .filter(|d| seen.insert(*d))
        .collect();

    let before = state.db.assign_devices(user.user_id, id, &wanted).await?;

    let after: HashSet<Uuid> = wanted.iter().copied().collect();
    let changed: Vec<Uuid> = before.symmetric_difference(&after).copied().collect();
    if !changed.is_empty() {
        state
            .notifications()
            .notify_ruleset_changed(user.user_id, &changed);
        crate::audit::log(&state, Some(user.user_id), None, "ruleset_assigned").await;
    }
    Ok(Json(AssignResponse { device_ids: wanted }))
}

/// The rulesets assigned to the calling device. Possibly none.
async fn self_rulesets(
    device: AuthenticatedDevice,
    State(state): State<AppState>,
) -> AppResult<Json<SelfResponse>> {
    enforce(
        &state.rate_limiter,
        RULESET_DEVICE_READ_LIMIT,
        &device.device_id.to_string(),
    )?;
    let rulesets = state.db.device_rulesets(&device).await?;
    Ok(Json(SelfResponse { rulesets }))
}
