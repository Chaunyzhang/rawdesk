-- Stable attempt order within a role and direct lookups of only the selected rounds' bodies.
CREATE INDEX round_history_role ON current_rows(value_json ->> '$.binding.round.role.roleId')
  WHERE domain='occupancy.attempt';
CREATE INDEX round_activity_attempt ON current_rows(value_json ->> '$.round.attemptId',commit_sequence)
  WHERE domain IN ('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress');
PRAGMA user_version = 7;
