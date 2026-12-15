use super::restore;
use crate::config::Config;
use anyhow::Context;
use chrono::Utc;
use sqlx::ConnectOptions;
pub async fn restore_backup(
    config: &Config,
    file: Option<&str>,
    confirm: impl FnOnce(&restore::Preview) -> anyhow::Result<bool>,
) -> anyhow::Result<restore::Report> {
    let options: sqlx::postgres::PgConnectOptions = config
        .database_url
        .parse()
        .context("DATABASE_URL is not a valid Postgres address")?;
    let options = options.log_statements(tracing::log::LevelFilter::Off);
    restore::ensure_no_other_sessions(&options).await?;

    let db = super::connect(config).await?;

    let result = restore::run(&db.pool, &config.backup, file, Utc::now(), confirm).await;
    db.close().await;
    result
}
