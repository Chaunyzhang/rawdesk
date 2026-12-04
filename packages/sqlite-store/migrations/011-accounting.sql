-- The existing ledger and posting keys in 002 already distinguish both account
-- kinds and both subscription windows. Keep historical postings and meter heads.
CREATE TRIGGER accounting_price_version BEFORE INSERT ON current_rows
WHEN NEW.domain = 'budget.priceTable' AND
  NEW.id <> json_array(NEW.value_json ->> '$.vendor', NEW.value_json ->> '$.currency', NEW.value_json ->> '$.version')
BEGIN
  SELECT RAISE(ABORT, 'price table ID does not match its vendor, currency and version');
END;

-- A normalized delta has one stable source ID. Older cumulative readings can
-- legitimately share their source ID across watermarks and price versions.
CREATE UNIQUE INDEX accounting_meter_source ON current_rows(
  json_extract(value_json, '$.reading.consumptionId'), json_extract(value_json, '$.reading.sourceId')
) WHERE domain = 'budget.usage' AND json_type(value_json, '$.meterSequence') IS NOT NULL;

CREATE TRIGGER accounting_keep_evidence BEFORE UPDATE ON current_rows
WHEN OLD.domain IN ('budget.priceTable', 'budget.usage')
BEGIN
  SELECT RAISE(ABORT, 'original pricing evidence already recorded');
END;

-- An ordinary meter correction may carry the same price version as a previous
-- one. Only a repricing posting consumes the (consumption, ledger, version) key.
CREATE UNIQUE INDEX accounting_repricing_version ON current_rows(
  json_extract(value_json, '$.consumptionId'), json_extract(value_json, '$.scope.kind'),
  json_extract(value_json, '$.scope.scopeId'), json_extract(value_json, '$.pricingVersion')
) WHERE domain = 'budget.posting' AND json_type(value_json, '$.repricing') IS NOT NULL;

PRAGMA user_version = 11;
