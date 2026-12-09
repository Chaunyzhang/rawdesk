-- RawDesk world database schema (single creation script, no migration chain).
CREATE TABLE world_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  device_id TEXT NOT NULL,
  instance_id TEXT NOT NULL,
  world_id TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL DEFAULT 0
) STRICT;

-- The request and authenticated holder are kept with the original receipt.
CREATE TABLE command_receipts (
  world_id TEXT NOT NULL,
  source_device_id TEXT NOT NULL,
  principal TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  source_generation INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  request_json TEXT NOT NULL,
  caller_json TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL UNIQUE,
  PRIMARY KEY (world_id, source_device_id, principal, subject_id, source_generation, command_id)
) STRICT;

-- A closed handoff is found by its handoff ID, kept as the receipt's actionId.
CREATE INDEX command_receipt_action ON command_receipts(world_id, receipt_json ->> '$.actionId')
  WHERE receipt_json ->> '$.actionId' IS NOT NULL;

-- Domains own the content and version of each row, including mailboxes and pending wakeups.
CREATE TABLE current_rows (
  domain TEXT NOT NULL,
  id TEXT NOT NULL,
  version INTEGER NOT NULL,
  value_json TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL,
  round_row_valid INTEGER GENERATED ALWAYS AS (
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
  ) VIRTUAL NOT NULL CHECK (round_row_valid = 1),
  work_row_valid INTEGER GENERATED ALWAYS AS (
    CASE domain
      WHEN 'organization.worker' THEN id = value_json ->> '$.role.roleId' AND version = value_json ->> '$.version'
      WHEN 'occupancy.dispatch' THEN id = value_json ->> '$.role.roleId' AND version = value_json ->> '$.version'
      WHEN 'session.token' THEN id = value_json ->> '$.tokenDigest'
      WHEN 'assignments.assignment' THEN id = value_json ->> '$.assignmentId'
      WHEN 'assignments.claim' THEN id = value_json ->> '$.assignmentId'
        AND ((value_json -> '$.claimant.round') IS NULL OR
          (value_json ->> '$.claimant.role.deviceId', value_json ->> '$.claimant.role.instanceId',
           value_json ->> '$.claimant.role.worldId', value_json ->> '$.claimant.role.roleId', value_json ->> '$.claimant.occupancyGeneration') =
          (value_json ->> '$.claimant.round.role.deviceId', value_json ->> '$.claimant.round.role.instanceId',
           value_json ->> '$.claimant.round.role.worldId', value_json ->> '$.claimant.round.role.roleId', value_json ->> '$.claimant.round.occupancyGeneration'))
      WHEN 'assignments.delivery' THEN id = value_json ->> '$.deliveryId' AND (value_json ->> '$.mail.messageId') IS NOT NULL
        AND ((value_json -> '$.sender.round') IS NULL OR (
          (value_json ->> '$.sender.role.deviceId', value_json ->> '$.sender.role.instanceId',
           value_json ->> '$.sender.role.worldId', value_json ->> '$.sender.role.roleId', value_json ->> '$.sender.occupancyGeneration') =
          (value_json ->> '$.sender.round.role.deviceId', value_json ->> '$.sender.round.role.instanceId',
           value_json ->> '$.sender.round.role.worldId', value_json ->> '$.sender.round.role.roleId', value_json ->> '$.sender.round.occupancyGeneration')
          AND (value_json ->> '$.sender.role.deviceId', value_json ->> '$.sender.role.instanceId',
               value_json ->> '$.sender.role.worldId', value_json ->> '$.sender.role.roleId') =
              (value_json ->> '$.initiator.deviceId', value_json ->> '$.initiator.instanceId',
               value_json ->> '$.initiator.worldId', value_json ->> '$.initiator.subjectId')))
      WHEN 'workspaces.worktree' THEN id = value_json ->> '$.worktreeId' AND version = value_json ->> '$.version'
        AND (value_json ->> '$.holder.deviceId') = (value_json ->> '$.checkout.workspace.ownerDeviceId')
        AND (value_json ->> '$.holder.deviceId') = (value_json ->> '$.repository.workspace.ownerDeviceId')
        AND (value_json ->> '$.holder.instanceId') IS NOT NULL AND (value_json ->> '$.checkout.volumeId') IS NOT NULL
        AND (value_json ->> '$.checkout.fileId') IS NOT NULL AND (value_json ->> '$.state') IS NOT NULL
      WHEN 'artifacts.version' THEN
        id = json_array(value_json ->> '$.ref.holder.deviceId', value_json ->> '$.ref.holder.instanceId',
                        value_json ->> '$.ref.artifactId', value_json ->> '$.ref.version')
        AND (value_json ->> '$.ref.holder.deviceId') IS NOT NULL AND (value_json ->> '$.ref.holder.instanceId') IS NOT NULL
        AND (value_json ->> '$.ref.artifactId') IS NOT NULL AND (value_json ->> '$.ref.version') IS NOT NULL
      WHEN 'conversations.roundDelivery' THEN id = json_array(value_json ->> '$.message.messageId', value_json ->> '$.message.role.roleId')
        AND (value_json ->> '$.message.messageId') IS NOT NULL AND (value_json ->> '$.message.role.roleId') IS NOT NULL
      WHEN 'conversations.correction' THEN id = value_json ->> '$.message.messageId'
      WHEN 'conversations.blindReply' THEN 0
      WHEN 'conversations.blindReplyRef' THEN 0
      WHEN 'occupancy.interrupt' THEN id = value_json ->> '$.round.attemptId'
      WHEN 'memory.original' THEN id = value_json ->> '$.recordId'
        AND (value_json ->> '$.holder.deviceId') IS NOT NULL AND (value_json ->> '$.holder.instanceId') IS NOT NULL
        AND (value_json ->> '$.sourceId') IS NOT NULL
      WHEN 'memory.relation' THEN id = value_json ->> '$.edgeId'
        AND (value_json ->> '$.fromRecordId') IS NOT NULL AND (value_json ->> '$.kind') IS NOT NULL
        AND (value_json ->> '$.toRecordId') IS NOT NULL
      WHEN 'approvals.rules' THEN id = 'world' AND version = value_json ->> '$.version'
      WHEN 'approvals.action' THEN id = value_json ->> '$.binding.actionId'
        AND (value_json ->> '$.binding.execution.deviceId') IS NOT NULL AND (value_json ->> '$.binding.execution.instanceId') IS NOT NULL
        AND (value_json ->> '$.binding.request.kind') IS NOT NULL
        AND CASE value_json ->> '$.binding.request.kind'
          WHEN 'vendor' THEN
            (value_json ->> '$.binding.request.target.vendorSessionId') IS NOT NULL
            AND (value_json ->> '$.binding.request.target.vendorConnectionGeneration') IS NOT NULL
            AND (value_json ->> '$.binding.request.vendorRequestId') IS NOT NULL
            AND (value_json ->> '$.binding.request.target.round.attemptId', value_json ->> '$.binding.request.target.round.roundId',
                 value_json ->> '$.binding.request.target.round.sessionId', value_json ->> '$.binding.request.target.round.occupancyGeneration',
                 value_json ->> '$.binding.request.target.round.role.deviceId', value_json ->> '$.binding.request.target.round.role.instanceId',
                 value_json ->> '$.binding.request.target.round.role.worldId', value_json ->> '$.binding.request.target.round.role.roleId') =
                (value_json ->> '$.binding.originalAction.round.attemptId', value_json ->> '$.binding.originalAction.round.roundId',
                 value_json ->> '$.binding.originalAction.round.sessionId', value_json ->> '$.binding.originalAction.round.occupancyGeneration',
                 value_json ->> '$.binding.originalAction.round.role.deviceId', value_json ->> '$.binding.originalAction.round.role.instanceId',
                 value_json ->> '$.binding.originalAction.round.role.worldId', value_json ->> '$.binding.originalAction.round.role.roleId')
          WHEN 'session' THEN
            (value_json ->> '$.binding.request.connectionId') IS NOT NULL AND (value_json ->> '$.binding.request.requestId') IS NOT NULL
          ELSE 1 END
      WHEN 'owner-inbox.item' THEN (value_json ->> '$.kind') IS NOT NULL
        AND ((value_json ->> '$.kind') <> 'approval' OR (value_json ->> '$.sourceId') IS NOT NULL)
      WHEN 'approvals.approval' THEN id = value_json ->> '$.approvalId'
        AND (value_json ->> '$.actionId') IS NOT NULL AND (value_json ->> '$.itemId') IS NOT NULL
      WHEN 'approvals.decision' THEN id = value_json ->> '$.decisionId' AND (value_json ->> '$.approvalId') IS NOT NULL
      WHEN 'approvals.consumption' THEN id = value_json ->> '$.consumptionId' AND (value_json ->> '$.approvalId') IS NOT NULL
      WHEN 'approvals.result' THEN id = value_json ->> '$.actionId'
      ELSE 1
    END
  ) VIRTUAL NOT NULL CHECK (work_row_valid = 1),
  PRIMARY KEY (domain, id)
) STRICT;
CREATE INDEX current_rows_sequence ON current_rows(domain, commit_sequence, id);

CREATE TABLE events (
  event_id TEXT NOT NULL PRIMARY KEY,
  commit_sequence INTEGER NOT NULL,
  event_json TEXT NOT NULL
) STRICT;
CREATE INDEX events_sequence ON events(commit_sequence);

CREATE TABLE outbox (
  action_id TEXT NOT NULL PRIMARY KEY,
  command_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL
) STRICT;
CREATE INDEX outbox_attempt_open ON outbox(CAST(payload_json ->> '$.attemptId' AS TEXT), commit_sequence)
  WHERE kind IN ('execution.openRound', 'execution.openOccurrence');

-- Isolated private blind-reply originals and pending fallback storage.
-- Generic snapshot, mailbox, and activity readers must not read these tables directly.
CREATE TABLE memory_blind_originals (
  conversation_id TEXT NOT NULL,
  reply_id TEXT NOT NULL,
  record_id TEXT NOT NULL UNIQUE,
  holder_device_id TEXT NOT NULL,
  holder_instance_id TEXT NOT NULL,
  world_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT,
  member_version INTEGER NOT NULL,
  author_json TEXT NOT NULL,
  collector_json TEXT NOT NULL,
  body TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  command_id TEXT NOT NULL,
  occurred_at_ms INTEGER NOT NULL,
  created_commit_sequence INTEGER NOT NULL,
  created_ordinal INTEGER NOT NULL,
  published_commit_sequence INTEGER NOT NULL,
  published_ordinal INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, reply_id)
) STRICT;
CREATE INDEX memory_blind_originals_seq ON memory_blind_originals(
  published_commit_sequence, conversation_id, reply_id
);
CREATE INDEX memory_blind_originals_conv_pub ON memory_blind_originals(
  conversation_id, published_commit_sequence, reply_id
);
CREATE INDEX memory_blind_originals_conv ON memory_blind_originals(
  conversation_id, created_commit_sequence ASC, created_ordinal ASC, reply_id ASC
);

CREATE TABLE memory_pending_blind_replies (
  conversation_id TEXT NOT NULL,
  reply_id TEXT NOT NULL,
  record_id TEXT NOT NULL UNIQUE,
  holder_device_id TEXT NOT NULL,
  holder_instance_id TEXT NOT NULL,
  world_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT,
  member_version INTEGER NOT NULL,
  author_json TEXT NOT NULL,
  collector_json TEXT NOT NULL,
  body TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  command_id TEXT NOT NULL,
  occurred_at_ms INTEGER NOT NULL,
  created_commit_sequence INTEGER NOT NULL,
  created_ordinal INTEGER NOT NULL,
  error_message TEXT NOT NULL,
  PRIMARY KEY (conversation_id, reply_id)
) STRICT;

CREATE TABLE memory_blind_source_refs (
  conversation_id TEXT NOT NULL,
  reply_id TEXT NOT NULL,
  holder_device_id TEXT NOT NULL,
  holder_instance_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  author_json TEXT NOT NULL,
  collector_json TEXT NOT NULL,
  PRIMARY KEY (conversation_id, reply_id, holder_device_id, holder_instance_id, source_id, record_id)
) STRICT;
CREATE INDEX memory_blind_source_lookup ON memory_blind_source_refs(
  holder_device_id, holder_instance_id, source_id
);
CREATE INDEX memory_blind_source_record ON memory_blind_source_refs(record_id);

CREATE TABLE memory_message_map (
  message_id TEXT NOT NULL PRIMARY KEY,
  record_id TEXT NOT NULL,
  holder_device_id TEXT NOT NULL,
  holder_instance_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  sender_json TEXT NOT NULL,
  recipients_json TEXT NOT NULL,
  -- The letter's own mentions, group, relation and folder, so its chat entry stays the same after the envelope goes.
  mentions_json TEXT,
  group_id TEXT,
  relation_id TEXT,
  workspace_json TEXT,
  author_kind TEXT NOT NULL,
  author_subject_id TEXT NOT NULL,
  role_id TEXT,
  scope TEXT NOT NULL,
  scope_id TEXT,
  world_id TEXT NOT NULL,
  occurred_at_ms INTEGER NOT NULL,
  command_id TEXT NOT NULL,
  member_version INTEGER NOT NULL DEFAULT 0,
  cause_kind TEXT,
  cause_id TEXT,
  reply_conversation_id TEXT,
  reply_id TEXT,
  commit_sequence INTEGER NOT NULL,
  ordinal INTEGER NOT NULL
) STRICT;
CREATE INDEX memory_message_map_conv ON memory_message_map(
  conversation_id, commit_sequence ASC, ordinal ASC, message_id ASC
);
CREATE INDEX memory_message_map_record ON memory_message_map(record_id);
CREATE INDEX memory_message_map_command ON memory_message_map(command_id);
CREATE INDEX memory_message_map_reply ON memory_message_map(
  reply_conversation_id, reply_id, commit_sequence, ordinal, message_id
) WHERE reply_conversation_id IS NOT NULL AND reply_id IS NOT NULL;

CREATE TABLE memory_entries (
  category TEXT NOT NULL CHECK (category IN ('message', 'roundReply', 'blindReply', 'ownerItem')),
  world_id TEXT NOT NULL,
  entry_key TEXT NOT NULL,
  record_id TEXT,
  conversation_id TEXT,
  attempt_id TEXT,
  role_id TEXT,
  occurred_at_ms INTEGER,
  created_commit_sequence INTEGER NOT NULL,
  created_ordinal INTEGER NOT NULL,
  published_commit_sequence INTEGER NOT NULL,
  published_ordinal INTEGER NOT NULL,
  updated_commit_sequence INTEGER NOT NULL,
  updated_ordinal INTEGER NOT NULL,
  PRIMARY KEY (category, world_id, entry_key)
) STRICT;
CREATE INDEX memory_entries_conv_created ON memory_entries(
  world_id, conversation_id, created_commit_sequence ASC, created_ordinal ASC, published_commit_sequence
);
CREATE INDEX memory_entries_round_reply_attempt ON memory_entries(
  attempt_id, published_commit_sequence
) WHERE category = 'roundReply' AND attempt_id IS NOT NULL;

CREATE TABLE memory_entry_roles (
  world_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('message', 'roundReply', 'blindReply', 'ownerItem')),
  entry_key TEXT NOT NULL,
  conversation_id TEXT,
  created_commit_sequence INTEGER NOT NULL,
  created_ordinal INTEGER NOT NULL,
  published_commit_sequence INTEGER NOT NULL,
  published_ordinal INTEGER NOT NULL,
  updated_commit_sequence INTEGER NOT NULL,
  updated_ordinal INTEGER NOT NULL,
  PRIMARY KEY (world_id, role_id, category, entry_key)
) STRICT;
CREATE INDEX memory_entry_roles_page ON memory_entry_roles(
  world_id, role_id, created_commit_sequence ASC, created_ordinal ASC, category ASC, entry_key ASC, published_commit_sequence
);
CREATE INDEX memory_entry_roles_conv_page ON memory_entry_roles(
  world_id, role_id, conversation_id, created_commit_sequence ASC, created_ordinal ASC, category ASC, entry_key ASC, published_commit_sequence
);
CREATE INDEX memory_entry_roles_lookup ON memory_entry_roles(
  world_id, category, entry_key, updated_commit_sequence, updated_ordinal, published_commit_sequence
);
CREATE INDEX memory_entry_roles_updated ON memory_entry_roles(
  world_id, role_id, updated_commit_sequence, updated_ordinal, category, entry_key
);
CREATE INDEX memory_entry_roles_conv_updated ON memory_entry_roles(
  world_id, role_id, conversation_id, updated_commit_sequence, updated_ordinal, category, entry_key
);

