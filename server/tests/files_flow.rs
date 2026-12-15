//! Encrypted file storage (docs/protocol.md §18.4): the portable lifecycle
//! traces in `fixtures/file-lifecycle-v1.json`, run against the database
//! provider and against a separate store the test controls, plus the
//! upgrade and snapshot cases that only the Rust server has.

mod common;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use axum_test::{TestServer, TestServerConfig, Transport};
use futures::future::BoxFuture;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;
use xenon_sync_server::config::Config;
use xenon_sync_server::database::Database;
use xenon_sync_server::files::{FileStore, Files};
use xenon_sync_server::housekeeping;
use xenon_sync_server::state::AppState;
use xenon_sync_server::sync::compaction;

fn test_config() -> Config {
    Config {
        database_url: String::new(),
        bind_addr: "127.0.0.1:0".parse().unwrap(),
        jwt_signing_key: b"test-signing-key-at-least-32-bytes-long".to_vec(),
        access_token_ttl_secs: 900,
        refresh_token_ttl_secs: 60 * 60 * 24 * 30,
        web_session_ttl_secs: 60 * 60 * 24 * 14,
        require_encryption: false,
        allow_registration: true,
        behind_proxy: false,
        cors_allowed_origins: vec![],
        protocol_version: 1,
        minimum_supported_protocol_version: 1,
        api_version: "v1".to_string(),
        tombstone_retention_secs: 60 * 60 * 24 * 30,
        compaction_interval_secs: 60 * 60,
        inactive_device_compaction_grace_period_secs: 60 * 60 * 24 * 30,
        never_synced_device_compaction_grace_period_secs: 60 * 60 * 24 * 30,
        housekeeping_interval_secs: 60 * 60 * 24,
        device_credential_retention_secs: 60 * 60 * 24 * 7,
        audit_log_retention_secs: 60 * 60 * 24 * 90,
        ephemeral_tombstone_retention_secs: 60 * 60 * 24 * 30,
        database_max_connections: 5,
        websocket_ping_interval_secs: 30,
        max_devices_per_account: 25,
        max_account_storage_bytes: 2 * 1024 * 1024 * 1024,
        request_timeout_secs: 30,
        websocket_send_timeout_secs: 10,
        upload_semaphore_acquire_timeout_secs: 20,
        shutdown_deadline_secs: 30,
        restore_points: Default::default(),
        backup: Default::default(),
    }
}

