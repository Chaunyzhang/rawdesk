-- Project known self-filed organization notices as resolved. Keep the
-- original item and its provenance byte-for-byte, with no invented time.
INSERT INTO current_rows(domain, id, version, value_json, commit_sequence)
SELECT 'owner-inbox.time', item.id, 1, json_object('legacyResolved', json('true')), item.commit_sequence
FROM current_rows item
WHERE item.domain='owner-inbox.item' AND item.value_json ->> '$.kind'='organization.changed'
  AND item.value_json ->> '$.status'='open' AND EXISTS (
    SELECT 1 FROM events
    WHERE event_id=item.value_json ->> '$.sourceId'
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
    json_object('updatedAtMs', CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER)),
    NEW.commit_sequence)
  ON CONFLICT(domain, id) DO UPDATE SET version=version+1,
    value_json=json_remove(json_set(value_json, '$.updatedAtMs', excluded.value_json ->> '$.updatedAtMs'), '$.legacyResolved'),
    commit_sequence=excluded.commit_sequence;
END;

CREATE TRIGGER inbox_time_delete AFTER DELETE ON current_rows
WHEN OLD.domain='owner-inbox.item'
BEGIN
  DELETE FROM current_rows WHERE domain='owner-inbox.time' AND id=OLD.id;
END;

PRAGMA user_version = 12;