CREATE TABLE memory_fact_ordinals (
  fact_domain TEXT NOT NULL,
  fact_key TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (fact_domain, fact_key)
) STRICT;
CREATE INDEX memory_fact_ordinals_seq ON memory_fact_ordinals(commit_sequence, ordinal);

CREATE TABLE memory_message_completions (
  world_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (world_id, message_id)
) STRICT;
CREATE INDEX memory_message_completions_pos
  ON memory_message_completions(world_id, commit_sequence, ordinal, message_id);
CREATE INDEX memory_message_completions_conv
  ON memory_message_completions(world_id, conversation_id, commit_sequence, ordinal, message_id);

CREATE TABLE chat_round_changes (
  world_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  row_id TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (domain, row_id, commit_sequence, ordinal)
) STRICT;
CREATE INDEX chat_round_changes_role_pos
  ON chat_round_changes(world_id, role_id, commit_sequence, ordinal, domain, row_id);
CREATE INDEX chat_round_changes_attempt
  ON chat_round_changes(attempt_id, commit_sequence, ordinal);

CREATE TABLE memory_pending_sources (
  pending_id TEXT NOT NULL PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('message', 'roundReply', 'blindReply', 'approval', 'rejection', 'roundSource', 'delivery', 'assignment', 'correction')),
  holder_device_id TEXT NOT NULL,
  holder_instance_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  world_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  scope_id TEXT,
  role_id TEXT,
  conversation_id TEXT,
  message_id TEXT,
  attempt_id TEXT,
  created_commit_sequence INTEGER NOT NULL,
  created_ordinal INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  error_message TEXT NOT NULL
) STRICT;
CREATE INDEX memory_pending_sources_order ON memory_pending_sources(
  created_commit_sequence, created_ordinal, pending_id
);
CREATE INDEX memory_pending_sources_scope ON memory_pending_sources(
  world_id, scope, scope_id, created_commit_sequence
);
CREATE INDEX memory_pending_sources_msg ON memory_pending_sources(message_id)
  WHERE message_id IS NOT NULL;
CREATE INDEX memory_pending_sources_record ON memory_pending_sources(record_id);
CREATE INDEX memory_pending_sources_attempt ON memory_pending_sources(category, attempt_id)
  WHERE attempt_id IS NOT NULL;

-- Round indexes and triggers.
CREATE UNIQUE INDEX round_active_role ON current_rows(json_extract(value_json, '$.binding.round.role.roleId'))
  WHERE domain = 'occupancy.attempt' AND json_extract(value_json, '$.state') IN ('starting', 'inRound', 'waitingOwner');

CREATE UNIQUE INDEX round_reservation_attempt ON current_rows(json_extract(value_json, '$.permit.binding.round.attemptId'))
  WHERE domain = 'budget.reservation';
CREATE UNIQUE INDEX round_reservation_id ON current_rows(json_extract(value_json, '$.permit.reservationId'))
  WHERE domain = 'budget.reservation';
CREATE UNIQUE INDEX round_reservation_permit ON current_rows(json_extract(value_json, '$.permit.permitId'))
  WHERE domain = 'budget.reservation';
CREATE UNIQUE INDEX round_reservation_consumption ON current_rows(json_extract(value_json, '$.permit.consumptionId'))
  WHERE domain = 'budget.reservation';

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
  domain,
  json_extract(value_json, '$.scope'), json_extract(value_json, '$.worldId'),
  coalesce(json_extract(value_json, '$.scopeId'), ''), json_extract(value_json, '$.execution.deviceId'),
  json_extract(value_json, '$.execution.instanceId'), json_extract(value_json, '$.credentialRef')
) WHERE domain IN ('privacy.grant', 'privacy.browserIdentityGrant');
CREATE UNIQUE INDEX round_decision_challenge ON current_rows(json_extract(value_json, '$.challengeId'))
  WHERE domain = 'owner.decision';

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

CREATE TRIGGER round_keep_evidence BEFORE UPDATE ON current_rows
WHEN OLD.domain IN ('budget.permitUse', 'budget.posting', 'memory.roundSource', 'owner.challenge', 'owner.decision', 'owner.audit')
BEGIN
  SELECT RAISE(ABORT, 'round evidence already recorded');
END;

-- Work, approval and memory indexes and triggers.
CREATE UNIQUE INDEX work_active_checkout ON current_rows(
  json_extract(value_json, '$.holder.deviceId'), json_extract(value_json, '$.holder.instanceId'),
  json_extract(value_json, '$.checkout.volumeId'), json_extract(value_json, '$.checkout.fileId')
) WHERE domain = 'workspaces.worktree' AND (value_json ->> '$.state') = 'active';
CREATE UNIQUE INDEX work_delivery_mail ON current_rows(json_extract(value_json, '$.mail.messageId'))
  WHERE domain = 'assignments.delivery';
CREATE INDEX work_deliveries_by_assignment ON current_rows(json_extract(value_json, '$.assignmentId'))
  WHERE domain = 'assignments.delivery';
CREATE UNIQUE INDEX work_original_by_source ON current_rows(
  json_extract(value_json, '$.holder.deviceId'), json_extract(value_json, '$.holder.instanceId'), json_extract(value_json, '$.sourceId')
) WHERE domain = 'memory.original';
CREATE UNIQUE INDEX work_explicit_edge ON current_rows(
  json_extract(value_json, '$.fromRecordId'), json_extract(value_json, '$.kind'), json_extract(value_json, '$.toRecordId')
) WHERE domain = 'memory.relation';
CREATE INDEX work_incoming_edge ON current_rows(json_extract(value_json, '$.toRecordId')) WHERE domain = 'memory.relation';

CREATE UNIQUE INDEX work_vendor_action ON current_rows(
  json_extract(value_json, '$.binding.execution.deviceId'), json_extract(value_json, '$.binding.execution.instanceId'),
  json_extract(value_json, '$.binding.request.target.round.attemptId'), json_extract(value_json, '$.binding.request.target.vendorSessionId'),
  json_extract(value_json, '$.binding.request.target.vendorConnectionGeneration'),
  json_extract(value_json, '$.binding.request.vendorRequestId')
) WHERE domain = 'approvals.action' AND (value_json ->> '$.binding.request.kind') = 'vendor';
CREATE UNIQUE INDEX work_session_action ON current_rows(
  json_extract(value_json, '$.binding.execution.deviceId'), json_extract(value_json, '$.binding.execution.instanceId'),
  json_extract(value_json, '$.binding.request.connectionId'), json_extract(value_json, '$.binding.request.requestId')
) WHERE domain = 'approvals.action' AND (value_json ->> '$.binding.request.kind') = 'session';
CREATE UNIQUE INDEX work_approval_action ON current_rows(json_extract(value_json, '$.actionId')) WHERE domain = 'approvals.approval';
CREATE UNIQUE INDEX work_approval_item ON current_rows(json_extract(value_json, '$.itemId')) WHERE domain = 'approvals.approval';
CREATE UNIQUE INDEX work_inbox_action ON current_rows(json_extract(value_json, '$.sourceId'))
  WHERE domain = 'owner-inbox.item' AND (value_json ->> '$.kind') = 'approval';
CREATE UNIQUE INDEX work_decision_approval ON current_rows(json_extract(value_json, '$.approvalId')) WHERE domain = 'approvals.decision';
CREATE UNIQUE INDEX work_consume_approval ON current_rows(json_extract(value_json, '$.approvalId')) WHERE domain = 'approvals.consumption';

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

CREATE TRIGGER work_mail_receipt BEFORE INSERT ON current_rows
WHEN NEW.domain IN ('conversations.correction', 'conversations.roundDelivery') AND NOT EXISTS (
  SELECT 1 FROM current_rows m JOIN current_rows d ON d.domain = 'conversations.delivery'
    AND d.id = json_array(m.id, NEW.value_json ->> '$.message.role.roleId')
  WHERE m.domain = 'conversations.message' AND m.id = (NEW.value_json ->> '$.message.messageId')
    AND (m.value_json ->> '$.conversationId') = (NEW.value_json ->> '$.message.conversationId')
    AND (m.value_json ->> '$.commandId') = (NEW.value_json ->> '$.commandId')
    AND (d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId',
         d.value_json ->> '$.recipient.worldId', d.value_json ->> '$.recipient.roleId') =
        (NEW.value_json ->> '$.message.role.deviceId', NEW.value_json ->> '$.message.role.instanceId',
         NEW.value_json ->> '$.message.role.worldId', NEW.value_json ->> '$.message.role.roleId')
    AND (NEW.domain <> 'conversations.correction' OR
        (d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId',
         d.value_json ->> '$.recipient.worldId', d.value_json ->> '$.recipient.roleId') =
        (NEW.value_json ->> '$.originalAction.round.role.deviceId', NEW.value_json ->> '$.originalAction.round.role.instanceId',
         NEW.value_json ->> '$.originalAction.round.role.worldId', NEW.value_json ->> '$.originalAction.round.role.roleId'))
)
BEGIN
  SELECT RAISE(ABORT, 'intervention does not match a role mailbox delivery');
END;

CREATE TRIGGER work_keep_origin BEFORE UPDATE OF value_json ON current_rows
WHEN OLD.domain IN ('assignments.assignment', 'workspaces.worktree') AND OLD.value_json <> NEW.value_json
BEGIN
  SELECT RAISE(ABORT, 'original work reference changed') WHERE EXISTS (
    SELECT 1 FROM (
      SELECT fullkey, type, atom FROM json_tree(OLD.value_json)
      UNION ALL
      SELECT fullkey, type, atom FROM json_tree(NEW.value_json)
    ) WHERE OLD.domain = 'assignments.assignment' OR fullkey NOT IN ('$.state', '$.version')
    GROUP BY fullkey, type, atom HAVING count(*) <> 2
  );
END;

CREATE TRIGGER work_keep_approval_refs BEFORE UPDATE OF value_json ON current_rows
WHEN OLD.domain = 'approvals.approval' AND ((OLD.value_json ->> '$.actionId') IS NOT (NEW.value_json ->> '$.actionId')
  OR (OLD.value_json ->> '$.itemId') IS NOT (NEW.value_json ->> '$.itemId'))
BEGIN
  SELECT RAISE(ABORT, 'original approval references changed');
END;

CREATE TRIGGER work_claim_version BEFORE INSERT ON current_rows
WHEN NEW.domain = 'assignments.claim' AND NOT EXISTS (
  SELECT 1 FROM current_rows WHERE domain = 'assignments.assignment' AND id = NEW.id
    AND version = (NEW.value_json ->> '$.claimVersion')
)
BEGIN
  SELECT RAISE(ABORT, 'claim does not match assignment version');
END;

CREATE TRIGGER work_delivery_origin BEFORE INSERT ON current_rows
WHEN NEW.domain = 'assignments.delivery' AND NOT EXISTS (
  SELECT 1 FROM current_rows a
  WHERE a.domain = 'assignments.assignment' AND a.id = (NEW.value_json ->> '$.assignmentId')
    AND (a.value_json ->> '$.origin.role.deviceId', a.value_json ->> '$.origin.role.instanceId',
         a.value_json ->> '$.origin.role.worldId', a.value_json ->> '$.origin.role.roleId') =
        (NEW.value_json ->> '$.mail.role.deviceId', NEW.value_json ->> '$.mail.role.instanceId',
         NEW.value_json ->> '$.mail.role.worldId', NEW.value_json ->> '$.mail.role.roleId')
    AND (a.value_json ->> '$.origin.conversationId') = (NEW.value_json ->> '$.mail.conversationId')
)
BEGIN
  SELECT RAISE(ABORT, 'delivery does not match original assignment mailbox');
END;

CREATE TRIGGER work_delivery_claim_version BEFORE INSERT ON current_rows
WHEN NEW.domain = 'assignments.delivery' AND (NEW.value_json ->> '$.claimVersion') IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM current_rows WHERE domain = 'assignments.claim' AND id = (NEW.value_json ->> '$.assignmentId')
    AND (value_json ->> '$.claimVersion') = (NEW.value_json ->> '$.claimVersion')
)
BEGIN
  SELECT RAISE(ABORT, 'delivery references a missing claim version');
END;

CREATE TRIGGER work_delivery_versions BEFORE INSERT ON current_rows
WHEN NEW.domain = 'assignments.delivery' AND EXISTS (
  SELECT 1 FROM json_each(NEW.value_json, '$.artifacts') ref WHERE NOT EXISTS (
    SELECT 1 FROM current_rows a WHERE a.domain = 'artifacts.version'
      AND a.id = json_array(ref.value ->> '$.holder.deviceId', ref.value ->> '$.holder.instanceId',
                            ref.value ->> '$.artifactId', ref.value ->> '$.version')
      AND (a.value_json ->> '$.ref.digest') = (ref.value ->> '$.digest')
      AND (a.value_json ->> '$.assignmentId') = (NEW.value_json ->> '$.assignmentId')
  )
)
BEGIN
  SELECT RAISE(ABORT, 'delivery does not match registered artifact version');
END;

CREATE TRIGGER work_relation_records BEFORE INSERT ON current_rows
WHEN NEW.domain = 'memory.relation' AND (
  NOT EXISTS (SELECT 1 FROM current_rows WHERE domain = 'memory.original' AND id = (NEW.value_json ->> '$.fromRecordId'))
  OR NOT EXISTS (SELECT 1 FROM current_rows WHERE domain = 'memory.original' AND id = (NEW.value_json ->> '$.toRecordId'))
)
BEGIN
  SELECT RAISE(ABORT, 'original relation endpoint missing');
END;

CREATE TRIGGER work_approval_origin BEFORE INSERT ON current_rows
WHEN NEW.domain = 'approvals.approval' AND NOT EXISTS (
  SELECT 1 FROM current_rows a JOIN current_rows i
    ON i.domain = 'owner-inbox.item' AND i.id = (NEW.value_json ->> '$.itemId')
  WHERE a.domain = 'approvals.action' AND a.id = (NEW.value_json ->> '$.actionId')
    AND (i.value_json ->> '$.kind') = 'approval' AND (i.value_json ->> '$.sourceId') = a.id
    AND (i.value_json ->> '$.sourceRole.deviceId', i.value_json ->> '$.sourceRole.instanceId',
         i.value_json ->> '$.sourceRole.worldId', i.value_json ->> '$.sourceRole.roleId') =
        (a.value_json ->> '$.binding.mailbox.role.deviceId', a.value_json ->> '$.binding.mailbox.role.instanceId',
         a.value_json ->> '$.binding.mailbox.role.worldId', a.value_json ->> '$.binding.mailbox.role.roleId')
    AND (i.value_json ->> '$.conversationId') = (a.value_json ->> '$.binding.mailbox.conversationId')
    AND json_type(i.value_json, '$.worldId') = 'text'
    AND (i.value_json ->> '$.worldId') = (i.value_json ->> '$.sourceRole.worldId')
    AND (i.value_json ->> '$.worldId') = (SELECT world_id FROM world_state)
    AND json_type(i.value_json, '$.businessId') IS NULL
    AND json_type(a.value_json, '$.binding.worldId') = 'text'
    AND (a.value_json ->> '$.binding.worldId') = (a.value_json ->> '$.binding.mailbox.role.worldId')
    AND (a.value_json ->> '$.binding.worldId') = (SELECT world_id FROM world_state)
    AND json_type(a.value_json, '$.binding.businessId') IS NULL
    AND (
      ((i.value_json ->> '$.scope') = 'world' AND (a.value_json ->> '$.binding.scope') = 'world'
        AND json_type(i.value_json, '$.scopeId') IS NULL AND json_type(a.value_json, '$.binding.scopeId') IS NULL)
      OR
      ((i.value_json ->> '$.scope') = 'node' AND (a.value_json ->> '$.binding.scope') = 'node'
        AND json_type(i.value_json, '$.scopeId') = 'text' AND length(i.value_json ->> '$.scopeId') > 0
        AND (i.value_json ->> '$.scopeId') = (a.value_json ->> '$.binding.scopeId'))
    )
)
BEGIN
  SELECT RAISE(ABORT, 'approval does not match original action and inbox item');
