-- Xenon Sync local database. UUIDs are 16-byte blobs. Set the version
-- and variant nibbles on server-generated UUIDv4 values. Timestamps are UTC.
PRAGMA application_id = 1481529678;
-- Local identity stays with the target volume across data restores.
CREATE TABLE installation (
    singleton INTEGER PRIMARY KEY CHECK (singleton=1),
    id BLOB NOT NULL CHECK (length(id)=16),
    recovery_pending INTEGER NOT NULL DEFAULT 0 CHECK (recovery_pending IN (0,1))
) STRICT;
INSERT INTO installation (singleton,id) VALUES (1,randomblob(16));

CREATE TABLE users (
    id BLOB PRIMARY KEY NOT NULL DEFAULT (
        unhex(hex(randomblob(6)) || '4' || substr(hex(randomblob(2)), 2)
              || substr('89AB', (random() & 3) + 1, 1) || substr(hex(randomblob(8)), 2))
    ),
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    kdf_salt TEXT NOT NULL,
    kdf_params TEXT NOT NULL,
    wrapped_account_key TEXT NOT NULL,
    recovery_auth_hash TEXT NOT NULL,
    recovery_wrapped_account_key TEXT NOT NULL,
    account_key_version INTEGER NOT NULL DEFAULT 1,
    -- Set afresh for every restored account. Never reused from the backup.
    cursor_generation TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    recovery_code_confirmed_at TEXT
) STRICT;

CREATE TABLE user_settings (
    user_id BLOB PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sync_bookmarks INTEGER NOT NULL DEFAULT true,
    sync_history INTEGER NOT NULL DEFAULT true,
    sync_tabs INTEGER NOT NULL DEFAULT false,
    sync_tab_groups INTEGER NOT NULL DEFAULT false,
    sync_extensions INTEGER NOT NULL DEFAULT false,
    tab_restore_policy TEXT NOT NULL DEFAULT 'disabled'
        CHECK (tab_restore_policy IN ('disabled', 'ask', 'automatic')),
    history_retention TEXT NOT NULL DEFAULT '30d'
        CHECK (history_retention IN ('7d', '30d', '90d', '1y', 'unlimited')),
    require_encryption INTEGER NOT NULL DEFAULT false,
    extension_storage_allowlist TEXT NOT NULL DEFAULT '[]',
    extension_storage_denylist TEXT NOT NULL DEFAULT '[]',
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    restore_points_automatic INTEGER NOT NULL DEFAULT true
) STRICT;

CREATE TABLE devices (
    id BLOB PRIMARY KEY NOT NULL DEFAULT (
        unhex(hex(randomblob(6)) || '4' || substr(hex(randomblob(2)), 2)
              || substr('89AB', (random() & 3) + 1, 1) || substr(hex(randomblob(8)), 2))
    ),
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    browser TEXT,
    browser_version TEXT,
    platform TEXT,
    extension_version TEXT,
    last_seen_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    revoked_at TEXT,
    last_device_sequence INTEGER NOT NULL DEFAULT 0
) STRICT;
CREATE INDEX idx_devices_user_id ON devices(user_id);

CREATE TABLE device_credentials (
    id BLOB PRIMARY KEY NOT NULL DEFAULT (
        unhex(hex(randomblob(6)) || '4' || substr(hex(randomblob(2)), 2)
              || substr('89AB', (random() & 3) + 1, 1) || substr(hex(randomblob(8)), 2))
    ),
    device_id BLOB NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    credential_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    last_used_at TEXT
) STRICT;
CREATE INDEX idx_device_credentials_device_id ON device_credentials(device_id);
CREATE INDEX idx_device_credentials_credential_hash ON device_credentials(credential_hash);
CREATE INDEX idx_device_credentials_expires_at ON device_credentials(expires_at);

