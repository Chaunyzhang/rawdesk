-- The old membership row is also read by older engines. Preserve its members
-- and version, and archive each pointer written by either generation of writer.
CREATE VIEW collaboration_membership_snapshot AS
SELECT id AS conversation_id, json_array(id, version) AS snapshot_id,
       json_set(value_json, '$.conversationId', id, '$.memberVersion', version) AS snapshot,
       commit_sequence
FROM current_rows WHERE domain = 'conversations.membership';

INSERT INTO current_rows(domain, id, version, value_json, commit_sequence)
SELECT 'conversations.membershipVersion', snapshot_id, 1, snapshot, commit_sequence
FROM collaboration_membership_snapshot;

-- Stage-1 membership only grew, by the sender and the actual addressed roles
-- of each send. Reconstruct witnessed versions, never borrowing a later member.
CREATE TEMP TABLE collaboration_letters AS
SELECT m.id, m.value_json ->> '$.conversationId' AS chat, m.value_json ->> '$.memberVersion' AS ver,
       m.value_json -> '$.sender' AS sender, m.value_json -> '$.recipients' AS recipients, m.commit_sequence AS seq
FROM current_rows m WHERE m.domain = 'conversations.message';
CREATE UNIQUE INDEX collaboration_letter_id ON collaboration_letters(id);
CREATE INDEX collaboration_letter_version ON collaboration_letters(chat, ver);

CREATE TEMP TABLE collaboration_first_member AS
WITH observed AS (
  SELECT chat, ver, sender ->> '$.kind' AS kind, sender ->> '$.subjectId' AS subject,
         sender ->> '$.companyId' AS company, sender ->> '$.instanceId' AS instance,
         sender ->> '$.deviceId' AS device FROM collaboration_letters
  UNION ALL
  SELECT l.chat, l.ver, 'role', r.value ->> '$.roleId', r.value ->> '$.companyId',
         r.value ->> '$.instanceId', r.value ->> '$.deviceId'
  FROM collaboration_letters l, json_each(l.recipients) r
  JOIN current_rows d ON d.domain = 'conversations.delivery' AND d.id = json_array(l.id, r.value ->> '$.roleId')
    AND d.value_json ->> '$.messageId' = l.id AND d.value_json ->> '$.memberVersion' = l.ver
    AND (d.value_json ->> '$.recipient.roleId', d.value_json ->> '$.recipient.companyId',
         d.value_json ->> '$.recipient.instanceId', d.value_json ->> '$.recipient.deviceId') =
        (r.value ->> '$.roleId', r.value ->> '$.companyId', r.value ->> '$.instanceId', r.value ->> '$.deviceId')
)
SELECT chat, kind, subject, company, instance, device, min(ver) AS first_version
FROM observed GROUP BY chat, kind, subject, company, instance, device;
CREATE INDEX collaboration_member_history ON collaboration_first_member(chat, first_version);

-- An intact send log witnesses the membership-changing send for every version.
-- For incomplete logs there is also a provable upper bound: every later
-- version of the old expanding pointer introduced at least one more member.
WITH send_history AS (
  SELECT e.event_json ->> '$.data.conversationId' AS chat, e.event_json ->> '$.data.memberVersion' AS ver,
         min(CASE WHEN l.id IS NULL OR EXISTS (
           SELECT 1 FROM json_each(l.recipients) r WHERE NOT EXISTS (
             SELECT 1 FROM current_rows d WHERE d.domain='conversations.delivery'
               AND d.id=json_array(l.id, r.value ->> '$.roleId') AND d.value_json ->> '$.memberVersion'=l.ver
           )
         ) THEN 0 ELSE 1 END) AS complete
  FROM events e LEFT JOIN collaboration_letters l ON l.id=e.event_json ->> '$.data.messageId'
    AND l.chat=e.event_json ->> '$.data.conversationId' AND l.ver=e.event_json ->> '$.data.memberVersion'
    AND l.seq=e.commit_sequence
  WHERE e.event_json ->> '$.kind'='conversation.sent' GROUP BY e.event_json ->> '$.data.conversationId', e.event_json ->> '$.data.memberVersion'
), history AS (
  SELECT chat, ver, min(complete) OVER ordered AS complete_prefix, count(*) OVER ordered AS versions
  FROM send_history WINDOW ordered AS (PARTITION BY chat ORDER BY ver)
), versions AS (
  SELECT chat, ver, min(seq) AS seq FROM collaboration_letters GROUP BY chat, ver
), witnesses AS (
  SELECT v.chat, v.ver, v.seq, p.version AS last_version, json_array_length(p.value_json, '$.members') AS total,
         json_group_array(json(member.value) ORDER BY member.key) AS members, count(*) AS known
  FROM versions v JOIN current_rows p ON p.domain='conversations.membership' AND p.id=v.chat AND p.version>v.ver
  JOIN json_each(p.value_json, '$.members') member
  JOIN collaboration_first_member f ON f.chat=v.chat AND f.first_version<=v.ver
    AND (f.kind, f.subject, f.company, f.instance, f.device) =
        (member.value ->> '$.kind', member.value ->> '$.subjectId', member.value ->> '$.companyId',
         member.value ->> '$.instanceId', member.value ->> '$.deviceId')
  GROUP BY v.chat, v.ver
)
INSERT INTO current_rows(domain, id, version, value_json, commit_sequence)
SELECT 'conversations.membershipVersion', json_array(w.chat, w.ver), 1,
       json_object('conversationId', w.chat, 'memberVersion', w.ver, 'members', json(w.members)), w.seq
