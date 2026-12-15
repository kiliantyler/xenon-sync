use chrono::{DateTime, Utc};
use serde::Serialize;
use uuid::Uuid;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
#[derive(sqlx::FromRow)]
pub struct DevicePublic {
    pub id: Uuid,
    pub name: String,
    pub browser: Option<String>,
    pub browser_version: Option<String>,
    pub platform: Option<String>,
    pub extension_version: Option<String>,
    pub last_seen_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

/// `DevicePublic` plus live connection state, for `GET /devices`.
#[derive(Debug, Serialize)]
pub struct DeviceListEntry {
    #[serde(flatten)]
    pub device: DevicePublic,
    /// True while the device has an open websocket.
    pub online: bool,
}

#[derive(sqlx::FromRow)]
pub(crate) struct RefreshCredential {
    pub cred_id: Uuid,
    pub device_id: Uuid,
    pub user_id: Uuid,
    pub cred_revoked_at: Option<DateTime<Utc>>,
    pub device_revoked_at: Option<DateTime<Utc>>,
}

/// What a browser reports about itself when it registers.
pub(crate) struct NewDevice {
    pub name: String,
    pub browser: Option<String>,
    pub browser_version: Option<String>,
    pub platform: Option<String>,
    pub extension_version: Option<String>,
}

/// A device and its newly issued credentials.
pub(crate) struct IssuedDevice {
    pub device_id: Uuid,
    pub access_token: String,
    pub refresh_token: String,
    pub access_token_expires_at: chrono::DateTime<Utc>,
}
