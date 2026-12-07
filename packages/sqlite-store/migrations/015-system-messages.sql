-- Preserve the original inbox row/ID for older writers. Budget.threshold event
-- IDs include the ledger, limit revision and (for quota windows) cycle.
CREATE VIEW inbox_full_budget AS
SELECT i.id, e.event_json ->> '$.data.scope.kind' AS kind,
       json_array(e.event_json ->> '$.data.scope.kind', e.event_json ->> '$.data.scope.scopeId',
                  e.event_json ->> '$.data.scope.windowId') AS ledger_id,
       i.commit_sequence, CASE WHEN json_valid(i.id) AND json_array_length(i.id)=5
                               THEN json_extract(i.id, '$[3]') ELSE 0 END AS cycle
FROM current_rows i JOIN events e ON e.event_id=i.id
WHERE i.domain='owner-inbox.item' AND i.value_json ->> '$.kind'='budget.alert'
  AND i.value_json ->> '$.status'='open' AND e.event_json ->> '$.data.threshold'=100;

-- Resolve historical 100% alerts for retired windows or budgets already below
-- their cap. The existing timestamp triggers preserve their original creation.
UPDATE current_rows SET version=version+1, value_json=json_set(value_json,'$.status','resolved')
WHERE domain='owner-inbox.item' AND id IN (
  SELECT b.id FROM inbox_full_budget b JOIN current_rows l ON l.domain='budget.ledger' AND l.id=b.ledger_id
  LEFT JOIN current_rows cap ON cap.domain='budget.limit' AND cap.id=l.id
  WHERE cap.value_json ->> '$.limit' IS NULL
    OR (l.value_json ->> '$.used') + (l.value_json ->> '$.reserved') - coalesce(l.value_json ->> '$.retiredWindowReserved',0) < (cap.value_json ->> '$.limit')
    OR (b.kind='accountWindow' AND b.cycle < coalesce(l.value_json ->> '$.windowCycle',0))
);

INSERT INTO current_rows(domain,id,version,value_json,commit_sequence)
SELECT 'owner-inbox.budgetActive',ledger_id,1,json_object('itemId',id),commit_sequence FROM (
  SELECT *, row_number() OVER (PARTITION BY ledger_id ORDER BY commit_sequence DESC,id DESC) AS latest FROM inbox_full_budget
) WHERE latest=1;

-- When several old revisions raised the same brake, only its latest alert
-- represents the current episode. Earlier alerts remain in message history.
UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved')
WHERE domain='owner-inbox.item' AND id IN (
  SELECT b.id FROM inbox_full_budget b JOIN current_rows active ON active.domain='owner-inbox.budgetActive'
    AND active.id=b.ledger_id AND active.value_json ->> '$.itemId'<>b.id
);

CREATE TRIGGER inbox_budget_threshold AFTER INSERT ON events
WHEN NEW.event_json ->> '$.kind'='budget.threshold' AND NEW.event_json ->> '$.data.threshold'=100
BEGIN
  INSERT INTO current_rows(domain,id,version,value_json,commit_sequence)
  VALUES ('owner-inbox.budgetActive',json_array(NEW.event_json ->> '$.data.scope.kind',
    NEW.event_json ->> '$.data.scope.scopeId',NEW.event_json ->> '$.data.scope.windowId'),1,
    json_object('itemId',NEW.event_id),NEW.commit_sequence)
  ON CONFLICT(domain,id) DO UPDATE SET version=version+1,value_json=excluded.value_json,commit_sequence=excluded.commit_sequence;
END;

-- The ledger publishes both changed caps and reset windows, including changes
-- by an older writer. Clear in that commit so subscribers see the same fact.
CREATE TRIGGER inbox_budget_recovered AFTER UPDATE OF value_json ON current_rows
WHEN NEW.domain='budget.ledger' AND (
  coalesce(NEW.value_json ->> '$.windowCycle',0) <> coalesce(OLD.value_json ->> '$.windowCycle',0)
  OR ((NEW.value_json ->> '$.limitVersion') IS NOT (OLD.value_json ->> '$.limitVersion') AND NOT EXISTS (
    SELECT 1 FROM current_rows cap WHERE cap.domain='budget.limit' AND cap.id=NEW.id
      AND (cap.value_json ->> '$.limit') <= (NEW.value_json ->> '$.used') + (NEW.value_json ->> '$.reserved')
        - coalesce(NEW.value_json ->> '$.retiredWindowReserved',0))))
BEGIN
  UPDATE current_rows SET version=version+1, value_json=json_set(value_json,'$.status','resolved'),
    commit_sequence=NEW.commit_sequence
    WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='budget.alert' AND value_json ->> '$.status'='open' AND id=(
      SELECT value_json ->> '$.itemId' FROM current_rows WHERE domain='owner-inbox.budgetActive' AND id=NEW.id);