FROM witnesses w LEFT JOIN history h ON h.chat=w.chat AND h.ver=w.ver
WHERE w.known = w.total - (w.last_version - w.ver)
   OR (h.complete_prefix=1 AND h.versions=w.ver AND w.total=(SELECT count(*) FROM collaboration_first_member f WHERE f.chat=w.chat));
DROP TABLE collaboration_first_member;
DROP TABLE collaboration_letters;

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
-- A pre-group writer expands implicit chats. An explicit snapshot can only
-- advance as an explicit group; dropping its collector would reopen a blind chat.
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

-- Generic mailbox, activity, receipt and original readers cannot read this
-- table. Before reveal, readers are the author, the designated collector,
-- and the owner authenticated over a trusted connection. Author and collector
-- are fixed at submission, independently of the chat being viewed.
CREATE TABLE conversations_blind_reply (
  conversation_id TEXT NOT NULL,
  reply_id TEXT NOT NULL,
  member_version INTEGER NOT NULL,
  author_json TEXT NOT NULL,
  collector_json TEXT NOT NULL,
  body TEXT NOT NULL,
  source_refs_json TEXT NOT NULL,
  command_id TEXT NOT NULL,
  commit_sequence INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, reply_id)
) STRICT;

-- Stage a private insert in the existing writer's change set. RAISE(IGNORE)
-- skips the public row; rollback still covers this table and the command receipt.
CREATE TRIGGER collaboration_file_blind BEFORE INSERT ON current_rows
WHEN NEW.domain='conversations.blindReply'
BEGIN
  INSERT INTO conversations_blind_reply VALUES (
    NEW.value_json ->> '$.conversationId', NEW.value_json ->> '$.replyId', NEW.value_json ->> '$.memberVersion',
    NEW.value_json -> '$.author', NEW.value_json -> '$.collector', NEW.value_json ->> '$.body',
    NEW.value_json -> '$.sourceRefs', NEW.value_json ->> '$.receipt.commandId', NEW.commit_sequence
  );
  SELECT RAISE(IGNORE);
END;

-- Replay compares the original request digest. Its general-purpose receipt
-- retains the stable private reference but never the submitted text or sources.
CREATE TRIGGER collaboration_blind_receipt AFTER INSERT ON command_receipts
WHEN NEW.request_json ->> '$.method'='conversation.send' AND NEW.request_json ->> '$.params.kind'='blindReply'
BEGIN
  UPDATE command_receipts SET request_json=json_set(NEW.request_json, '$.params', json_object(
    'kind','blindReply','conversationId',NEW.request_json ->> '$.params.conversationId','replyId',NEW.request_json ->> '$.params.replyId'
  )) WHERE rowid=NEW.rowid;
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
               s.value_json ->> '$.assignee.companyId',s.value_json ->> '$.assignee.roleId') =
              (NEW.value_json ->> '$.toRole.deviceId',NEW.value_json ->> '$.toRole.instanceId',
               NEW.value_json ->> '$.toRole.companyId',NEW.value_json ->> '$.toRole.roleId')))
  )
)
BEGIN
  SELECT RAISE(ABORT,'action does not match current assignment ownership');
END;
CREATE UNIQUE INDEX collaboration_action_version ON current_rows(
  value_json ->> '$.assignmentId', value_json ->> '$.stateVersion'
) WHERE domain='assignments.action';