END;

CREATE TRIGGER work_decision_owner BEFORE INSERT ON current_rows
WHEN NEW.domain = 'approvals.decision' AND NOT EXISTS (
  SELECT 1 FROM current_rows p JOIN current_rows o ON o.domain = 'owner.decision' AND o.id = NEW.id
  WHERE p.domain = 'approvals.approval' AND p.id = (NEW.value_json ->> '$.approvalId')
    AND (p.value_json ->> '$.actionId') = (NEW.value_json ->> '$.actionId')
    AND (o.value_json ->> '$.targetId') = p.id
    AND (o.value_json ->> '$.targetVersion') = p.version
    AND (o.value_json ->> '$.operation') = CASE (NEW.value_json ->> '$.outcome')
      WHEN 'approved' THEN 'approvals.approve' WHEN 'rejected' THEN 'approvals.reject' END
)
BEGIN
  SELECT RAISE(ABORT, 'approval decision does not match owner evidence');
END;

CREATE TRIGGER work_consume_decision BEFORE INSERT ON current_rows
WHEN NEW.domain = 'approvals.consumption' AND NOT EXISTS (
  SELECT 1 FROM current_rows p
    JOIN current_rows d ON d.domain = 'approvals.decision' AND d.id = (NEW.value_json ->> '$.decisionId')
    JOIN current_rows a ON a.domain = 'approvals.action' AND a.id = (NEW.value_json ->> '$.actionId')
  WHERE p.domain = 'approvals.approval' AND p.id = (NEW.value_json ->> '$.approvalId')
    AND (p.value_json ->> '$.actionId') = a.id AND (d.value_json ->> '$.actionId') = a.id
    AND (d.value_json ->> '$.approvalId') = p.id AND (d.value_json ->> '$.outcome') = 'approved'
    AND (p.value_json ->> '$.state') = 'approved' AND (NEW.value_json ->> '$.consumedAtMs') < (a.value_json ->> '$.binding.expiresAtMs')
)
BEGIN
  SELECT RAISE(ABORT, 'consumption does not match approved action');
END;

-- Runtime update domain index and triggers.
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

CREATE TRIGGER runtime_keep_update_evidence BEFORE UPDATE ON current_rows
WHEN OLD.domain IN ('runtime.updateTicket', 'runtime.baseline', 'runtime.build', 'runtime.handoff', 'runtime.activation')
BEGIN
  SELECT RAISE(ABORT, 'update evidence already recorded');
END;

-- Mail and round activity read indexes.
CREATE INDEX mail_sender_sequence ON current_rows(
  value_json ->> '$.sender.subjectId', commit_sequence, id
) WHERE domain = 'conversations.message' AND value_json ->> '$.sender.kind' = 'role';

CREATE INDEX mail_conversation_sequence ON current_rows(
  value_json ->> '$.conversationId', commit_sequence, id
) WHERE domain = 'conversations.message';

CREATE INDEX mail_recipient_sequence ON current_rows(
  value_json ->> '$.recipient.roleId', commit_sequence, id
) WHERE domain = 'conversations.delivery';

CREATE INDEX round_history_role ON current_rows(value_json ->> '$.binding.round.role.roleId')
  WHERE domain='occupancy.attempt';
CREATE INDEX round_activity_attempt ON current_rows(value_json ->> '$.round.attemptId',commit_sequence)
  WHERE domain IN ('execution.finalEvidence','execution.mailSource','memory.original','execution.toolProgress');

-- Collaboration views, indexes and triggers.
CREATE VIEW collaboration_membership_snapshot AS
SELECT id AS conversation_id, json_array(id, version) AS snapshot_id,
       json_set(value_json, '$.conversationId', id, '$.memberVersion', version) AS snapshot,
       commit_sequence
FROM current_rows WHERE domain = 'conversations.membership';

CREATE TRIGGER collaboration_membership_open AFTER INSERT ON current_rows
WHEN NEW.domain='conversations.membership'
BEGIN
  INSERT INTO current_rows(domain,id,version,value_json,commit_sequence)
    SELECT 'conversations.membershipVersion',snapshot_id,1,snapshot,commit_sequence
    FROM collaboration_membership_snapshot WHERE conversation_id=NEW.id;
END;
CREATE TRIGGER collaboration_membership_change AFTER UPDATE ON current_rows
WHEN NEW.domain='conversations.membership' AND NEW.version<>OLD.version
BEGIN
  INSERT INTO current_rows(domain,id,version,value_json,commit_sequence)
    SELECT 'conversations.membershipVersion',snapshot_id,1,snapshot,commit_sequence
    FROM collaboration_membership_snapshot WHERE conversation_id=NEW.id;
END;
CREATE TRIGGER collaboration_membership_version BEFORE UPDATE ON current_rows
WHEN OLD.domain='conversations.membership' AND (
  (OLD.version=NEW.version AND OLD.value_json<>NEW.value_json)
  OR (OLD.value_json ->> '$.kind' IN ('group','blind') AND NEW.value_json ->> '$.kind' IS NULL)
)
BEGIN
  SELECT RAISE(ABORT,'membership change requires an explicit new version');
END;
CREATE TRIGGER collaboration_snapshot_key BEFORE INSERT ON current_rows
WHEN NEW.domain='conversations.membershipVersion' AND NEW.id IS NOT
     json_array(NEW.value_json ->> '$.conversationId',NEW.value_json ->> '$.memberVersion')
BEGIN
  SELECT RAISE(ABORT,'membership snapshot key does not match its version');
END;

CREATE TRIGGER collaboration_keep_evidence BEFORE UPDATE ON current_rows
WHEN OLD.domain IN ('conversations.membershipVersion','conversations.revealDelivery','assignments.action')
BEGIN
  SELECT RAISE(ABORT,'collaboration evidence already recorded');
END;

CREATE TRIGGER collaboration_assignment_state BEFORE INSERT ON current_rows
WHEN NEW.domain='assignments.state' AND (
  NEW.id IS NOT (NEW.value_json ->> '$.assignmentId') OR NEW.version IS NOT (NEW.value_json ->> '$.version')
  OR NOT EXISTS (SELECT 1 FROM current_rows a WHERE a.domain='assignments.assignment' AND a.id=NEW.id)
)
BEGIN
  SELECT RAISE(ABORT,'state does not match original assignment');
END;
CREATE TRIGGER collaboration_assignment_action BEFORE INSERT ON current_rows
WHEN NEW.domain='assignments.action' AND (
  NEW.id IS NOT (NEW.value_json ->> '$.actionId') OR NOT EXISTS (
    SELECT 1 FROM current_rows s WHERE s.domain='assignments.state' AND s.id=NEW.value_json ->> '$.assignmentId'
      AND s.version=NEW.value_json ->> '$.stateVersion' AND s.commit_sequence=NEW.commit_sequence
      AND ((NEW.value_json ->> '$.kind'='withdraw' AND s.value_json ->> '$.status'='withdrawn')
        OR (NEW.value_json ->> '$.kind'='transfer' AND s.value_json ->> '$.status'='claimed'
          AND (s.value_json ->> '$.assignee.deviceId',s.value_json ->> '$.assignee.instanceId',
               s.value_json ->> '$.assignee.worldId',s.value_json ->> '$.assignee.roleId') =
              (NEW.value_json ->> '$.toRole.deviceId',NEW.value_json ->> '$.toRole.instanceId',
               NEW.value_json ->> '$.toRole.worldId',NEW.value_json ->> '$.toRole.roleId')))
  )
)
BEGIN
  SELECT RAISE(ABORT,'action does not match current assignment ownership');
END;
CREATE UNIQUE INDEX collaboration_action_version ON current_rows(
  value_json ->> '$.assignmentId', value_json ->> '$.stateVersion'
) WHERE domain='assignments.action';

CREATE TRIGGER collaboration_delivery_state BEFORE INSERT ON current_rows
WHEN NEW.domain='assignments.delivery' AND NEW.value_json ->> '$.stateVersion' IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM current_rows s WHERE s.domain='assignments.state' AND s.id=NEW.value_json ->> '$.assignmentId'
      AND s.version=NEW.value_json ->> '$.stateVersion'
  )
BEGIN
  SELECT RAISE(ABORT,'delivery does not match current assignment state version');
END;

CREATE TRIGGER collaboration_rework_owner BEFORE INSERT ON command_receipts
WHEN NEW.request_json ->> '$.method'='assignments.returnForRework' AND EXISTS (
  SELECT 1 FROM current_rows s WHERE s.domain='assignments.state' AND s.id=NEW.request_json ->> '$.params.assignmentId'
    AND (s.value_json ->> '$.status'<>'claimed' OR
      (s.value_json ->> '$.assignee.deviceId',s.value_json ->> '$.assignee.instanceId',
       s.value_json ->> '$.assignee.worldId',s.value_json ->> '$.assignee.roleId') IS NOT
      (NEW.receipt_json ->> '$.result.role.deviceId',NEW.receipt_json ->> '$.result.role.instanceId',
       NEW.receipt_json ->> '$.result.role.worldId',NEW.receipt_json ->> '$.result.role.roleId'))
)
BEGIN
  SELECT RAISE(ABORT,'rework does not address the current assignee');
END;

CREATE INDEX memory_reveal_mail ON current_rows(value_json ->> '$.mail.messageId')
  WHERE domain = 'conversations.revealDelivery';

CREATE TRIGGER collaboration_reveal_delivery BEFORE INSERT ON current_rows
WHEN NEW.domain='conversations.revealDelivery' AND (
  NEW.id IS NOT json_array(NEW.value_json ->> '$.conversationId', NEW.value_json ->> '$.replyId',
    NEW.value_json ->> '$.memberVersion', NEW.value_json ->> '$.mail.role.roleId')
  OR NOT EXISTS (
    SELECT 1 FROM memory_blind_originals b
    JOIN current_rows v ON v.domain='conversations.membershipVersion'
      AND v.id=json_array(b.conversation_id,NEW.value_json ->> '$.memberVersion')
    JOIN current_rows m ON m.domain='conversations.message' AND m.id=NEW.value_json ->> '$.mail.messageId'
      AND m.value_json ->> '$.conversationId'=b.conversation_id AND m.value_json ->> '$.memberVersion'=NEW.value_json ->> '$.memberVersion'
      AND m.value_json ->> '$.body'=b.body
    JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id,NEW.value_json ->> '$.mail.role.roleId')
      AND d.value_json ->> '$.messageId'=m.id
      AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
      AND (d.value_json ->> '$.recipient.deviceId',d.value_json ->> '$.recipient.instanceId',
           d.value_json ->> '$.recipient.worldId',d.value_json ->> '$.recipient.roleId') =
          (NEW.value_json ->> '$.mail.role.deviceId',NEW.value_json ->> '$.mail.role.instanceId',
           NEW.value_json ->> '$.mail.role.worldId',NEW.value_json ->> '$.mail.role.roleId')
    JOIN json_each(v.value_json, '$.members') r ON r.value ->> '$.kind'='role'
      AND r.value ->> '$.subjectId'=d.value_json ->> '$.recipient.roleId'
      AND (r.value ->> '$.deviceId',r.value ->> '$.instanceId',r.value ->> '$.worldId',r.value ->> '$.subjectId') =
          (NEW.value_json ->> '$.mail.role.deviceId',NEW.value_json ->> '$.mail.role.instanceId',
           NEW.value_json ->> '$.mail.role.worldId',NEW.value_json ->> '$.mail.role.roleId')
    WHERE b.conversation_id=NEW.value_json ->> '$.conversationId' AND b.reply_id=NEW.value_json ->> '$.replyId'
      AND b.conversation_id=NEW.value_json ->> '$.mail.conversationId'
      AND m.value_json ->> '$.commandId'=NEW.value_json ->> '$.receipt.commandId'
      AND NEW.commit_sequence=NEW.value_json ->> '$.receipt.commitSequence'
      AND m.commit_sequence=NEW.commit_sequence AND d.commit_sequence=NEW.commit_sequence
  )
)
BEGIN
  SELECT RAISE(ABORT,'reveal does not reference a published role delivery');
END;

CREATE INDEX mail_command_sequence ON current_rows(value_json ->> '$.commandId',commit_sequence,id)
  WHERE domain='conversations.message';
CREATE TRIGGER wakeups_occurrence_identity BEFORE INSERT ON current_rows
WHEN NEW.domain='wakeups.occurrence' AND NOT coalesce(
  NEW.id=NEW.value_json ->> '$.occurrenceId' AND CASE NEW.value_json ->> '$.kind'
    WHEN 'source' THEN json_type(NEW.value_json,'$.sourceId')='text' AND json_type(NEW.value_json,'$.eventId')='text'
    WHEN 'wait' THEN json_type(NEW.value_json,'$.waitId')='text'
    WHEN 'loop' THEN json_type(NEW.value_json,'$.loopId')='text' AND json_type(NEW.value_json,'$.terminalAttemptId')='text'
    WHEN 'schedule' THEN json_type(NEW.value_json,'$.ruleId')='text' AND json_type(NEW.value_json,'$.ruleVersion')='integer'
      AND unixepoch(NEW.value_json ->> '$.scheduledAt','subsec') IS NOT NULL
    ELSE 0 END, 0)
BEGIN
  SELECT RAISE(ABORT,'occurrence is missing its source identity');
END;
CREATE TRIGGER wakeups_keep_occurrence_identity BEFORE UPDATE ON current_rows
WHEN OLD.domain='wakeups.occurrence' AND
  json_extract(OLD.value_json,'$.occurrenceId','$.actionId','$.kind','$.sourceId','$.eventId','$.waitId',
    '$.ruleId','$.ruleVersion','$.scheduledAt','$.loopId','$.terminalAttemptId','$.receipt.commandId','$.receipt.commitSequence')
  <> json_extract(NEW.value_json,'$.occurrenceId','$.actionId','$.kind','$.sourceId','$.eventId','$.waitId',
    '$.ruleId','$.ruleVersion','$.scheduledAt','$.loopId','$.terminalAttemptId','$.receipt.commandId','$.receipt.commitSequence')
BEGIN
  SELECT RAISE(ABORT,'original occurrence reference changed');
END;
CREATE UNIQUE INDEX wakeups_source_event ON current_rows(value_json ->> '$.sourceId',value_json ->> '$.eventId')
  WHERE domain='wakeups.occurrence' AND value_json ->> '$.kind'='source';
CREATE UNIQUE INDEX wakeups_wait_once ON current_rows(value_json ->> '$.waitId')
  WHERE domain='wakeups.occurrence' AND value_json ->> '$.kind'='wait';
CREATE UNIQUE INDEX wakeups_schedule_once ON current_rows(
  value_json ->> '$.ruleId',value_json ->> '$.ruleVersion',unixepoch(value_json ->> '$.scheduledAt','subsec'))
  WHERE domain='wakeups.occurrence' AND value_json ->> '$.kind'='schedule';
CREATE UNIQUE INDEX wakeups_loop_once ON current_rows(value_json ->> '$.loopId',value_json ->> '$.terminalAttemptId')
  WHERE domain='wakeups.occurrence' AND value_json ->> '$.kind'='loop';
CREATE INDEX wakeups_pending_occurrences ON current_rows(value_json ->> '$.dueAtMs',id)
  WHERE domain='wakeups.occurrence' AND value_json ->> '$.status'='pending';
CREATE INDEX wakeups_pending_deadlines ON current_rows(value_json ->> '$.nextDueAtMs',id)
  WHERE domain='wakeups.wait' AND value_json ->> '$.status'='pending' AND value_json ->> '$.nextDueAtMs' IS NOT NULL;
CREATE INDEX wakeups_schedule_due ON current_rows(value_json ->> '$.nextDueAtMs',id)
  WHERE domain='wakeups.schedule' AND value_json ->> '$.active'=1;
CREATE INDEX wakeups_mail_pending ON current_rows(value_json ->> '$.status', id)
  WHERE domain = 'wakeups.mail' AND value_json ->> '$.status' = 'pending';
