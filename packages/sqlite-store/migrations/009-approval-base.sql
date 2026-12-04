-- A report may strengthen a pending merge once. All original call evidence
-- stays immutable, including the observed head, branch and chosen strategy.
DROP TRIGGER work_keep_evidence;
CREATE TRIGGER work_keep_evidence BEFORE UPDATE ON current_rows
WHEN OLD.domain IN ('assignments.claim', 'assignments.delivery', 'artifacts.version', 'conversations.correction',
                    'memory.original', 'memory.relation', 'approvals.action', 'approvals.decision', 'approvals.consumption')
AND NOT (
  OLD.domain = 'approvals.action' AND NEW.domain = OLD.domain AND NEW.id = OLD.id
  AND OLD.value_json ->> '$.binding.target.kind' IS 'pullRequestMerge'
  AND json_type(OLD.value_json, '$.binding.target.baseSha') IS NULL
  AND json_type(NEW.value_json, '$.binding.target.baseSha') IS 'text'
  AND json_remove(OLD.value_json, '$.bindingDigest') = json_remove(NEW.value_json, '$.bindingDigest', '$.binding.target.baseSha')
  AND EXISTS (SELECT 1 FROM current_rows WHERE domain = 'approvals.approval'
    AND id = 'approval/' || OLD.id AND value_json ->> '$.state' = 'pending')
)
BEGIN
  SELECT RAISE(ABORT, 'work evidence already recorded');
END;