/// A separate file store held in memory, with the faults the traces inject.
/// While `fail_stage` is set a transfer stops after a strict prefix arrived.
#[derive(Default)]
struct MemoryStore {
    files: Mutex<HashMap<Uuid, Vec<u8>>>,
    fail_stage: AtomicBool,
    fail_remove: AtomicBool,
    /// Set to make every transfer hang after part of the bytes arrived.
    stalled: AtomicBool,
    /// What happens in the database while a transfer is under way: this
    /// statement runs before the bytes arrive.
    meanwhile: Mutex<Option<(PgPool, &'static str)>>,
}

/// Moves every reservation and pending cleanup past its deadline.
async fn expire_records(pool: &PgPool) {
    sqlx::query!("UPDATE unreferenced_files SET expires_at = now() - interval '1 second'")
        .execute(pool)
        .await
        .unwrap();
}

impl FileStore for MemoryStore {
    fn stage<'a>(&'a self, id: Uuid, bytes: &'a [u8]) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let meanwhile = self.meanwhile.lock().unwrap().clone();
            if let Some((pool, statement)) = meanwhile {
                sqlx::query(statement).execute(&pool).await?;
            }
            if self.stalled.load(Ordering::SeqCst) {
                let half = bytes[..bytes.len() / 2].to_vec();
                self.files.lock().unwrap().insert(id, half);
                std::future::pending::<()>().await;
            }
            {
                let mut files = self.files.lock().unwrap();
                if self.fail_stage.load(Ordering::SeqCst) {
                    files.insert(id, bytes[..bytes.len() / 2].to_vec());
                    anyhow::bail!("injected fault: the transfer stopped");
                }
                if files.get(&id).is_some_and(|held| held != bytes) {
                    anyhow::bail!("other bytes are already staged under this id");
                }
                files.insert(id, bytes.to_vec());
            }
            Ok(())
        })
    }

    /// A stalled store allows no time at all, so the test never waits.
    fn stage_deadline(&self) -> std::time::Duration {
        if self.stalled.load(Ordering::SeqCst) {
            std::time::Duration::ZERO
        } else {
            std::time::Duration::from_secs(60)
        }
    }

    fn read(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<Option<Vec<u8>>>> {
        Box::pin(async move { Ok(self.files.lock().unwrap().get(&id).cloned()) })
    }

    fn remove(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<()>> {
        Box::pin(async move {
            if self.fail_remove.load(Ordering::SeqCst) {
                anyhow::bail!("injected fault: the store refused the removal");
            }
            self.files.lock().unwrap().remove(&id);
            Ok(())
        })
    }
}

/// The app over `pool`, storing files in `store` or, without one, in the
/// database.
fn state_for(pool: PgPool, config: Config, store: Option<Arc<MemoryStore>>) -> AppState {
    let files = match store {
        Some(store) => Files::Store(store),
        None => Files::Database,
    };
    AppState::new(Database::from(pool).with_files(files), config)
}

fn server_for(state: AppState, save_cookies: bool) -> TestServer {
    let config = TestServerConfig {
        transport: Some(Transport::HttpRandomPort),
        save_cookies,
        ..Default::default()
    };
    let make_service =
        xenon_sync_server::app(state).into_make_service_with_connect_info::<std::net::SocketAddr>();
    TestServer::new_with_config(make_service, config)
}

const PASSWORD: &str = "correct horse battery staple";

/// Registers an account, leaving its web session on `web`. Returns the CSRF
/// token.
async fn register(web: &TestServer, email: &str) -> String {
    let res = web
        .post("/api/xenon/v1/auth/register")
        .json(&json!({
            "email": email,
            "authKey": common::test_auth_key(PASSWORD),
            "kdfSalt": common::test_kdf_salt(),
            "kdfParams": common::test_kdf_params(),
            "wrappedAk": common::test_wrapped_ak(),
            "recoveryAuthKey": common::test_recovery_auth_key(),
            "recoveryWrappedAk": common::test_recovery_wrapped_ak(),
        }))
        .await;
    res.assert_status_ok();
    res.json::<Value>()["csrfToken"]
        .as_str()
        .unwrap()
        .to_string()
}

/// Registers a device, returning its id and access token.
async fn register_device(devices: &TestServer, email: &str, name: &str) -> (String, String) {
    let res = devices
        .post("/api/xenon/v1/devices/register")
        .json(&json!({ "email": email, "authKey": common::test_auth_key(PASSWORD), "name": name }))
        .await;
    res.assert_status_ok();
    let body: Value = res.json();
    (
        body["deviceId"].as_str().unwrap().to_string(),
        body["accessToken"].as_str().unwrap().to_string(),
    )
}

// --- portable lifecycle traces ---

const TRACES: &str = include_str!("fixtures/file-lifecycle-v1.json");
const OWNER: &str = "owner@example.com";
const FOREIGN: &str = "foreign@example.com";

/// Drives one trace through the HTTP API. A logical file is a restore point
/// with the same id in every account, whose envelope is exactly as long as
/// the fixture says and differs between the two accounts.
struct Adapter {
    pool: PgPool,
    state: AppState,
    /// Carries the owner's web session.
    web: TestServer,
    devices: TestServer,
    store: Option<Arc<MemoryStore>>,
    csrf: String,
    /// Principal (`a`, `b`, `foreign`) to its device id and access token.
    principals: HashMap<String, (String, String)>,
    /// Logical file to its restore point id and byte length.
    files: HashMap<String, (Uuid, usize)>,
    /// Every response body a client received.
    responses: Vec<String>,
}

impl Adapter {
    async fn new(
        pool: PgPool,
        store: Option<Arc<MemoryStore>>,
        fixture: &Value,
        limit: i64,
    ) -> Self {
        let mut config = test_config();
        config.restore_points.max_account_bytes = limit;
        let state = state_for(pool.clone(), config, store.clone());
        let web = server_for(state.clone(), true);
        let devices = server_for(state.clone(), false);

        // The owner registers last, so `web` keeps the owner's session.
        register(&web, FOREIGN).await;
        let csrf = register(&web, OWNER).await;
        let mut principals = HashMap::new();
        for (principal, email) in [("a", OWNER), ("b", OWNER), ("foreign", FOREIGN)] {
            let device = register_device(&devices, email, principal).await;
            principals.insert(principal.to_string(), device);
        }
        let files = fixture["files"]
            .as_object()
            .unwrap()
            .iter()
            .map(|(name, bytes)| {
                (
                    name.clone(),
                    (Uuid::now_v7(), bytes.as_u64().unwrap() as usize),
                )
            })
            .collect();
        Self {
            pool,
            state,
            web,
            devices,
            store,
            csrf,
            principals,
            files,
            responses: Vec::new(),
        }
    }

    fn token(&self, step: &Value) -> &str {
        &self.principals[step["as"].as_str().unwrap_or("a")].1
    }

    fn email(step: &Value) -> &'static str {
        if step["as"] == "foreign" {
            FOREIGN
        } else {
            OWNER
        }
    }

    /// The envelope `step`'s principal stores for its file: JSON text of
    /// exactly the fixture's length.
    fn envelope(&self, step: &Value) -> (Uuid, String) {
        let (id, bytes) = self.files[step["file"].as_str().unwrap()];
        let filler = if step["as"] == "foreign" { "f" } else { "o" };
        let text = json!({ "ciphertext": filler.repeat(bytes - r#"{"ciphertext":""}"#.len()) });
        (id, text.to_string())
    }

    /// The store's id for the owner's copy of `step`'s file.
    async fn file_id(&self, step: &Value) -> Uuid {
        let (id, _) = self.files[step["file"].as_str().unwrap()];
        sqlx::query_scalar!(
            r#"SELECT p.file_id AS "file_id!" FROM bookmark_restore_points p
               JOIN users u ON u.id = p.user_id WHERE u.email = $1 AND p.id = $2"#,
            OWNER,
            id
        )
        .fetch_one(&self.pool)
        .await
        .unwrap()
    }

    fn keep(&mut self, res: &axum_test::TestResponse) {
        self.responses.push(res.text());
    }

    async fn run(&mut self, step: &Value) -> Value {
        match step["action"].as_str().unwrap() {
            "upload" => {
                let (id, envelope) = self.envelope(step);
                let body = format!(
                    r#"{{"id":"{id}","kind":"manual","bookmarkCount":1,"encryptionVersion":1,"envelope":{envelope}}}"#
                );
                let res = self
                    .devices
                    .post("/api/xenon/v1/restore-points")
                    .add_header("x-protocol-version", "1")
                    .authorization_bearer(self.token(step))
                    .content_type("application/json")
                    .text(body)
                    .await;
                self.keep(&res);
                match res.status_code() {
                    StatusCode::OK => json!("published"),
                    StatusCode::CONFLICT => match res.json::<Value>()["error"].as_str() {
                        // Refused for now, and worth the same upload later.
                        Some("upload_pending") => json!("pending"),
                        code => json!(code),
                    },
                    StatusCode::UNAUTHORIZED => json!("denied"),
                    StatusCode::INTERNAL_SERVER_ERROR => json!("interrupted"),
                    other => json!(other.as_u16()),
                }
            }
            "read" => {
                let (id, envelope) = self.envelope(step);
                let res = self
                    .devices
                    .get(&format!("/api/xenon/v1/restore-points/{id}"))
                    .authorization_bearer(self.token(step))
                    .await;
                self.keep(&res);
                match res.status_code() {
                    // The response carries the stored text unchanged.
                    StatusCode::OK if res.text().contains(&envelope) => json!("file"),
                    StatusCode::OK => json!("other bytes"),
                    StatusCode::UNAUTHORIZED => json!("denied"),
                    // Another account learns nothing, not even that the id is unused.
                    StatusCode::NOT_FOUND if step["as"] == "foreign" => json!("denied"),
                    StatusCode::NOT_FOUND => json!("missing"),
                    StatusCode::INTERNAL_SERVER_ERROR => json!("unavailable"),
                    other => json!(other.as_u16()),
                }
            }
            "remove" => {
                let (id, _) = self.envelope(step);
                let res = self
                    .devices
                    .delete(&format!("/api/xenon/v1/restore-points/{id}"))
                    .add_header("x-protocol-version", "1")
                    .authorization_bearer(self.token(step))
                    .await;
                self.keep(&res);
                match res.status_code() {
                    StatusCode::NO_CONTENT | StatusCode::NOT_FOUND => json!("removed"),
                    other => json!(other.as_u16()),
                }
            }
            "usage" => {
                let row = sqlx::query!(
                    r#"SELECT COALESCE((SELECT restore_point_bytes FROM sync_stats WHERE user_id = u.id), 0) AS "committed!",
                              COALESCE((SELECT SUM(reserved_bytes) FROM unreferenced_files
                                        WHERE user_id = u.id AND expires_at > now()), 0)::bigint AS "reserved!"
                       FROM users u WHERE u.email = $1"#,
                    Self::email(step)
                )
                .fetch_one(&self.pool)
                .await
                .unwrap();
                json!([row.committed, row.reserved])
            }
            "stored" => match &self.store {
                Some(store) => json!(store.files.lock().unwrap().len()),
                None => {
                    let held = sqlx::query_scalar!(
                        r#"SELECT COUNT(*) AS "n!" FROM bookmark_restore_points WHERE envelope IS NOT NULL"#
                    )
                    .fetch_one(&self.pool)
                    .await
                    .unwrap();
                    json!(held)
                }
            },
            "revoke" => {
                let device_id = &self.principals[step["device"].as_str().unwrap()].0;
                self.web
                    .post(&format!("/api/xenon/v1/devices/{device_id}/revoke"))
                    .add_header("x-csrf-token", &self.csrf)
                    .await
                    .assert_status_ok();
                json!("revoked")
            }
            "erase" => {
                self.web
                    .delete("/api/xenon/v1/auth/account")
                    .add_header("x-csrf-token", &self.csrf)
                    .json(&json!({ "authKey": common::test_auth_key(PASSWORD) }))
                    .await
                    .assert_status(StatusCode::NO_CONTENT);
                json!("erased")
            }
            "fault" => {
                let store = self.store.as_ref().unwrap();
                match step["on"].as_str().unwrap() {
                    "stage" => store.fail_stage.store(true, Ordering::SeqCst),
                    "remove" => store.fail_remove.store(true, Ordering::SeqCst),
                    other => panic!("unknown fault: {other}"),
                }
                json!("armed")
            }
            "heal" => {
                let store = self.store.as_ref().unwrap();
                store.fail_stage.store(false, Ordering::SeqCst);
                store.fail_remove.store(false, Ordering::SeqCst);
                json!("healed")
            }
            "expire" => {
                expire_records(&self.pool).await;
                json!("expired")
            }
            "sweep" => {
                housekeeping::run_once(&self.state).await;
                json!("swept")
            }
            "damage" => {
                // One bit inside the ciphertext: the text stays valid JSON of
                // the same length, so only the digest can tell.
                let (id, envelope) = self.envelope(step);
                let at = envelope.len() / 2;
                match &self.store {
                    Some(store) => {
                        let file_id = self.file_id(step).await;
                        store.files.lock().unwrap().get_mut(&file_id).unwrap()[at] ^= 1;
                    }
                    None => {
                        let damaged = sqlx::query!(
                            "UPDATE bookmark_restore_points p SET envelope = set_byte(envelope, $3, get_byte(envelope, $3) # 1)
                             FROM users u WHERE u.id = p.user_id AND u.email = $1 AND p.id = $2",
                            OWNER,
                            id,
                            at as i32
                        )
                        .execute(&self.pool)
                        .await
                        .unwrap();
                        assert_eq!(damaged.rows_affected(), 1);
                    }
                }
                json!("damaged")
            }
            "lose" => {
                let file_id = self.file_id(step).await;
                let store = self.store.as_ref().unwrap();
                assert!(store.files.lock().unwrap().remove(&file_id).is_some());
                json!("lost")
            }
            "inspect" => {
                // Nothing a client received names where the bytes are kept.
                let ids = sqlx::query_scalar!(
                    r#"SELECT file_id AS "file_id!" FROM bookmark_restore_points WHERE file_id IS NOT NULL
                       UNION SELECT file_id FROM unreferenced_files"#
                )
                .fetch_all(&self.pool)
                .await
                .unwrap();
                assert_eq!(ids.is_empty(), self.store.is_none());
                let leaked = self.responses.iter().any(|body| {
                    body.contains("fileId") || ids.iter().any(|id| body.contains(&id.to_string()))
                });
                json!(if leaked { "leaked" } else { "opaque" })
            }
            other => panic!("unknown step: {other}"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Provider {
    Database,
    Separate,
}

async fn run_trace(pool: PgPool, provider: Provider, name: &str) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    assert_eq!(fixture["schema"], 1);
    let trace = fixture["traces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|trace| trace["name"] == name)
        .unwrap_or_else(|| panic!("no trace named {name:?}"));
    let store = (provider == Provider::Separate).then(|| Arc::new(MemoryStore::default()));
    let limit = trace["limit"].as_i64().unwrap();
    let mut adapter = Adapter::new(pool, store, &fixture, limit).await;
    for (index, step) in trace["steps"].as_array().unwrap().iter().enumerate() {
        assert_eq!(
            adapter.run(step).await,
            step["expect"],
            "step {index}: {step}"
        );
    }
}

/// One test per trace and provider, plus the list the coverage check reads.
macro_rules! lifecycle_traces {
    ($($test:ident: $provider:ident, $trace:literal;)*) => {
        const BOUND: &[(Provider, &str)] = &[$((Provider::$provider, $trace)),*];
        $(
            #[sqlx::test(migrations = "./migrations")]
            async fn $test(pool: PgPool) {
                run_trace(pool, Provider::$provider, $trace).await;
            }
        )*
    };
}

lifecycle_traces! {
    database_opaque_round_trip: Database, "opaque bytes round trip";
    separate_opaque_round_trip: Separate, "opaque bytes round trip";
    database_isolation_and_revocation: Database, "account isolation and revoked access";
    separate_isolation_and_revocation: Separate, "account isolation and revoked access";
    database_repeated_upload_and_removal: Database, "a repeated upload and a repeated removal change nothing";
    separate_repeated_upload_and_removal: Separate, "a repeated upload and a repeated removal change nothing";
    separate_interrupted_upload: Separate, "an interrupted upload stays private until its reservation expires";
    separate_cleanup_retries: Separate, "cleanup after a removal retries until the bytes are gone";
    database_damaged_bytes: Database, "damaged bytes are never served";
    separate_damaged_bytes: Separate, "damaged bytes are never served";
    separate_missing_bytes: Separate, "missing bytes are never served";
    database_account_erasure: Database, "erasing an account removes only its own files";
    separate_account_erasure: Separate, "erasing an account removes only its own files";
}

/// A trace added to the fixture fails here until a test above runs it on
/// every provider it allows.
#[test]
fn every_trace_is_bound_to_each_provider_it_allows() {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let mut expected = Vec::new();
    for trace in fixture["traces"].as_array().unwrap() {
        let name = trace["name"].as_str().unwrap();
        match trace["stores"].as_array() {
            None => expected.extend([(Provider::Database, name), (Provider::Separate, name)]),
            Some(stores) => {
                assert_eq!(stores, &[json!("separate")], "{name}");
                expected.push((Provider::Separate, name));
            }
        }
    }
    assert_eq!(BOUND, expected);
}

/// A cleanup record that names a file some row still references, as a
/// database restored from an older backup can hold, is cleared without
/// touching the bytes.
#[sqlx::test(migrations = "./migrations")]
async fn a_cleanup_record_for_a_referenced_file_removes_nothing(pool: PgPool) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let store = Arc::new(MemoryStore::default());
    let mut adapter = Adapter::new(pool.clone(), Some(store.clone()), &fixture, 154).await;
    let upload = json!({ "action": "upload", "file": "a" });
    assert_eq!(adapter.run(&upload).await, "published");
    sqlx::query!(
        "INSERT INTO unreferenced_files (file_id, expires_at)
         SELECT file_id, now() - interval '1 second' FROM bookmark_restore_points"
    )
    .execute(&pool)
    .await
    .unwrap();

    housekeeping::run_once(&adapter.state).await;

    let records = sqlx::query_scalar!(r#"SELECT COUNT(*) AS "n!" FROM unreferenced_files"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(records, 0);
    let read = json!({ "action": "read", "file": "a" });
    assert_eq!(adapter.run(&read).await, "file");
}

/// The transfer finishes after the reservation ran out and cleanup already
/// cleared it. The complete bytes are in the store, the reference still
/// must not commit, and the late bytes are queued for cleanup again.
#[sqlx::test(migrations = "./migrations")]
async fn an_upload_that_outlives_its_reservation_is_not_published(pool: PgPool) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let store = Arc::new(MemoryStore::default());
    let mut adapter = Adapter::new(pool.clone(), Some(store.clone()), &fixture, 154).await;
    let step = |action: &str| json!({ "action": action, "file": "a" });

    *store.meanwhile.lock().unwrap() = Some((pool, "DELETE FROM unreferenced_files"));
    assert_eq!(adapter.run(&step("upload")).await, "upload_expired");
    assert_eq!(adapter.run(&step("read")).await, "missing");
    assert_eq!(adapter.run(&step("usage")).await, json!([0, 0]));
    assert_eq!(adapter.run(&step("stored")).await, 1);

    // The orphan goes with the next pass, and the retry starts over.
    *store.meanwhile.lock().unwrap() = None;
    adapter.run(&step("sweep")).await;
    assert_eq!(adapter.run(&step("stored")).await, 0);
    assert_eq!(adapter.run(&step("upload")).await, "published");
    assert_eq!(adapter.run(&step("read")).await, "file");
}

/// A transfer that never finishes is dropped at its deadline, inside its
/// reservation, so cleanup cannot run while it is still writing.
#[sqlx::test(migrations = "./migrations")]
async fn a_transfer_that_hangs_is_dropped_at_its_deadline(pool: PgPool) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let store = Arc::new(MemoryStore::default());
    let mut adapter = Adapter::new(pool, Some(store.clone()), &fixture, 154).await;
    let step = |action: &str| json!({ "action": action, "file": "a" });

    store.stalled.store(true, Ordering::SeqCst);
    assert_eq!(adapter.run(&step("upload")).await, "interrupted");
    assert_eq!(adapter.run(&step("read")).await, "missing");
    assert_eq!(adapter.run(&step("usage")).await, json!([0, 94]));
    assert_eq!(adapter.run(&step("stored")).await, 1);

    // The partial bytes go once the reservation runs out.
    adapter.run(&step("expire")).await;
    adapter.run(&step("sweep")).await;
    assert_eq!(adapter.run(&step("stored")).await, 0);
}

/// The grant is checked again where the point commits, so a device revoked
/// while its bytes were in transit publishes nothing.
#[sqlx::test(migrations = "./migrations")]
async fn a_device_revoked_during_its_transfer_publishes_nothing(pool: PgPool) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let store = Arc::new(MemoryStore::default());
    let mut adapter = Adapter::new(pool.clone(), Some(store.clone()), &fixture, 154).await;

    let revoke = "UPDATE devices SET revoked_at = now() WHERE name = 'a'";
    *store.meanwhile.lock().unwrap() = Some((pool.clone(), revoke));
    let upload = json!({ "action": "upload", "file": "a" });
    assert_eq!(adapter.run(&upload).await, "denied");

    let read = json!({ "action": "read", "file": "a", "as": "b" });
    assert_eq!(adapter.run(&read).await, "missing");
    let usage = json!({ "action": "usage" });
    assert_eq!(adapter.run(&usage).await, json!([0, 94]));
}

// --- upgrade from the 0001 baseline ---

/// Snapshot bytes as the server stores them.
fn gzip(json: &[u8]) -> Vec<u8> {
    use std::io::Write;
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gz.write_all(json).unwrap();
    gz.finish().unwrap()
}

/// A database created by 0001 alone keeps its inline snapshot and restore
/// point through the upgrade: the bytes are not rewritten and both read back
/// unchanged through the API.
#[sqlx::test(migrations = false)]
async fn baseline_inline_files_read_back_unchanged_after_the_upgrade(pool: PgPool) {
    sqlx::migrate!("./migrations")
        .run_to(1, &pool)
        .await
        .unwrap();

    let user_id = Uuid::now_v7();
    let auth_hash =
        xenon_sync_server::crypto::hash_password(&common::test_auth_key(PASSWORD)).unwrap();
    sqlx::query(
        "INSERT INTO users (id, email, password_hash, kdf_salt, kdf_params, wrapped_account_key,
                            recovery_auth_hash, recovery_wrapped_account_key)
         VALUES ($1, 'baseline@example.com', $2, $3, $4, 'wrapped', 'recovery-hash', 'recovery-wrapped')",
    )
    .bind(user_id)
    .bind(auth_hash)
    .bind(common::test_kdf_salt())
    .bind(common::test_kdf_params())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO user_settings (user_id) VALUES ($1)")
        .bind(user_id)
        .execute(&pool)
        .await
        .unwrap();

    // A gzip snapshot as the baseline server wrote it, holding one bookmark.
    let object_id = Uuid::now_v7();
    let objects = json!([{
        "objectType": "bookmark",
        "objectId": object_id,
        "operationType": "create",
        "encryptionVersion": 1,
        "payload": { "v": 2, "ciphertext": "baseline-ciphertext" },
        "createdAt": "2026-01-02T03:04:05Z",
        "lamportTimestamp": 1,
        "deviceId": Uuid::now_v7(),
        "operationId": Uuid::now_v7(),
    }]);
    let snapshot = gzip(objects.to_string().as_bytes());
    sqlx::query("INSERT INTO sync_snapshots (user_id, snapshot_cursor, data) VALUES ($1, 7, $2)")
        .bind(user_id)
        .bind(&snapshot)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("INSERT INTO sync_cursors (user_id, device_id, cursor_value) VALUES ($1, NULL, 7)")
        .bind(user_id)
        .execute(&pool)
        .await
        .unwrap();

    let point_id = Uuid::now_v7();
    let envelope = r#"{ "v": 2, "ciphertext": "baseline point, spacing kept" }"#;
    sqlx::query(
        "INSERT INTO bookmark_restore_points (id, user_id, kind, bookmark_count, encryption_version, envelope, size_bytes)
         VALUES ($1, $2, 'manual', 3, 1, $3, $4)",
    )
    .bind(point_id)
    .bind(user_id)
    .bind(envelope.as_bytes())
    .bind(envelope.len() as i32)
    .execute(&pool)
    .await
    .unwrap();

    // The upgrade a newer server runs at startup.
    let db = Database::from(pool.clone());
    db.migrate().await.unwrap();

    let stored = sqlx::query!(
        r#"SELECT s.data AS snapshot, s.file_id AS snapshot_file, p.envelope AS point, p.file_id AS point_file
           FROM sync_snapshots s JOIN bookmark_restore_points p ON p.user_id = s.user_id
           WHERE s.user_id = $1"#,
        user_id
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(stored.snapshot.as_deref(), Some(snapshot.as_slice()));
    assert_eq!(stored.point.as_deref(), Some(envelope.as_bytes()));
    assert_eq!((stored.snapshot_file, stored.point_file), (None, None));

    let devices = server_for(AppState::new(db, test_config()), false);
    let (_, token) = register_device(&devices, "baseline@example.com", "Laptop").await;

    let point = devices
        .get(&format!("/api/xenon/v1/restore-points/{point_id}"))
        .authorization_bearer(&token)
        .await;
    point.assert_status_ok();
    assert!(point.text().contains(envelope), "{}", point.text());

    let snapshot = devices
        .get("/api/xenon/v1/sync/snapshot")
        .authorization_bearer(&token)
        .await;
    snapshot.assert_status_ok();
    let body: Value = snapshot.json();
    assert_eq!(body["snapshotCursor"], 7);
    assert_eq!(body["objects"][0]["objectId"], json!(object_id));
    assert_eq!(body["objects"][0]["payload"], objects[0]["payload"]);
}

// --- snapshots in a separate store ---

/// An account with one bookmark that its only device has acknowledged, so
/// the next compaction writes a snapshot. Returns the device's token.
async fn account_ready_to_compact(devices: &TestServer, web: &TestServer, email: &str) -> String {
    register(web, email).await;
    let (_, token) = register_device(devices, email, "Laptop").await;
    devices
        .post("/api/xenon/v1/sync/operations")
        .add_header("x-protocol-version", "1")
        .authorization_bearer(&token)
        .json(&json!({ "operations": [{
            "operationId": Uuid::now_v7(),
            "deviceSequence": 1,
            "lamportTimestamp": 1,
            "objectType": "bookmark",
            "objectId": Uuid::now_v7(),
            "operationType": "create",
            "encryptionVersion": 0,
            "payload": { "title": "Kept", "url": "https://example.com", "parent": null, "position": "a0" },
        }] }))
        .await
        .assert_status_ok();
    // The second read saves the acknowledgement of the first.
    for cursor in [0, 1] {
        devices
            .get(&format!("/api/xenon/v1/sync/changes?cursor={cursor}"))
            .authorization_bearer(&token)
            .await
            .assert_status_ok();
    }
    token
}

async fn snapshot(devices: &TestServer, token: &str) -> axum_test::TestResponse {
    devices
        .get("/api/xenon/v1/sync/snapshot")
        .authorization_bearer(token)
        .await
}

#[sqlx::test(migrations = "./migrations")]
async fn a_compacted_snapshot_is_read_back_from_the_separate_store(pool: PgPool) {
    let store = Arc::new(MemoryStore::default());
    let state = state_for(pool.clone(), test_config(), Some(store.clone()));
    let (devices, web) = (
        server_for(state.clone(), false),
        server_for(state.clone(), true),
    );
    let token = account_ready_to_compact(&devices, &web, "snap@example.com").await;

    compaction::run_once(&state).await.unwrap();

    // The log is gone, so the bookmark can only come from the stored file.
    let rows = sqlx::query!(r#"SELECT data, (SELECT COUNT(*) FROM sync_operations) AS "operations!" FROM sync_snapshots"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!((rows.data, rows.operations), (None, 0));
    assert_eq!(store.files.lock().unwrap().len(), 1);
    let res = snapshot(&devices, &token).await;
    res.assert_status_ok();
    assert_eq!(
        res.json::<Value>()["objects"][0]["payload"]["title"],
        "Kept"
    );
}

/// The stored file is swapped for a well-formed snapshot of nothing, which
/// only its digest can tell from the real one.
#[sqlx::test(migrations = "./migrations")]
async fn a_replaced_snapshot_is_refused_instead_of_read_as_empty(pool: PgPool) {
    let store = Arc::new(MemoryStore::default());
    let state = state_for(pool.clone(), test_config(), Some(store.clone()));
    let (devices, web) = (
        server_for(state.clone(), false),
        server_for(state.clone(), true),
    );
    let token = account_ready_to_compact(&devices, &web, "snap@example.com").await;
    compaction::run_once(&state).await.unwrap();
    snapshot(&devices, &token).await.assert_status_ok();

    let empty = gzip(b"[]");
    for bytes in store.files.lock().unwrap().values_mut() {
        *bytes = empty.clone();
    }

    let res = snapshot(&devices, &token).await;
    res.assert_status(StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(res.json::<Value>()["objects"], Value::Null);
}

/// A snapshot row committed by a pass that stopped before pruning, whose
/// file the store has since lost: the log is the only copy left, and the
/// next pass must keep it.
#[sqlx::test(migrations = "./migrations")]
async fn the_log_is_kept_while_its_snapshot_cannot_be_opened(pool: PgPool) {
    let store = Arc::new(MemoryStore::default());
    let state = state_for(pool.clone(), test_config(), Some(store));
    let (devices, web) = (
        server_for(state.clone(), false),
        server_for(state.clone(), true),
    );
    account_ready_to_compact(&devices, &web, "snap@example.com").await;
    sqlx::query!(
        "INSERT INTO sync_snapshots (user_id, snapshot_cursor, file_id, data_sha256)
         SELECT id, 1, gen_random_uuid(), '\\x00' FROM users"
    )
    .execute(&pool)
    .await
    .unwrap();

    compaction::run_once(&state).await.unwrap();

    let operations = sqlx::query_scalar!(r#"SELECT COUNT(*) AS "n!" FROM sync_operations"#)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(operations, 1);
}

#[sqlx::test(migrations = "./migrations")]
async fn erasing_an_account_reclaims_its_snapshot_file(pool: PgPool) {
    let store = Arc::new(MemoryStore::default());
    let state = state_for(pool.clone(), test_config(), Some(store.clone()));
    let (devices, web) = (
        server_for(state.clone(), false),
        server_for(state.clone(), true),
    );
    account_ready_to_compact(&devices, &web, "snap@example.com").await;
    compaction::run_once(&state).await.unwrap();
    assert_eq!(store.files.lock().unwrap().len(), 1);

    xenon_sync_server::auth::account::delete_user_by_email(&state.db, "snap@example.com")
        .await
        .unwrap()
        .expect("the account existed");

    // A read that found the reference just before the erasure may still be
    // fetching the file, so the first pass leaves the bytes.
    housekeeping::run_once(&state).await;
    assert_eq!(store.files.lock().unwrap().len(), 1);
    expire_records(&pool).await;
    housekeeping::run_once(&state).await;
    assert_eq!(store.files.lock().unwrap().len(), 0);
}