CREATE INDEX occupancy_attempt_unsent ON current_rows(value_json ->> '$.state', value_json ->> '$.inputState', id)
  WHERE domain = 'occupancy.attempt'
    AND value_json ->> '$.state' = 'starting'
    AND value_json ->> '$.inputState' = 'intentRecorded';

-- Accounting indexes and triggers.
CREATE TRIGGER accounting_price_version BEFORE INSERT ON current_rows
WHEN NEW.domain = 'budget.priceTable' AND
  NEW.id <> json_array(NEW.value_json ->> '$.vendor', NEW.value_json ->> '$.currency', NEW.value_json ->> '$.version')
BEGIN
  SELECT RAISE(ABORT, 'price table ID does not match its vendor, currency and version');
END;

CREATE UNIQUE INDEX accounting_meter_source ON current_rows(
  json_extract(value_json, '$.reading.consumptionId'), json_extract(value_json, '$.reading.sourceId')
) WHERE domain = 'budget.usage' AND json_type(value_json, '$.meterSequence') IS NOT NULL;

CREATE TRIGGER accounting_keep_evidence BEFORE UPDATE ON current_rows
WHEN OLD.domain IN ('budget.priceTable', 'budget.usage')
BEGIN
  SELECT RAISE(ABORT, 'original pricing evidence already recorded');
END;

CREATE UNIQUE INDEX accounting_repricing_version ON current_rows(
  json_extract(value_json, '$.consumptionId'), json_extract(value_json, '$.scope.kind'),
  json_extract(value_json, '$.scope.scopeId'), json_extract(value_json, '$.pricingVersion')
) WHERE domain = 'budget.posting' AND json_type(value_json, '$.repricing') IS NOT NULL;

-- Inbox timestamp triggers.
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
    value_json=json_set(value_json, '$.updatedAtMs', excluded.value_json ->> '$.updatedAtMs'),
    commit_sequence=excluded.commit_sequence;
END;

CREATE TRIGGER inbox_time_delete AFTER DELETE ON current_rows
WHEN OLD.domain='owner-inbox.item'
BEGIN
  DELETE FROM current_rows WHERE domain='owner-inbox.time' AND id=OLD.id;
END;

-- Peer mail index and views.
CREATE UNIQUE INDEX peer_mail_source_sequence ON current_rows (
  domain, json_extract(value_json, '$.source.deviceId'), json_extract(value_json, '$.source.instanceId'),
  json_extract(value_json, '$.source.worldId'), json_extract(value_json, '$.sourceGeneration'),
  json_extract(value_json, '$.target.deviceId'), json_extract(value_json, '$.target.instanceId'),
  json_extract(value_json, '$.target.worldId'), json_extract(value_json, '$.sourceSequence')
) WHERE domain IN ('devices.peerOutbox', 'devices.peerInbox');

CREATE VIEW peer_mail_positions AS
SELECT domain, id AS command_key,
       json_array(value_json ->> '$.source.deviceId', value_json ->> '$.source.instanceId',
                  value_json ->> '$.source.worldId', value_json ->> '$.sourceGeneration',
                  value_json ->> '$.target.deviceId', value_json ->> '$.target.instanceId',
                  value_json ->> '$.target.worldId') AS stream_id,
       value_json ->> '$.commandId' AS command_id, value_json ->> '$.paramsDigest' AS params_digest,
       value_json ->> '$.sourceSequence' AS source_sequence,
       value_json ->> '$.sourceCommitSequence' AS source_commit_sequence,
       value_json ->> '$.targetCommitSequence' AS target_commit_sequence,
       commit_sequence AS recorded_at_commit
FROM current_rows WHERE domain IN ('devices.peerOutbox', 'devices.peerInbox');

CREATE VIEW peer_mail_gaps AS
WITH confirmed AS (
  SELECT domain, stream_id, source_sequence,
         lag(source_sequence, 1, 0) OVER (PARTITION BY domain, stream_id ORDER BY source_sequence) AS previous
  FROM peer_mail_positions WHERE target_commit_sequence IS NOT NULL
)
SELECT domain, stream_id, previous + 1 AS first_missing, source_sequence - 1 AS last_missing
FROM confirmed WHERE source_sequence > previous + 1;

CREATE VIEW peer_mail_watermarks AS
WITH streams AS (
  SELECT domain, stream_id, max(source_sequence) AS last_observed,
         max(source_sequence) FILTER (WHERE target_commit_sequence IS NOT NULL) AS last_confirmed
  FROM peer_mail_positions GROUP BY domain, stream_id
), holes AS (
  SELECT domain, stream_id, min(first_missing) AS first_missing
  FROM peer_mail_gaps GROUP BY domain, stream_id
)
SELECT streams.domain, streams.stream_id, last_observed,
       coalesce(first_missing - 1, last_confirmed, 0) AS confirmed_through
FROM streams LEFT JOIN holes USING (domain, stream_id);

-- Remote execution indexes.
CREATE INDEX remote_launch_tree ON current_rows (
  value_json ->> '$.permit.binding.execution.deviceId', value_json ->> '$.permit.binding.execution.instanceId',
  value_json ->> '$.tree.launchId', value_json ->> '$.tree.treeId', value_json ->> '$.tree.treeGeneration',
  value_json ->> '$.permit.binding.round.attemptId'
) WHERE domain = 'execution.remoteLaunch';

CREATE UNIQUE INDEX remote_launch_consumption ON current_rows (value_json ->> '$.permit.consumptionId')
  WHERE domain = 'execution.remoteLaunch';

CREATE UNIQUE INDEX remote_segment_range ON current_rows (
  value_json ->> '$.origin.round.attemptId', value_json ->> '$.origin.execution.deviceId',
  value_json ->> '$.origin.execution.instanceId', value_json ->> '$.origin.tree.launchId',
  value_json ->> '$.origin.tree.treeId', value_json ->> '$.origin.tree.treeGeneration',
  value_json ->> '$.stream', value_json ->> '$.first'
) WHERE domain = 'artifacts.remoteSegment';

CREATE UNIQUE INDEX remote_archive_stream ON current_rows (
  value_json ->> '$.origin.round.attemptId', value_json ->> '$.origin.execution.deviceId',
  value_json ->> '$.origin.execution.instanceId', value_json ->> '$.origin.tree.launchId',
  value_json ->> '$.origin.tree.treeId', value_json ->> '$.origin.tree.treeGeneration',
  value_json ->> '$.stream'
) WHERE domain = 'artifacts.remoteArchive';

CREATE INDEX remote_delivery_round ON current_rows (
  value_json ->> '$.remoteSource.origin.round.attemptId', value_json ->> '$.remoteSource.consumptionId',
  value_json ->> '$.assignmentId', value_json ->> '$.deliveryId'
) WHERE domain = 'assignments.remoteDelivery';

-- System message reminder triggers and role-agent projection views/triggers.
CREATE TRIGGER inbox_budget_threshold AFTER INSERT ON events
WHEN NEW.event_json ->> '$.kind'='budget.threshold' AND NEW.event_json ->> '$.data.threshold'=100
BEGIN
  INSERT INTO current_rows(domain,id,version,value_json,commit_sequence)
  VALUES ('owner-inbox.budgetActive',json_array(NEW.event_json ->> '$.data.scope.kind',
    NEW.event_json ->> '$.data.scope.scopeId',NEW.event_json ->> '$.data.scope.windowId'),1,
    json_object('itemId',NEW.event_id),NEW.commit_sequence)
  ON CONFLICT(domain,id) DO UPDATE SET version=version+1,value_json=excluded.value_json,commit_sequence=excluded.commit_sequence;
END;

CREATE TRIGGER inbox_budget_recovered AFTER UPDATE OF value_json ON current_rows
WHEN NEW.domain='budget.ledger' AND (
  coalesce(NEW.value_json ->> '$.windowCycle',0) <> coalesce(OLD.value_json ->> '$.windowCycle',0)
  OR ((NEW.value_json ->> '$.limitVersion') IS NOT (OLD.value_json ->> '$.limitVersion') AND NOT EXISTS (
    SELECT 1 FROM current_rows cap WHERE cap.domain='budget.limit' AND cap.id=NEW.id
      AND (cap.value_json ->> '$.limit') <= (NEW.value_json ->> '$.used') + (NEW.value_json ->> '$.reserved'))))
BEGIN
  UPDATE current_rows SET version=version+1, value_json=json_set(value_json,'$.status','resolved'),
    commit_sequence=NEW.commit_sequence
    WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='budget.alert' AND value_json ->> '$.status'='open' AND id=(
      SELECT value_json ->> '$.itemId' FROM current_rows WHERE domain='owner-inbox.budgetActive' AND id=NEW.id);
END;

CREATE TRIGGER inbox_binding_published AFTER INSERT ON current_rows
WHEN NEW.domain='occupancy.accountBinding'
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
  WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='execution.accountMissing' AND value_json ->> '$.status'='open'
    AND id=json_array('execution.accountMissing',NEW.value_json ->> '$.scope.scopeId',NEW.value_json ->> '$.role.roleId');
END;
CREATE TRIGGER inbox_binding_replaced AFTER UPDATE ON current_rows
WHEN NEW.domain='occupancy.accountBinding'
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
  WHERE domain='owner-inbox.item' AND value_json ->> '$.kind'='execution.accountMissing' AND value_json ->> '$.status'='open'
    AND id=json_array('execution.accountMissing',NEW.value_json ->> '$.scope.scopeId',NEW.value_json ->> '$.role.roleId');
END;

CREATE TRIGGER inbox_system_detail_time AFTER UPDATE OF value_json ON current_rows
WHEN NEW.domain='owner-inbox.systemDetails' AND NEW.value_json<>OLD.value_json
BEGIN
  UPDATE current_rows SET version=version+1,
    value_json=json_set(value_json,'$.updatedAtMs',CAST(ROUND(unixepoch('subsec')*1000) AS INTEGER)),
    commit_sequence=NEW.commit_sequence WHERE domain='owner-inbox.time' AND id=NEW.id;
END;

CREATE VIEW occupancy_binding_upgrade AS
SELECT b.id, b.version, b.commit_sequence,
  json_set(json_remove(b.value_json,'$.selection'),'$.agent',json_object(
    'driverId', a.value_json->>'$.registration.driverId', 'execution', a.value_json->'$.registration.execution')) AS seat,
  b.value_json->'$.selection.model' AS model,
  b.value_json->'$.selection.reasoningEffort' AS effort,
  b.value_json->'$.selection.permissionMode' AS permission_mode,
  json_array(a.value_json->>'$.registration.execution.deviceId',a.value_json->>'$.registration.execution.instanceId',
    a.value_json->>'$.registration.driverId',b.id) AS login_route,
  json_object('loginRef',a.id) AS login
FROM current_rows b JOIN current_rows a ON a.domain='occupancy.account' AND a.id=b.value_json->>'$.selection.accountRef'
WHERE b.domain='occupancy.accountBinding';

CREATE VIEW occupancy_agent_rows AS
SELECT id AS binding_id,'occupancy.agentBinding' AS domain,id,version,
  CASE WHEN permission_mode IS NULL THEN agent ELSE json_set(agent,'$.permissionMode',json(permission_mode)) END AS value_json,commit_sequence
FROM (SELECT id,version,commit_sequence,permission_mode,
  CASE WHEN effort IS NULL THEN agent ELSE json_set(agent,'$.reasoningEffort',json(effort)) END AS agent
  FROM (SELECT id,version,commit_sequence,effort,permission_mode,
    CASE WHEN model IS NULL THEN seat ELSE json_set(seat,'$.model',json(model)) END AS agent FROM occupancy_binding_upgrade))
UNION ALL
SELECT id,'occupancy.agentLoginRoute',login_route,version,login,commit_sequence FROM occupancy_binding_upgrade;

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

CREATE VIEW inbox_recovered_account_reminders AS
SELECT s.id AS account_ref,i.id AS reminder_id
FROM current_rows s JOIN current_rows i ON i.domain='owner-inbox.item' AND i.id IN (
  SELECT json_array('execution.ACCOUNT_LOGIN_REQUIRED','account',s.id)
  UNION ALL SELECT json_array('execution.ACCOUNT_QUOTA_EXHAUSTED','account',s.id))
WHERE s.domain='occupancy.accountStatus' AND i.value_json ->> '$.status'='open'
  AND CASE WHEN s.value_json ->> '$.loginOnlySourceRef' IS NOT NULL
            AND (s.value_json ->> '$.loginOnlySourceRef') IS (s.value_json ->> '$.sourceRef')
    THEN i.value_json ->> '$.kind'='execution.ACCOUNT_LOGIN_REQUIRED'
    ELSE s.value_json ->> '$.state'='available'
      AND i.value_json ->> '$.kind' IN ('execution.ACCOUNT_LOGIN_REQUIRED','execution.ACCOUNT_QUOTA_EXHAUSTED')
  END;

CREATE TRIGGER inbox_legacy_account_recovered AFTER UPDATE ON current_rows
WHEN NEW.domain='occupancy.accountStatus' AND
  (NEW.value_json ->> '$.state'='available' OR NEW.value_json ->> '$.loginOnlySourceRef' IS NOT NULL)
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
  WHERE domain='owner-inbox.item' AND id IN (SELECT reminder_id FROM inbox_recovered_account_reminders WHERE account_ref=NEW.id);
END;

CREATE TRIGGER inbox_legacy_account_first_observation AFTER INSERT ON current_rows
WHEN NEW.domain='occupancy.accountStatus' AND
  (NEW.value_json ->> '$.state'='available' OR NEW.value_json ->> '$.loginOnlySourceRef' IS NOT NULL)
BEGIN
  UPDATE current_rows SET version=version+1,value_json=json_set(value_json,'$.status','resolved'),commit_sequence=NEW.commit_sequence
  WHERE domain='owner-inbox.item' AND id IN (SELECT reminder_id FROM inbox_recovered_account_reminders WHERE account_ref=NEW.id);
END;

CREATE INDEX activity_pending_waits_role ON current_rows(
  value_json ->> '$.role.roleId', commit_sequence, id
) WHERE domain = 'wakeups.wait' AND value_json ->> '$.status' = 'pending';

CREATE INDEX activity_pending_occurrences_role ON current_rows(
  value_json ->> '$.role.roleId', commit_sequence, id
) WHERE domain = 'wakeups.occurrence' AND value_json ->> '$.status' = 'pending';

CREATE INDEX activity_live_resource_role ON current_rows(
  value_json ->> '$.resource.target.round.role.roleId',
  value_json ->> '$.resource.target.round.occupancyGeneration',
  commit_sequence, id
) WHERE domain = 'occupancy.liveResource';

CREATE INDEX activity_work_by_assignment ON current_rows(
  json_extract(value_json, '$.assignmentId'), domain, commit_sequence, id
) WHERE domain IN ('assignments.delivery', 'assignments.action', 'assignments.todo', 'assignments.graph');

CREATE INDEX activity_provider_request_attempt ON current_rows(
  value_json ->> '$.attemptId', commit_sequence, id
) WHERE domain = 'execution.providerRequest';

CREATE INDEX activity_reconciliation_attempt ON current_rows(
  value_json ->> '$.decision.round.attemptId', commit_sequence, id
) WHERE domain = 'execution.reconciliation';

CREATE INDEX activity_deliveries_by_message ON current_rows(
  value_json ->> '$.messageId', id
) WHERE domain = 'conversations.delivery';

CREATE INDEX activity_attempt_tree ON current_rows(
  json_array(
    value_json ->> '$.binding.round.sessionId',
    value_json ->> '$.tree.treeId',
    value_json ->> '$.tree.treeGeneration',
    value_json ->> '$.tree.launchId'
  )
) WHERE domain = 'occupancy.attempt' AND (value_json -> '$.tree') IS NOT NULL;

CREATE INDEX activity_binding_account ON current_rows(
  value_json ->> '$.selection.accountRef', id
) WHERE domain = 'occupancy.accountBinding';

CREATE INDEX activity_current_account ON current_rows(
  value_json ->> '$.accountRef', id
) WHERE domain = 'occupancy.current';

CREATE TABLE activity_role_assignments (
  role_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  PRIMARY KEY (role_id, assignment_id)
) STRICT;
CREATE INDEX activity_role_assignments_by_work ON activity_role_assignments(assignment_id, role_id);