CREATE TABLE sync_operations (
    id INTEGER PRIMARY KEY,
    operation_id BLOB NOT NULL,
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id BLOB NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    device_sequence INTEGER NOT NULL,
    lamport_timestamp INTEGER NOT NULL,
    server_cursor INTEGER NOT NULL,
    object_type TEXT NOT NULL,
    object_id BLOB NOT NULL,
    operation_type TEXT NOT NULL,
    encryption_version INTEGER NOT NULL DEFAULT 0,
    payload TEXT NOT NULL,
    visit_count INTEGER NULL,
    payload_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    CONSTRAINT uq_sync_operations_operation_id UNIQUE (operation_id),
    CONSTRAINT uq_sync_operations_device_sequence UNIQUE (device_id, device_sequence),
    CONSTRAINT uq_sync_operations_server_cursor UNIQUE (user_id, server_cursor)
) STRICT;
CREATE INDEX idx_sync_operations_object ON sync_operations(user_id, object_type, object_id);
CREATE INDEX idx_sync_operations_terminal
ON sync_operations (user_id, server_cursor)
WHERE operation_type IN ('delete', 'close');

CREATE TABLE sync_cursors (
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id BLOB REFERENCES devices(id) ON DELETE CASCADE,
    cursor_value INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    CONSTRAINT uq_sync_cursors_user_device UNIQUE (user_id, device_id)
) STRICT;
CREATE UNIQUE INDEX account_cursor ON sync_cursors(user_id) WHERE device_id IS NULL;

CREATE TABLE sync_snapshots (
    id BLOB PRIMARY KEY NOT NULL DEFAULT (
        unhex(hex(randomblob(6)) || '4' || substr(hex(randomblob(2)), 2)
              || substr('89AB', (random() & 3) + 1, 1) || substr(hex(randomblob(8)), 2))
    ),
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    snapshot_cursor INTEGER NOT NULL,
    part INTEGER NOT NULL DEFAULT 0 CHECK (part>=0),
    parts INTEGER NOT NULL DEFAULT 1 CHECK (parts>part),
    encryption_version INTEGER NOT NULL DEFAULT 0,
    data BLOB NOT NULL,
    file_id BLOB CHECK (file_id IS NULL),
    data_sha256 BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now'))
) STRICT;
CREATE UNIQUE INDEX idx_sync_snapshots_user ON sync_snapshots(user_id, snapshot_cursor DESC, part);

CREATE TABLE sync_objects (
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    object_type TEXT NOT NULL,
    object_id BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    PRIMARY KEY (user_id, object_type, object_id)
) STRICT;

CREATE TABLE sync_stats (
    user_id BLOB PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    bookmark_count INTEGER NOT NULL DEFAULT 0 CHECK (bookmark_count >= 0),
    tab_count INTEGER NOT NULL DEFAULT 0 CHECK (tab_count >= 0),
    storage_bytes INTEGER NOT NULL DEFAULT 0 CHECK (storage_bytes >= 0),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    restore_point_bytes INTEGER NOT NULL DEFAULT 0 CHECK (restore_point_bytes >= 0)
) STRICT;

CREATE TABLE history_visit_hours (
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    hour TEXT NOT NULL,
    visits INTEGER NOT NULL CHECK (visits >= 0),
    PRIMARY KEY (user_id, hour)
) STRICT;

CREATE TABLE tombstones (
    id INTEGER PRIMARY KEY,
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    object_type TEXT NOT NULL,
    object_id BLOB NOT NULL,
    deleted_at_cursor INTEGER NOT NULL,
    active INTEGER NOT NULL DEFAULT true,
    lamport_timestamp INTEGER NOT NULL,
    device_id BLOB NOT NULL,
    operation_id BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    CONSTRAINT uq_tombstones_object UNIQUE (user_id, object_type, object_id)
) STRICT;
CREATE INDEX idx_tombstones_user_active
ON tombstones (user_id, object_type, object_id)
WHERE active = true;
CREATE INDEX idx_tombstones_ephemeral_created_at
ON tombstones (created_at)
WHERE object_type IN ('tab', 'window');

