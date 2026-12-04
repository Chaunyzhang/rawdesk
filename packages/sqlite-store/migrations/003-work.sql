-- Contracts validate row values. SQLite binds row identities, the fields
-- used by unique indexes and references that occur twice in the same row.
ALTER TABLE current_rows ADD COLUMN work_row_valid INTEGER GENERATED ALWAYS AS (
  CASE domain
    WHEN 'organization.worker' THEN id = value_json ->> '$.role.roleId' AND version = value_json ->> '$.version'
    WHEN 'occupancy.dispatch' THEN id = value_json ->> '$.role.roleId' AND version = value_json ->> '$.version'
    WHEN 'session.token' THEN id = value_json ->> '$.tokenDigest'
    WHEN 'assignments.assignment' THEN id = value_json ->> '$.assignmentId'
    WHEN 'assignments.claim' THEN id = value_json ->> '$.assignmentId'
      AND ((value_json -> '$.claimant.round') IS NULL OR
        (value_json ->> '$.claimant.role.deviceId', value_json ->> '$.claimant.role.instanceId',
         value_json ->> '$.claimant.role.companyId', value_json ->> '$.claimant.role.roleId', value_json ->> '$.claimant.occupancyGeneration') =
        (value_json ->> '$.claimant.round.role.deviceId', value_json ->> '$.claimant.round.role.instanceId',
         value_json ->> '$.claimant.round.role.companyId', value_json ->> '$.claimant.round.role.roleId', value_json ->> '$.claimant.round.occupancyGeneration'))
    WHEN 'assignments.delivery' THEN id = value_json ->> '$.deliveryId' AND (value_json ->> '$.mail.messageId') IS NOT NULL
      AND ((value_json -> '$.sender.round') IS NULL OR (
        (value_json ->> '$.sender.role.deviceId', value_json ->> '$.sender.role.instanceId',
         value_json ->> '$.sender.role.companyId', value_json ->> '$.sender.role.roleId', value_json ->> '$.sender.occupancyGeneration') =
        (value_json ->> '$.sender.round.role.deviceId', value_json ->> '$.sender.round.role.instanceId',
         value_json ->> '$.sender.round.role.companyId', value_json ->> '$.sender.round.role.roleId', value_json ->> '$.sender.round.occupancyGeneration')
        AND (value_json ->> '$.sender.role.deviceId', value_json ->> '$.sender.role.instanceId',
             value_json ->> '$.sender.role.companyId', value_json ->> '$.sender.role.roleId') =
            (value_json ->> '$.initiator.deviceId', value_json ->> '$.initiator.instanceId',
             value_json ->> '$.initiator.companyId', value_json ->> '$.initiator.subjectId')))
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
    WHEN 'occupancy.interrupt' THEN id = value_json ->> '$.round.attemptId'
    WHEN 'memory.original' THEN id = value_json ->> '$.recordId'
      AND (value_json ->> '$.holder.deviceId') IS NOT NULL AND (value_json ->> '$.holder.instanceId') IS NOT NULL
      AND (value_json ->> '$.sourceId') IS NOT NULL
    WHEN 'memory.relation' THEN id = value_json ->> '$.edgeId'
      AND (value_json ->> '$.fromRecordId') IS NOT NULL AND (value_json ->> '$.kind') IS NOT NULL
      AND (value_json ->> '$.toRecordId') IS NOT NULL
    WHEN 'memory.collection' THEN id = 'final'
    WHEN 'approvals.rules' THEN id = 'company' AND version = value_json ->> '$.version'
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
               value_json ->> '$.binding.request.target.round.role.companyId', value_json ->> '$.binding.request.target.round.role.roleId') =
              (value_json ->> '$.binding.originalAction.round.attemptId', value_json ->> '$.binding.originalAction.round.roundId',
               value_json ->> '$.binding.originalAction.round.sessionId', value_json ->> '$.binding.originalAction.round.occupancyGeneration',
               value_json ->> '$.binding.originalAction.round.role.deviceId', value_json ->> '$.binding.originalAction.round.role.instanceId',
               value_json ->> '$.binding.originalAction.round.role.companyId', value_json ->> '$.binding.originalAction.round.role.roleId')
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
) VIRTUAL NOT NULL CHECK (work_row_valid = 1);

-- Claim rows are keyed by assignmentId. Version rows by (holder, artifactId, version).
-- A real checkout may be used again once its previous registration is released.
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

-- The host keys pending requests by vendorRequestId in the live vendor round.
-- The tool call and parameter digest are immutable facts of that request.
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

