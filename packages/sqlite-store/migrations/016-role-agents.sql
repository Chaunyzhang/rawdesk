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

PRAGMA user_version = 16;