CREATE TABLE web_sessions (
    id BLOB PRIMARY KEY NOT NULL DEFAULT (
        unhex(hex(randomblob(6)) || '4' || substr(hex(randomblob(2)), 2)
              || substr('89AB', (random() & 3) + 1, 1) || substr(hex(randomblob(8)), 2))
    ),
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    user_agent TEXT,
    ip_address TEXT
) STRICT;
CREATE INDEX idx_web_sessions_user ON web_sessions(user_id);
CREATE INDEX idx_web_sessions_session_hash ON web_sessions(session_hash);
CREATE INDEX idx_web_sessions_expires_at ON web_sessions(expires_at);

CREATE TABLE auth_requests (
    id BLOB PRIMARY KEY NOT NULL DEFAULT (
        unhex(hex(randomblob(6)) || '4' || substr(hex(randomblob(2)), 2)
              || substr('89AB', (random() & 3) + 1, 1) || substr(hex(randomblob(8)), 2))
    ),
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('web', 'device', 'reset')),
    secret_hash TEXT NOT NULL,
    public_key TEXT NOT NULL,
    device_name TEXT,
    request_ip TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'denied')),
    responded_by_device_id BLOB REFERENCES devices(id) ON DELETE SET NULL,
    responded_at TEXT,
    encrypted_account_key TEXT,
    approver_public_key TEXT,
    consumed_at TEXT
) STRICT;
CREATE INDEX idx_auth_requests_user_expires ON auth_requests(user_id, expires_at);
CREATE INDEX idx_auth_requests_expires_at ON auth_requests(expires_at);

CREATE TABLE audit_logs (
    id INTEGER PRIMARY KEY,
    user_id BLOB REFERENCES users(id) ON DELETE SET NULL,
    device_id BLOB REFERENCES devices(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL,
    metadata TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now'))
) STRICT;
CREATE INDEX idx_audit_logs_user ON audit_logs(user_id, created_at DESC);
CREATE INDEX idx_audit_logs_created_at ON audit_logs(created_at);

CREATE TABLE bookmark_restore_points (
    id BLOB NOT NULL,
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id BLOB REFERENCES devices(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN
        ('manual', 'scheduled', 'pre_restore', 'pre_import', 'pre_resync', 'mass_delete')),
    bookmark_count INTEGER NOT NULL CHECK (bookmark_count >= 0),
    encryption_version INTEGER NOT NULL CHECK (encryption_version >= 0),
    codec TEXT CHECK (codec IN ('deflate-raw')),
    envelope BLOB NOT NULL,
    file_id BLOB CHECK (file_id IS NULL),
    envelope_sha256 BLOB NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    pinned INTEGER NOT NULL DEFAULT false,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    last_restored_at TEXT,
    PRIMARY KEY (user_id, id)
) STRICT;
CREATE INDEX idx_restore_points_user_created
    ON bookmark_restore_points (user_id, created_at DESC);
CREATE INDEX idx_restore_points_created
    ON bookmark_restore_points (created_at) WHERE NOT pinned;

CREATE TABLE auth_request_approvals (
    request_id BLOB NOT NULL REFERENCES auth_requests(id) ON DELETE CASCADE,
    device_id BLOB NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    approved_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    PRIMARY KEY (request_id, device_id)
) STRICT;

CREATE TABLE sync_rulesets (
    id BLOB PRIMARY KEY NOT NULL DEFAULT (
        unhex(hex(randomblob(6)) || '4' || substr(hex(randomblob(2)), 2)
              || substr('89AB', (random() & 3) + 1, 1) || substr(hex(randomblob(8)), 2))
    ),
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL DEFAULT 1,
    is_default INTEGER NOT NULL DEFAULT false,
    envelope TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    CHECK (is_default OR envelope IS NOT NULL)
) STRICT;
CREATE INDEX idx_sync_rulesets_user ON sync_rulesets(user_id);
CREATE UNIQUE INDEX uq_sync_rulesets_default ON sync_rulesets(user_id) WHERE is_default;

CREATE TABLE sync_ruleset_assignments (
    ruleset_id BLOB NOT NULL REFERENCES sync_rulesets(id) ON DELETE CASCADE,
    device_id BLOB NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
    assigned_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    PRIMARY KEY (ruleset_id, device_id)
) STRICT;
CREATE INDEX idx_sync_ruleset_assignments_device ON sync_ruleset_assignments(device_id);