CREATE TABLE activity_events (
  event_id TEXT NOT NULL PRIMARY KEY,
  commit_sequence INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  data_assignment_id TEXT,
  cause_assignment_id TEXT
) STRICT;
CREATE INDEX activity_events_pos ON activity_events(commit_sequence, ordinal, event_id);
CREATE INDEX activity_events_data_assignment ON activity_events(data_assignment_id, commit_sequence, ordinal, event_id)
  WHERE data_assignment_id IS NOT NULL;
CREATE INDEX activity_events_cause_assignment ON activity_events(cause_assignment_id, commit_sequence, ordinal, event_id)
  WHERE cause_assignment_id IS NOT NULL;

CREATE TABLE activity_role_events (
  role_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY (role_id, event_id)
) STRICT;
CREATE INDEX activity_role_events_pos ON activity_role_events(role_id, commit_sequence, ordinal, event_id);

CREATE TABLE activity_role_changes (
  commit_sequence INTEGER NOT NULL,
  role_id TEXT NOT NULL,
  PRIMARY KEY (commit_sequence, role_id)
) STRICT;
CREATE INDEX activity_role_changes_role ON activity_role_changes(role_id, commit_sequence);

CREATE TRIGGER activity_index_event AFTER INSERT ON memory_fact_ordinals
WHEN NEW.fact_domain = 'event'
BEGIN
  INSERT INTO activity_events(event_id, commit_sequence, ordinal, data_assignment_id, cause_assignment_id)
  SELECT
    e.event_id,
    NEW.commit_sequence,
    NEW.ordinal,
    e.event_json ->> '$.data.assignmentId',
    COALESCE(
      (SELECT m.value_json ->> '$.causeId' FROM current_rows m
       WHERE m.domain = 'conversations.message'
         AND m.id = coalesce(e.event_json ->> '$.data.messageId', e.event_json ->> '$.causeId')
         AND m.value_json ->> '$.causeKind' = 'assignment'),
      (SELECT mm.cause_id FROM memory_message_map mm
       WHERE coalesce(e.event_json ->> '$.data.messageId', e.event_json ->> '$.causeId') IS NOT NULL
         AND mm.message_id = coalesce(e.event_json ->> '$.data.messageId', e.event_json ->> '$.causeId')
         AND mm.cause_kind = 'assignment'
         AND NOT EXISTS (
           SELECT 1 FROM current_rows m0
           WHERE m0.domain = 'conversations.message'
             AND m0.id = coalesce(e.event_json ->> '$.data.messageId', e.event_json ->> '$.causeId')
         ))
    )
  FROM events e WHERE e.event_id = NEW.fact_key
  ON CONFLICT(event_id) DO UPDATE SET
    commit_sequence = excluded.commit_sequence,
    ordinal = excluded.ordinal,
    data_assignment_id = excluded.data_assignment_id,
    cause_assignment_id = excluded.cause_assignment_id;

  INSERT INTO activity_role_events(role_id, event_id, commit_sequence, ordinal)
  SELECT e.event_json ->> '$.target.roleId', NEW.fact_key, NEW.commit_sequence, NEW.ordinal
  FROM events e
  WHERE e.event_id = NEW.fact_key
    AND (e.event_json ->> '$.target.roleId') IS NOT NULL
  ON CONFLICT DO NOTHING;
END;

-- Premise / 前提：「信件在 ⇒ 本机收件人都有投递行」，由 conversation.send 同事务写入与
-- apps/engine/src/runtime/final-collection.ts 在完成销毁时同时删除信件及投递行保证。
-- Therefore memory_message_map fallback branches only execute once current_rows m0 is deleted.
CREATE TRIGGER activity_index_msg_event AFTER INSERT ON memory_fact_ordinals
WHEN NEW.fact_domain = 'event'
  AND (SELECT e.event_json ->> '$.data.messageId' FROM events e WHERE e.event_id = NEW.fact_key) IS NOT NULL
BEGIN
  INSERT INTO activity_role_events(role_id, event_id, commit_sequence, ordinal)
  WITH
    ws AS (SELECT device_id, instance_id, world_id FROM world_state LIMIT 1),
    msg_id AS (SELECT (e.event_json ->> '$.data.messageId') AS id FROM events e WHERE e.event_id = NEW.fact_key)
  SELECT DISTINCT role_id, NEW.fact_key, NEW.commit_sequence, NEW.ordinal FROM (
    SELECT d.value_json ->> '$.recipient.roleId' AS role_id
    FROM msg_id, current_rows d
    WHERE d.domain = 'conversations.delivery'
      AND (d.value_json ->> '$.messageId') = msg_id.id
      AND (d.value_json ->> '$.recipient.roleId') IS NOT NULL
    UNION ALL
    SELECT m.value_json ->> '$.sender.subjectId' AS role_id
    FROM msg_id, ws, current_rows m
    WHERE m.domain = 'conversations.message' AND m.id = msg_id.id
      AND (m.value_json ->> '$.sender.kind') = 'role'
      AND (m.value_json ->> '$.sender.subjectId') IS NOT NULL
      AND (m.value_json ->> '$.sender.worldId') = ws.world_id
      AND (m.value_json ->> '$.sender.deviceId') = ws.device_id
      AND (m.value_json ->> '$.sender.instanceId') = ws.instance_id
    UNION ALL
    SELECT mm.author_subject_id AS role_id
    FROM msg_id, ws, memory_message_map mm
    WHERE mm.message_id = msg_id.id
      AND mm.author_kind = 'role'
      AND json_extract(mm.sender_json, '$.worldId') = ws.world_id
      AND json_extract(mm.sender_json, '$.deviceId') = ws.device_id
      AND json_extract(mm.sender_json, '$.instanceId') = ws.instance_id
      AND NOT EXISTS (SELECT 1 FROM current_rows m0 WHERE m0.domain = 'conversations.message' AND m0.id = msg_id.id)
    UNION ALL
    SELECT rec.value ->> '$.roleId' AS role_id
    FROM msg_id, ws, memory_message_map mm, json_each(mm.recipients_json) rec
    WHERE mm.message_id = msg_id.id
      AND (rec.value ->> '$.roleId') IS NOT NULL
      AND (rec.value ->> '$.worldId') = ws.world_id
      AND (rec.value ->> '$.deviceId') = ws.device_id
      AND (rec.value ->> '$.instanceId') = ws.instance_id
      AND NOT EXISTS (SELECT 1 FROM current_rows m0 WHERE m0.domain = 'conversations.message' AND m0.id = msg_id.id)
  ) WHERE role_id IS NOT NULL ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_index_special_event AFTER INSERT ON memory_fact_ordinals
WHEN NEW.fact_domain = 'event'
  AND (SELECT e.event_json ->> '$.kind' FROM events e WHERE e.event_id = NEW.fact_key) IN ('organization.changed', 'devices.deliveryChanged')
BEGIN
  INSERT INTO activity_role_events(role_id, event_id, commit_sequence, ordinal)
  WITH
    ev AS (SELECT e.event_id, e.event_json FROM events e WHERE e.event_id = NEW.fact_key),
    ws AS (SELECT device_id, instance_id, world_id FROM world_state LIMIT 1),
    peer_msg AS (
      SELECT l.value_json ->> '$.messageId' AS id FROM ev, current_rows l
      WHERE (ev.event_json ->> '$.kind') = 'devices.deliveryChanged'
        AND l.domain = 'devices.peerLetter'
        AND l.id = json_array(
          ev.event_json ->> '$.data.mail.source.deviceId',
          ev.event_json ->> '$.data.mail.source.instanceId',
          ev.event_json ->> '$.data.mail.source.worldId',
          ev.event_json ->> '$.data.mail.sourceGeneration',
          ev.event_json ->> '$.data.mail.commandId'
        )
      UNION ALL
      SELECT s.value_json ->> '$.messageId' AS id FROM ev, current_rows s
      WHERE (ev.event_json ->> '$.kind') = 'devices.deliveryChanged'
        AND s.domain = 'devices.peerSentLetter'
        AND s.id = json_array(
          ev.event_json ->> '$.data.mail.source.deviceId',
          ev.event_json ->> '$.data.mail.source.instanceId',
          ev.event_json ->> '$.data.mail.source.worldId',
          ev.event_json ->> '$.data.mail.sourceGeneration',
          ev.event_json ->> '$.data.mail.commandId',
          ev.event_json ->> '$.data.mail.target.deviceId',
          ev.event_json ->> '$.data.mail.target.instanceId',
          ev.event_json ->> '$.data.mail.target.worldId'
        )
    )
  SELECT DISTINCT role_id, NEW.fact_key, NEW.commit_sequence, NEW.ordinal FROM (
    SELECT r.value ->> '$.subject.id' AS role_id
    FROM ev, json_each(ev.event_json, '$.data.revisions') r
    WHERE (ev.event_json ->> '$.kind') = 'organization.changed'
      AND json_type(ev.event_json, '$.data.revisions') = 'array'
      AND r.type = 'object'
      AND (r.value ->> '$.subject.kind') = 'role'
      AND (r.value ->> '$.subject.id') IS NOT NULL
    UNION ALL
    SELECT m.value_json ->> '$.sender.subjectId' AS role_id
    FROM ev, peer_msg pm, current_rows m
    WHERE pm.id IS NOT NULL AND m.domain = 'conversations.message' AND m.id = pm.id
      AND (m.value_json ->> '$.sender.kind') = 'role'
      AND (m.value_json ->> '$.sender.subjectId') IS NOT NULL
      AND (m.value_json ->> '$.sender.worldId') = (ev.event_json ->> '$.target.worldId')
      AND (m.value_json ->> '$.sender.deviceId') = (ev.event_json ->> '$.target.deviceId')
      AND (m.value_json ->> '$.sender.instanceId') = (ev.event_json ->> '$.target.instanceId')
    UNION ALL
    SELECT d.value_json ->> '$.recipient.roleId' AS role_id
    FROM peer_msg pm, current_rows d
    WHERE pm.id IS NOT NULL AND d.domain = 'conversations.delivery'
      AND (d.value_json ->> '$.messageId') = pm.id
      AND (d.value_json ->> '$.recipient.roleId') IS NOT NULL
    UNION ALL
    SELECT mm.author_subject_id AS role_id
    FROM ev, peer_msg pm, memory_message_map mm
    WHERE pm.id IS NOT NULL AND mm.message_id = pm.id
      AND mm.author_kind = 'role'
      AND json_extract(mm.sender_json, '$.worldId') = (ev.event_json ->> '$.target.worldId')
      AND json_extract(mm.sender_json, '$.deviceId') = (ev.event_json ->> '$.target.deviceId')
      AND json_extract(mm.sender_json, '$.instanceId') = (ev.event_json ->> '$.target.instanceId')
    UNION ALL
    SELECT rec.value ->> '$.roleId' AS role_id
    FROM peer_msg pm, ws, memory_message_map mm, json_each(mm.recipients_json) rec
    WHERE pm.id IS NOT NULL AND mm.message_id = pm.id
      AND (rec.value ->> '$.roleId') IS NOT NULL
      AND (rec.value ->> '$.worldId') = ws.world_id
      AND (rec.value ->> '$.deviceId') = ws.device_id
      AND (rec.value ->> '$.instanceId') = ws.instance_id
  ) WHERE role_id IS NOT NULL ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_assignments_insert AFTER INSERT ON current_rows
WHEN NEW.domain IN (
  'assignments.assignment', 'assignments.claim', 'assignments.state',
  'assignments.delivery', 'assignments.action', 'assignments.todo', 'assignments.graph'
)
BEGIN
  INSERT INTO activity_role_assignments(role_id, assignment_id)
  SELECT role_id, aid FROM (
    SELECT CASE
      WHEN NEW.domain IN ('assignments.assignment', 'assignments.claim', 'assignments.state', 'assignments.graph')
        THEN COALESCE(NEW.value_json ->> '$.assignmentId', NEW.id)
      ELSE NEW.value_json ->> '$.assignmentId'
    END AS aid
  ) a CROSS JOIN (
    SELECT NEW.value_json ->> '$.origin.role.roleId' AS role_id WHERE NEW.domain = 'assignments.assignment'
    UNION ALL SELECT NEW.value_json ->> '$.offeredTo.roleId' WHERE NEW.domain = 'assignments.assignment'
    UNION ALL SELECT NEW.value_json ->> '$.claimant.role.roleId' WHERE NEW.domain = 'assignments.claim'
    UNION ALL SELECT NEW.value_json ->> '$.assignee.roleId' WHERE NEW.domain = 'assignments.state'
    UNION ALL SELECT NEW.value_json ->> '$.sender.role.roleId' WHERE NEW.domain = 'assignments.delivery'
    UNION ALL SELECT NEW.value_json ->> '$.mail.role.roleId' WHERE NEW.domain = 'assignments.delivery'
    UNION ALL SELECT NEW.value_json ->> '$.fromRole.roleId' WHERE NEW.domain = 'assignments.action'
    UNION ALL SELECT NEW.value_json ->> '$.toRole.roleId' WHERE NEW.domain = 'assignments.action'
  ) r WHERE r.role_id IS NOT NULL AND a.aid IS NOT NULL ON CONFLICT DO NOTHING;

  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.commit_sequence, ara.role_id FROM activity_role_assignments ara
  WHERE ara.assignment_id = CASE
    WHEN NEW.domain IN ('assignments.assignment', 'assignments.claim', 'assignments.state', 'assignments.graph')
      THEN COALESCE(NEW.value_json ->> '$.assignmentId', NEW.id)
    ELSE NEW.value_json ->> '$.assignmentId'
  END
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_assignments_update AFTER UPDATE ON current_rows
WHEN NEW.domain IN (
  'assignments.assignment', 'assignments.claim', 'assignments.state',
  'assignments.delivery', 'assignments.action', 'assignments.todo', 'assignments.graph'
)
BEGIN
  INSERT INTO activity_role_assignments(role_id, assignment_id)
  SELECT role_id, aid FROM (
    SELECT CASE
      WHEN NEW.domain IN ('assignments.assignment', 'assignments.claim', 'assignments.state', 'assignments.graph')
        THEN COALESCE(NEW.value_json ->> '$.assignmentId', NEW.id)
      ELSE NEW.value_json ->> '$.assignmentId'
    END AS aid
  ) a CROSS JOIN (
    SELECT NEW.value_json ->> '$.origin.role.roleId' AS role_id WHERE NEW.domain = 'assignments.assignment'
    UNION ALL SELECT NEW.value_json ->> '$.offeredTo.roleId' WHERE NEW.domain = 'assignments.assignment'
    UNION ALL SELECT NEW.value_json ->> '$.claimant.role.roleId' WHERE NEW.domain = 'assignments.claim'
    UNION ALL SELECT NEW.value_json ->> '$.assignee.roleId' WHERE NEW.domain = 'assignments.state'
    UNION ALL SELECT NEW.value_json ->> '$.sender.role.roleId' WHERE NEW.domain = 'assignments.delivery'
    UNION ALL SELECT NEW.value_json ->> '$.mail.role.roleId' WHERE NEW.domain = 'assignments.delivery'
    UNION ALL SELECT NEW.value_json ->> '$.fromRole.roleId' WHERE NEW.domain = 'assignments.action'
    UNION ALL SELECT NEW.value_json ->> '$.toRole.roleId' WHERE NEW.domain = 'assignments.action'
  ) r WHERE r.role_id IS NOT NULL AND a.aid IS NOT NULL ON CONFLICT DO NOTHING;

  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.commit_sequence, ara.role_id FROM activity_role_assignments ara
  WHERE ara.assignment_id = CASE
    WHEN NEW.domain IN ('assignments.assignment', 'assignments.claim', 'assignments.state', 'assignments.graph')
      THEN COALESCE(NEW.value_json ->> '$.assignmentId', NEW.id)
    ELSE NEW.value_json ->> '$.assignmentId'
  END
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_role_direct_insert AFTER INSERT ON current_rows
WHEN NEW.domain IN (
  'organization.role', 'organization.worker', 'occupancy.current', 'occupancy.dispatch',
  'occupancy.attempt', 'occupancy.accountBinding',
  'wakeups.wait', 'wakeups.occurrence', 'occupancy.liveResource', 'occupancy.subagent',
  'occupancy.interrupt', 'occupancy.interruptCommand', 'execution.mailIntent',
  'execution.vendorRound', 'execution.reconciliation', 'execution.peerGrantSelection',
  'execution.remoteLaunch', 'artifacts.remoteArchive', 'assignments.remoteDelivery',
  'approvals.action', 'budget.reservation'
)
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.commit_sequence, role_id FROM (
    SELECT CASE NEW.domain
      WHEN 'organization.role' THEN NEW.id
      WHEN 'organization.worker' THEN NEW.id
      WHEN 'occupancy.current' THEN NEW.id
      WHEN 'occupancy.dispatch' THEN NEW.id
      WHEN 'occupancy.attempt' THEN NEW.value_json ->> '$.binding.round.role.roleId'
      WHEN 'occupancy.accountBinding' THEN NEW.value_json ->> '$.role.roleId'
      WHEN 'wakeups.wait' THEN NEW.value_json ->> '$.role.roleId'
      WHEN 'wakeups.occurrence' THEN NEW.value_json ->> '$.role.roleId'
      WHEN 'occupancy.liveResource' THEN NEW.value_json ->> '$.resource.target.round.role.roleId'
      WHEN 'occupancy.subagent' THEN NEW.value_json ->> '$.target.round.role.roleId'
      WHEN 'occupancy.interrupt' THEN NEW.value_json ->> '$.round.role.roleId'
      WHEN 'occupancy.interruptCommand' THEN json_extract(NEW.id, '$[0]')
      WHEN 'execution.mailIntent' THEN NEW.value_json ->> '$.round.role.roleId'
      WHEN 'execution.vendorRound' THEN COALESCE(
        NEW.value_json ->> '$.round.role.roleId',
        (SELECT a.value_json ->> '$.binding.round.role.roleId' FROM current_rows a WHERE a.domain = 'occupancy.attempt' AND a.id = NEW.id)
      )
      WHEN 'execution.reconciliation' THEN NEW.value_json ->> '$.decision.round.role.roleId'
      WHEN 'execution.peerGrantSelection' THEN NEW.value_json ->> '$.round.role.roleId'
      WHEN 'execution.remoteLaunch' THEN NEW.value_json ->> '$.permit.binding.round.role.roleId'
      WHEN 'artifacts.remoteArchive' THEN NEW.value_json ->> '$.origin.round.role.roleId'
      WHEN 'assignments.remoteDelivery' THEN NEW.value_json ->> '$.remoteSource.origin.round.role.roleId'
      WHEN 'approvals.action' THEN NEW.value_json ->> '$.binding.originalAction.round.role.roleId'
      WHEN 'budget.reservation' THEN NEW.value_json ->> '$.permit.binding.round.role.roleId'
    END AS role_id
  ) WHERE role_id IS NOT NULL ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_role_direct_update AFTER UPDATE ON current_rows
