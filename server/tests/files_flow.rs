//! Encrypted file storage (docs/protocol.md §18.4): the portable lifecycle
//! traces in `fixtures/file-lifecycle-v1.json`, run against the database
//! provider and against the filesystem and S3 providers, plus the upgrade,
//! startup and snapshot cases that only the Rust server has. The S3 service
//! runs in the test process: no test reaches a real bucket.

mod common;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use axum::http::StatusCode;
use axum_test::TestServer;
use futures::future::BoxFuture;
use futures::TryStreamExt;
use hyper_util::rt::{TokioExecutor, TokioIo};
use hyper_util::server::conn::auto::Builder as ConnBuilder;
use object_store::aws::AmazonS3Builder;
use object_store::local::LocalFileSystem;
use object_store::path::Path as Key;
use object_store::{ObjectStore, ObjectStoreExt};
use s3s::auth::SimpleAuth;
use s3s::service::S3ServiceBuilder;
use serde_json::{json, Value};
use sqlx::PgPool;
use uuid::Uuid;
use xenon_sync_server::config::Config;
use xenon_sync_server::database::Database;
use xenon_sync_server::files::{FileStore, Files, ObjectFiles, S3Settings};
use xenon_sync_server::housekeeping;
use xenon_sync_server::state::AppState;
use xenon_sync_server::sync::compaction;

#[path = "common/installation.rs"]
mod installation;
#[path = "common/storage.rs"]
mod storage;
use installation::Installation;
use storage::PASSWORD;
use storage::{register, register_device, server_for, test_config};

/// A production file store, with the faults the traces inject and a second
/// client that looks at its objects behind the server's back. While
/// `fail_stage` is set a transfer stops after a strict prefix arrived.
struct TestStore {
    backend: Backend,
    inner: ObjectFiles,
    /// The same objects, reached without the server.
    raw: Arc<dyn ObjectStore>,
    prefix: Key,
    fail_stage: AtomicBool,
    fail_remove: AtomicBool,
    /// Set to make every transfer hang after part of the bytes arrived.
    stalled: AtomicBool,
    /// What happens in the database while a transfer is under way: this
    /// statement runs before the bytes arrive.
    meanwhile: Mutex<Option<(PgPool, &'static str)>>,
}

/// Where a test store keeps its objects, in a temporary directory removed
/// with the last clone.
#[derive(Clone)]
enum Backend {
    Filesystem(PathBuf, #[allow(dead_code)] Arc<Installation>),
    /// An S3-compatible service in this process, and the prefix the server
    /// gets in its bucket. The bucket also holds `OUTSIDE`, which is not the
    /// server's.
    S3 {
        endpoint: String,
        prefix: String,
        _dir: Arc<Installation>,
    },
}

const BUCKET: &str = "xenon-test";
const OUTSIDE: &str = "not-xenon/keep";

impl Backend {
    async fn filesystem() -> Self {
        let dir = Installation::new();
        Self::Filesystem(dir.0.join("files"), Arc::new(dir))
    }

    /// Starts an S3-compatible service with one bucket, served until the
    /// test's runtime ends.
    async fn s3() -> Self {
        let dir = Installation::new();
        std::fs::create_dir(dir.0.join(BUCKET)).unwrap();
        let mut builder = S3ServiceBuilder::new(s3s_fs::FileSystem::new(&dir.0).unwrap());
        builder.set_auth(SimpleAuth::from_single(S3_KEY_ID, S3_SECRET));
        let service = builder.build();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let endpoint = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((socket, _)) = listener.accept().await {
                let connection = ConnBuilder::new(TokioExecutor::new())
                    .serve_connection(TokioIo::new(socket), service.clone())
                    .into_owned();
                tokio::spawn(connection);
            }
        });
        let backend = Self::S3 {
            endpoint,
            prefix: "installation".into(),
            _dir: Arc::new(dir),
        };
        let raw = backend.raw();
        raw.put(&Key::from(OUTSIDE), b"other data".to_vec().into())
            .await
            .unwrap();
        backend
    }

    fn settings(&self, secret: &str) -> S3Settings {
        let Self::S3 {
            endpoint, prefix, ..
        } = self
        else {
            panic!("not an S3 backend");
        };
        S3Settings {
            endpoint: Some(endpoint.clone()),
            region: "auto".into(),
            bucket: BUCKET.into(),
            prefix: prefix.clone(),
            access_key_id: S3_KEY_ID.into(),
            secret_access_key: secret.into(),
        }
    }

    /// What the server knows about the store that no client may learn.
    fn private(&self) -> Vec<String> {
        match self {
            Self::Filesystem(root, _) => vec![root.display().to_string()],
            Self::S3 {
                endpoint, prefix, ..
            } => vec![
                endpoint.clone(),
                BUCKET.into(),
                format!("{prefix}/"),
                S3_KEY_ID.into(),
                S3_SECRET.into(),
            ],
        }
    }