END;

-- Old engines filed account failures per attempt. Match only the original
-- account, never a later occupant of the same role.
CREATE VIEW inbox_legacy_account_reminders AS
SELECT i.id,i.commit_sequence,a.value_json ->> '$.binding.accountRef' AS account_ref
FROM current_rows i JOIN current_rows a ON a.domain='occupancy.attempt'
  AND a.id=CASE WHEN json_valid(i.id) THEN json_extract(i.id,'$[1]') END
WHERE i.domain='owner-inbox.item' AND i.value_json ->> '$.status'='open'
  AND i.value_json ->> '$.kind' IN ('execution.ACCOUNT_LOGIN_REQUIRED','execution.ACCOUNT_QUOTA_EXHAUSTED')
  AND CASE WHEN json_valid(i.id) THEN json_array_length(i.id)=2 END;

UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved')
WHERE domain='owner-inbox.item' AND id IN (
  SELECT r.id FROM inbox_legacy_account_reminders r JOIN current_rows s ON s.domain='occupancy.accountStatus' AND s.id=r.account_ref
  WHERE s.value_json ->> '$.state'='available' AND s.commit_sequence>=r.commit_sequence
);
CREATE TRIGGER inbox_legacy_account_recovered AFTER UPDATE ON current_rows
WHEN NEW.domain='occupancy.accountStatus' AND NEW.value_json ->> '$.state'='available'
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
    WHERE domain='owner-inbox.item' AND value_json ->> '$.status'='open'
      AND value_json ->> '$.kind' IN ('execution.ACCOUNT_LOGIN_REQUIRED','execution.ACCOUNT_QUOTA_EXHAUSTED') AND id IN (
      SELECT id FROM inbox_legacy_account_reminders WHERE account_ref=NEW.id
      UNION ALL SELECT json_array('execution.ACCOUNT_LOGIN_REQUIRED','account',NEW.id)
      UNION ALL SELECT json_array('execution.ACCOUNT_QUOTA_EXHAUSTED','account',NEW.id));
END;

CREATE TRIGGER inbox_legacy_account_first_observation AFTER INSERT ON current_rows
WHEN NEW.domain='occupancy.accountStatus' AND NEW.value_json ->> '$.state'='available'
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
    WHERE domain='owner-inbox.item' AND value_json ->> '$.status'='open'
      AND value_json ->> '$.kind' IN ('execution.ACCOUNT_LOGIN_REQUIRED','execution.ACCOUNT_QUOTA_EXHAUSTED') AND id IN (
      SELECT id FROM inbox_legacy_account_reminders WHERE account_ref=NEW.id
      UNION ALL SELECT json_array('execution.ACCOUNT_LOGIN_REQUIRED','account',NEW.id)
      UNION ALL SELECT json_array('execution.ACCOUNT_QUOTA_EXHAUSTED','account',NEW.id));
END;

UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved')
WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='execution.accountMissing' AND value_json ->> '$.status'='open'
  AND id IN (SELECT json_array('execution.accountMissing',value_json ->> '$.scope.businessId',value_json ->> '$.role.roleId')
    FROM current_rows WHERE domain='occupancy.accountBinding');

CREATE TRIGGER inbox_binding_published AFTER INSERT ON current_rows
WHEN NEW.domain='occupancy.accountBinding'
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
  WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='execution.accountMissing' AND value_json ->> '$.status'='open'
    AND id=json_array('execution.accountMissing',NEW.value_json ->> '$.scope.businessId',NEW.value_json ->> '$.role.roleId');
END;
CREATE TRIGGER inbox_binding_replaced AFTER UPDATE ON current_rows
WHEN NEW.domain='occupancy.accountBinding'
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
  WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='execution.accountMissing' AND value_json ->> '$.status'='open'
    AND id=json_array('execution.accountMissing',NEW.value_json ->> '$.scope.businessId',NEW.value_json ->> '$.role.roleId');
END;

-- A repeated dispatch error can change only its technical reason.
CREATE TRIGGER inbox_system_detail_time AFTER UPDATE OF value_json ON current_rows
WHEN NEW.domain='owner-inbox.systemDetails' AND NEW.value_json<>OLD.value_json
BEGIN
  UPDATE current_rows SET version=version+1,
    value_json=json_set(value_json,'$.updatedAtMs',CAST(ROUND(unixepoch('subsec')*1000) AS INTEGER)),
    commit_sequence=NEW.commit_sequence WHERE domain='owner-inbox.time' AND id=NEW.id;
END;

PRAGMA user_version=15;