-- 003 continues to check the original mailbox, artifacts and first claim.
CREATE TRIGGER collaboration_delivery_state BEFORE INSERT ON current_rows
WHEN NEW.domain='assignments.delivery' AND NEW.value_json ->> '$.stateVersion' IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM current_rows s WHERE s.domain='assignments.state' AND s.id=NEW.value_json ->> '$.assignmentId'
      AND s.version=NEW.value_json ->> '$.stateVersion'
  )
BEGIN
  SELECT RAISE(ABORT,'delivery does not match current assignment state version');
END;

-- A rolled-back rework handler knows only the first claim. Its receipt and
-- queued mail share a transaction, so a stale return address commits neither.
CREATE TRIGGER collaboration_rework_owner BEFORE INSERT ON command_receipts
WHEN NEW.request_json ->> '$.method'='assignments.returnForRework' AND EXISTS (
  SELECT 1 FROM current_rows s WHERE s.domain='assignments.state' AND s.id=NEW.request_json ->> '$.params.assignmentId'
    AND (s.value_json ->> '$.status'<>'claimed' OR
      (s.value_json ->> '$.assignee.deviceId',s.value_json ->> '$.assignee.instanceId',
       s.value_json ->> '$.assignee.companyId',s.value_json ->> '$.assignee.roleId') IS NOT
      (NEW.receipt_json ->> '$.result.role.deviceId',NEW.receipt_json ->> '$.result.role.instanceId',
       NEW.receipt_json ->> '$.result.role.companyId',NEW.receipt_json ->> '$.result.role.roleId'))
)
BEGIN
  SELECT RAISE(ABORT,'rework does not address the current assignee');
END;

-- The revealed copy and each actual role delivery must precede this reference;
-- 003 independently applies the same requirement to a later roundDelivery.
CREATE TRIGGER collaboration_reveal_delivery BEFORE INSERT ON current_rows
WHEN NEW.domain='conversations.revealDelivery' AND (
  NEW.id IS NOT json_array(NEW.value_json ->> '$.conversationId', NEW.value_json ->> '$.replyId',
    NEW.value_json ->> '$.memberVersion', NEW.value_json ->> '$.mail.role.roleId')
  OR NOT EXISTS (
    SELECT 1 FROM conversations_blind_reply b
    JOIN current_rows v ON v.domain='conversations.membershipVersion'
      AND v.id=json_array(b.conversation_id,NEW.value_json ->> '$.memberVersion')
    JOIN current_rows m ON m.domain='conversations.message' AND m.id=NEW.value_json ->> '$.mail.messageId'
      AND m.value_json ->> '$.conversationId'=b.conversation_id AND m.value_json ->> '$.memberVersion'=NEW.value_json ->> '$.memberVersion'
      AND m.value_json ->> '$.body'=b.body
    JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id,NEW.value_json ->> '$.mail.role.roleId')
      AND d.value_json ->> '$.messageId'=m.id
      AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
      AND (d.value_json ->> '$.recipient.deviceId',d.value_json ->> '$.recipient.instanceId',
           d.value_json ->> '$.recipient.companyId',d.value_json ->> '$.recipient.roleId') =
          (NEW.value_json ->> '$.mail.role.deviceId',NEW.value_json ->> '$.mail.role.instanceId',
           NEW.value_json ->> '$.mail.role.companyId',NEW.value_json ->> '$.mail.role.roleId')
    JOIN json_each(v.value_json, '$.members') r ON r.value ->> '$.kind'='role'
      AND r.value ->> '$.subjectId'=d.value_json ->> '$.recipient.roleId'
      AND (r.value ->> '$.deviceId',r.value ->> '$.instanceId',r.value ->> '$.companyId',r.value ->> '$.subjectId') =
          (NEW.value_json ->> '$.mail.role.deviceId',NEW.value_json ->> '$.mail.role.instanceId',
           NEW.value_json ->> '$.mail.role.companyId',NEW.value_json ->> '$.mail.role.roleId')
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

-- deliveryStatusRows already uses mail_conversation_sequence (005) and the
-- (domain,id) delivery primary key. Index its other lookup, by command.
CREATE INDEX mail_command_sequence ON current_rows(value_json ->> '$.commandId',commit_sequence,id)
  WHERE domain='conversations.message';
-- SQLite permits multiple NULLs in a unique index. Require the appropriate
-- source fields on every occurrence before applying the four uniqueness keys.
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

PRAGMA user_version = 10;
