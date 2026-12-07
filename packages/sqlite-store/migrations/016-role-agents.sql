-- Previous binaries can still change a seat. Upgrade their published binding
-- atomically, retaining the original login and all of its budget ledger keys.
CREATE VIEW occupancy_binding_upgrade AS
SELECT b.id, b.version, b.commit_sequence,
  json_set(json_remove(b.value_json,'$.selection'),'$.agent',json_object(
    'driverId', a.value_json->>'$.registration.driverId', 'execution', a.value_json->'$.registration.execution')) AS seat,
  b.value_json->'$.selection.model' AS model,
  json_array(a.value_json->>'$.registration.execution.deviceId',a.value_json->>'$.registration.execution.instanceId',
    a.value_json->>'$.registration.driverId',b.id) AS login_route,
  json_object('loginRef',a.id) AS login
FROM current_rows b JOIN current_rows a ON a.domain='occupancy.account' AND a.id=b.value_json->>'$.selection.accountRef'
WHERE b.domain='occupancy.accountBinding';

CREATE VIEW occupancy_agent_rows AS
SELECT id AS binding_id,'occupancy.agentBinding' AS domain,id,version,
  CASE WHEN model IS NULL THEN seat ELSE json_set(seat,'$.model',json(model)) END AS value_json,commit_sequence FROM occupancy_binding_upgrade
UNION ALL
SELECT id,'occupancy.agentLoginRoute',login_route,version,login,commit_sequence FROM occupancy_binding_upgrade;

INSERT INTO current_rows(domain,id,version,value_json,commit_sequence)
SELECT domain,id,version,value_json,commit_sequence FROM occupancy_agent_rows;

CREATE TRIGGER occupancy_agent_binding_created AFTER INSERT ON current_rows WHEN NEW.domain='occupancy.accountBinding'
BEGIN
  INSERT INTO current_rows(domain,id,version,value_json,commit_sequence)
  SELECT domain,id,version,value_json,commit_sequence FROM occupancy_agent_rows WHERE binding_id=NEW.id
  ON CONFLICT(domain,id) DO UPDATE SET version=excluded.version,value_json=excluded.value_json,commit_sequence=excluded.commit_sequence;
END;

CREATE TRIGGER occupancy_agent_binding_updated AFTER UPDATE ON current_rows WHEN NEW.domain='occupancy.accountBinding'
BEGIN
  INSERT INTO current_rows(domain,id,version,value_json,commit_sequence)
  SELECT domain,id,version,value_json,commit_sequence FROM occupancy_agent_rows WHERE binding_id=NEW.id
  ON CONFLICT(domain,id) DO UPDATE SET version=excluded.version,value_json=excluded.value_json,commit_sequence=excluded.commit_sequence;
END;

-- A same-subject login can permit retrying the original session while its
-- quota is still unknown. Keep v15 recovery for writers without this evidence.
CREATE VIEW inbox_recovered_account_reminders AS
SELECT s.id AS account_ref,i.id AS reminder_id
FROM current_rows s JOIN current_rows i ON i.domain='owner-inbox.item' AND i.id IN (
  SELECT id FROM inbox_legacy_account_reminders WHERE account_ref=s.id
  UNION ALL SELECT json_array('execution.ACCOUNT_LOGIN_REQUIRED','account',s.id)
  UNION ALL SELECT json_array('execution.ACCOUNT_QUOTA_EXHAUSTED','account',s.id))
WHERE s.domain='occupancy.accountStatus' AND i.value_json ->> '$.status'='open'
  AND CASE WHEN s.value_json ->> '$.loginOnlySourceRef' IS NOT NULL
            AND (s.value_json ->> '$.loginOnlySourceRef') IS (s.value_json ->> '$.sourceRef')
    THEN i.value_json ->> '$.kind'='execution.ACCOUNT_LOGIN_REQUIRED'
    ELSE s.value_json ->> '$.state'='available'
      AND i.value_json ->> '$.kind' IN ('execution.ACCOUNT_LOGIN_REQUIRED','execution.ACCOUNT_QUOTA_EXHAUSTED')
  END;

DROP TRIGGER inbox_legacy_account_recovered;
CREATE TRIGGER inbox_legacy_account_recovered AFTER UPDATE ON current_rows
WHEN NEW.domain='occupancy.accountStatus' AND
  (NEW.value_json ->> '$.state'='available' OR NEW.value_json ->> '$.loginOnlySourceRef' IS NOT NULL)
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
  WHERE domain='owner-inbox.item' AND id IN (SELECT reminder_id FROM inbox_recovered_account_reminders WHERE account_ref=NEW.id);
END;

DROP TRIGGER inbox_legacy_account_first_observation;
CREATE TRIGGER inbox_legacy_account_first_observation AFTER INSERT ON current_rows
WHEN NEW.domain='occupancy.accountStatus' AND
  (NEW.value_json ->> '$.state'='available' OR NEW.value_json ->> '$.loginOnlySourceRef' IS NOT NULL)
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
  WHERE domain='owner-inbox.item' AND id IN (SELECT reminder_id FROM inbox_recovered_account_reminders WHERE account_ref=NEW.id);
END;

PRAGMA user_version = 16;
