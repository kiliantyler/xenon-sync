use std::{path::PathBuf, process::Command};
use uuid::Uuid;

pub struct Installation(pub PathBuf);

impl Installation {
    pub fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("xenon-{}", Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    pub fn url(&self) -> String {
        format!("sqlite://{}/sync.db", self.0.display())
    }

    pub fn command(&self, action: &str) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_xenon-sync-server"));
        cmd.current_dir(&self.0)
            .env_clear()
            .env("DATABASE_URL", self.url())
            .env("JWT_SIGNING_KEY", "test-signing-key-at-least-32-bytes-long")
            .env("BACKUP_DIR", &self.0)
            .env(
                "BACKUP_ENCRYPTION_KEY",
                "temporary-backup-key-at-least-32-bytes",
            )
            .arg(action);
        cmd
    }

    pub fn init(&self) {
        let result = self.command("init-sqlite").output().unwrap();
        assert!(
            result.status.success(),
            "explicit SQLite initialization failed: {}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
}

impl Drop for Installation {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}
