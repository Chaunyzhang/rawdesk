import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertAllowedPath,
  explainQuery,
  isMainModule,
  parseCliArgs,
} from './lib.mjs';

const ASSIGNMENT_ORIGIN = `LEFT JOIN current_rows a ON a.domain='assignments.assignment'
  AND a.id=m.value_json ->> '$.causeId' AND a.value_json ->> '$.origin.messageId'=m.id`;

const MAIL_ROWS = `FROM current_rows d JOIN current_rows m
  ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
  ${ASSIGNMENT_ORIGIN}
  WHERE d.domain='conversations.delivery' AND d.value_json ->> '$.recipient.roleId'=?
  AND d.value_json ->> '$.recipient.worldId'=? AND d.value_json ->> '$.recipient.deviceId'=?
  AND d.value_json ->> '$.recipient.instanceId'=?
  AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
  AND (a.id IS NULL OR a.value_json ->> '$.offeredTo.roleId'=d.value_json ->> '$.recipient.roleId')`;

const CURRENT_OCCURRENCE = `CASE o.value_json ->> '$.kind'
  WHEN 'schedule' THEN EXISTS (
    SELECT 1 FROM current_rows s WHERE s.domain='wakeups.schedule' AND s.id=o.value_json ->> '$.ruleId'
      AND s.value_json ->> '$.active'=1 AND s.version=o.value_json ->> '$.ruleVersion')
  WHEN 'loop' THEN EXISTS (
    SELECT 1 FROM current_rows l WHERE l.domain='wakeups.loop' AND l.id=o.value_json ->> '$.loopId'
      AND l.value_json ->> '$.loop.active'=1
      AND l.value_json ->> '$.loop.scope.scope'=o.value_json ->> '$.scope.scope'
      AND l.value_json ->> '$.loop.scope.worldId'=o.value_json ->> '$.scope.worldId'
      AND l.value_json ->> '$.loop.scope.businessId' IS o.value_json ->> '$.scope.businessId'
      AND l.commit_sequence < o.value_json ->> '$.receipt.commitSequence')
    AND NOT EXISTS (
      SELECT 1 FROM current_rows newer WHERE newer.domain='wakeups.occurrence'
        AND newer.value_json ->> '$.kind'='loop' AND newer.value_json ->> '$.loopId'=o.value_json ->> '$.loopId'
        AND newer.value_json ->> '$.receipt.commitSequence' > o.value_json ->> '$.receipt.commitSequence')
  ELSE 1 END`;

function mailboxKeysSql(scoped, incremental) {
  const inConversation = scoped ? "AND m.value_json ->> '$.conversationId' = $conversation" : '';
  const participant = `(
    (m.value_json ->> '$.sender.kind' = 'role' AND m.value_json ->> '$.sender.subjectId' = $role)
    OR EXISTS (SELECT 1 FROM current_rows mine WHERE mine.domain = 'conversations.delivery'
      AND mine.value_json ->> '$.recipient.roleId' = $role AND mine.value_json ->> '$.messageId' = m.id)
  )`;
  const letters = scoped
    ? `SELECT m.id FROM current_rows m WHERE m.domain = 'conversations.message'
      ${inConversation} AND m.commit_sequence > $after AND ${participant}`
    : `SELECT id FROM current_rows WHERE domain = 'conversations.message'
      AND value_json ->> '$.sender.kind' = 'role' AND value_json ->> '$.sender.subjectId' = $role
      AND commit_sequence > $after
    UNION
    SELECT m.id FROM current_rows mine CROSS JOIN current_rows m
    WHERE mine.domain = 'conversations.delivery' AND mine.value_json ->> '$.recipient.roleId' = $role
      AND mine.commit_sequence > $after AND m.domain = 'conversations.message'
      AND m.id = mine.value_json ->> '$.messageId' AND m.commit_sequence > $after`;
  return `WITH letters AS MATERIALIZED (${letters})
    SELECT m.rowid AS key, m.commit_sequence AS seq, m.domain AS domain, m.id AS id
    FROM letters CROSS JOIN current_rows m WHERE m.domain = 'conversations.message' AND m.id = letters.id
    UNION ALL
    SELECT d.rowid, d.commit_sequence, d.domain, d.id
    FROM letters CROSS JOIN current_rows m CROSS JOIN json_each(m.value_json, '$.recipients') recipient
    CROSS JOIN current_rows d WHERE m.domain = 'conversations.message' AND m.id = letters.id
      AND d.domain = 'conversations.delivery' AND d.id = json_array(m.id, recipient.value ->> '$.roleId')
      AND d.commit_sequence > $after
    ${incremental
      ? `UNION ALL
    SELECT d.rowid, d.commit_sequence, d.domain, d.id FROM current_rows d CROSS JOIN current_rows m
    WHERE d.domain = 'conversations.delivery' AND d.version > 1 AND d.commit_sequence > $after
      AND m.domain = 'conversations.message' AND m.id = d.value_json ->> '$.messageId'
      AND m.commit_sequence <= $after ${inConversation} AND ${participant}`
      : ''}
    ORDER BY seq, domain, id`;
}

