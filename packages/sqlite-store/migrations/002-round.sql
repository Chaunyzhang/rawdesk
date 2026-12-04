-- Run after 001-company.sql, in the writer's migration transaction.
-- The writer addresses these rows by their embedded identifier. JSON field
-- validation belongs to contracts; the indexes and triggers below bind related rows.
ALTER TABLE current_rows ADD COLUMN round_row_valid INTEGER GENERATED ALWAYS AS (
  CASE domain
    WHEN 'occupancy.attempt' THEN id = value_json ->> '$.binding.round.attemptId'
    WHEN 'budget.reservation' THEN id = value_json ->> '$.permit.intentId'
    WHEN 'budget.permitUse' THEN id = value_json ->> '$.permitId'
    WHEN 'memory.roundSource' THEN id = value_json ->> '$.sourceId'
    WHEN 'owner.challenge' THEN id = value_json ->> '$.challengeId'
    WHEN 'owner.decision' THEN id = value_json ->> '$.decisionId'
    WHEN 'owner.audit' THEN id = value_json ->> '$.auditId'
    WHEN 'owner-inbox.item' THEN id = value_json ->> '$.itemId'
    ELSE 1
  END
) VIRTUAL NOT NULL CHECK (round_row_valid = 1);

CREATE UNIQUE INDEX round_active_role ON current_rows(json_extract(value_json, '$.binding.round.role.roleId'))
  WHERE domain = 'occupancy.attempt' AND json_extract(value_json, '$.state') IN ('starting', 'inRound', 'waitingOwner');

-- One intent/reservation/permit/consumption for the original round, even after reconnect.
CREATE UNIQUE INDEX round_reservation_attempt ON current_rows(json_extract(value_json, '$.permit.binding.round.attemptId'))
  WHERE domain = 'budget.reservation';
CREATE UNIQUE INDEX round_reservation_id ON current_rows(json_extract(value_json, '$.permit.reservationId'))
  WHERE domain = 'budget.reservation';
CREATE UNIQUE INDEX round_reservation_permit ON current_rows(json_extract(value_json, '$.permit.permitId'))
  WHERE domain = 'budget.reservation';
CREATE UNIQUE INDEX round_reservation_consumption ON current_rows(json_extract(value_json, '$.permit.consumptionId'))
  WHERE domain = 'budget.reservation';

-- Money uses one company accounting currency. Windows on the same account are distinct.
CREATE UNIQUE INDEX round_ledger_scope ON current_rows(
  json_extract(value_json, '$.scope.kind'), json_extract(value_json, '$.scope.scopeId'),
  coalesce(json_extract(value_json, '$.scope.windowId'), '')
) WHERE domain = 'budget.ledger';
CREATE UNIQUE INDEX round_posting_source ON current_rows(
  json_extract(value_json, '$.consumptionId'), json_extract(value_json, '$.scope.kind'),
  json_extract(value_json, '$.scope.scopeId'), coalesce(json_extract(value_json, '$.scope.windowId'), ''),
  json_extract(value_json, '$.sourceId')
) WHERE domain = 'budget.posting';

CREATE UNIQUE INDEX round_scope_grant ON current_rows(
  json_extract(value_json, '$.businessId'), json_extract(value_json, '$.execution.deviceId'),
  json_extract(value_json, '$.execution.instanceId'), json_extract(value_json, '$.credentialRef')
) WHERE domain = 'privacy.grant';
CREATE UNIQUE INDEX round_decision_challenge ON current_rows(json_extract(value_json, '$.challengeId'))
  WHERE domain = 'owner.decision';

-- Settlement and execution state can change. Their originally issued bindings
-- cannot. Compare JSON members only when the serialization differs, so key
-- ordering in a new writer version has no bearing on identity.
CREATE TRIGGER round_keep_binding BEFORE UPDATE OF value_json ON current_rows
WHEN (OLD.domain = 'budget.reservation' AND (OLD.value_json -> '$.permit') IS NOT (NEW.value_json -> '$.permit'))
  OR (OLD.domain = 'occupancy.attempt' AND (OLD.value_json -> '$.binding') IS NOT (NEW.value_json -> '$.binding'))
BEGIN
  SELECT RAISE(ABORT, 'original round binding changed') WHERE EXISTS (
    SELECT 1 FROM (
      SELECT fullkey, type, atom FROM json_tree(OLD.value_json, iif(OLD.domain = 'budget.reservation', '$.permit', '$.binding'))
      UNION ALL
      SELECT fullkey, type, atom FROM json_tree(NEW.value_json, iif(NEW.domain = 'budget.reservation', '$.permit', '$.binding'))
    ) GROUP BY fullkey, type, atom HAVING count(*) <> 2
  );
END;

CREATE TRIGGER round_consume_permit BEFORE INSERT ON current_rows
WHEN NEW.domain = 'budget.permitUse' AND NOT EXISTS (
  SELECT 1 FROM current_rows WHERE domain = 'budget.reservation' AND id = NEW.value_json ->> '$.intentId'
    AND (value_json ->> '$.permit.permitId') = NEW.id
    AND (value_json ->> '$.permit.binding.round.attemptId') = (NEW.value_json ->> '$.attemptId')
    AND (value_json ->> '$.permit.consumptionId') = (NEW.value_json ->> '$.consumptionId')
    AND (value_json ->> '$.state') = 'reserved'
)
BEGIN
  SELECT RAISE(ABORT, 'round permit does not match the reservation');
END;

CREATE TRIGGER round_consume_challenge BEFORE INSERT ON current_rows
WHEN NEW.domain = 'owner.decision' AND NOT EXISTS (
  SELECT 1 FROM current_rows WHERE domain = 'owner.challenge' AND id = NEW.value_json ->> '$.challengeId'
    AND (value_json ->> '$.controlId') = (NEW.value_json ->> '$.controlId')
    AND (value_json ->> '$.request.operation') = (NEW.value_json ->> '$.operation')
    AND (value_json ->> '$.request.operationDigest') = (NEW.value_json ->> '$.operationDigest')
    AND (value_json ->> '$.request.targetId') = (NEW.value_json ->> '$.targetId')
    AND (value_json ->> '$.request.targetVersion') = (NEW.value_json ->> '$.targetVersion')
    AND (value_json ->> '$.expiresAtMs') > (NEW.value_json ->> '$.decidedAtMs')
)
BEGIN
  SELECT RAISE(ABORT, 'owner decision does not match a live challenge');
END;

-- The writer uses UPSERT. A repeat must return the existing evidence/receipt
-- rather than overwrite it or consume the same permit/challenge a second time.
CREATE TRIGGER round_keep_evidence BEFORE UPDATE ON current_rows
WHEN OLD.domain IN ('budget.permitUse', 'budget.posting', 'memory.roundSource', 'owner.challenge', 'owner.decision', 'owner.audit')
BEGIN
  SELECT RAISE(ABORT, 'round evidence already recorded');
END;

PRAGMA user_version = 2;
