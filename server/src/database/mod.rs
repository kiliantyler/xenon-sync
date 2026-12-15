//! The server's data boundary. Each write returns only after its transaction
//! commits. Callers own validation, credentials, caches and notifications.
//! PostgreSQL is the only Rust backend. No executor escapes into AppState.
pub mod postgres;
pub use postgres::restore_backup;
pub(crate) use postgres::script::FORMAT_VERSION as BACKUP_FORMAT_VERSION;
pub(crate) use postgres::AuditRow;
pub use postgres::{connect, Database};
