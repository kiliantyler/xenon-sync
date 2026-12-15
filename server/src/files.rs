//! Encrypted file storage: the Files owner in docs/architecture.md and
//! docs/protocol.md §18.4. A store keeps opaque, immutable bytes under an
//! internal id. The data store owns every reference, owner, quota and expiry.
//! No id, path, URL or credential from here reaches a client.

use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::AppResult;

/// Byte storage kept apart from the database. The data store stages bytes
/// here before it commits their reference, and removes them only after no
/// reference is left.
pub trait FileStore: Send + Sync {
    /// Stores all of `bytes` under `id`, or fails. An id is written once:
    /// the same bytes again succeed, other bytes fail. Dropping the future
    /// stops the transfer: nothing is written under `id` afterwards.
    fn stage<'a>(&'a self, id: Uuid, bytes: &'a [u8]) -> BoxFuture<'a, anyhow::Result<()>>;
    /// The longest one `stage` call may run before the server drops it. The
    /// server caps this well under a reservation's lifetime, so cleanup
    /// never removes a file while its transfer is still writing.
    fn stage_deadline(&self) -> Duration {
        Duration::from_secs(10 * 60)
    }
    /// The bytes under `id`, or `None` when the store holds none.
    fn read(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<Option<Vec<u8>>>>;
    /// Removes the bytes under `id`. Removing an absent id succeeds.
    fn remove(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<()>>;
}

/// Where new snapshots and restore points keep their bytes. Chosen by the
/// operator, independently of the database.
#[derive(Clone, Default)]
pub enum Files {
    /// In the row that references them, committed with it.
    #[default]
    Database,
    /// In a separate store. Rows hold only the id, length and digest.
    Store(Arc<dyn FileStore>),
}

impl Files {
    /// Reads `FILE_STORAGE`. An unknown provider fails startup: the server
    /// never falls back to another store.
    pub fn from_env() -> anyhow::Result<Self> {
        parse_file_storage(std::env::var("FILE_STORAGE").ok().as_deref())
    }

    /// The complete, verified bytes of a stored file. A missing, short or
    /// altered file is an error and is never served in part.
    pub(crate) async fn open(&self, stored: Stored) -> AppResult<Vec<u8>> {
        let bytes = match (stored.inline, stored.file_id, self) {
            (Some(bytes), _, _) => bytes,
            (None, Some(id), Files::Store(store)) => store
                .read(id)
                .await?
                .ok_or_else(|| anyhow::anyhow!("a referenced file is missing from the store"))?,
            (None, _, _) => {
                return Err(anyhow::anyhow!("a referenced file is not in this file store").into())
            }
        };
        if stored.len.is_some_and(|len| len != bytes.len() as i64) {
            return Err(anyhow::anyhow!("a stored file has the wrong length").into());
        }
        if stored.sha256.is_some_and(|digest| digest != sha256(&bytes)) {
            return Err(anyhow::anyhow!("a stored file does not match its digest").into());
        }
        Ok(bytes)
    }
}

fn parse_file_storage(raw: Option<&str>) -> anyhow::Result<Files> {
    match raw.map(str::trim).filter(|v| !v.is_empty()) {
        None | Some("database") => Ok(Files::Database),
        Some(other) => Err(anyhow::anyhow!(
            "FILE_STORAGE must be database, got {other:?}"
        )),
    }
}

/// Where one row keeps its bytes and what it recorded about them.
pub(crate) struct Stored {
    pub inline: Option<Vec<u8>>,
    pub file_id: Option<Uuid>,
    /// `None` when the row records no length.
    pub len: Option<i64>,
    /// `None` for a row written before digests were recorded.
    pub sha256: Option<Vec<u8>>,
}

/// Bytes ready to be referenced by the row the caller inserts.
pub(crate) struct Staged {
    pub(crate) file_id: Option<Uuid>,
    pub sha256: Vec<u8>,
}

impl Staged {
    pub fn file_id(&self) -> Option<Uuid> {
        self.file_id
    }

    /// What the referencing row stores inline: nothing once a separate
    /// store holds the bytes.
    pub fn inline<'a>(&self, bytes: &'a [u8]) -> Option<&'a [u8]> {
        self.file_id.is_none().then_some(bytes)
    }
}

// ponytail: hashed on the request task, like the JSON around it. Move to
// spawn_blocking if stored files grow far past the 32 MiB restore point cap.
pub(crate) fn sha256(bytes: &[u8]) -> Vec<u8> {
    Sha256::digest(bytes).to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_known_provider_is_selected() {
        assert!(matches!(parse_file_storage(None), Ok(Files::Database)));
        assert!(matches!(
            parse_file_storage(Some(" database ")),
            Ok(Files::Database)
        ));
        let refused = parse_file_storage(Some("s3")).err().map(|e| e.to_string());
        assert_eq!(
            refused.as_deref(),
            Some("FILE_STORAGE must be database, got \"s3\"")
        );
    }
}
