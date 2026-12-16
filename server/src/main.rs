use std::future::Future;
use std::io::Write;
use std::net::SocketAddr;
use std::time::Duration;

use xenon_sync_server::auth::account::delete_user_by_email;
use xenon_sync_server::auth::normalize_email;
use xenon_sync_server::config::{BackupOff, Config, LogFormat};
use xenon_sync_server::files::Files;
use xenon_sync_server::state::AppState;
use xenon_sync_server::{app, backup, dashboard, database};

/// How long shutdown waits for in-use database connections to be returned
/// before exiting anyway (e.g. a compaction pass still running).
const POOL_CLOSE_TIMEOUT: Duration = Duration::from_secs(5);

fn main() -> anyhow::Result<()> {
    run_until_shutdown(serve())
}

fn run_until_shutdown(task: impl Future<Output = anyhow::Result<Duration>>) -> anyhow::Result<()> {
    let runtime = tokio::runtime::Runtime::new()?;
    let result = runtime.block_on(task);
    // Dropping Tokio normally waits indefinitely for spawn_blocking.
    // Let started writers finish within the original drain budget only.
    let remaining = result.as_ref().copied().unwrap_or_default();
    runtime.shutdown_timeout(remaining);
    result.map(|_| ())
}

async fn serve() -> anyhow::Result<Duration> {
    let _ = dotenvy::dotenv();

    init_tracing(LogFormat::from_env()?);

    let config = Config::from_env()?;
    let files = Files::from_env()?;

    // Operator commands run once against the database and exit, without
    // starting the server.
    let args: Vec<String> = std::env::args().skip(1).collect();
    if !args.is_empty() {
        return run_command(&config, &args).await.map(|()| Duration::ZERO);
    }
    let dashboard_dir = dashboard::dir_from_env()?;

    if !config.require_encryption {
        tracing::warn!(
            "Xenon Sync is running WITHOUT end-to-end encryption enforcement (REQUIRE_ENCRYPTION=false) — this deployment is NOT production-ready. See docs/encryption.md."
        );
    }

    match config.backup.off {
        None => backup::check_dir_writable(&config.backup.dir)?,
        Some(BackupOff::MissingKey) => tracing::warn!(
            "scheduled database backups are ON by default but BACKUP_ENCRYPTION_KEY is not set, so none will be written. Set a key (e.g. `openssl rand -base64 48`) to turn them on, or set BACKUP_ENABLED=false to silence this. See docs/deployment.md, \"Backups\"."
        ),
        Some(BackupOff::InvalidKey) => {
            let problem = config
                .backup
                .key()
                .err()
                .map(|e| e.to_string())
                .unwrap_or_default();
            tracing::warn!(
                "scheduled database backups are ON by default but BACKUP_ENCRYPTION_KEY is not usable ({problem}), so none will be written. Set a valid key (e.g. `openssl rand -base64 48`), or set BACKUP_ENABLED=false to silence this. See docs/deployment.md, \"Backups\"."
            );
        }
        Some(BackupOff::Disabled) => {}
    }

    let db = database::connect(&config)
        .await?
        .with_files(files.clone())?;
    files.check().await?;
    db.migrate().await?;
    tracing::info!("database migrations applied");

    let addr = config.bind_addr;
    let shutdown_deadline = Duration::from_secs(config.shutdown_deadline_secs);

    let state = AppState::new(db, config);

    xenon_sync_server::sync::compaction::spawn(state.clone());
    xenon_sync_server::housekeeping::spawn(state.clone());
    if state.config.backup.enabled() {
        tracing::info!(
            cron = %state.config.backup.cron,
            dir = %state.config.backup.dir.display(),
            keep_last = state.config.backup.keep_last,
            "scheduled backups are on"
        );
        backup::scheduler::spawn(state.clone());
    }
    xenon_sync_server::middleware::rate_limit::spawn_sweeper(state.rate_limiter.clone());
    xenon_sync_server::auth::extractors::spawn_web_session_cache_sweeper(
        state.web_session_cache.clone(),
    );

    let db = state.db.clone();
    let router = match &dashboard_dir {
        Some(dir) => dashboard::serve(app(state), dir),
        None => app(state),
    };

    tracing::info!(%addr, version = env!("CARGO_PKG_VERSION"), "starting Xenon Sync server");

    let listener = tokio::net::TcpListener::bind(addr).await?;

    // Graceful shutdown has no deadline of its own, so one open connection
    // could stall it for up to an hour. We race it against a deadline.
    // A `watch` channel is used because late listeners still see the signal.
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(None);
    tokio::spawn(async move {
        shutdown_signal().await;
        let _ = shutdown_tx.send(Some(std::time::Instant::now()));
    });

    let remaining = || {
        shutdown_rx.borrow().map_or(Duration::ZERO, |start| {
            shutdown_deadline.saturating_sub(start.elapsed())
        })
    };
    let mut graceful_rx = shutdown_rx.clone();
    let graceful_shutdown_future = async move {
        let _ = graceful_rx.changed().await;
    };

    let mut deadline_rx = shutdown_rx.clone();
    let deadline_future = async move {
        let _ = deadline_rx.changed().await;
        let started = *deadline_rx.borrow();
        if let Some(start) = started {
            tokio::time::sleep(shutdown_deadline.saturating_sub(start.elapsed())).await;
        }
    };

    let serve_future = axum::serve(
        listener,
        router.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(graceful_shutdown_future);

    tokio::select! {
        result = serve_future => {
            result?;
            // Hands connections back to Postgres cleanly instead of dropping
            // them mid-session. Not done after the deadline below: requests
            // still running there hold connections it would wait for.
            if tokio::time::timeout(POOL_CLOSE_TIMEOUT.min(remaining()), db.close()).await.is_err() {
                tracing::warn!("database connections still in use at exit");
            }
            tracing::info!("shutdown complete");
        }
        _ = deadline_future => {
            tracing::warn!(
                deadline_secs = shutdown_deadline.as_secs(),
                "graceful shutdown deadline exceeded, forcing process exit with connections still draining"
            );
        }
    }

    Ok(remaining())
}

/// `RUST_LOG` picks what is logged (default `info`); `LOG_FORMAT` how.
fn init_tracing(format: LogFormat) {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    let subscriber = tracing_subscriber::fmt().with_env_filter(filter);
    match format {
        LogFormat::Text => subscriber.init(),
        LogFormat::Json => subscriber.json().init(),
    }
}

async fn run_command(config: &Config, args: &[String]) -> anyhow::Result<()> {
    match args {
        [command, email] if command == "delete-account" => {
            delete_account_command(config, email).await
        }
        [command, record] if command == "reconcile-sqlite" => {
            database::reconcile_sqlite(config, std::path::Path::new(record)).await
        }
        [command] if command == "init-sqlite" => database::initialize_sqlite(config).await,
        [command] if command == "backup-now" => backup::cli::backup_now(config).await,
        [command] if command == "list-backups" => backup::cli::list_backups(config),
        [command] if command == "restore-backup" => {
            backup::cli::restore_backup(config, None).await
        }
        [command, file] if command == "restore-backup" => {
            backup::cli::restore_backup(config, Some(file)).await
        }
        [command, action, destination] if command == "migrate" => {
            backup::cli::migrate(action, std::path::Path::new(destination)).await
        }
        _ => anyhow::bail!(
            "usage: xenon-sync-server [init-sqlite | reconcile-sqlite <record> | delete-account <email> | backup-now | list-backups | restore-backup [<file>] | migrate check|copy|verify <destination.env>]"
        ),
    }
}

/// `xenon-sync-server delete-account <email>`: removes an account whose owner
/// lost both the password and the recovery code, so the email can register
/// again (docs/security.md §11). The server never sends email, so the
/// operator is the one who checks who's asking. Asks for confirmation first.
async fn delete_account_command(config: &Config, email: &str) -> anyhow::Result<()> {
    let email = normalize_email(email);
    print!(
        "Permanently delete the account {email} and all of its synced data? Type \"delete\" to confirm: "
    );
    std::io::stdout().flush()?;
    let mut answer = String::new();
    std::io::stdin().read_line(&mut answer)?;
    if answer.trim() != "delete" {
        anyhow::bail!("not confirmed, nothing was deleted");
    }

    let db = database::connect(config).await?;
    let Some(deleted) = delete_user_by_email(&db, &email).await? else {
        anyhow::bail!("no account uses {email}");
    };
    println!(
        "Deleted {email}: {} device(s) and {} web session(s) stop working within 30 seconds.",
        deleted.device_ids.len(),
        deleted.session_hashes.len()
    );
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("failed to install signal handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }

    tracing::info!("shutdown signal received, draining connections");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exhausted_shutdown_budget_does_not_join_a_blocked_writer() {
        let (release, held) = std::sync::mpsc::channel();
        let (finished, receipt) = std::sync::mpsc::channel();
        run_until_shutdown(async move {
            let (started, ready) = tokio::sync::oneshot::channel();
            tokio::task::spawn_blocking(move || {
                started.send(()).unwrap();
                let released = held.recv_timeout(Duration::from_secs(30)).is_ok();
                finished.send(released).unwrap();
            });
            ready.await?;
            Ok(Duration::ZERO)
        })
        .unwrap();
        let _ = release.send(());
        assert!(
            receipt.recv_timeout(Duration::from_secs(30)).unwrap(),
            "runtime joined the writer before returning control"
        );
    }
}