    /// The store a starting server opens.
    fn open(&self) -> anyhow::Result<ObjectFiles> {
        match self {
            Self::Filesystem(root, _) => ObjectFiles::filesystem(root),
            Self::S3 { .. } => ObjectFiles::s3(&self.settings(S3_SECRET)),
        }
    }

    fn raw(&self) -> Arc<dyn ObjectStore> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        match self {
            Self::Filesystem(root, _) => Arc::new(LocalFileSystem::new_with_prefix(root).unwrap()),
            Self::S3 { endpoint, .. } => Arc::new(
                AmazonS3Builder::new()
                    .with_endpoint(endpoint)
                    .with_allow_http(true)
                    .with_region("auto")
                    .with_bucket_name(BUCKET)
                    .with_access_key_id(S3_KEY_ID)
                    .with_secret_access_key(S3_SECRET)
                    .build()
                    .unwrap(),
            ),
        }
    }
}

const S3_KEY_ID: &str = "test-key-id";
const S3_SECRET: &str = "test-secret-access-key";

impl TestStore {
    async fn on(backend: Backend) -> Arc<Self> {
        let prefix = match &backend {
            Backend::Filesystem(..) => Key::default(),
            Backend::S3 { prefix, .. } => Key::from(prefix.as_str()),
        };
        Arc::new(Self {
            inner: backend.open().unwrap(),
            raw: backend.raw(),
            backend,
            prefix,
            fail_stage: AtomicBool::default(),
            fail_remove: AtomicBool::default(),
            stalled: AtomicBool::default(),
            meanwhile: Mutex::default(),
        })
    }

    async fn filesystem() -> Arc<Self> {
        Self::on(Backend::filesystem().await).await
    }

    fn key(&self, id: Uuid) -> Key {
        self.prefix.clone().join(id.to_string())
    }

    /// Objects under the server's prefix, complete or partial. Anything else
    /// in the bucket must still be there.
    async fn count(&self) -> usize {
        let all: Vec<_> = self.raw.list(None).try_collect().await.unwrap();
        let ours = all
            .iter()
            .filter(|meta| meta.location.prefix_matches(&self.prefix))
            .count();
        let outside = all.iter().any(|meta| meta.location.as_ref() == OUTSIDE);
        assert_eq!(outside, matches!(self.backend, Backend::S3 { .. }));
        ours
    }

    async fn bytes(&self, id: Uuid) -> Vec<u8> {
        let held = self.raw.get(&self.key(id)).await.unwrap();
        held.bytes().await.unwrap().to_vec()
    }

    async fn replace(&self, id: Uuid, bytes: Vec<u8>) {
        self.raw.put(&self.key(id), bytes.into()).await.unwrap();
    }

    async fn ids(&self) -> Vec<Uuid> {
        let all: Vec<_> = self
            .raw
            .list(Some(&self.prefix))
            .try_collect()
            .await
            .unwrap();
        all.iter()
            .map(|meta| meta.location.filename().unwrap().parse().unwrap())
            .collect()
    }
}

/// Moves every reservation and pending cleanup past its deadline.
async fn expire_records(pool: &PgPool) {
    sqlx::query!("UPDATE unreferenced_files SET expires_at = now() - interval '1 second'")
        .execute(pool)
        .await
        .unwrap();
}

async fn expire_sqlite_records(pool: &sqlx::SqlitePool) {
    sqlx::query(
        "UPDATE unreferenced_files SET expires_at = strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now', '-1 second')",
    )
    .execute(pool)
    .await
    .unwrap();
}

impl FileStore for TestStore {
    fn stage<'a>(&'a self, id: Uuid, bytes: &'a [u8]) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let meanwhile = self.meanwhile.lock().unwrap().clone();
            if let Some((pool, statement)) = meanwhile {
                sqlx::query(statement).execute(&pool).await?;
            }
            let half = &bytes[..bytes.len() / 2];
            if self.stalled.load(Ordering::SeqCst) {
                // Blocks until the part has landed, so the zero deadline
                // cannot drop the transfer before it wrote anything.
                futures::executor::block_on(self.inner.stage(id, half))?;
                std::future::pending::<()>().await;
            }
            if self.fail_stage.load(Ordering::SeqCst) {
                self.inner.stage(id, half).await?;
                anyhow::bail!("injected fault: the transfer stopped");
            }
            self.inner.stage(id, bytes).await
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
        self.inner.read(id)
    }

    fn remove(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<()>> {
        Box::pin(async move {
            if self.fail_remove.load(Ordering::SeqCst) {
                anyhow::bail!("injected fault: the store refused the removal");
            }
            self.inner.remove(id).await
        })
    }
}

/// The app over `pool`, storing files in `store` or, without one, in the
/// database.
fn state_for(pool: PgPool, config: Config, store: Option<Arc<TestStore>>) -> AppState {
    AppState::new(
        Database::from(pool).with_files(files(store)).unwrap(),
        config,
    )
}

fn files(store: Option<Arc<TestStore>>) -> Files {
    match store {
        Some(store) => Files::Store(store),
        None => Files::Database,
    }
}

