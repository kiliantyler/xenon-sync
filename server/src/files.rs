//! Encrypted file storage: the Files owner in docs/architecture.md and
//! docs/protocol.md §18.4. A store keeps opaque, immutable bytes under an
//! internal id. The data store owns every reference, owner, quota and expiry.
//! No id, path, URL or credential from here reaches a client.

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use futures::future::BoxFuture;
use futures::TryStreamExt;
use object_store::{path::Path as Key, ObjectStore, ObjectStoreExt, PutMode, PutOptions};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::error::AppResult;

/// Byte storage kept apart from the database. The data store stages bytes
/// here before it commits their reference, and removes them only after no
/// reference is left.
pub trait FileStore: Send + Sync {
    /// Stores all of `bytes` under `id`, or fails. An id is written once:
    /// the same bytes again succeed, other bytes fail. Dropping the future
    /// stops the transfer, except that a local disk write already under way
    /// still finishes. The reservation outlives the deadline below by long
    /// enough for that, so cleanup never races it.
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
    /// The name and size of everything the store holds, unfinished writes
    /// included. Only an offline migration lists a store.
    fn list(&self) -> BoxFuture<'_, anyhow::Result<Vec<(String, u64)>>>;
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
    /// Reads `FILE_STORAGE` and the settings of the provider it names. An
    /// unknown provider, a missing setting, or a setting for a provider that
    /// is not selected fails startup: the server never falls back to
    /// another store.
    pub fn from_env() -> anyhow::Result<Self> {
        Self::from_vars(|name| std::env::var(name).ok())
    }

    /// [`Files::from_env`] over settings read from elsewhere, such as the
    /// destination of a migration.
    pub fn from_vars(var: impl Fn(&str) -> Option<String>) -> anyhow::Result<Self> {
        parse_file_storage(var)
    }