WHEN NEW.domain IN (
  'organization.role', 'organization.worker', 'occupancy.current', 'occupancy.dispatch',
  'occupancy.attempt', 'occupancy.accountBinding',
  'wakeups.wait', 'wakeups.occurrence', 'occupancy.liveResource', 'occupancy.subagent',
  'occupancy.interrupt', 'occupancy.interruptCommand', 'execution.mailIntent',
  'execution.vendorRound', 'execution.reconciliation', 'execution.peerGrantSelection',
  'execution.remoteLaunch', 'artifacts.remoteArchive', 'assignments.remoteDelivery',
  'approvals.action', 'budget.reservation'
)
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.commit_sequence, role_id FROM (
    SELECT CASE NEW.domain
      WHEN 'organization.role' THEN NEW.id
      WHEN 'organization.worker' THEN NEW.id
      WHEN 'occupancy.current' THEN NEW.id
      WHEN 'occupancy.dispatch' THEN NEW.id
      WHEN 'occupancy.attempt' THEN NEW.value_json ->> '$.binding.round.role.roleId'
      WHEN 'occupancy.accountBinding' THEN NEW.value_json ->> '$.role.roleId'
      WHEN 'wakeups.wait' THEN NEW.value_json ->> '$.role.roleId'
      WHEN 'wakeups.occurrence' THEN NEW.value_json ->> '$.role.roleId'
      WHEN 'occupancy.liveResource' THEN NEW.value_json ->> '$.resource.target.round.role.roleId'
      WHEN 'occupancy.subagent' THEN NEW.value_json ->> '$.target.round.role.roleId'
      WHEN 'occupancy.interrupt' THEN NEW.value_json ->> '$.round.role.roleId'
      WHEN 'occupancy.interruptCommand' THEN json_extract(NEW.id, '$[0]')
      WHEN 'execution.mailIntent' THEN NEW.value_json ->> '$.round.role.roleId'
      WHEN 'execution.vendorRound' THEN COALESCE(
        NEW.value_json ->> '$.round.role.roleId',
        (SELECT a.value_json ->> '$.binding.round.role.roleId' FROM current_rows a WHERE a.domain = 'occupancy.attempt' AND a.id = NEW.id)
      )
      WHEN 'execution.reconciliation' THEN NEW.value_json ->> '$.decision.round.role.roleId'
      WHEN 'execution.peerGrantSelection' THEN NEW.value_json ->> '$.round.role.roleId'
      WHEN 'execution.remoteLaunch' THEN NEW.value_json ->> '$.permit.binding.round.role.roleId'
      WHEN 'artifacts.remoteArchive' THEN NEW.value_json ->> '$.origin.round.role.roleId'
      WHEN 'assignments.remoteDelivery' THEN NEW.value_json ->> '$.remoteSource.origin.round.role.roleId'
      WHEN 'approvals.action' THEN NEW.value_json ->> '$.binding.originalAction.round.role.roleId'
      WHEN 'budget.reservation' THEN NEW.value_json ->> '$.permit.binding.round.role.roleId'
    END AS role_id
  ) WHERE role_id IS NOT NULL ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_mail_delivery_role_insert AFTER INSERT ON current_rows
WHEN NEW.domain IN ('conversations.message', 'conversations.delivery')
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.commit_sequence, d.value_json ->> '$.mail.role.roleId'
  FROM current_rows d
  WHERE d.domain = 'assignments.delivery'
    AND json_extract(d.value_json, '$.mail.messageId') = CASE
      WHEN NEW.domain = 'conversations.message' THEN NEW.id
      ELSE NEW.value_json ->> '$.messageId'
    END
    AND (d.value_json ->> '$.mail.role.roleId') IS NOT NULL
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_mail_delivery_role_update AFTER UPDATE ON current_rows
WHEN NEW.domain IN ('conversations.message', 'conversations.delivery')
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.commit_sequence, d.value_json ->> '$.mail.role.roleId'
  FROM current_rows d
  WHERE d.domain = 'assignments.delivery'
    AND json_extract(d.value_json, '$.mail.messageId') = CASE
      WHEN NEW.domain = 'conversations.message' THEN NEW.id
      ELSE NEW.value_json ->> '$.messageId'
    END
    AND (d.value_json ->> '$.mail.role.roleId') IS NOT NULL
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_role_linked_insert AFTER INSERT ON current_rows
WHEN NEW.domain IN (
  'organization.world',
  'execution.openInput', 'execution.providerRequest', 'privacy.injectionAudit',
  'occupancy.resourceTreeExit', 'occupancy.subagentStop', 'approvals.approval',
  'approvals.result', 'approvals.decision', 'artifacts.deliveryReceipt',
  'occupancy.accountStatus', 'occupancy.trust', 'devices.observation',
  'privacy.grant', 'privacy.browserIdentityGrant', 'budget.posting'
)
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.commit_sequence, role_id FROM (
    SELECT r.id AS role_id FROM current_rows r
    WHERE NEW.domain = 'organization.world' AND r.domain = 'organization.role'
    UNION ALL
    SELECT a.value_json ->> '$.binding.round.role.roleId' AS role_id FROM current_rows a
    WHERE NEW.domain IN ('execution.openInput', 'execution.providerRequest', 'privacy.injectionAudit')
      AND a.domain = 'occupancy.attempt'
      AND a.id = CASE NEW.domain
        WHEN 'execution.openInput' THEN NEW.id
        ELSE NEW.value_json ->> '$.attemptId'
      END
    UNION ALL
    SELECT a.value_json ->> '$.binding.round.role.roleId' AS role_id FROM current_rows a
    WHERE NEW.domain = 'occupancy.resourceTreeExit'
      AND a.domain = 'occupancy.attempt'
      AND (a.value_json -> '$.tree') IS NOT NULL
      AND json_array(
        a.value_json ->> '$.binding.round.sessionId',
        a.value_json ->> '$.tree.treeId',
        a.value_json ->> '$.tree.treeGeneration',
        a.value_json ->> '$.tree.launchId'
      ) = NEW.id
    UNION ALL
    SELECT s.value_json ->> '$.target.round.role.roleId' AS role_id FROM current_rows s
    WHERE NEW.domain = 'occupancy.subagentStop'
      AND s.domain = 'occupancy.subagent' AND s.id = NEW.id
    UNION ALL
    SELECT act.value_json ->> '$.binding.originalAction.round.role.roleId' AS role_id FROM current_rows act
    WHERE NEW.domain IN ('approvals.approval', 'approvals.result')
      AND act.domain = 'approvals.action'
      AND act.id = CASE NEW.domain WHEN 'approvals.approval' THEN NEW.value_json ->> '$.actionId' ELSE NEW.id END
    UNION ALL
    SELECT act.value_json ->> '$.binding.originalAction.round.role.roleId' AS role_id
    FROM current_rows ap, current_rows act
    WHERE NEW.domain = 'approvals.decision'
      AND ap.domain = 'approvals.approval' AND ap.id = NEW.value_json ->> '$.approvalId'
      AND act.domain = 'approvals.action' AND act.id = ap.value_json ->> '$.actionId'
    UNION ALL
    SELECT rd.value_json ->> '$.remoteSource.origin.round.role.roleId' AS role_id FROM current_rows rd
    WHERE NEW.domain = 'artifacts.deliveryReceipt'
      AND rd.domain = 'assignments.remoteDelivery' AND rd.id = NEW.id
    UNION ALL
    SELECT rl.value_json ->> '$.permit.binding.round.role.roleId' AS role_id FROM current_rows rl
    WHERE NEW.domain = 'budget.posting'
      AND rl.domain = 'execution.remoteLaunch' AND rl.value_json ->> '$.permit.consumptionId' = NEW.value_json ->> '$.consumptionId'
    UNION ALL
    SELECT o.id AS role_id FROM current_rows o
    WHERE NEW.domain = 'occupancy.accountStatus'
      AND o.domain = 'occupancy.current' AND o.value_json ->> '$.accountRef' = NEW.id
    UNION ALL
    SELECT b.value_json ->> '$.role.roleId' AS role_id FROM current_rows b
    WHERE NEW.domain = 'occupancy.accountStatus'
      AND b.domain = 'occupancy.accountBinding' AND b.value_json ->> '$.selection.accountRef' = NEW.id
    UNION ALL
    SELECT o.id AS role_id FROM current_rows o
    WHERE NEW.domain IN ('occupancy.trust', 'devices.observation', 'privacy.grant', 'privacy.browserIdentityGrant')
      AND o.domain = 'occupancy.current' AND (o.value_json ->> '$.attemptId') IS NOT NULL
  ) WHERE role_id IS NOT NULL ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_role_linked_update AFTER UPDATE ON current_rows
WHEN NEW.domain IN (
  'organization.world',
  'execution.openInput', 'execution.providerRequest', 'privacy.injectionAudit',
  'occupancy.resourceTreeExit', 'occupancy.subagentStop', 'approvals.approval',
  'approvals.result', 'approvals.decision', 'artifacts.deliveryReceipt',
  'occupancy.accountStatus', 'occupancy.trust', 'devices.observation',
  'privacy.grant', 'privacy.browserIdentityGrant', 'budget.posting'
)
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.commit_sequence, role_id FROM (
    SELECT r.id AS role_id FROM current_rows r
    WHERE NEW.domain = 'organization.world' AND r.domain = 'organization.role'
    UNION ALL
    SELECT a.value_json ->> '$.binding.round.role.roleId' AS role_id FROM current_rows a
    WHERE NEW.domain IN ('execution.openInput', 'execution.providerRequest', 'privacy.injectionAudit')
      AND a.domain = 'occupancy.attempt'
      AND a.id = CASE NEW.domain
        WHEN 'execution.openInput' THEN NEW.id
        ELSE NEW.value_json ->> '$.attemptId'
      END
    UNION ALL
    SELECT a.value_json ->> '$.binding.round.role.roleId' AS role_id FROM current_rows a
    WHERE NEW.domain = 'occupancy.resourceTreeExit'
      AND a.domain = 'occupancy.attempt'
      AND (a.value_json -> '$.tree') IS NOT NULL
      AND json_array(
        a.value_json ->> '$.binding.round.sessionId',
        a.value_json ->> '$.tree.treeId',
        a.value_json ->> '$.tree.treeGeneration',
        a.value_json ->> '$.tree.launchId'
      ) = NEW.id
    UNION ALL
    SELECT s.value_json ->> '$.target.round.role.roleId' AS role_id FROM current_rows s
    WHERE NEW.domain = 'occupancy.subagentStop'
      AND s.domain = 'occupancy.subagent' AND s.id = NEW.id
    UNION ALL
    SELECT act.value_json ->> '$.binding.originalAction.round.role.roleId' AS role_id FROM current_rows act
    WHERE NEW.domain IN ('approvals.approval', 'approvals.result')
      AND act.domain = 'approvals.action'
      AND act.id = CASE NEW.domain WHEN 'approvals.approval' THEN NEW.value_json ->> '$.actionId' ELSE NEW.id END
    UNION ALL
    SELECT act.value_json ->> '$.binding.originalAction.round.role.roleId' AS role_id
    FROM current_rows ap, current_rows act
    WHERE NEW.domain = 'approvals.decision'
      AND ap.domain = 'approvals.approval' AND ap.id = NEW.value_json ->> '$.approvalId'
      AND act.domain = 'approvals.action' AND act.id = ap.value_json ->> '$.actionId'
    UNION ALL
    SELECT rd.value_json ->> '$.remoteSource.origin.round.role.roleId' AS role_id FROM current_rows rd
    WHERE NEW.domain = 'artifacts.deliveryReceipt'
      AND rd.domain = 'assignments.remoteDelivery' AND rd.id = NEW.id
    UNION ALL
    SELECT rl.value_json ->> '$.permit.binding.round.role.roleId' AS role_id FROM current_rows rl
    WHERE NEW.domain = 'budget.posting'
      AND rl.domain = 'execution.remoteLaunch' AND rl.value_json ->> '$.permit.consumptionId' = NEW.value_json ->> '$.consumptionId'
    UNION ALL
    SELECT o.id AS role_id FROM current_rows o
    WHERE NEW.domain = 'occupancy.accountStatus'
      AND o.domain = 'occupancy.current' AND o.value_json ->> '$.accountRef' = NEW.id
    UNION ALL
    SELECT b.value_json ->> '$.role.roleId' AS role_id FROM current_rows b
    WHERE NEW.domain = 'occupancy.accountStatus'
      AND b.domain = 'occupancy.accountBinding' AND b.value_json ->> '$.selection.accountRef' = NEW.id
    UNION ALL
    SELECT o.id AS role_id FROM current_rows o
    WHERE NEW.domain IN ('occupancy.trust', 'devices.observation', 'privacy.grant', 'privacy.browserIdentityGrant')
      AND o.domain = 'occupancy.current' AND (o.value_json ->> '$.attemptId') IS NOT NULL
  ) WHERE role_id IS NOT NULL ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_pending_source_insert AFTER INSERT ON memory_pending_sources
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.created_commit_sequence, role_id FROM (
    SELECT NEW.role_id AS role_id WHERE NEW.role_id IS NOT NULL
    UNION ALL
    SELECT substr(NEW.conversation_id, 7) AS role_id WHERE NEW.conversation_id LIKE 'owner/%'
    UNION ALL
    SELECT r.id AS role_id FROM current_rows r WHERE NEW.role_id IS NULL AND r.domain = 'organization.role'
    UNION ALL
    SELECT pbr.author_json ->> '$.subjectId' AS role_id FROM memory_pending_blind_replies pbr
    WHERE NEW.category = 'blindReply' AND NEW.conversation_id IS NOT NULL
      AND pbr.conversation_id = NEW.conversation_id AND pbr.reply_id = (NEW.payload_json ->> '$.replyId')
      AND pbr.author_json ->> '$.kind' = 'role'
    UNION ALL
    SELECT pbr.collector_json ->> '$.subjectId' AS role_id FROM memory_pending_blind_replies pbr
    WHERE NEW.category = 'blindReply' AND NEW.conversation_id IS NOT NULL
      AND pbr.conversation_id = NEW.conversation_id AND pbr.reply_id = (NEW.payload_json ->> '$.replyId')
      AND pbr.collector_json ->> '$.kind' = 'role'
    UNION ALL
    SELECT m.value_json ->> '$.sender.subjectId' AS role_id FROM current_rows m
    WHERE NEW.message_id IS NOT NULL AND m.domain = 'conversations.message' AND m.id = NEW.message_id
      AND m.value_json ->> '$.sender.kind' = 'role'
    UNION ALL
    SELECT rec.value ->> '$.roleId' AS role_id
    FROM current_rows m CROSS JOIN json_each(m.value_json, '$.recipients') rec
    WHERE NEW.message_id IS NOT NULL AND m.domain = 'conversations.message' AND m.id = NEW.message_id
      AND json_type(m.value_json, '$.recipients') = 'array'
    UNION ALL
    SELECT NEW.payload_json ->> '$.sender.subjectId' AS role_id
    WHERE NEW.payload_json ->> '$.sender.kind' = 'role'
    UNION ALL
    SELECT rec.value ->> '$.roleId' AS role_id FROM json_each(NEW.payload_json, '$.recipients') rec
    WHERE json_type(NEW.payload_json, '$.recipients') = 'array'
    UNION ALL
    SELECT ara.role_id AS role_id FROM activity_role_assignments ara
    WHERE NEW.category IN ('assignment', 'delivery') AND ara.assignment_id = CASE
      WHEN NEW.category = 'assignment' THEN NEW.source_id
      ELSE (SELECT d.value_json ->> '$.assignmentId' FROM current_rows d WHERE d.domain = 'assignments.delivery' AND d.id = NEW.source_id)
    END
    UNION ALL
    SELECT a.value_json ->> '$.origin.role.roleId' AS role_id FROM current_rows a
    WHERE NEW.category IN ('assignment', 'delivery') AND a.domain = 'assignments.assignment' AND a.id = CASE
      WHEN NEW.category = 'assignment' THEN NEW.source_id
      ELSE (SELECT d.value_json ->> '$.assignmentId' FROM current_rows d WHERE d.domain = 'assignments.delivery' AND d.id = NEW.source_id)
    END
    UNION ALL
    SELECT a.value_json ->> '$.offeredTo.roleId' AS role_id FROM current_rows a
    WHERE NEW.category IN ('assignment', 'delivery') AND a.domain = 'assignments.assignment' AND a.id = CASE
      WHEN NEW.category = 'assignment' THEN NEW.source_id
      ELSE (SELECT d.value_json ->> '$.assignmentId' FROM current_rows d WHERE d.domain = 'assignments.delivery' AND d.id = NEW.source_id)
    END
    UNION ALL
    SELECT st.value_json ->> '$.assignee.roleId' AS role_id FROM current_rows st
    WHERE NEW.category IN ('assignment', 'delivery') AND st.domain = 'assignments.state' AND st.id = CASE
      WHEN NEW.category = 'assignment' THEN NEW.source_id
      ELSE (SELECT d.value_json ->> '$.assignmentId' FROM current_rows d WHERE d.domain = 'assignments.delivery' AND d.id = NEW.source_id)
    END
  ) WHERE role_id IS NOT NULL ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_reconciled_original_insert AFTER INSERT ON current_rows