/// A SQLite installation's app, after `connect` as the server starts.
async fn sqlite_state(config: &Config, store: Option<Arc<TestStore>>) -> AppState {
    let db = xenon_sync_server::database::connect(config).await.unwrap();
    AppState::new(db.with_files(files(store)).unwrap(), config.clone())
}

// --- portable lifecycle traces ---

const TRACES: &str = include_str!("fixtures/file-lifecycle-v1.json");
const OWNER: &str = "owner@example.com";
const FOREIGN: &str = "foreign@example.com";

/// Drives one trace through the HTTP API. A logical file is a restore point
/// with the same id in every account, whose envelope is exactly as long as
/// the fixture says and differs between the two accounts.
struct Adapter {
    probe: Probe,
    state: AppState,
    /// Carries the owner's web session.
    web: TestServer,
    devices: TestServer,
    store: Option<Arc<TestStore>>,
    /// What a restarted server starts with.
    config: Config,
    csrf: String,
    /// Principal (`a`, `b`, `foreign`) to its device id and access token.
    principals: HashMap<String, (String, String)>,
    /// Logical file to its restore point id and byte length.
    files: HashMap<String, (Uuid, usize)>,
    /// Every response body a client received.
    responses: Vec<String>,
}

enum Probe {
    Postgres(PgPool),
    Sqlite(sqlx::SqlitePool),
}

impl Adapter {
    async fn new(pool: PgPool, store: Option<Arc<TestStore>>, fixture: &Value, limit: i64) -> Self {
        let mut config = test_config();
        config.restore_points.max_account_bytes = limit;
        let state = state_for(pool.clone(), config.clone(), store.clone());
        Self::start(Probe::Postgres(pool), state, store, config, fixture).await
    }