export function buildHotExplainQueries({ meta, sampleMsg, after, rawId = 'raw' }) {
  const sampleMsgJson = JSON.parse(String(sampleMsg.value_json));
  const ownerConv = `owner/${rawId}`;
  const roleAddr = [rawId, meta.world.worldId, meta.world.deviceId, meta.world.instanceId];
  return [
    {
      name: '1. [wake] wake.ts available(db, role)',
      sql: `SELECT m.value_json AS mail ${MAIL_ROWS}
        AND d.value_json ->> '$.status' <> 'consumed'
        AND NOT EXISTS (SELECT 1 FROM current_rows i WHERE i.domain='execution.mailInput' AND i.id=d.id
          AND i.value_json ->> '$.attemptId' IS NOT NULL)
        ORDER BY m.commit_sequence, m.id`,
      params: roleAddr,
    },
    {
      name: '2. [wake] wake.ts advanceMailPosition() gap query (json_each over ALL messages)',
      sql: `SELECT min(m.commit_sequence) AS seq FROM current_rows m
        JOIN json_each(m.value_json, '$.recipients') r
        LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
          AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
          AND (d.value_json ->> '$.recipient.roleId', d.value_json ->> '$.recipient.worldId',
               d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId') =
              (r.value ->> '$.roleId', r.value ->> '$.worldId', r.value ->> '$.deviceId', r.value ->> '$.instanceId')
        ${ASSIGNMENT_ORIGIN}
        WHERE m.domain='conversations.message' AND (a.id IS NULL OR a.value_json ->> '$.offeredTo.roleId'=r.value ->> '$.roleId')
        AND (r.value ->> '$.roleId', r.value ->> '$.worldId',
          r.value ->> '$.deviceId', r.value ->> '$.instanceId')=(?,?,?,?)
          AND d.value_json ->> '$.status' IS NOT 'consumed'`,
      params: [rawId, ...roleAddr],
    },
    {
      name: '3. [wake] wake.ts advanceMailPosition() last query',
      sql: `SELECT max(m.commit_sequence) AS seq ${MAIL_ROWS}
        AND m.commit_sequence > ? AND (? IS NULL OR m.commit_sequence < ?)`,
      params: [...roleAddr, 0, null, null],
    },
    {
      name: '4. [wake] triggers.ts recoverWakeWork() pending occurrences',
      sql: `SELECT value_json FROM current_rows o WHERE domain='wakeups.occurrence'
        AND value_json ->> '$.status'='pending' AND value_json ->> '$.dueAtMs' <= ? AND value_json ->> '$.round' IS NULL
        AND ${CURRENT_OCCURRENCE}
        ORDER BY value_json ->> '$.dueAtMs', id`,
      params: [1765000000000],
    },
    {
      name: '5. [wake] triggers.ts recoverWakeWork() pending mail wakeups',
      sql: `SELECT value_json -> '$.recipient' AS role FROM current_rows
        WHERE domain='wakeups.mail' AND value_json ->> '$.status'='pending' ORDER BY id`,
      params: [],
    },
    {
      name: '6. [wake] triggers.ts recoverWakeWork() unsent outbox',
      sql: `SELECT a.id AS id FROM outbox action JOIN current_rows a
        ON a.domain='occupancy.attempt' AND a.id=action.payload_json ->> '$.attemptId'
        WHERE action.kind IN ('execution.openRound', 'execution.openOccurrence')
          AND a.value_json ->> '$.state'='starting' AND a.value_json ->> '$.inputState'='intentRecorded' ORDER BY action.commit_sequence, a.id`,
      params: [],
    },
    {
      name: '7. [wake] triggers.ts recoverWakeWork() nextSchedule',
      sql: `SELECT value_json ->> '$.nextDueAtMs' AS due FROM current_rows
        WHERE domain='wakeups.schedule' AND value_json ->> '$.active'=1 AND value_json ->> '$.nextDueAtMs' IS NOT NULL
        ORDER BY value_json ->> '$.nextDueAtMs', id LIMIT 1`,
      params: [],
    },
    {
      name: '8. [wake] wake.ts seatWorkspace() worktrees',
      sql: `SELECT value_json FROM current_rows WHERE domain='workspaces.worktree'
        AND value_json ->> '$.worker.roleId'=? AND value_json ->> '$.state'='active' ORDER BY commit_sequence DESC, id`,
      params: [rawId],
    },
    {
      name: '9. [wake] role-input.ts prepareRoleSession() session.token revoke lookup',
      sql: `SELECT id FROM current_rows WHERE domain='session.token' AND value_json ->> '$.role.roleId'=?
        AND value_json ->> '$.occupancyGeneration'=? AND value_json ->> '$.sessionId'=? AND value_json ->> '$.revoked'=0`,
      params: [rawId, 1, 'sess-1'],
    },
    {
      name: '10. [wake] round-config.ts budgetHistory()',
      sql: 'SELECT value_json FROM current_rows WHERE domain=?',
      params: ['budget.reservation'],
    },
    {
      name: '11. [read] group-read.ts readGroupMailbox() letters (scoped owner/ceo, after=0)',
      sql: `SELECT m.value_json AS mail, m.commit_sequence AS seq, d.value_json AS delivery
        FROM current_rows m LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
        WHERE m.domain='conversations.message' AND m.value_json ->> '$.conversationId'=?
        AND (d.id IS NOT NULL OR (m.value_json ->> '$.sender.kind'='role' AND m.value_json ->> '$.sender.subjectId'=?))
        AND (m.commit_sequence>? OR EXISTS (SELECT 1 FROM json_each(m.value_json, '$.recipients') r
          JOIN current_rows changed ON changed.domain='conversations.delivery'
            AND changed.id=json_array(m.id, r.value ->> '$.roleId') AND changed.commit_sequence>?))
        ORDER BY m.commit_sequence, m.id`,
      params: [rawId, ownerConv, rawId, 0, 0],
    },
    {
      name: '12. [read] group-read.ts readGroupMailbox() letters (unscoped mailbox, after=0)',
      sql: `SELECT m.value_json AS mail, m.commit_sequence AS seq, d.value_json AS delivery
        FROM current_rows m LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
        WHERE m.domain='conversations.message'
        AND (d.id IS NOT NULL OR (m.value_json ->> '$.sender.kind'='role' AND m.value_json ->> '$.sender.subjectId'=?))
        AND (m.commit_sequence>? OR EXISTS (SELECT 1 FROM json_each(m.value_json, '$.recipients') r
          JOIN current_rows changed ON changed.domain='conversations.delivery'
            AND changed.id=json_array(m.id, r.value ->> '$.roleId') AND changed.commit_sequence>?))
        ORDER BY m.commit_sequence, m.id`,
      params: [rawId, rawId, 0, 0],
    },
    {
      name: '13. [read] group-read.ts readGroupMailbox() letters (scoped owner/ceo, after=watermark-10)',
      sql: `SELECT m.value_json AS mail, m.commit_sequence AS seq, d.value_json AS delivery
        FROM current_rows m LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
        WHERE m.domain='conversations.message' AND m.value_json ->> '$.conversationId'=?
        AND (d.id IS NOT NULL OR (m.value_json ->> '$.sender.kind'='role' AND m.value_json ->> '$.sender.subjectId'=?))
        AND (m.commit_sequence>? OR EXISTS (SELECT 1 FROM json_each(m.value_json, '$.recipients') r
          JOIN current_rows changed ON changed.domain='conversations.delivery'
            AND changed.id=json_array(m.id, r.value ->> '$.roleId') AND changed.commit_sequence>?))
        ORDER BY m.commit_sequence, m.id`,
      params: [rawId, ownerConv, rawId, after, after],
    },
    {
      name: '14. [read] group-read.ts readGroupMailbox() letters (unscoped mailbox, after=watermark-10)',
      sql: `SELECT m.value_json AS mail, m.commit_sequence AS seq, d.value_json AS delivery
        FROM current_rows m LEFT JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
        WHERE m.domain='conversations.message'
        AND (d.id IS NOT NULL OR (m.value_json ->> '$.sender.kind'='role' AND m.value_json ->> '$.sender.subjectId'=?))
        AND (m.commit_sequence>? OR EXISTS (SELECT 1 FROM json_each(m.value_json, '$.recipients') r
          JOIN current_rows changed ON changed.domain='conversations.delivery'
            AND changed.id=json_array(m.id, r.value ->> '$.roleId') AND changed.commit_sequence>?))
        ORDER BY m.commit_sequence, m.id`,
      params: [rawId, rawId, after, after],
    },
    {
      name: '15. [read] group-read.ts readGroupMailbox() receipts (per message N+1)',
      sql: `SELECT d.value_json FROM json_each(?) r JOIN current_rows d
        ON d.domain='conversations.delivery' AND d.id=json_array(?, r.value ->> '$.roleId')
        AND (d.value_json ->> '$.recipient.deviceId', d.value_json ->> '$.recipient.instanceId', d.value_json ->> '$.recipient.worldId')
          = (r.value ->> '$.deviceId', r.value ->> '$.instanceId', r.value ->> '$.worldId')
        WHERE d.commit_sequence>? ORDER BY d.commit_sequence, d.id`,
      params: [JSON.stringify(sampleMsgJson.recipients ?? []), sampleMsg.id, 0],
    },
    {
      name: '16. [read] group-read.ts blindReplies() (scoped)',
      sql: `SELECT * FROM conversations_blind_reply WHERE commit_sequence > ?
        AND conversation_id = ? ORDER BY commit_sequence, conversation_id, reply_id`,
      params: [0, ownerConv],
    },
    {
      name: '17. [read] group-read.ts directMailSource() (conversations_blind_reply)',
      sql: `SELECT b.author_json, b.collector_json FROM conversations_blind_reply b
        WHERE EXISTS (SELECT 1 FROM json_each(b.source_refs_json) r
          WHERE r.value ->> '$.holder.deviceId'=? AND r.value ->> '$.holder.instanceId'=?
          AND (r.value ->> '$.sourceId'=? OR coalesce(r.value ->> '$.recordId',
            json_array(r.value ->> '$.holder.deviceId', r.value ->> '$.holder.instanceId', r.value ->> '$.sourceId'))=?))`,
      params: [meta.instance.deviceId, meta.instance.instanceId, sampleMsg.id, null],
    },
    {
      name: '18. [read] group-read.ts readGroupMailbox() execution.finalEvidence reply scan',
      sql: `SELECT value_json,commit_sequence FROM current_rows
        WHERE domain='execution.finalEvidence' AND value_json ->> '$.kind'='reply'
        AND value_json ->> '$.round.role.roleId'=? AND value_json ->> '$.conversationId'=? AND commit_sequence>?
        ORDER BY commit_sequence,id`,
      params: [rawId, ownerConv, 0],
    },
    {
      name: '19. [read] world-views.ts itemRows(after) owner-inbox.item scan',
      sql: `SELECT value_json FROM current_rows WHERE domain='owner-inbox.item' AND commit_sequence>? ORDER BY commit_sequence,id`,
      params: [after],
    },
    {
      name: '20. [subscribe] round-updates.ts changedRounds()',
      sql: `SELECT id,domain,value_json,commit_sequence FROM current_rows
        WHERE domain='occupancy.attempt' AND commit_sequence>? AND commit_sequence<=? AND value_json->>'$.binding.round.role.roleId'=?
        UNION ALL SELECT id,domain,value_json,commit_sequence FROM current_rows
        WHERE domain IN ('execution.finalEvidence','execution.mailSource','execution.toolProgress','memory.original')
          AND commit_sequence>? AND commit_sequence<=? AND value_json->>'$.round.role.roleId'=? ORDER BY commit_sequence`,
      params: [after, meta.finalWatermark, rawId, after, meta.finalWatermark, rawId],
    },
    {
      name: '21. [read-worker] read-worker.ts mailboxKeys(scoped=true, incremental=true)',
      sql: mailboxKeysSql(true, true),
      params: { $role: rawId, $after: after, $conversation: ownerConv },
    },
    {
      name: '22. [read-worker] read-worker.ts mailboxKeys(scoped=false, incremental=true)',
      sql: mailboxKeysSql(false, true),
      params: { $role: rawId, $after: after },
    },
    {
      name: '23. [activity] role-activity-read.ts events() (world scope roleId=NULL)',
      sql: `SELECT event_json FROM events WHERE commit_sequence>?
        AND (commit_sequence<? OR (commit_sequence=? AND (? IS NULL OR event_id<?)))
        AND (? IS NULL OR event_json ->> '$.target.roleId'=?
          OR (event_json ->> '$.kind'='organization.changed' AND json_type(event_json,'$.data.revisions')='array' AND EXISTS (
            SELECT 1 FROM json_each(event_json,'$.data.revisions') r WHERE CASE WHEN r.type='object'
            THEN r.value ->> '$.subject.kind'='role' AND r.value ->> '$.subject.id'=? ELSE 0 END))
          OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='conversations.delivery'
            AND d.id=json_array(event_json ->> '$.data.messageId',?)))
          OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM current_rows m WHERE m.domain='conversations.message'
            AND m.id=event_json ->> '$.data.messageId' AND m.value_json ->> '$.sender.kind'='role'
            AND m.value_json ->> '$.sender.subjectId'=?))
          OR (event_json ->> '$.kind'='devices.deliveryChanged' AND EXISTS (
            SELECT 1 FROM current_rows m WHERE m.domain='conversations.message' AND m.id IN (
              SELECT l.value_json ->> '$.messageId' FROM current_rows l WHERE l.domain='devices.peerLetter'
                AND l.id=json_array(event_json ->> '$.data.mail.source.deviceId', event_json ->> '$.data.mail.source.instanceId',
                  event_json ->> '$.data.mail.source.worldId', event_json ->> '$.data.mail.sourceGeneration',
                  event_json ->> '$.data.mail.commandId')
              UNION ALL
              SELECT o.payload_json ->> '$.content.message.messageId' FROM outbox o WHERE o.kind='devices.peerMail'
                AND o.action_id=json_array(event_json ->> '$.data.mail.source.deviceId', event_json ->> '$.data.mail.source.instanceId',
                  event_json ->> '$.data.mail.source.worldId', event_json ->> '$.data.mail.sourceGeneration',
                  event_json ->> '$.data.mail.commandId', event_json ->> '$.data.mail.target.deviceId',
                  event_json ->> '$.data.mail.target.instanceId', event_json ->> '$.data.mail.target.worldId')
            ) AND ((m.value_json ->> '$.sender.kind'='role' AND m.value_json ->> '$.sender.subjectId'=?
                AND m.value_json ->> '$.sender.worldId'=event_json ->> '$.target.worldId'
                AND m.value_json ->> '$.sender.deviceId'=event_json ->> '$.target.deviceId'
                AND m.value_json ->> '$.sender.instanceId'=event_json ->> '$.target.instanceId')
              OR EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='conversations.delivery' AND d.id=json_array(m.id,?)))
          )))
        AND (? IS NULL OR event_json ->> '$.data.assignmentId'=? OR EXISTS (SELECT 1 FROM current_rows m
          WHERE m.domain='conversations.message' AND m.id=coalesce(event_json ->> '$.data.messageId',event_json ->> '$.causeId')
          AND m.value_json ->> '$.causeKind'='assignment' AND m.value_json ->> '$.causeId'=?))
        ORDER BY commit_sequence DESC,event_id DESC`,
      params: [0, meta.finalWatermark, meta.finalWatermark, null, null, null, null, null, null, null, null, null, null, null, null, null, null],
    },
    {
      name: '24. [activity] role-activity-read.ts events() (role scope roleId=ceo)',
      sql: `SELECT event_json FROM events WHERE commit_sequence>?
        AND (commit_sequence<? OR (commit_sequence=? AND (? IS NULL OR event_id<?)))
        AND (? IS NULL OR event_json ->> '$.target.roleId'=?
          OR (event_json ->> '$.kind'='organization.changed' AND json_type(event_json,'$.data.revisions')='array' AND EXISTS (
            SELECT 1 FROM json_each(event_json,'$.data.revisions') r WHERE CASE WHEN r.type='object'
            THEN r.value ->> '$.subject.kind'='role' AND r.value ->> '$.subject.id'=? ELSE 0 END))
          OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='conversations.delivery'
            AND d.id=json_array(event_json ->> '$.data.messageId',?)))
          OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM current_rows m WHERE m.domain='conversations.message'
            AND m.id=event_json ->> '$.data.messageId' AND m.value_json ->> '$.sender.kind'='role'
            AND m.value_json ->> '$.sender.subjectId'=?))
          OR (event_json ->> '$.kind'='devices.deliveryChanged' AND EXISTS (
            SELECT 1 FROM current_rows m WHERE m.domain='conversations.message' AND m.id IN (
              SELECT l.value_json ->> '$.messageId' FROM current_rows l WHERE l.domain='devices.peerLetter'
                AND l.id=json_array(event_json ->> '$.data.mail.source.deviceId', event_json ->> '$.data.mail.source.instanceId',
                  event_json ->> '$.data.mail.source.worldId', event_json ->> '$.data.mail.sourceGeneration',
                  event_json ->> '$.data.mail.commandId')
              UNION ALL
              SELECT o.payload_json ->> '$.content.message.messageId' FROM outbox o WHERE o.kind='devices.peerMail'
                AND o.action_id=json_array(event_json ->> '$.data.mail.source.deviceId', event_json ->> '$.data.mail.source.instanceId',
                  event_json ->> '$.data.mail.source.worldId', event_json ->> '$.data.mail.sourceGeneration',
                  event_json ->> '$.data.mail.commandId', event_json ->> '$.data.mail.target.deviceId',
                  event_json ->> '$.data.mail.target.instanceId', event_json ->> '$.data.mail.target.worldId')
            ) AND ((m.value_json ->> '$.sender.kind'='role' AND m.value_json ->> '$.sender.subjectId'=?
                AND m.value_json ->> '$.sender.worldId'=event_json ->> '$.target.worldId'
                AND m.value_json ->> '$.sender.deviceId'=event_json ->> '$.target.deviceId'
                AND m.value_json ->> '$.sender.instanceId'=event_json ->> '$.target.instanceId')
              OR EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='conversations.delivery' AND d.id=json_array(m.id,?)))
          )))
        AND (? IS NULL OR event_json ->> '$.data.assignmentId'=? OR EXISTS (SELECT 1 FROM current_rows m
          WHERE m.domain='conversations.message' AND m.id=coalesce(event_json ->> '$.data.messageId',event_json ->> '$.causeId')
          AND m.value_json ->> '$.causeKind'='assignment' AND m.value_json ->> '$.causeId'=?))
        ORDER BY commit_sequence DESC,event_id DESC`,
      params: [0, meta.finalWatermark, meta.finalWatermark, null, null, rawId, rawId, rawId, rawId, rawId, rawId, rawId, rawId, rawId, null, null, null],
    },
    {
      name: '25. [activity] role-activity-read.ts roleIds()',
      sql: `SELECT id FROM current_rows WHERE domain='organization.role' ORDER BY id`,
      params: [],
    },
    {
      name: '26. [activity] role-activity-read.ts readRole() waits per role (N+1 x R)',
      sql: `SELECT value_json FROM current_rows WHERE domain='wakeups.wait'
        AND value_json ->> '$.role.roleId'=? AND value_json ->> '$.status'='pending' ORDER BY commit_sequence,id`,
      params: [rawId],
    },
    {
      name: '27. [activity] role-activity-read.ts readRole() occurrences per role (N+1 x R)',
      sql: `SELECT value_json FROM current_rows WHERE domain='wakeups.occurrence'
        AND value_json ->> '$.role.roleId'=? AND value_json ->> '$.status'='pending'
        ORDER BY commit_sequence,id`,
      params: [rawId],
    },
    {
      name: '28. [activity] role-activity-read.ts readRole() liveResource per role (N+1 x R)',
      sql: `SELECT value_json FROM current_rows WHERE domain='occupancy.liveResource'
        AND value_json ->> '$.resource.target.round.role.roleId'=? AND value_json ->> '$.resource.target.round.occupancyGeneration'=?
        ORDER BY commit_sequence,id`,
      params: [rawId, null],
    },
    {
      name: '29. [activity] role-activity-read.ts readRole() currentWork per role (N+1 x R)',
      sql: `SELECT a.id FROM current_rows a
        LEFT JOIN current_rows c ON c.domain='assignments.claim' AND c.id=a.id
        LEFT JOIN current_rows s ON s.domain='assignments.state' AND s.id=a.id
        WHERE a.domain='assignments.assignment' AND (? IS NULL OR a.id=?) AND (
          a.value_json ->> '$.origin.role.roleId'=? OR a.value_json ->> '$.offeredTo.roleId'=?
          OR c.value_json ->> '$.claimant.role.roleId'=? OR s.value_json ->> '$.assignee.roleId'=?
          OR EXISTS (SELECT 1 FROM current_rows d WHERE d.domain='assignments.delivery'
            AND d.value_json ->> '$.assignmentId'=a.id AND d.value_json ->> '$.sender.role.roleId'=?)
          OR EXISTS (SELECT 1 FROM current_rows x WHERE x.domain='assignments.action'
            AND x.value_json ->> '$.assignmentId'=a.id AND ? IN
              (x.value_json ->> '$.fromRole.roleId', x.value_json ->> '$.toRole.roleId')))
        ORDER BY a.commit_sequence,a.id`,
      params: [null, null, rawId, rawId, rawId, rawId, rawId, rawId],
    },
    {
      name: '30. [inbox] inbox-page.ts inboxPage() owner-inbox.item scan',
      sql: `SELECT value_json,commit_sequence FROM current_rows
        WHERE domain='owner-inbox.item' AND commit_sequence>? AND commit_sequence<=?
          AND (commit_sequence,id)>(?,?) ORDER BY commit_sequence,id`,
      params: [0, meta.finalWatermark, 0, ''],
    },
    {
      name: '31. [inbox] inbox-page.ts inboxPage() system event lookup per item (N+1)',
      sql: 'SELECT event_json FROM events WHERE event_id=?',
      params: ['evt-1'],
    },
    {
      name: '32. [read] group-read.ts blindReplies() unscoped (whole mailbox)',
      sql: 'SELECT * FROM conversations_blind_reply WHERE commit_sequence > ? ORDER BY commit_sequence, conversation_id, reply_id',
      params: [0],
    },
    {
      name: '33. [read] group-read.ts canReadRevealedMail() (per visible message N+1)',
      sql: `SELECT b.author_json, b.collector_json FROM current_rows r
        LEFT JOIN conversations_blind_reply b ON b.conversation_id=r.value_json ->> '$.conversationId'
          AND b.reply_id=r.value_json ->> '$.replyId'
        WHERE r.domain='conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId'=? LIMIT 1`,
      params: [sampleMsg.id],
    },
    {
      name: '34. [read] role-activity-read.ts evidenceByOriginalRef()',
      sql: `SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence'
        AND value_json ->> '$.round.attemptId'=? AND value_json ->> '$.originalRef'=?`,
      params: ['att-1', 'src-1'],
    },
    {
      name: '35. [read] role-activity-read.ts messageLink() assignment lookup',
      sql: `SELECT id FROM current_rows WHERE
        (domain='assignments.assignment' AND id=? AND value_json ->> '$.origin.messageId'=?)
        OR (domain='assignments.delivery' AND value_json ->> '$.assignmentId'=? AND value_json ->> '$.mail.messageId'=?)`,
      params: ['assign-1', sampleMsg.id, 'assign-1', sampleMsg.id],
    },
    {
      name: '36. [wake/read] group-read.ts stored() point lookup',
      sql: 'SELECT value_json FROM current_rows WHERE domain=? AND id=?',
      params: ['conversations.delivery', JSON.stringify([sampleMsg.id, rawId])],
    },
  ];
}