    /// Writes, reads back and removes one unreferenced file, so a store the
    /// server cannot use stops startup instead of the first upload.
    pub async fn check(&self) -> anyhow::Result<()> {
        let Files::Store(store) = self else {
            return Ok(());
        };
        let (id, probe) = (Uuid::new_v4(), b"xenon-sync file store check");
        store.stage(id, probe).await?;
        let read = store.read(id).await;
        store.remove(id).await?;
        anyhow::ensure!(
            read?.as_deref() == Some(&probe[..]),
            "the file store did not return what it stored"
        );
        Ok(())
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

const FILESYSTEM: &[&str] = &["FILE_STORAGE_PATH"];
const S3: &[&str] = &[
    "FILE_STORAGE_S3_ENDPOINT",
    "FILE_STORAGE_S3_REGION",
    "FILE_STORAGE_S3_BUCKET",
    "FILE_STORAGE_S3_PREFIX",
    "FILE_STORAGE_S3_ACCESS_KEY_ID",
    "FILE_STORAGE_S3_SECRET_ACCESS_KEY",
];

fn parse_file_storage(var: impl Fn(&str) -> Option<String>) -> anyhow::Result<Files> {
    let var = |name: &str| {
        var(name)
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
    };
    let provider = var("FILE_STORAGE");
    let provider = provider.as_deref().unwrap_or("database");
    let own: &[&str] = match provider {
        "database" => &[],
        "filesystem" => FILESYSTEM,
        "s3" => S3,
        other => anyhow::bail!("FILE_STORAGE must be database, filesystem or s3, got {other:?}"),
    };
    if let Some(stray) = FILESYSTEM
        .iter()
        .chain(S3)
        .find(|name| !own.contains(name) && var(name).is_some())
    {
        anyhow::bail!("{stray} is set, but FILE_STORAGE is {provider}");
    }
    let required = |name: &str| {
        var(name).ok_or_else(|| anyhow::anyhow!("FILE_STORAGE={provider} requires {name}"))
    };
    let store = match provider {
        "filesystem" => ObjectFiles::filesystem(Path::new(&required("FILE_STORAGE_PATH")?))?,
        "s3" => ObjectFiles::s3(&S3Settings {
            endpoint: var("FILE_STORAGE_S3_ENDPOINT"),
            region: required("FILE_STORAGE_S3_REGION")?,
            bucket: required("FILE_STORAGE_S3_BUCKET")?,
            prefix: var("FILE_STORAGE_S3_PREFIX").unwrap_or_default(),
            access_key_id: required("FILE_STORAGE_S3_ACCESS_KEY_ID")?,
            secret_access_key: required("FILE_STORAGE_S3_SECRET_ACCESS_KEY")?,
        })?,
        _ => return Ok(Files::Database),
    };
    Ok(Files::Store(Arc::new(store)))
}

/// Where an S3-compatible bucket is and how to sign for it.
pub struct S3Settings {
    /// `None` for AWS itself. Plain `http://` only when written explicitly.
    pub endpoint: Option<String>,
    pub region: String,
    pub bucket: String,
    /// Every key starts with this, so one bucket can hold several
    /// installations or other data.
    pub prefix: String,
    pub access_key_id: String,
    pub secret_access_key: String,
}

/// A separate store over a local directory or an S3-compatible bucket. Each
/// file is one object named by its id under `prefix`, written once with a
/// conditional create.
pub struct ObjectFiles {
    store: Arc<dyn ObjectStore>,
    prefix: Key,
}

impl ObjectFiles {
    /// Files under `root`, which only the server's user may enter. A missing
    /// root is created that way. A root anyone else can read is refused.
    pub fn filesystem(root: &Path) -> anyhow::Result<Self> {
        private_dir(root)?;
        let store = object_store::local::LocalFileSystem::new_with_prefix(root)?.with_fsync(true);
        Ok(Self {
            store: Arc::new(store),
            prefix: Key::default(),
        })
    }

    /// Files in a bucket of an S3-compatible service. The server sets no ACL
    /// and signs no public URL: the bucket's own policy keeps objects private.
    pub fn s3(settings: &S3Settings) -> anyhow::Result<Self> {
        // reqwest's TLS uses the process provider. Already installed is fine.
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mut builder = object_store::aws::AmazonS3Builder::new()
            .with_region(&settings.region)
            .with_bucket_name(&settings.bucket)
            .with_access_key_id(&settings.access_key_id)
            .with_secret_access_key(&settings.secret_access_key);
        if let Some(endpoint) = &settings.endpoint {
            builder = builder
                .with_endpoint(endpoint)
                .with_allow_http(endpoint.starts_with("http://"));
        }
        Ok(Self {
            store: Arc::new(builder.build()?),
            prefix: Key::from(settings.prefix.as_str()),
        })
    }

    fn key(&self, id: Uuid) -> Key {
        self.prefix.clone().join(id.to_string())
    }
}

impl FileStore for ObjectFiles {
    fn stage<'a>(&'a self, id: Uuid, bytes: &'a [u8]) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let key = self.key(id);
            let create = PutOptions::from(PutMode::Create);
            match self
                .store
                .put_opts(&key, bytes.to_vec().into(), create)
                .await
            {
                Ok(_) => Ok(()),
                Err(object_store::Error::AlreadyExists { .. }) => {
                    let held = self.store.get(&key).await?.bytes().await?;
                    anyhow::ensure!(
                        held == bytes,
                        "other bytes are already stored under this id"
                    );
                    Ok(())
                }
                Err(error) => Err(error.into()),
            }
        })
    }

    fn read(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<Option<Vec<u8>>>> {
        Box::pin(async move {
            match self.store.get(&self.key(id)).await {
                Ok(found) => Ok(Some(found.bytes().await?.to_vec())),
                Err(object_store::Error::NotFound { .. }) => Ok(None),
                Err(error) => Err(error.into()),
            }
        })
    }

    fn remove(&self, id: Uuid) -> BoxFuture<'_, anyhow::Result<()>> {
        Box::pin(async move {
            match self.store.delete(&self.key(id)).await {
                Ok(()) | Err(object_store::Error::NotFound { .. }) => Ok(()),
                Err(error) => Err(error.into()),
            }
        })
    }

    fn list(&self) -> BoxFuture<'_, anyhow::Result<Vec<(String, u64)>>> {
        Box::pin(async move {
            let found: Vec<_> = self.store.list(Some(&self.prefix)).try_collect().await?;
            Ok(found
                .into_iter()
                .map(|meta| {
                    let name = meta
                        .location
                        .prefix_match(&self.prefix)
                        .map(|parts| {
                            parts
                                .map(|p| p.as_ref().to_owned())
                                .collect::<Vec<_>>()
                                .join("/")
                        })
                        .unwrap_or_else(|| meta.location.to_string());
                    (name, meta.size)
                })
                .collect())
        })
    }
}