    async fn start(
        probe: Probe,
        state: AppState,
        store: Option<Arc<TestStore>>,
        config: Config,
        fixture: &Value,
    ) -> Self {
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
            probe,
            state,
            web,
            devices,
            store,
            config,
            csrf,
            principals,
            files,
            responses: Vec::new(),
        }
    }

    /// Stops the server and starts a new one on the same database and file
    /// store, which it opens again. Devices keep their credentials, and the
    /// owner signs in on the web again.
    async fn restart(&mut self) {
        if let Probe::Sqlite(_) = self.probe {
            // One server holds the SQLite file at a time.
            self.state.db.close().await;
        }
        let store = match &self.store {
            Some(store) => Some(TestStore::on(store.backend.clone()).await),
            None => None,
        };
        self.state = match &self.probe {
            Probe::Postgres(pool) => state_for(pool.clone(), self.config.clone(), store.clone()),
            Probe::Sqlite(_) => sqlite_state(&self.config, store.clone()).await,
        };
        self.store = store;
        self.devices = server_for(self.state.clone(), false);
        self.web = server_for(self.state.clone(), true);
        let res = self
            .web
            .post("/api/xenon/v1/auth/login")
            .json(&json!({ "email": OWNER, "authKey": common::test_auth_key(PASSWORD) }))
            .await;
        res.assert_status_ok();
        self.csrf = res.json::<Value>()["csrfToken"]
            .as_str()
            .unwrap()
            .to_string();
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
        match &self.probe {
            Probe::Postgres(pool) => sqlx::query_scalar!(
                r#"SELECT p.file_id AS "file_id!" FROM bookmark_restore_points p
                   JOIN users u ON u.id = p.user_id WHERE u.email = $1 AND p.id = $2"#,
                OWNER,
                id
            )
            .fetch_one(pool)
            .await
            .unwrap(),
            Probe::Sqlite(pool) => sqlx::query_scalar(
                "SELECT p.file_id FROM bookmark_restore_points p
                 JOIN users u ON u.id = p.user_id WHERE u.email = $1 AND p.id = $2",
            )
            .bind(OWNER)
            .bind(id)
            .fetch_one(pool)
            .await
            .unwrap(),
        }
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
            "usage" => match &self.probe {
                Probe::Sqlite(pool) => {
                    let row = sqlx::query_as::<_, (i64, i64)>(
                        "SELECT COALESCE((SELECT restore_point_bytes FROM sync_stats WHERE user_id = u.id), 0),
                                COALESCE((SELECT SUM(reserved_bytes) FROM unreferenced_files WHERE user_id = u.id
                                          AND expires_at > strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now')), 0)
                         FROM users u WHERE u.email = $1",
                    )
                    .bind(Self::email(step))
                    .fetch_one(pool)
                    .await
                    .unwrap();
                    json!([row.0, row.1])
                }
                Probe::Postgres(pool) => {
                    let row = sqlx::query!(
                    r#"SELECT COALESCE((SELECT restore_point_bytes FROM sync_stats WHERE user_id = u.id), 0) AS "committed!",
                              COALESCE((SELECT SUM(reserved_bytes) FROM unreferenced_files
                                        WHERE user_id = u.id AND expires_at > now()), 0)::bigint AS "reserved!"
                       FROM users u WHERE u.email = $1"#,
                    Self::email(step)
                )
                .fetch_one(pool)
                .await
                .unwrap();
                    json!([row.committed, row.reserved])
                }
            },
            "stored" => {
                match (&self.store, &self.probe) {
                    (Some(store), _) => json!(store.count().await),
                    (None, Probe::Sqlite(pool)) => {
                        json!(sqlx::query_scalar::<_,i64>("SELECT COUNT(*) FROM bookmark_restore_points WHERE envelope IS NOT NULL").fetch_one(pool).await.unwrap())
                    }
                    (None, Probe::Postgres(pool)) => {
                        let held = sqlx::query_scalar!(
                        r#"SELECT COUNT(*) AS "n!" FROM bookmark_restore_points WHERE envelope IS NOT NULL"#
                    )
                    .fetch_one(pool)
                    .await
                    .unwrap();
                        json!(held)
                    }
                }
            }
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
                match &self.probe {
                    Probe::Postgres(pool) => expire_records(pool).await,
                    Probe::Sqlite(pool) => expire_sqlite_records(pool).await,
                }
                json!("expired")
            }
            "restart" => {
                self.restart().await;
                json!("restarted")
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
                match (&self.store, &self.probe) {
                    (Some(store), _) => {
                        let file_id = self.file_id(step).await;
                        let mut bytes = store.bytes(file_id).await;
                        bytes[at] ^= 1;
                        store.replace(file_id, bytes).await;
                    }
                    (None, Probe::Sqlite(pool)) => {
                        let mut bytes = envelope.into_bytes();
                        bytes[at] ^= 1;
                        let changed=sqlx::query("UPDATE bookmark_restore_points SET envelope=$1 WHERE user_id=(SELECT id FROM users WHERE email=$2) AND id=$3")
                           .bind(bytes).bind(OWNER).bind(id).execute(pool).await.unwrap();
                        assert_eq!(changed.rows_affected(), 1);
                    }
                    (None, Probe::Postgres(pool)) => {
                        let damaged = sqlx::query!(
                            "UPDATE bookmark_restore_points p SET envelope = set_byte(envelope, $3, get_byte(envelope, $3) # 1)
                             FROM users u WHERE u.id = p.user_id AND u.email = $1 AND p.id = $2",
                            OWNER,
                            id,
                            at as i32
                        )
                        .execute(pool)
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
                assert!(store.ids().await.contains(&file_id));
                store.raw.delete(&store.key(file_id)).await.unwrap();
                json!("lost")
            }
            "inspect" => {
                // Nothing a client received names where the bytes are kept.
                let ids = match &self.probe {
                    Probe::Sqlite(pool) => sqlx::query_scalar::<_, Uuid>(
                        "SELECT file_id FROM bookmark_restore_points WHERE file_id IS NOT NULL
                         UNION SELECT file_id FROM unreferenced_files",
                    )
                    .fetch_all(pool)
                    .await
                    .unwrap(),
                    Probe::Postgres(pool) => sqlx::query_scalar!(
                        r#"SELECT file_id AS "file_id!" FROM bookmark_restore_points WHERE file_id IS NOT NULL
                           UNION SELECT file_id FROM unreferenced_files"#
                    )
                    .fetch_all(pool)
                    .await
                    .unwrap(),
                };
                assert_eq!(ids.is_empty(), self.store.is_none());
                // Nor where the store is or how the server signs in to it.
                let private = self.store.iter().flat_map(|store| store.backend.private());
                let private: Vec<String> = ids.iter().map(Uuid::to_string).chain(private).collect();
                let leaked = self.responses.iter().any(|body| {
                    body.contains("fileId") || private.iter().any(|text| body.contains(text))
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
    Filesystem,
    S3,
}

impl Provider {
    async fn store(self) -> Option<Arc<TestStore>> {
        match self {
            Self::Database => None,
            Self::Filesystem => Some(TestStore::filesystem().await),
            Self::S3 => Some(TestStore::on(Backend::s3().await).await),
        }
    }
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
    let store = provider.store().await;
    let limit = trace["limit"].as_i64().unwrap();
    let mut adapter = Adapter::new(pool, store, &fixture, limit).await;
    check_trace(&mut adapter, trace).await;
}

async fn check_trace(adapter: &mut Adapter, trace: &Value) {
    for (index, step) in trace["steps"].as_array().unwrap().iter().enumerate() {
        assert_eq!(
            adapter.run(step).await,
            step["expect"],
            "{}, step {index}: {step}",
            trace["name"]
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
    filesystem_opaque_round_trip: Filesystem, "opaque bytes round trip";
    s3_opaque_round_trip: S3, "opaque bytes round trip";
    database_isolation_and_revocation: Database, "account isolation and revoked access";
    filesystem_isolation_and_revocation: Filesystem, "account isolation and revoked access";
    s3_isolation_and_revocation: S3, "account isolation and revoked access";
    database_repeated_upload_and_removal: Database, "a repeated upload and a repeated removal change nothing";
    filesystem_repeated_upload_and_removal: Filesystem, "a repeated upload and a repeated removal change nothing";
    s3_repeated_upload_and_removal: S3, "a repeated upload and a repeated removal change nothing";
    filesystem_interrupted_upload: Filesystem, "an interrupted upload stays private until its reservation expires";
    s3_interrupted_upload: S3, "an interrupted upload stays private until its reservation expires";
    filesystem_cleanup_retries: Filesystem, "cleanup after a removal retries until the bytes are gone";
    s3_cleanup_retries: S3, "cleanup after a removal retries until the bytes are gone";
    database_damaged_bytes: Database, "damaged bytes are never served";
    filesystem_damaged_bytes: Filesystem, "damaged bytes are never served";
    s3_damaged_bytes: S3, "damaged bytes are never served";
    filesystem_missing_bytes: Filesystem, "missing bytes are never served";
    s3_missing_bytes: S3, "missing bytes are never served";
    database_account_erasure: Database, "erasing an account removes only its own files";
    filesystem_account_erasure: Filesystem, "erasing an account removes only its own files";
    s3_account_erasure: S3, "erasing an account removes only its own files";
    database_restart: Database, "published files survive a restart";
    filesystem_restart: Filesystem, "published files survive a restart";
    s3_restart: S3, "published files survive a restart";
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
            None => expected.push((Provider::Database, name)),
            Some(stores) => assert_eq!(stores, &[json!("separate")], "{name}"),
        }
        expected.extend([(Provider::Filesystem, name), (Provider::S3, name)]);
    }
    assert_eq!(BOUND, expected);
}

/// A cleanup record that names a file some row still references, as a
/// database restored from an older backup can hold, is cleared without
/// touching the bytes.
#[sqlx::test(migrations = "./migrations")]
async fn a_cleanup_record_for_a_referenced_file_removes_nothing(pool: PgPool) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let store = TestStore::filesystem().await;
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
    let store = TestStore::filesystem().await;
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
    let store = TestStore::filesystem().await;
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

/// A reservation lasts its full lifetime from the moment it is recorded,
/// however long its transaction waited for the account lock first: the
/// transfer deadline relies on that margin.
#[sqlx::test(migrations = "./migrations")]
async fn a_reservation_counts_its_lifetime_from_when_it_is_recorded(pool: PgPool) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let store = TestStore::filesystem().await;
    let mut adapter = Adapter::new(pool.clone(), Some(store.clone()), &fixture, 154).await;
    // A failed transfer leaves its reservation in place to read back.
    store.fail_stage.store(true, Ordering::SeqCst);
    let owner = sqlx::query_scalar!("SELECT id FROM users WHERE email = $1", OWNER)
        .fetch_one(&pool)
        .await
        .unwrap();

    // The account lock `stage_file` takes before it records the reservation.
    let mut holder = pool.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 1))")
        .bind(owner.to_string())
        .execute(&mut *holder)
        .await
        .unwrap();
    let release = async {
        loop {
            let waiting = sqlx::query_scalar!(
                r#"SELECT EXISTS(SELECT 1 FROM pg_locks l JOIN pg_database d ON d.oid = l.database
                                 WHERE d.datname = current_database()
                                   AND l.locktype = 'advisory' AND NOT l.granted) AS "waiting!""#
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            if waiting {
                break;
            }
            tokio::task::yield_now().await;
        }
        let released_at = sqlx::query_scalar!(r#"SELECT clock_timestamp() AS "at!""#)
            .fetch_one(&pool)
            .await
            .unwrap();
        holder.commit().await.unwrap();
        released_at
    };
    let upload = json!({ "action": "upload", "file": "a" });
    let (outcome, released_at) = tokio::join!(adapter.run(&upload), release);
    assert_eq!(outcome, "interrupted");

    let expires_at = sqlx::query_scalar!(
        "SELECT expires_at FROM unreferenced_files WHERE user_id = $1",
        owner
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(
        expires_at >= released_at + chrono::Duration::hours(1),
        "the reservation expires at {expires_at}, less than an hour after the lock was released at {released_at}"
    );
}

/// The grant is checked again where the point commits, so a device revoked
/// while its bytes were in transit publishes nothing.
#[sqlx::test(migrations = "./migrations")]
async fn a_device_revoked_during_its_transfer_publishes_nothing(pool: PgPool) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let store = TestStore::filesystem().await;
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

// --- provider startup and permissions ---

fn set_mode(path: &std::path::Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
}

/// What `check` says about `store`, as startup reports it.
async fn startup(store: anyhow::Result<ObjectFiles>) -> Result<(), String> {
    let files = Files::Store(Arc::new(store.map_err(|e| e.to_string())?));
    files.check().await.map_err(|e| format!("{e:#}"))
}

/// A store the server cannot use stops startup with the reason. A new
/// directory is the server user's alone, and one other users can read is
/// refused rather than used.
#[tokio::test]
async fn a_store_the_server_cannot_use_stops_startup() {
    use std::os::unix::fs::PermissionsExt;
    let filesystem = Backend::filesystem().await;
    let Backend::Filesystem(root, _) = &filesystem else {
        unreachable!()
    };
    assert_eq!(startup(filesystem.open()).await, Ok(()));
    let mode = std::fs::metadata(root).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o700);

    set_mode(root, 0o755);
    let open = startup(filesystem.open()).await.unwrap_err();
    assert!(open.contains("is open to other users"), "{open}");
    set_mode(root, 0o500);
    let read_only = startup(filesystem.open()).await.unwrap_err();
    assert!(read_only.contains("Permission denied"), "{read_only}");

    let s3 = Backend::s3().await;
    assert_eq!(startup(s3.open()).await, Ok(()));
    let wrong_secret = startup(ObjectFiles::s3(&s3.settings("wrong"))).await;
    assert!(wrong_secret.unwrap_err().contains("403"));
}

/// An id is written once on every separate store: the same bytes again
/// succeed, and other bytes neither succeed nor replace the first ones.
#[tokio::test]
async fn a_file_is_written_once() {
    for backend in [Backend::filesystem().await, Backend::s3().await] {
        let store = backend.open().unwrap();
        let id = Uuid::new_v4();
        store.stage(id, b"first").await.unwrap();
        store.stage(id, b"first").await.unwrap();
        let other = store.stage(id, b"other").await.unwrap_err().to_string();
        assert_eq!(other, "other bytes are already stored under this id");
        assert_eq!(
            store.read(id).await.unwrap().as_deref(),
            Some(&b"first"[..])
        );
    }
}

/// A directory the server may no longer write to fails the upload the way
/// an interrupted transfer does: nothing is published, and the same upload
/// succeeds once the permission is back.
#[sqlx::test(migrations = "./migrations")]
async fn an_upload_the_store_refuses_publishes_nothing(pool: PgPool) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let store = TestStore::filesystem().await;
    let Backend::Filesystem(root, _) = &store.backend else {
        unreachable!()
    };
    let mut adapter = Adapter::new(pool, Some(store.clone()), &fixture, 154).await;
    let step = |action: &str| json!({ "action": action, "file": "a" });

    set_mode(root, 0o500);
    assert_eq!(adapter.run(&step("upload")).await, "interrupted");
    set_mode(root, 0o700);
    assert_eq!(adapter.run(&step("read")).await, "missing");
    assert_eq!(adapter.run(&step("stored")).await, 0);

    adapter.run(&step("expire")).await;
    assert_eq!(adapter.run(&step("upload")).await, "published");
    assert_eq!(adapter.run(&step("read")).await, "file");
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
    let store = TestStore::filesystem().await;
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
    assert_eq!(store.count().await, 1);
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
    let store = TestStore::filesystem().await;
    let state = state_for(pool.clone(), test_config(), Some(store.clone()));
    let (devices, web) = (
        server_for(state.clone(), false),
        server_for(state.clone(), true),
    );
    let token = account_ready_to_compact(&devices, &web, "snap@example.com").await;
    compaction::run_once(&state).await.unwrap();
    snapshot(&devices, &token).await.assert_status_ok();

    let empty = gzip(b"[]");
    for id in store.ids().await {
        store.replace(id, empty.clone()).await;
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
    let store = TestStore::filesystem().await;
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
    let store = TestStore::filesystem().await;
    let state = state_for(pool.clone(), test_config(), Some(store.clone()));
    let (devices, web) = (
        server_for(state.clone(), false),
        server_for(state.clone(), true),
    );
    account_ready_to_compact(&devices, &web, "snap@example.com").await;
    compaction::run_once(&state).await.unwrap();
    assert_eq!(store.count().await, 1);

    xenon_sync_server::auth::account::delete_user_by_email(&state.db, "snap@example.com")
        .await
        .unwrap()
        .expect("the account existed");

    // A read that found the reference just before the erasure may still be
    // fetching the file, so the first pass leaves the bytes.
    housekeeping::run_once(&state).await;
    assert_eq!(store.count().await, 1);
    expire_records(&pool).await;
    housekeeping::run_once(&state).await;
    assert_eq!(store.count().await, 0);
}

/// Every trace a provider allows, on a SQLite installation of its own.
async fn sqlite_lifecycle(provider: Provider) {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    for trace in fixture["traces"].as_array().unwrap() {
        if provider == Provider::Database && !trace["stores"].is_null() {
            continue;
        }
        let installation = Installation::new();
        installation.init();
        let mut config = test_config();
        config.database_url = installation.url();
        config.restore_points.max_account_bytes = trace["limit"].as_i64().unwrap();
        let store = provider.store().await;
        let state = sqlite_state(&config, store.clone()).await;
        let pool = sqlx::SqlitePool::connect(&config.database_url)
            .await
            .unwrap();
        let mut adapter =
            Adapter::start(Probe::Sqlite(pool.clone()), state, store, config, &fixture).await;
        check_trace(&mut adapter, trace).await;
        adapter.state.db.close().await;
        pool.close().await;
    }
}

#[tokio::test]
async fn sqlite_inline_lifecycle() {
    sqlite_lifecycle(Provider::Database).await;
}

#[tokio::test]
async fn sqlite_filesystem_lifecycle() {
    sqlite_lifecycle(Provider::Filesystem).await;
}

#[tokio::test]
async fn sqlite_s3_lifecycle() {
    sqlite_lifecycle(Provider::S3).await;
}

// --- SQLite with a separate store ---

/// An account whose only device acknowledged six large bookmarks, so the
/// next compaction writes a snapshot of several parts. Returns its token.
async fn account_with_large_snapshot(devices: &TestServer, web: &TestServer) -> String {
    register(web, "parts@example.com").await;
    let (_, token) = register_device(devices, "parts@example.com", "Laptop").await;
    let operations: Vec<Value> = (1..=6)
        .map(|seq| {
            json!({
                "operationId": Uuid::now_v7(),
                "deviceSequence": seq,
                "lamportTimestamp": seq,
                "objectType": "bookmark",
                "objectId": Uuid::now_v7(),
                "operationType": "create",
                "encryptionVersion": 1,
                "payload": { "ciphertext": "a".repeat(200_000) },
            })
        })
        .collect();
    devices
        .post("/api/xenon/v1/sync/operations")
        .add_header("x-protocol-version", "1")
        .authorization_bearer(&token)
        .json(&json!({ "operations": operations }))
        .await
        .assert_status_ok();
    devices
        .get("/api/xenon/v1/sync/changes?cursor=6")
        .authorization_bearer(&token)
        .await
        .assert_status_ok();
    token
}

/// Each part of a SQLite snapshot is its own file in the store, and the
/// snapshot is served from all of them once the log is gone.
#[tokio::test]
async fn sqlite_serves_every_snapshot_part_from_the_separate_store() {
    let installation = Installation::new();
    installation.init();
    let mut config = test_config();
    config.database_url = installation.url();
    let store = TestStore::filesystem().await;
    let state = sqlite_state(&config, Some(store.clone())).await;
    let (devices, web) = (
        server_for(state.clone(), false),
        server_for(state.clone(), true),
    );
    let token = account_with_large_snapshot(&devices, &web).await;

    compaction::run_once(&state).await.unwrap();

    let pool = sqlx::SqlitePool::connect(&config.database_url)
        .await
        .unwrap();
    let (parts, in_store, inline, operations) = sqlx::query_as::<_, (i64, i64, i64, i64)>(
        "SELECT count(*), count(file_id), count(data), (SELECT count(*) FROM sync_operations)
         FROM sync_snapshots",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert!(parts > 1, "the snapshot has {parts} parts");
    assert_eq!((in_store, inline, operations), (parts, 0, 0));
    assert_eq!(store.count().await as i64, parts);
    let res = snapshot(&devices, &token).await;
    res.assert_status_ok();
    assert_eq!(res.json::<Value>()["objects"].as_array().unwrap().len(), 6);
    pool.close().await;
    state.db.close().await;
}

fn copy_files(from: &std::path::Path, to: &std::path::Path) {
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        std::fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
    }
}

/// docs/deployment.md, "Backups when files are kept outside the database",
/// on SQLite: the database backup first and the files after it; to restore,
/// the files first, then the database and `reconcile-sqlite`. An erasure
/// from the record queues the account's files for cleanup, and a reference
/// whose file is missing is never served.
#[tokio::test]
async fn sqlite_backup_restores_with_its_file_copy() {
    let fixture: Value = serde_json::from_str(TRACES).unwrap();
    let installation = Installation::new();
    installation.init();
    let mut config = test_config();
    config.database_url = installation.url();
    config.restore_points.max_account_bytes = 154;
    config.backup = xenon_sync_server::config::BackupConfig::new(
        true,
        Some("temporary-backup-key-at-least-32-bytes".into()),
        "0 3 * * *",
        &installation.0,
        7,
    );
    let store = TestStore::filesystem().await;
    let Backend::Filesystem(root, _) = &store.backend else {
        unreachable!()
    };
    let root = root.clone();
    let state = sqlite_state(&config, Some(store.clone())).await;
    let pool = sqlx::SqlitePool::connect(&config.database_url)
        .await
        .unwrap();
    let mut adapter = Adapter::start(
        Probe::Sqlite(pool.clone()),
        state,
        Some(store),
        config.clone(),
        &fixture,
    )
    .await;
    let step =
        |action: &str, principal: &str| json!({ "action": action, "file": "a", "as": principal });
    for principal in ["a", "foreign"] {
        assert_eq!(adapter.run(&step("upload", principal)).await, "published");
    }

    adapter
        .state
        .db
        .run_backup(
            &config.backup,
            xenon_sync_server::backup::files::Kind::Manual,
            chrono::Utc::now(),
        )
        .await
        .unwrap();
    let copy = Installation::new();
    copy_files(&root, &copy.0);

    // After the cut the owner's file is removed and its bytes cleaned up.
    assert_eq!(adapter.run(&step("remove", "a")).await, "removed");
    adapter.run(&step("expire", "a")).await;
    adapter.run(&step("sweep", "a")).await;
    assert_eq!(adapter.run(&step("stored", "a")).await, 1);

    adapter.state.db.close().await;
    copy_files(&copy.0, &root);
    xenon_sync_server::database::restore_backup(&config, None, |_| Ok(true))
        .await
        .unwrap();
    let foreign: Uuid = sqlx::query_scalar("SELECT id FROM users WHERE email = $1")
        .bind(FOREIGN)
        .fetch_one(&pool)
        .await
        .unwrap();
    let record = installation.0.join("recovery.json");
    let erased = json!({
        "erasedAccounts": [foreign], "revokedDevices": [],
        "retiredPasswords": [], "retiredRecoveryCodes": []
    });
    std::fs::write(&record, erased.to_string()).unwrap();
    xenon_sync_server::database::reconcile_sqlite(&config, &record)
        .await
        .unwrap();
    adapter.restart().await;
    assert_eq!(adapter.run(&step("read", "a")).await, "file");

    // The erased account's file goes with the next due pass; the owner's stays.
    adapter.run(&step("expire", "a")).await;
    adapter.run(&step("sweep", "a")).await;
    assert_eq!(adapter.run(&step("stored", "a")).await, 1);
    assert_eq!(adapter.run(&step("read", "a")).await, "file");

    assert_eq!(adapter.run(&step("lose", "a")).await, "lost");
    assert_eq!(adapter.run(&step("read", "a")).await, "unavailable");
    adapter.state.db.close().await;
    pool.close().await;
}

/// A SQLite database at migration 0002 keeps its inline snapshot and
/// restore point through the upgrade: the bytes and digests are copied
/// unchanged, nothing moves to the store the server now selects, and both
/// read back through the API.
#[tokio::test]
async fn sqlite_inline_files_read_back_unchanged_after_the_upgrade() {
    use sha2::{Digest, Sha256};
    let installation = Installation::new();
    std::fs::File::create_new(installation.0.join("sync.db")).unwrap();
    let mut config = test_config();
    config.database_url = installation.url();
    let pool = sqlx::SqlitePool::connect(&config.database_url)
        .await
        .unwrap();
    sqlx::migrate!("./sqlite-migrations")
        .run_to(2, &pool)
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
    let snapshot_bytes = gzip(objects.to_string().as_bytes());
    sqlx::query(
        "INSERT INTO sync_snapshots (user_id, snapshot_cursor, data, data_sha256) VALUES ($1, 7, $2, $3)",
    )
    .bind(user_id)
    .bind(&snapshot_bytes)
    .bind(Sha256::digest(&snapshot_bytes).to_vec())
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
        "INSERT INTO bookmark_restore_points (id, user_id, kind, bookmark_count, encryption_version,
                                              envelope, envelope_sha256, size_bytes)
         VALUES ($1, $2, 'manual', 3, 1, $3, $4, $5)",
    )
    .bind(point_id)
    .bind(user_id)
    .bind(envelope.as_bytes())
    .bind(Sha256::digest(envelope).to_vec())
    .bind(envelope.len() as i64)
    .execute(&pool)
    .await
    .unwrap();
    let stored = "SELECT s.data, s.data_sha256, s.file_id IS NULL, p.envelope, p.envelope_sha256, p.file_id IS NULL
                  FROM sync_snapshots s JOIN bookmark_restore_points p ON p.user_id = s.user_id";
    type Rows = (Vec<u8>, Vec<u8>, bool, Vec<u8>, Vec<u8>, bool);
    let before: Rows = sqlx::query_as(stored).fetch_one(&pool).await.unwrap();

    // The upgrade a newer server runs at startup, with a store selected.
    let store = TestStore::filesystem().await;
    let state = sqlite_state(&config, Some(store.clone())).await;
    state.db.migrate().await.unwrap();

    let after: Rows = sqlx::query_as(stored).fetch_one(&pool).await.unwrap();
    assert_eq!(after, before);
    assert_eq!(store.count().await, 0);

    let devices = server_for(state.clone(), false);
    let (_, token) = register_device(&devices, "baseline@example.com", "Laptop").await;
    let point = devices
        .get(&format!("/api/xenon/v1/restore-points/{point_id}"))
        .authorization_bearer(&token)
        .await;
    point.assert_status_ok();
    assert!(point.text().contains(envelope), "{}", point.text());
    let res = snapshot(&devices, &token).await;
    res.assert_status_ok();
    let body: Value = res.json();
    assert_eq!(body["snapshotCursor"], 7);
    assert_eq!(body["objects"][0]["objectId"], json!(object_id));
    assert_eq!(body["objects"][0]["payload"], objects[0]["payload"]);
    pool.close().await;
    state.db.close().await;
}
