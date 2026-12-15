//! Delivery contract for server routes (protocol §18.5). Transport framing,
//! subscription lifetimes and backpressure belong to the adapter.

use crate::auth::model::AuthenticatedDevice;
use uuid::Uuid;

#[derive(Debug, PartialEq, Eq)]
#[must_use]
pub enum Delivery {
    /// Accepted by the live channel. The peer may still disconnect.
    Delivered,
    /// No active channel or no capacity. Never queue for later.
    Unavailable,
}

pub trait Notifications: Send + Sync {
    /// Publish only after commit. Receivers pull from their own acknowledgement.
    fn notify_changes(&self, user_id: Uuid, cursor: i64, exclude_device_id: Option<Uuid>);
    fn notify_ruleset_changed(&self, user_id: Uuid, device_ids: &[Uuid]);
    /// Refetch pending requests. This hint never carries an approval.
    fn notify_auth_request(&self, user_id: Uuid);

    fn send_tab(
        &self,
        sender: &AuthenticatedDevice,
        target: Uuid,
        id: Uuid,
        envelope: serde_json::Value,
    ) -> Delivery;
    fn online_device_ids(&self, user_id: Uuid) -> Vec<Uuid>;
    fn disconnect_device(&self, user_id: Uuid, device_id: Uuid);
}