WHEN NEW.domain = 'memory.original'
  AND EXISTS (SELECT 1 FROM memory_pending_sources p WHERE p.record_id = NEW.id)
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  SELECT NEW.commit_sequence, role_id FROM (
    SELECT NEW.value_json ->> '$.role.roleId' AS role_id
    UNION ALL
    SELECT NEW.value_json ->> '$.round.role.roleId' AS role_id
    UNION ALL
    SELECT p.role_id AS role_id FROM memory_pending_sources p WHERE p.record_id = NEW.id AND p.role_id IS NOT NULL
    UNION ALL
    SELECT substr(p.conversation_id, 7) AS role_id FROM memory_pending_sources p
    WHERE p.record_id = NEW.id AND p.conversation_id LIKE 'owner/%'
    UNION ALL
    SELECT r.id AS role_id FROM memory_pending_sources p CROSS JOIN current_rows r
    WHERE p.record_id = NEW.id AND p.role_id IS NULL AND r.domain = 'organization.role'
    UNION ALL
    SELECT m.value_json ->> '$.sender.subjectId' AS role_id
    FROM memory_pending_sources p CROSS JOIN current_rows m
    WHERE p.record_id = NEW.id AND p.message_id IS NOT NULL AND m.domain = 'conversations.message' AND m.id = p.message_id
      AND m.value_json ->> '$.sender.kind' = 'role'
    UNION ALL
    SELECT rec.value ->> '$.roleId' AS role_id
    FROM memory_pending_sources p CROSS JOIN current_rows m CROSS JOIN json_each(m.value_json, '$.recipients') rec
    WHERE p.record_id = NEW.id AND p.message_id IS NOT NULL AND m.domain = 'conversations.message' AND m.id = p.message_id
      AND json_type(m.value_json, '$.recipients') = 'array'
    UNION ALL
    SELECT p.payload_json ->> '$.sender.subjectId' AS role_id FROM memory_pending_sources p
    WHERE p.record_id = NEW.id AND p.payload_json ->> '$.sender.kind' = 'role'
    UNION ALL
    SELECT rec.value ->> '$.roleId' AS role_id
    FROM memory_pending_sources p CROSS JOIN json_each(p.payload_json, '$.recipients') rec
    WHERE p.record_id = NEW.id AND json_type(p.payload_json, '$.recipients') = 'array'
    UNION ALL
    SELECT ara.role_id AS role_id FROM memory_pending_sources p CROSS JOIN activity_role_assignments ara
    WHERE p.record_id = NEW.id AND p.category IN ('assignment', 'delivery') AND ara.assignment_id = CASE
      WHEN p.category = 'assignment' THEN p.source_id
      ELSE (SELECT d.value_json ->> '$.assignmentId' FROM current_rows d WHERE d.domain = 'assignments.delivery' AND d.id = p.source_id)
    END
    UNION ALL
    SELECT a.value_json ->> '$.origin.role.roleId' AS role_id
    FROM memory_pending_sources p CROSS JOIN current_rows a
    WHERE p.record_id = NEW.id AND p.category IN ('assignment', 'delivery')
      AND a.domain = 'assignments.assignment' AND a.id = CASE
        WHEN p.category = 'assignment' THEN p.source_id
        ELSE (SELECT d.value_json ->> '$.assignmentId' FROM current_rows d WHERE d.domain = 'assignments.delivery' AND d.id = p.source_id)
      END
    UNION ALL
    SELECT a.value_json ->> '$.offeredTo.roleId' AS role_id
    FROM memory_pending_sources p CROSS JOIN current_rows a
    WHERE p.record_id = NEW.id AND p.category IN ('assignment', 'delivery')
      AND a.domain = 'assignments.assignment' AND a.id = CASE
        WHEN p.category = 'assignment' THEN p.source_id
        ELSE (SELECT d.value_json ->> '$.assignmentId' FROM current_rows d WHERE d.domain = 'assignments.delivery' AND d.id = p.source_id)
      END
    UNION ALL
    SELECT st.value_json ->> '$.assignee.roleId' AS role_id
    FROM memory_pending_sources p CROSS JOIN current_rows st
    WHERE p.record_id = NEW.id AND p.category IN ('assignment', 'delivery')
      AND st.domain = 'assignments.state' AND st.id = CASE
        WHEN p.category = 'assignment' THEN p.source_id
        ELSE (SELECT d.value_json ->> '$.assignmentId' FROM current_rows d WHERE d.domain = 'assignments.delivery' AND d.id = p.source_id)
      END
  ) WHERE role_id IS NOT NULL ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_reconciled_entry_insert AFTER INSERT ON memory_entries
WHEN NEW.published_commit_sequence > NEW.created_commit_sequence
  AND NEW.role_id IS NOT NULL
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  VALUES (NEW.published_commit_sequence, NEW.role_id)
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER activity_reconciled_entry_role_insert AFTER INSERT ON memory_entry_roles
WHEN NEW.published_commit_sequence > NEW.created_commit_sequence
BEGIN
  INSERT INTO activity_role_changes(commit_sequence, role_id)
  VALUES (NEW.published_commit_sequence, NEW.role_id)
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER chat_delivery_fact_insert AFTER INSERT ON memory_fact_ordinals
WHEN NEW.fact_domain = 'conversations.delivery'
BEGIN
  UPDATE memory_entries
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'message'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = (
      SELECT cr.value_json ->> '$.messageId'
      FROM current_rows cr
      WHERE cr.domain = 'conversations.delivery' AND cr.id = NEW.fact_key
        AND NOT EXISTS (
          SELECT 1 FROM current_rows m0
          WHERE m0.domain = 'conversations.message' AND m0.id = cr.value_json ->> '$.messageId'
            AND m0.commit_sequence = NEW.commit_sequence AND m0.version = 1
        )
    )
    AND published_commit_sequence < NEW.commit_sequence
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal))
    AND NOT EXISTS (
      SELECT 1 FROM memory_message_completions mc
      WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
        AND mc.message_id = entry_key
    );

  UPDATE memory_entry_roles
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'message'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = (
      SELECT cr.value_json ->> '$.messageId'
      FROM current_rows cr
      WHERE cr.domain = 'conversations.delivery' AND cr.id = NEW.fact_key
        AND NOT EXISTS (
          SELECT 1 FROM current_rows m0
          WHERE m0.domain = 'conversations.message' AND m0.id = cr.value_json ->> '$.messageId'
            AND m0.commit_sequence = NEW.commit_sequence AND m0.version = 1
        )
    )
    AND published_commit_sequence < NEW.commit_sequence
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal))
    AND NOT EXISTS (
      SELECT 1 FROM memory_message_completions mc
      WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
        AND mc.message_id = entry_key
    );

  UPDATE memory_entries
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND published_commit_sequence < NEW.commit_sequence
    AND entry_key = COALESCE(
      (
        SELECT json_array(r.value_json ->> '$.conversationId', r.value_json ->> '$.replyId')
        FROM current_rows d CROSS JOIN current_rows r ON r.domain = 'conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId' = d.value_json ->> '$.messageId'
        WHERE d.domain = 'conversations.delivery' AND d.id = NEW.fact_key
          AND NOT EXISTS (
            SELECT 1 FROM current_rows m0
            WHERE m0.domain = 'conversations.message' AND m0.id = d.value_json ->> '$.messageId'
              AND m0.commit_sequence = NEW.commit_sequence AND m0.version = 1
          )
          AND NOT EXISTS (
            SELECT 1 FROM memory_message_completions mc
            WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
              AND mc.message_id = d.value_json ->> '$.messageId'
          )
        LIMIT 1
      ),
      (
        SELECT json_array(mm.reply_conversation_id, mm.reply_id)
        FROM current_rows d CROSS JOIN memory_message_map mm ON mm.message_id = d.value_json ->> '$.messageId'
        WHERE d.domain = 'conversations.delivery' AND d.id = NEW.fact_key AND mm.reply_conversation_id IS NOT NULL AND mm.reply_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM current_rows m0
            WHERE m0.domain = 'conversations.message' AND m0.id = d.value_json ->> '$.messageId'
              AND m0.commit_sequence = NEW.commit_sequence AND m0.version = 1
          )
          AND NOT EXISTS (
            SELECT 1 FROM memory_message_completions mc
            WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
              AND mc.message_id = d.value_json ->> '$.messageId'
          )
        LIMIT 1
      )
    )
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));

  UPDATE memory_entry_roles
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND published_commit_sequence < NEW.commit_sequence
    AND entry_key = COALESCE(
      (
        SELECT json_array(r.value_json ->> '$.conversationId', r.value_json ->> '$.replyId')
        FROM current_rows d CROSS JOIN current_rows r ON r.domain = 'conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId' = d.value_json ->> '$.messageId'
        WHERE d.domain = 'conversations.delivery' AND d.id = NEW.fact_key
          AND NOT EXISTS (
            SELECT 1 FROM current_rows m0
            WHERE m0.domain = 'conversations.message' AND m0.id = d.value_json ->> '$.messageId'
              AND m0.commit_sequence = NEW.commit_sequence AND m0.version = 1
          )
          AND NOT EXISTS (
            SELECT 1 FROM memory_message_completions mc
            WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
              AND mc.message_id = d.value_json ->> '$.messageId'
          )
        LIMIT 1
      ),
      (
        SELECT json_array(mm.reply_conversation_id, mm.reply_id)
        FROM current_rows d CROSS JOIN memory_message_map mm ON mm.message_id = d.value_json ->> '$.messageId'
        WHERE d.domain = 'conversations.delivery' AND d.id = NEW.fact_key AND mm.reply_conversation_id IS NOT NULL AND mm.reply_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM current_rows m0
            WHERE m0.domain = 'conversations.message' AND m0.id = d.value_json ->> '$.messageId'
              AND m0.commit_sequence = NEW.commit_sequence AND m0.version = 1
          )
          AND NOT EXISTS (
            SELECT 1 FROM memory_message_completions mc
            WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
              AND mc.message_id = d.value_json ->> '$.messageId'
          )
        LIMIT 1
      )
    )
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));
END;

CREATE TRIGGER chat_delivery_fact_update AFTER UPDATE ON memory_fact_ordinals
WHEN NEW.fact_domain = 'conversations.delivery'
  AND (NEW.commit_sequence > OLD.commit_sequence OR (NEW.commit_sequence = OLD.commit_sequence AND NEW.ordinal > OLD.ordinal))
BEGIN
  UPDATE memory_entries
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'message'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = (SELECT cr.value_json ->> '$.messageId' FROM current_rows cr WHERE cr.domain = 'conversations.delivery' AND cr.id = NEW.fact_key)
    AND NOT EXISTS (
      SELECT 1 FROM memory_message_completions mc
      WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
        AND mc.message_id = entry_key
    )
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));

  UPDATE memory_entry_roles
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'message'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = (SELECT cr.value_json ->> '$.messageId' FROM current_rows cr WHERE cr.domain = 'conversations.delivery' AND cr.id = NEW.fact_key)
    AND NOT EXISTS (
      SELECT 1 FROM memory_message_completions mc
      WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
        AND mc.message_id = entry_key
    )
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));

  UPDATE memory_entries
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = COALESCE(
      (
        SELECT json_array(r.value_json ->> '$.conversationId', r.value_json ->> '$.replyId')
        FROM current_rows d CROSS JOIN current_rows r ON r.domain = 'conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId' = d.value_json ->> '$.messageId'
        WHERE d.domain = 'conversations.delivery' AND d.id = NEW.fact_key
          AND NOT EXISTS (
            SELECT 1 FROM memory_message_completions mc
            WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
              AND mc.message_id = d.value_json ->> '$.messageId'
          )
        LIMIT 1
      ),
      (
        SELECT json_array(mm.reply_conversation_id, mm.reply_id)
        FROM current_rows d CROSS JOIN memory_message_map mm ON mm.message_id = d.value_json ->> '$.messageId'
        WHERE d.domain = 'conversations.delivery' AND d.id = NEW.fact_key AND mm.reply_conversation_id IS NOT NULL AND mm.reply_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM memory_message_completions mc
            WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
              AND mc.message_id = d.value_json ->> '$.messageId'
          )
        LIMIT 1
      )
    )
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));

  UPDATE memory_entry_roles
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = COALESCE(
      (
        SELECT json_array(r.value_json ->> '$.conversationId', r.value_json ->> '$.replyId')
        FROM current_rows d CROSS JOIN current_rows r ON r.domain = 'conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId' = d.value_json ->> '$.messageId'
        WHERE d.domain = 'conversations.delivery' AND d.id = NEW.fact_key
          AND NOT EXISTS (
            SELECT 1 FROM memory_message_completions mc
            WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
              AND mc.message_id = d.value_json ->> '$.messageId'
          )
        LIMIT 1
      ),
      (
        SELECT json_array(mm.reply_conversation_id, mm.reply_id)
        FROM current_rows d CROSS JOIN memory_message_map mm ON mm.message_id = d.value_json ->> '$.messageId'
        WHERE d.domain = 'conversations.delivery' AND d.id = NEW.fact_key AND mm.reply_conversation_id IS NOT NULL AND mm.reply_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM memory_message_completions mc
            WHERE mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
              AND mc.message_id = d.value_json ->> '$.messageId'
          )
        LIMIT 1
      )
    )
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));
END;

