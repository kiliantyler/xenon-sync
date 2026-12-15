-- Encrypted file storage (docs/protocol.md §18.4).
--
-- A snapshot or restore point keeps its bytes inline, as every row written
-- under 0001 does, or in a separate file store under `file_id`. No row from
-- 0001 is rewritten: its bytes stay where they are, and its digest stays
-- NULL, meaning "not recorded".

ALTER TABLE sync_snapshots
    ALTER COLUMN data DROP NOT NULL,
    -- Internal id of the bytes in a separate store. Never sent to a client.
    ADD COLUMN file_id UUID UNIQUE,
    -- SHA-256 of the stored bytes, checked on every read once recorded.
    ADD COLUMN data_sha256 BYTEA,
    ADD CONSTRAINT ck_sync_snapshots_file CHECK (
        (data IS NULL) <> (file_id IS NULL)
        AND (file_id IS NULL OR data_sha256 IS NOT NULL)
    );

-- `size_bytes` already records the envelope's length.
ALTER TABLE bookmark_restore_points
    ALTER COLUMN envelope DROP NOT NULL,
    ADD COLUMN file_id UUID UNIQUE,
    ADD COLUMN envelope_sha256 BYTEA,
    ADD CONSTRAINT ck_bookmark_restore_points_file CHECK (
        (envelope IS NULL) <> (file_id IS NULL)
        AND (file_id IS NULL OR envelope_sha256 IS NOT NULL)
    );

-- Files in a separate store that no committed row references: an upload
-- staged but not published yet, or a file whose reference was deleted.
-- Nothing listed here can be read. Housekeeping removes the bytes once
-- `expires_at` passes, after checking again that no row references them.
CREATE TABLE unreferenced_files (
    file_id UUID PRIMARY KEY,
    -- The account a staged upload is reserved for. No foreign key: the
    -- cleanup record must outlive the account.
    user_id UUID,
    -- Counts against that account's budget until the upload publishes or
    -- expires. Zero for a file that only waits for cleanup.
    reserved_bytes BIGINT NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0),
    expires_at TIMESTAMPTZ NOT NULL
);

-- Every way a reference disappears (an explicit delete, eviction, retention,
-- a replaced snapshot, the cascade from deleting the account) queues its
-- file for cleanup in the transaction that hides it. The bytes stay for an
-- hour, far longer than a request may run, so a read that found the
-- reference just before it went still gets its file. The hour counts from
-- the delete itself: now() would count from the start of a transaction that
-- may have been open for a long time.
CREATE OR REPLACE FUNCTION record_unreferenced_file() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO unreferenced_files (file_id, expires_at)
    VALUES (OLD.file_id, clock_timestamp() + interval '1 hour')
    ON CONFLICT (file_id) DO NOTHING;
    RETURN NULL;
END;
$$;

CREATE TRIGGER trg_sync_snapshots_unreferenced_file
    AFTER DELETE ON sync_snapshots
    FOR EACH ROW WHEN (OLD.file_id IS NOT NULL)
    EXECUTE FUNCTION record_unreferenced_file();

CREATE TRIGGER trg_bookmark_restore_points_unreferenced_file
    AFTER DELETE ON bookmark_restore_points
    FOR EACH ROW WHEN (OLD.file_id IS NOT NULL)
    EXECUTE FUNCTION record_unreferenced_file();
