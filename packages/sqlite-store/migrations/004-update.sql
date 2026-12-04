-- user_version tracks structure. The first engine can still read and write after 004.
-- A migration raising minimum_engine_version must advance engineVersion in
-- @rawdesk/command-runtime/update-ports in the same change.
ALTER TABLE company_state ADD COLUMN minimum_engine_version INTEGER NOT NULL DEFAULT 1
  CHECK (minimum_engine_version >= 1);

-- All constraints below apply only to the update domain. The original event and
-- outbox JSON, including kinds and fields unknown to an older build, stays opaque.
CREATE UNIQUE INDEX runtime_update_id ON current_rows(json_extract(value_json, '$.updateId'))
  WHERE domain = 'runtime.updateTicket';

CREATE TRIGGER runtime_update_keys BEFORE INSERT ON current_rows
WHEN NEW.domain IN ('runtime.updateTicket', 'runtime.baseline', 'runtime.build',
                    'runtime.handoff', 'runtime.writer', 'runtime.activation')
BEGIN
  SELECT RAISE(ABORT, 'invalid update row key') WHERE NEW.id IS NOT CASE NEW.domain
    WHEN 'runtime.updateTicket' THEN NEW.value_json ->> '$.consumption.consumptionId'
    WHEN 'runtime.baseline' THEN NEW.value_json ->> '$.manifest.updateId'
    WHEN 'runtime.build' THEN NEW.value_json ->> '$.manifest.update.updateId'
    WHEN 'runtime.handoff' THEN NEW.value_json ->> '$.ticketId'
    WHEN 'runtime.writer' THEN 'current'
    WHEN 'runtime.activation' THEN json_array(NEW.value_json ->> '$.updateId', NEW.value_json ->> '$.writer.writerEpoch')
  END;
END;

-- Check publication against the ticket and first verified baseline in this same
-- writer transaction. The native updater verifies files and signs the manifest.
CREATE TRIGGER runtime_baseline_ticket BEFORE INSERT ON current_rows
WHEN NEW.domain = 'runtime.baseline' AND NOT EXISTS (
  SELECT 1 FROM current_rows WHERE domain = 'runtime.updateTicket' AND (value_json ->> '$.updateId') = NEW.id
)
BEGIN
  SELECT RAISE(ABORT, 'baseline has no registered update');
END;

CREATE TRIGGER runtime_build_source BEFORE INSERT ON current_rows
WHEN NEW.domain = 'runtime.build' AND NOT EXISTS (
  SELECT 1 FROM current_rows ticket JOIN current_rows baseline ON baseline.domain = 'runtime.baseline'
    AND baseline.id = NEW.id
  WHERE ticket.domain = 'runtime.updateTicket' AND (ticket.value_json ->> '$.updateId') = NEW.id
    AND (ticket.value_json ->> '$.target.pullRequest.repository') = (NEW.value_json ->> '$.manifest.sourceRepository')
    AND (ticket.value_json ->> '$.mergeReceipt.resultCommit') = (NEW.value_json ->> '$.manifest.sourceCommit')
    AND (baseline.value_json ->> '$.proof.manifestDigest') = (NEW.value_json ->> '$.manifest.update.firstBaselineDigest')
)
BEGIN
  SELECT RAISE(ABORT, 'build does not match the source repository, confirmed merge and first baseline');
END;

-- Read an existing publication on replay. A rollback appends an activation for
-- its new writer epoch, leaving the previous epoch's record available by update ID.
CREATE TRIGGER runtime_keep_update_evidence BEFORE UPDATE ON current_rows
WHEN OLD.domain IN ('runtime.updateTicket', 'runtime.baseline', 'runtime.build', 'runtime.handoff', 'runtime.activation')
BEGIN
  SELECT RAISE(ABORT, 'update evidence already recorded');
END;

PRAGMA user_version = 4;