-- The writer uses UPSERT. An occupied key must not overwrite immutable evidence.
CREATE TRIGGER work_keep_evidence BEFORE UPDATE ON current_rows
WHEN OLD.domain IN ('assignments.claim', 'assignments.delivery', 'artifacts.version', 'conversations.correction',
                    'memory.original', 'memory.relation', 'approvals.action', 'approvals.decision', 'approvals.consumption')
BEGIN
  SELECT RAISE(ABORT, 'work evidence already recorded');
END;

-- Task-3 stores the message and a delivery for each actual role recipient.
-- An owner-only message has no such row; a group message can have several.
CREATE TRIGGER work_mail_receipt BEFORE INSERT ON current_rows
WHEN NEW.domain IN ('conversations.correction', 'conversations.roundDelivery') AND NOT EXISTS (
  SELECT 1 FROM current_rows m JOIN current_rows d ON d.domain = 'conversations.delivery'
    AND d.id = json_array(m.id, NEW.value_json ->> '$.message.role.roleId')
  WHERE m.domain = 'conversations.message' AND m.id = (NEW.value_json ->> '$.message.messageId')
    AND (m.value_json ->> '$.conversationId') = (NEW.value_json ->> '$.message.conversationId')
    AND (m.value_json ->> '$.commandId') = (NEW.value_json ->> '$.commandId')
    AND (d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId',
         d.value_json ->> '$.recipient.companyId', d.value_json ->> '$.recipient.roleId') =
        (NEW.value_json ->> '$.message.role.deviceId', NEW.value_json ->> '$.message.role.instanceId',
         NEW.value_json ->> '$.message.role.companyId', NEW.value_json ->> '$.message.role.roleId')
    AND (NEW.domain <> 'conversations.correction' OR
        (d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId',
         d.value_json ->> '$.recipient.companyId', d.value_json ->> '$.recipient.roleId') =
        (NEW.value_json ->> '$.originalAction.round.role.deviceId', NEW.value_json ->> '$.originalAction.round.role.instanceId',
         NEW.value_json ->> '$.originalAction.round.role.companyId', NEW.value_json ->> '$.originalAction.round.role.roleId'))
)
BEGIN
  SELECT RAISE(ABORT, 'intervention does not match a role mailbox delivery');
END;

-- Assignment versions and checkout release state may advance. Compare the original
-- members by key and type so JSON key order has no effect on their identity.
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

-- Record the assignment's conditional version change before inserting its winning claim.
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
         a.value_json ->> '$.origin.role.companyId', a.value_json ->> '$.origin.role.roleId') =
        (NEW.value_json ->> '$.mail.role.deviceId', NEW.value_json ->> '$.mail.role.instanceId',
         NEW.value_json ->> '$.mail.role.companyId', NEW.value_json ->> '$.mail.role.roleId')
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

-- The holder has already registered these versions. Delivery verifies their
-- keys and digests without reading artifact bytes on the company writer.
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

-- Record the action and the one shared inbox item before the approval in the
-- same write transaction. Both projections can then follow the same stored ID.
CREATE TRIGGER work_approval_origin BEFORE INSERT ON current_rows
WHEN NEW.domain = 'approvals.approval' AND NOT EXISTS (
  SELECT 1 FROM current_rows a JOIN current_rows i ON i.domain = 'owner-inbox.item' AND i.id = (NEW.value_json ->> '$.itemId')
  WHERE a.domain = 'approvals.action' AND a.id = (NEW.value_json ->> '$.actionId')
    AND (i.value_json ->> '$.kind') = 'approval' AND (i.value_json ->> '$.sourceId') = a.id
    AND (i.value_json ->> '$.businessId') = (a.value_json ->> '$.binding.businessId')
    AND (i.value_json ->> '$.sourceRole.deviceId', i.value_json ->> '$.sourceRole.instanceId',
         i.value_json ->> '$.sourceRole.companyId', i.value_json ->> '$.sourceRole.roleId') =
        (a.value_json ->> '$.binding.mailbox.role.deviceId', a.value_json ->> '$.binding.mailbox.role.instanceId',
         a.value_json ->> '$.binding.mailbox.role.companyId', a.value_json ->> '$.binding.mailbox.role.roleId')
    AND (i.value_json ->> '$.conversationId') = (a.value_json ->> '$.binding.mailbox.conversationId')
)
BEGIN
  SELECT RAISE(ABORT, 'approval does not match original action and inbox item');
END;

-- Within the decision transaction, insert the verified owner evidence, record
-- the decision at the approved row version, then advance the approval state.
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

PRAGMA user_version = 3;
