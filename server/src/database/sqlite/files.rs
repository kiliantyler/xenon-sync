use super::Database;
use crate::{
    error::AppResult,
    files::{sha256, Files, Staged},
};
use uuid::Uuid;

impl Database {
    pub(super) async fn stage_file(
        &self,
        _: Uuid,
        bytes: &[u8],
        _: Option<i64>,
    ) -> AppResult<Staged> {
        if !matches!(self.files, Files::Database) {
            return Err(anyhow::anyhow!("SQLite requires database file storage").into());
        }
        Ok(Staged {
            file_id: None,
            sha256: sha256(bytes),
        })
    }
    pub(crate) async fn sweep_files(&self) -> AppResult<u64> {
        Ok(0)
    }
}

// Inline bytes commit with their row and have no publication record.
pub(super) async fn publish_file(
    _: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    _: &Staged,
) -> AppResult<()> {
    Ok(())
}
