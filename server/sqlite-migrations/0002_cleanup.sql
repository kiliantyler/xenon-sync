-- Keep housekeeping in the same transaction as the corresponding deletion.
CREATE TRIGGER expire_object AFTER DELETE ON tombstones
WHEN OLD.object_type IN ('tab', 'window')
BEGIN
    DELETE FROM sync_objects WHERE user_id = OLD.user_id
        AND object_type = OLD.object_type AND object_id = OLD.object_id;
END;

CREATE INDEX operations_by_device ON sync_operations(device_id);
CREATE INDEX restore_points_by_device ON bookmark_restore_points(device_id);
CREATE INDEX approvals_by_device ON auth_request_approvals(device_id);
