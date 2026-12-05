-- Clear known self-filed organization notices from the pending inbox. The
-- original event records the authenticated author. This repair has no
-- historical timestamp and leaves the original notice and revision links.
UPDATE current_rows
SET value_json=json_set(value_json, '$.status', 'resolved')
WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='organization.changed'
  AND value_json ->> '$.status'='open' AND EXISTS (
    SELECT 1 FROM events
    WHERE event_id=current_rows.value_json ->> '$.sourceId'
      AND event_json ->> '$.kind'='organization.changed'
      AND event_json ->> '$.data.revisions[0].author.kind'='owner'
  );

-- Keep the original item row readable and writable by older engines. These
-- timestamps participate in the same transaction, including writes by older
-- engines after a downgrade. Existing items have no creation time to backfill.
CREATE TRIGGER inbox_time_create AFTER INSERT ON current_rows
WHEN NEW.domain='owner-inbox.item'
BEGIN
  INSERT INTO current_rows(domain, id, version, value_json, commit_sequence)
  VALUES ('owner-inbox.time', NEW.id, 1,
    json_object('createdAtMs', CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)), NEW.commit_sequence);
END;

CREATE TRIGGER inbox_time_update AFTER UPDATE OF value_json ON current_rows
WHEN NEW.domain='owner-inbox.item' AND NEW.value_json<>OLD.value_json
BEGIN
  INSERT INTO current_rows(domain, id, version, value_json, commit_sequence)
  VALUES ('owner-inbox.time', NEW.id, 1,
    json_object('createdAtMs', 0, 'updatedAtMs', CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)),
    NEW.commit_sequence)
  ON CONFLICT(domain, id) DO UPDATE SET version=version+1,
    value_json=json_set(value_json, '$.updatedAtMs', excluded.value_json ->> '$.updatedAtMs'),
    commit_sequence=excluded.commit_sequence;
END;

CREATE TRIGGER inbox_time_delete AFTER DELETE ON current_rows
WHEN OLD.domain='owner-inbox.item'
BEGIN
  DELETE FROM current_rows WHERE domain='owner-inbox.time' AND id=OLD.id;
END;

PRAGMA user_version = 12;
