-- Encrypted file storage (docs/protocol.md §18.4), as PostgreSQL's
-- migrations/0002_file_storage.sql has it.
--
-- A snapshot or restore point keeps its bytes inline, as every row written
-- under 0001 does, or in a separate file store under `file_id`. SQLite
-- cannot drop a CHECK constraint in place, so both tables are rebuilt with
-- the same columns in the same order. Every row is copied as it is: inline
-- bytes stay inline and keep their digest.

CREATE TABLE sync_snapshots_v3 (
    id BLOB PRIMARY KEY NOT NULL DEFAULT (
        unhex(hex(randomblob(6)) || '4' || substr(hex(randomblob(2)), 2)
              || substr('89AB', (random() & 3) + 1, 1) || substr(hex(randomblob(8)), 2))
    ),
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    snapshot_cursor INTEGER NOT NULL,
    part INTEGER NOT NULL DEFAULT 0 CHECK (part>=0),
    parts INTEGER NOT NULL DEFAULT 1 CHECK (parts>part),
    encryption_version INTEGER NOT NULL DEFAULT 0,
    data BLOB,
    -- Internal id of the bytes in a separate store. Never sent to a client.
    file_id BLOB UNIQUE,
    data_sha256 BLOB NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    CHECK ((data IS NULL) <> (file_id IS NULL))
) STRICT;
INSERT INTO sync_snapshots_v3 SELECT * FROM sync_snapshots;
DROP TABLE sync_snapshots;
ALTER TABLE sync_snapshots_v3 RENAME TO sync_snapshots;
CREATE UNIQUE INDEX idx_sync_snapshots_user ON sync_snapshots(user_id, snapshot_cursor DESC, part);

-- `size_bytes` already records the envelope's length.
CREATE TABLE bookmark_restore_points_v3 (
    id BLOB NOT NULL,
    user_id BLOB NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id BLOB REFERENCES devices(id) ON DELETE SET NULL,
    kind TEXT NOT NULL CHECK (kind IN
        ('manual', 'scheduled', 'pre_restore', 'pre_import', 'pre_resync', 'mass_delete')),
    bookmark_count INTEGER NOT NULL CHECK (bookmark_count >= 0),
    encryption_version INTEGER NOT NULL CHECK (encryption_version >= 0),
    codec TEXT CHECK (codec IN ('deflate-raw')),
    envelope BLOB,
    file_id BLOB UNIQUE,
    envelope_sha256 BLOB NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
    pinned INTEGER NOT NULL DEFAULT false,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%f+00:00','now')),
    last_restored_at TEXT,
    PRIMARY KEY (user_id, id),
    CHECK ((envelope IS NULL) <> (file_id IS NULL))
) STRICT;
INSERT INTO bookmark_restore_points_v3 SELECT * FROM bookmark_restore_points;
DROP TABLE bookmark_restore_points;
ALTER TABLE bookmark_restore_points_v3 RENAME TO bookmark_restore_points;
CREATE INDEX idx_restore_points_user_created
    ON bookmark_restore_points (user_id, created_at DESC);
CREATE INDEX idx_restore_points_created
    ON bookmark_restore_points (created_at) WHERE NOT pinned;
CREATE INDEX restore_points_by_device ON bookmark_restore_points(device_id);

-- Files in a separate store that no committed row references: an upload
-- staged but not published yet, or a file whose reference was deleted.
-- Nothing listed here can be read. Housekeeping removes the bytes once
-- `expires_at` passes, after checking again that no row references them.
CREATE TABLE unreferenced_files (
    file_id BLOB PRIMARY KEY NOT NULL,
    -- The account a staged upload is reserved for. No foreign key: the
    -- cleanup record must outlive the account.
    user_id BLOB,
    -- Counts against that account's budget until the upload publishes or
    -- expires. Zero for a file that only waits for cleanup.
    reserved_bytes INTEGER NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
    -- Fixed-width UTC text, so it compares in time order.
    expires_at TEXT NOT NULL
) STRICT;

-- Every way a reference disappears (an explicit delete, eviction, retention,
-- a replaced snapshot, the cascade from deleting the account) queues its
-- file for cleanup in the transaction that hides it. The bytes stay for an
-- hour, far longer than a request may run, so a read that found the
-- reference just before it went still gets its file.
CREATE TRIGGER sync_snapshots_unreferenced_file AFTER DELETE ON sync_snapshots
WHEN OLD.file_id IS NOT NULL
BEGIN
    INSERT OR IGNORE INTO unreferenced_files (file_id, expires_at)
    VALUES (OLD.file_id, strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now', '+1 hour'));
END;

CREATE TRIGGER bookmark_restore_points_unreferenced_file AFTER DELETE ON bookmark_restore_points
WHEN OLD.file_id IS NOT NULL
BEGIN
    INSERT OR IGNORE INTO unreferenced_files (file_id, expires_at)
    VALUES (OLD.file_id, strftime('%Y-%m-%dT%H:%M:%f+00:00', 'now', '+1 hour'));
END;
