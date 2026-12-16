// The operator commands:
//   xenon-sync-server backup-now
//   xenon-sync-server list-backups
//   xenon-sync-server restore-backup [<file>]
//   xenon-sync-server migrate check|copy|verify <destination.env>
use std::collections::HashMap;
use std::io::Write;
use std::path::Path;

use anyhow::Context;
use chrono::Utc;

use crate::backup::{self, files};
use crate::config::Config;
use crate::database;
use crate::database::migrate::{self, Plan, Side};

/// `xenon-sync-server backup-now`: writes one backup immediately.
pub async fn backup_now(config: &Config) -> anyhow::Result<()> {
    let backup = &config.backup;
    backup.key()?;
    backup::check_dir_writable(&backup.dir)?;
    let db = database::connect(config).await?;
    let outcome = db
        .run_backup(backup, files::Kind::Manual, Utc::now())
        .await?;
    println!(
        "Wrote {} ({}, {} rows in {} tables).",
        outcome.path.display(),
        human_size(outcome.size),
        outcome.rows,
        outcome.tables
    );
    Ok(())
}

/// `xenon-sync-server list-backups`: lists the backup files. Needs no key and
/// no database.
pub fn list_backups(config: &Config) -> anyhow::Result<()> {
    let dir = &config.backup.dir;
    let all = files::Format::for_database(&config.database_url)?
        .list(dir)
        .with_context(|| format!("could not read {}", dir.display()))?;
    if all.is_empty() {
        println!("No backups in {}.", dir.display());
        return Ok(());
    }
    println!("{:<58} {:<19} {:>10}  KIND", "NAME", "TIME (UTC)", "SIZE");
    for file in &all {
        println!(
            "{:<58} {:<19} {:>10}  {}",
            file.name,
            file.created_at.format("%Y-%m-%d %H:%M:%S"),
            human_size(file.size),
            file.kind.label()
        );
    }
    Ok(())
}

/// `xenon-sync-server restore-backup [<file>]`: replaces the data with a
/// backup. Refuses while the server is connected; asks for a typed
/// confirmation when it would replace data.
pub async fn restore_backup(config: &Config, file: Option<&str>) -> anyhow::Result<()> {
    let backup = &config.backup;
    backup.key()?;
    // The safety backup goes into this folder, so it has to work before we
    // start.
    backup::check_dir_writable(&backup.dir)?;

    let report = database::restore_backup(config, file, |preview| {
        println!("Backup:  {}", preview.file.display());
        println!(
            "         taken {} by server {}, schema version {}, {} rows",
            preview
                .summary
                .header
                .created_at
                .format("%Y-%m-%d %H:%M:%S UTC"),
            preview.summary.header.server_version,
            preview.summary.header.migration_version,
            preview.summary.total_rows()
        );
        println!("This replaces the data now in the database:");
        for (table, rows) in preview.current.iter().filter(|(_, rows)| *rows > 0) {
            println!("  {table}: {rows} rows");
        }
        println!("A safety backup of this data is written first.");
        print!("Type \"restore\" to confirm: ");
        std::io::stdout().flush()?;
        let mut answer = String::new();
        std::io::stdin().read_line(&mut answer)?;
        Ok(answer.trim() == "restore")
    })
    .await?;

    println!(
        "Restored {} rows in {} tables from {}.",
        report.summary.total_rows(),
        report.summary.tables.len(),
        report.file.display()
    );
    if let Some(safety) = &report.safety_backup {
        println!("The data it replaced is saved in {}.", safety.display());
    }
    if database::sqlite_path(&config.database_url)?.is_some() {
        println!("Keep the server offline. Apply the independent erasure, revocation and credential retirement record with reconcile-sqlite <record> before restarting.");
    } else {
        println!("Reconcile erasures, revocations and sessions before restarting the server.");
    }

    Ok(())
}

/// `xenon-sync-server migrate check|copy|verify <destination.env>`: moves the
/// installation this server is configured for (the source) to the database
/// and file store that `destination.env` names with the same settings. The
/// source is never written and the server's own configuration never changes.
pub async fn migrate(action: &str, destination: &Path) -> anyhow::Result<()> {
    let source = Side::from_vars(|name| std::env::var(name).ok())?;
    // Read without touching this process's environment.
    let vars: HashMap<String, String> = dotenvy::from_path_iter(destination)
        .with_context(|| format!("could not read {}", destination.display()))?
        .collect::<Result<_, _>>()
        .with_context(|| format!("could not read {}", destination.display()))?;
    let target = Side::from_vars(|name| vars.get(name).cloned())
        .with_context(|| format!("{} does not describe a destination", destination.display()))?;
    match action {
        "check" => {
            print_plan(&migrate::check(&source, &target).await?);
            println!("Nothing was copied. Run `migrate copy` with the same file to copy.");
        }
        "copy" => {
            let report = migrate::copy(&source, &target).await?;
            print_plan(&report.plan);
            println!(
                "Copied and verified {} rows. The source is unchanged.",
                report.fingerprint.rows()
            );
            println!("To cut over, keep the source server stopped, replace its DATABASE_URL and FILE_STORAGE settings with the ones in {}, and start the server. To roll back, start it with the old settings instead.", destination.display());
        }
        "verify" => {
            let found = migrate::verify(&source, &target).await?;
            println!(
                "The destination matches the source: {} rows, every file complete.",
                found.rows()
            );
        }
        other => anyhow::bail!("migrate takes check, copy or verify, not {other:?}"),
    }
    Ok(())
}

fn print_plan(plan: &Plan) {
    println!("Source:       {}", plan.source);
    println!(
        "Destination:  {}{}",
        plan.destination,
        if plan.creates_destination {
            " (its schema is created by the copy)"
        } else {
            ""
        }
    );
    for (table, rows) in plan.rows.iter().filter(|(_, rows)| *rows > 0) {
        println!("  {table}: {rows} rows");
    }
    println!(
        "Files:        {} snapshots and restore points, {}",
        plan.files,
        human_size(plan.file_bytes)
    );
    for line in &plan.capacity {
        println!("Capacity:     {line}");
    }
}

pub(crate) fn human_size(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["B", "KiB", "MiB", "GiB"];
    let mut size = bytes as f64;
    let mut unit = 0;
    while size >= 1024.0 && unit < UNITS.len() - 1 {
        size /= 1024.0;
        unit += 1;
    }
    if unit == 0 {
        format!("{bytes} B")
    } else {
        format!("{size:.1} {}", UNITS[unit])
    }
}

#[cfg(test)]
mod tests {
    use super::human_size;

    #[test]
    fn sizes_are_readable() {
        assert_eq!(human_size(0), "0 B");
        assert_eq!(human_size(1023), "1023 B");
        assert_eq!(human_size(1536), "1.5 KiB");
        assert_eq!(human_size(5 * 1024 * 1024), "5.0 MiB");
    }
}