export function collectExplainPlans(options) {
  const { dbDir, tiers } = options;
  if (!dbDir) throw new Error('collectExplainPlans requires dbDir');
  assertAllowedPath(dbDir, 'dbDir');

  let selectedTiers = tiers;
  if (!selectedTiers || selectedTiers.length === 0) {
    const defaults = ['1k-5', '100k-5'].filter(t => existsSync(join(dbDir, t, 'meta.json')));
    selectedTiers = defaults.length
      ? defaults
      : readdirSync(dbDir, { withFileTypes: true })
          .filter(d => d.isDirectory() && existsSync(join(dbDir, d.name, 'meta.json')))
          .map(d => d.name)
          .sort();
  }

  const textLines = [];
  const tierReports = [];

  for (const tier of selectedTiers) {
    const dir = join(dbDir, tier);
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    const db = new DatabaseSync(join(dir, 'world.sqlite'), { readOnly: true });
    try {
      const sampleMsg = db.prepare("SELECT id, value_json FROM current_rows WHERE domain='conversations.message' LIMIT 1").get();
      if (!sampleMsg) {
        throw new Error(`No message rows found in tier ${tier} at ${dir}`);
      }
      const after = Math.max(0, meta.finalWatermark - 10);
      const rawRoleRow = db.prepare("SELECT id FROM current_rows WHERE domain='organization.role' AND id IN ('raw','ceo') ORDER BY CASE id WHEN 'raw' THEN 0 ELSE 1 END LIMIT 1").get();
      const rawId = rawRoleRow ? String(rawRoleRow.id) : 'raw';
      const queries = buildHotExplainQueries({ meta, sampleMsg, after, rawId });

      textLines.push('====================================================================');
      textLines.push(`TIER: ${tier} | counts=${JSON.stringify(meta.counts)} | watermark=${meta.finalWatermark}`);
      textLines.push('====================================================================');

      const queryResults = [];
      let fullScanQueryCount = 0;
      for (const q of queries) {
        textLines.push('');
        textLines.push(`### ${q.name}`);
        textLines.push('```sql');
        textLines.push(q.sql.trim());
        textLines.push('```');
        try {
          const plan = explainQuery(db, q.sql, q.params);
          if (plan.hasFullTableScan) fullScanQueryCount += 1;
          for (const r of plan.rows) {
            textLines.push(`  [id=${r.id} parent=${r.parent}] ${r.detail}`);
          }
          queryResults.push({
            name: q.name,
            sql: q.sql.replace(/\s+/g, ' ').trim(),
            planRows: plan.rows,
            planDetails: plan.details,
            fullTableScans: plan.fullTableScans,
            fullIndexScans: plan.fullIndexScans,
            hasFullTableScan: plan.hasFullTableScan,
          });
        } catch (error) {
          textLines.push(`  [ERROR] ${error.message}`);
          queryResults.push({
            name: q.name,
            sql: q.sql.replace(/\s+/g, ' ').trim(),
            error: error.message,
            hasFullTableScan: false,
          });
        }
      }
      textLines.push('');
      tierReports.push({
        tier,
        counts: meta.counts,
        finalWatermark: meta.finalWatermark,
        queryCount: queryResults.length,
        fullScanQueryCount,
        queries: queryResults,
      });
    } finally {
      db.close();
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    dbDir,
    tiers: tierReports,
    text: textLines.join('\n'),
  };
}

if (isMainModule(import.meta.url)) {
  const { options, positionals } = parseCliArgs(process.argv.slice(2), ['tier', 'tiers']);
  const dbDir = options['db-dir'] ?? (options['work-dir'] ? join(options['work-dir'], 'dbs') : null);
  if (!dbDir) {
    console.error('Usage: node scripts/performance/3g/explain.mjs --work-dir <dir> [--db-dir <dir>] [--tier <tier>] [--output <path>] [--text-output <path>]');
    process.exit(2);
  }
  const tiers = [...(options.tiers ?? []), ...(options.tier ?? []), ...positionals];
  const result = collectExplainPlans({ dbDir, tiers });
  if (options.output) {
    const outPath = assertAllowedPath(options.output, 'output');
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify({ generatedAt: result.generatedAt, dbDir: result.dbDir, tiers: result.tiers }, null, 2));
  }
  if (options['text-output']) {
    const txtPath = assertAllowedPath(options['text-output'], 'text-output');
    mkdirSync(dirname(txtPath), { recursive: true });
    writeFileSync(txtPath, result.text);
  }
  if (!options.quiet) {
    console.log(result.text);
  }
}