/// Creates `root` for the server's user alone, or checks that an existing
/// one is a directory nobody else can enter.
fn private_dir(root: &Path) -> anyhow::Result<()> {
    anyhow::ensure!(
        root.is_absolute(),
        "FILE_STORAGE_PATH must be an absolute path"
    );
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    if !root.exists() {
        builder.create(root)?;
    }
    let meta = std::fs::metadata(root)?;
    anyhow::ensure!(
        meta.is_dir(),
        "FILE_STORAGE_PATH {} is not a directory",
        root.display()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode() & 0o777;
        anyhow::ensure!(
            mode & 0o077 == 0,
            "FILE_STORAGE_PATH {} is open to other users (mode {mode:o}); run chmod 700 on it",
            root.display()
        );
    }
    Ok(())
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

    fn parse(vars: &[(&str, &str)]) -> Result<Files, String> {
        parse_file_storage(|name| {
            vars.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| value.to_string())
        })
        .map_err(|e| e.to_string())
    }

    #[test]
    fn a_provider_is_selected_only_when_fully_and_only_configured() {
        assert!(matches!(parse(&[]), Ok(Files::Database)));
        assert!(matches!(
            parse(&[("FILE_STORAGE", " database ")]),
            Ok(Files::Database)
        ));
        let s3 = [
            ("FILE_STORAGE", "s3"),
            ("FILE_STORAGE_S3_ENDPOINT", "http://127.0.0.1:9000"),
            ("FILE_STORAGE_S3_REGION", "auto"),
            ("FILE_STORAGE_S3_BUCKET", "xenon"),
            ("FILE_STORAGE_S3_ACCESS_KEY_ID", "id"),
            ("FILE_STORAGE_S3_SECRET_ACCESS_KEY", "secret"),
        ];
        assert!(matches!(parse(&s3), Ok(Files::Store(_))));

        let refused = [
            (
                parse(&[("FILE_STORAGE", "gcs")]),
                "FILE_STORAGE must be database, filesystem or s3, got \"gcs\"",
            ),
            (
                parse(&[("FILE_STORAGE", "filesystem")]),
                "FILE_STORAGE=filesystem requires FILE_STORAGE_PATH",
            ),
            (
                parse(&[
                    ("FILE_STORAGE", "filesystem"),
                    ("FILE_STORAGE_PATH", "files"),
                ]),
                "FILE_STORAGE_PATH must be an absolute path",
            ),
            // Forgetting FILE_STORAGE must not keep the bytes in the database.
            (
                parse(&[("FILE_STORAGE_S3_BUCKET", "xenon")]),
                "FILE_STORAGE_S3_BUCKET is set, but FILE_STORAGE is database",
            ),
            (
                parse(&s3[..5]),
                "FILE_STORAGE=s3 requires FILE_STORAGE_S3_SECRET_ACCESS_KEY",
            ),
        ];
        for (result, message) in refused {
            assert_eq!(result.err().as_deref(), Some(message));
        }
    }
}