CREATE TRIGGER chat_reveal_fact_insert AFTER INSERT ON memory_fact_ordinals
WHEN NEW.fact_domain = 'conversations.revealDelivery'
  AND NOT EXISTS (
    SELECT 1 FROM current_rows r
    JOIN memory_message_completions mc
      ON mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
     AND mc.message_id = r.value_json ->> '$.mail.messageId'
    WHERE r.domain = 'conversations.revealDelivery' AND r.id = NEW.fact_key
  )
BEGIN
  UPDATE memory_entries
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = (SELECT json_array(cr.value_json ->> '$.conversationId', cr.value_json ->> '$.replyId')
      FROM current_rows cr WHERE cr.domain = 'conversations.revealDelivery' AND cr.id = NEW.fact_key)
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));

  UPDATE memory_entry_roles
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = (SELECT json_array(cr.value_json ->> '$.conversationId', cr.value_json ->> '$.replyId')
      FROM current_rows cr WHERE cr.domain = 'conversations.revealDelivery' AND cr.id = NEW.fact_key)
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));
END;

CREATE TRIGGER chat_reveal_fact_update AFTER UPDATE ON memory_fact_ordinals
WHEN NEW.fact_domain = 'conversations.revealDelivery'
  AND (NEW.commit_sequence > OLD.commit_sequence OR (NEW.commit_sequence = OLD.commit_sequence AND NEW.ordinal > OLD.ordinal))
  AND NOT EXISTS (
    SELECT 1 FROM current_rows r
    JOIN memory_message_completions mc
      ON mc.world_id = (SELECT world_id FROM world_state LIMIT 1)
     AND mc.message_id = r.value_json ->> '$.mail.messageId'
    WHERE r.domain = 'conversations.revealDelivery' AND r.id = NEW.fact_key
  )
BEGIN
  UPDATE memory_entries
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = (SELECT json_array(cr.value_json ->> '$.conversationId', cr.value_json ->> '$.replyId')
      FROM current_rows cr WHERE cr.domain = 'conversations.revealDelivery' AND cr.id = NEW.fact_key)
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));

  UPDATE memory_entry_roles
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply'
    AND world_id = (SELECT world_id FROM world_state LIMIT 1)
    AND entry_key = (SELECT json_array(cr.value_json ->> '$.conversationId', cr.value_json ->> '$.replyId')
      FROM current_rows cr WHERE cr.domain = 'conversations.revealDelivery' AND cr.id = NEW.fact_key)
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));
END;

CREATE TRIGGER chat_reconciled_reveal_entry_insert AFTER INSERT ON memory_entries
WHEN NEW.category = 'message' AND NEW.published_commit_sequence > NEW.created_commit_sequence
BEGIN
  UPDATE memory_entries
  SET updated_commit_sequence = NEW.published_commit_sequence, updated_ordinal = NEW.published_ordinal
  WHERE category = 'blindReply'
    AND world_id = NEW.world_id
    AND entry_key = (
      SELECT json_array(mm.reply_conversation_id, mm.reply_id)
      FROM memory_message_map mm
      WHERE mm.message_id = NEW.entry_key AND mm.reply_conversation_id IS NOT NULL AND mm.reply_id IS NOT NULL
    )
    AND (updated_commit_sequence < NEW.published_commit_sequence
      OR (updated_commit_sequence = NEW.published_commit_sequence AND updated_ordinal < NEW.published_ordinal));

  UPDATE memory_entry_roles
  SET updated_commit_sequence = NEW.published_commit_sequence, updated_ordinal = NEW.published_ordinal
  WHERE category = 'blindReply'
    AND world_id = NEW.world_id
    AND entry_key = (
      SELECT json_array(mm.reply_conversation_id, mm.reply_id)
      FROM memory_message_map mm
      WHERE mm.message_id = NEW.entry_key AND mm.reply_conversation_id IS NOT NULL AND mm.reply_id IS NOT NULL
    )
    AND (updated_commit_sequence < NEW.published_commit_sequence
      OR (updated_commit_sequence = NEW.published_commit_sequence AND updated_ordinal < NEW.published_ordinal));
END;

CREATE TRIGGER chat_message_completion_insert AFTER INSERT ON memory_message_completions
BEGIN
  UPDATE memory_entries
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'message' AND world_id = NEW.world_id AND entry_key = NEW.message_id
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));

  UPDATE memory_entry_roles
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'message' AND world_id = NEW.world_id AND entry_key = NEW.message_id
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));

  UPDATE memory_entries
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply' AND world_id = NEW.world_id
    AND entry_key = COALESCE(
      (
        SELECT json_array(r.value_json ->> '$.conversationId', r.value_json ->> '$.replyId')
        FROM current_rows r
        WHERE r.domain = 'conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId' = NEW.message_id
        LIMIT 1
      ),
      (
        SELECT json_array(mm.reply_conversation_id, mm.reply_id)
        FROM memory_message_map mm
        WHERE mm.message_id = NEW.message_id AND mm.reply_conversation_id IS NOT NULL AND mm.reply_id IS NOT NULL
        LIMIT 1
      )
    )
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));

  UPDATE memory_entry_roles
  SET updated_commit_sequence = NEW.commit_sequence, updated_ordinal = NEW.ordinal
  WHERE category = 'blindReply' AND world_id = NEW.world_id
    AND entry_key = COALESCE(
      (
        SELECT json_array(r.value_json ->> '$.conversationId', r.value_json ->> '$.replyId')
        FROM current_rows r
        WHERE r.domain = 'conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId' = NEW.message_id
        LIMIT 1
      ),
      (
        SELECT json_array(mm.reply_conversation_id, mm.reply_id)
        FROM memory_message_map mm
        WHERE mm.message_id = NEW.message_id AND mm.reply_conversation_id IS NOT NULL AND mm.reply_id IS NOT NULL
        LIMIT 1
      )
    )
    AND (updated_commit_sequence < NEW.commit_sequence OR (updated_commit_sequence = NEW.commit_sequence AND updated_ordinal < NEW.ordinal));
END;

CREATE TRIGGER chat_round_fact_insert AFTER INSERT ON memory_fact_ordinals
WHEN NEW.fact_domain IN ('occupancy.attempt', 'execution.finalEvidence', 'execution.mailSource', 'execution.toolProgress')
BEGIN
  INSERT INTO chat_round_changes(world_id, role_id, attempt_id, domain, row_id, commit_sequence, ordinal)
  SELECT
    COALESCE(
      CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.role.worldId' ELSE cr.value_json ->> '$.round.role.worldId' END,
      (SELECT world_id FROM world_state LIMIT 1)
    ),
    CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.role.roleId' ELSE cr.value_json ->> '$.round.role.roleId' END,
    CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.attemptId' ELSE cr.value_json ->> '$.round.attemptId' END,
    cr.domain,
    cr.id,
    NEW.commit_sequence,
    NEW.ordinal
  FROM current_rows cr
  WHERE cr.domain = NEW.fact_domain
    AND cr.id = NEW.fact_key
    AND (CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.role.roleId' ELSE cr.value_json ->> '$.round.role.roleId' END) IS NOT NULL
    AND (CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.attemptId' ELSE cr.value_json ->> '$.round.attemptId' END) IS NOT NULL
  UNION ALL
  SELECT
    COALESCE(cr.value_json ->> '$.round.role.worldId', (SELECT world_id FROM world_state LIMIT 1)),
    cr.value_json ->> '$.round.role.roleId',
    cr.value_json ->> '$.round.attemptId',
    cr.domain,
    cr.id,
    NEW.commit_sequence,
    NEW.ordinal
  FROM current_rows cr
  WHERE NEW.fact_domain = 'execution.finalEvidence'
    AND cr.domain = 'execution.finalEvidence'
    AND json_valid(NEW.fact_key)
    AND json_type(NEW.fact_key) = 'array'
    AND json_array_length(NEW.fact_key) = 2
    AND cr.id = (NEW.fact_key ->> '$[1]')
    AND (cr.value_json ->> '$.round.attemptId') = (NEW.fact_key ->> '$[0]')
    AND (cr.value_json ->> '$.round.role.roleId') IS NOT NULL
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER chat_round_fact_update AFTER UPDATE ON memory_fact_ordinals
WHEN NEW.fact_domain IN ('occupancy.attempt', 'execution.finalEvidence', 'execution.mailSource', 'execution.toolProgress')
BEGIN
  INSERT INTO chat_round_changes(world_id, role_id, attempt_id, domain, row_id, commit_sequence, ordinal)
  SELECT
    COALESCE(
      CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.role.worldId' ELSE cr.value_json ->> '$.round.role.worldId' END,
      (SELECT world_id FROM world_state LIMIT 1)
    ),
    CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.role.roleId' ELSE cr.value_json ->> '$.round.role.roleId' END,
    CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.attemptId' ELSE cr.value_json ->> '$.round.attemptId' END,
    cr.domain,
    cr.id,
    NEW.commit_sequence,
    NEW.ordinal
  FROM current_rows cr
  WHERE cr.domain = NEW.fact_domain
    AND cr.id = NEW.fact_key
    AND (CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.role.roleId' ELSE cr.value_json ->> '$.round.role.roleId' END) IS NOT NULL
    AND (CASE WHEN cr.domain = 'occupancy.attempt' THEN cr.value_json ->> '$.binding.round.attemptId' ELSE cr.value_json ->> '$.round.attemptId' END) IS NOT NULL
  UNION ALL
  SELECT
    COALESCE(cr.value_json ->> '$.round.role.worldId', (SELECT world_id FROM world_state LIMIT 1)),
    cr.value_json ->> '$.round.role.roleId',
    cr.value_json ->> '$.round.attemptId',
    cr.domain,
    cr.id,
    NEW.commit_sequence,
    NEW.ordinal
  FROM current_rows cr
  WHERE NEW.fact_domain = 'execution.finalEvidence'
    AND cr.domain = 'execution.finalEvidence'
    AND json_valid(NEW.fact_key)
    AND json_type(NEW.fact_key) = 'array'
    AND json_array_length(NEW.fact_key) = 2
    AND cr.id = (NEW.fact_key ->> '$[1]')
    AND (cr.value_json ->> '$.round.attemptId') = (NEW.fact_key ->> '$[0]')
    AND (cr.value_json ->> '$.round.role.roleId') IS NOT NULL
  ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER chat_round_original_insert AFTER INSERT ON current_rows
WHEN NEW.domain = 'memory.original'
  AND (NEW.value_json ->> '$.round.role.roleId') IS NOT NULL
  AND (NEW.value_json ->> '$.round.attemptId') IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM chat_round_changes c
    WHERE c.attempt_id = NEW.value_json ->> '$.round.attemptId' AND c.commit_sequence = NEW.commit_sequence
  )
BEGIN
  INSERT INTO chat_round_changes(world_id, role_id, attempt_id, domain, row_id, commit_sequence, ordinal)
  VALUES (
    COALESCE(NEW.value_json ->> '$.round.role.worldId', (SELECT world_id FROM world_state LIMIT 1)),
    NEW.value_json ->> '$.round.role.roleId',
    NEW.value_json ->> '$.round.attemptId',
    NEW.domain,
    NEW.id,
    NEW.commit_sequence,
    COALESCE((SELECT MAX(ordinal) + 1 FROM memory_fact_ordinals WHERE commit_sequence = NEW.commit_sequence), 0)
  )
  ON CONFLICT DO NOTHING;
END;

-- Letter completion reviews. A transaction that adds or releases a letter's dependency registers its message;
-- a later world write transaction rechecks each registered letter and deletes the processed ones.
CREATE TABLE mail_completion_reviews (
  message_id TEXT NOT NULL PRIMARY KEY
) STRICT;

CREATE INDEX mail_peer_letter_message ON current_rows(value_json ->> '$.messageId')
  WHERE domain = 'devices.peerLetter';
CREATE INDEX mail_peer_sent_message ON current_rows(value_json ->> '$.messageId')
  WHERE domain = 'devices.peerSentLetter';

-- A letter enters review when it is sent only if no recipient in this world has to consume it: it has no local
-- recipient (a letter to the owner, a notice, a letter only to other machines), or it is a dispatch origin whose
-- offered worker is not a local recipient (an open offer files the dispatcher's own copy, which no round takes).
-- Any other letter enters review when a recipient consumes it. A dispatch writes its assignment before the letter.
CREATE TRIGGER mail_review_sent AFTER INSERT ON current_rows
WHEN NEW.domain = 'conversations.message' AND NOT EXISTS (
  SELECT 1 FROM json_each(NEW.value_json, '$.recipients') r JOIN world_state w
    ON (r.value ->> '$.deviceId', r.value ->> '$.instanceId', r.value ->> '$.worldId') = (w.device_id, w.instance_id, w.world_id)
  LEFT JOIN current_rows a ON a.domain = 'assignments.assignment' AND a.id = NEW.value_json ->> '$.causeId'
    AND a.value_json ->> '$.origin.messageId' = NEW.id
  WHERE a.id IS NULL OR ((r.value ->> '$.roleId') = (a.value_json ->> '$.offeredTo.roleId')
    AND (a.value_json ->> '$.offeredTo.deviceId', a.value_json ->> '$.offeredTo.instanceId', a.value_json ->> '$.offeredTo.worldId')
      = (w.device_id, w.instance_id, w.world_id)))
BEGIN
  INSERT INTO mail_completion_reviews(message_id) VALUES (NEW.id) ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER mail_review_consumed_insert AFTER INSERT ON current_rows
WHEN (NEW.domain = 'conversations.delivery' AND NEW.value_json ->> '$.status' = 'consumed')
  OR (NEW.domain = 'conversations.roundDelivery' AND NEW.value_json ->> '$.state' = 'consumed')
BEGIN
  INSERT INTO mail_completion_reviews(message_id) VALUES (json_extract(NEW.id, '$[0]')) ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER mail_review_consumed_update AFTER UPDATE ON current_rows
WHEN (NEW.domain = 'conversations.delivery' AND NEW.value_json ->> '$.status' = 'consumed')
  OR (NEW.domain = 'conversations.roundDelivery' AND NEW.value_json ->> '$.state' = 'consumed')
BEGIN
  INSERT INTO mail_completion_reviews(message_id) VALUES (json_extract(NEW.id, '$[0]')) ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER mail_review_published AFTER DELETE ON memory_pending_sources
WHEN OLD.message_id IS NOT NULL
BEGIN
  INSERT INTO mail_completion_reviews(message_id) VALUES (OLD.message_id) ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER mail_review_peer_letter AFTER UPDATE ON current_rows
WHEN NEW.domain = 'devices.peerLetter' AND NEW.value_json ->> '$.completedPosition' IS NULL
BEGIN
  INSERT INTO mail_completion_reviews(message_id) VALUES (NEW.value_json ->> '$.messageId') ON CONFLICT DO NOTHING;
END;

CREATE TRIGGER mail_review_peer_send AFTER UPDATE ON current_rows
WHEN NEW.domain = 'devices.peerSendState'
  AND (NEW.value_json ->> '$.status' = 'cancelled' OR NEW.value_json ->> '$.completedPosition' IS NOT NULL)
BEGIN
  INSERT INTO mail_completion_reviews(message_id)
  SELECT value_json ->> '$.messageId' FROM current_rows WHERE domain = 'devices.peerSentLetter' AND id = NEW.id
  ON CONFLICT DO NOTHING;
END;

PRAGMA user_version = 24;
