import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  assertAllowedPath,
  explainQuery,
  isMainModule,
  parseCliArgs,
} from './lib.mjs';

// wake.ts inFlightMailboxSql: a role's in-flight letters not yet bound to an attempt.
const IN_FLIGHT_MAILBOX = `SELECT m.value_json AS mail, d.value_json AS delivery,
    a.value_json AS assignment, mv.value_json AS membership, ms.id AS mail_source
  FROM current_rows d
  JOIN current_rows m ON m.domain='conversations.message' AND m.id=d.value_json ->> '$.messageId'
  LEFT JOIN current_rows a ON a.domain='assignments.assignment'
    AND a.id=m.value_json ->> '$.causeId' AND a.value_json ->> '$.origin.messageId'=m.id
  LEFT JOIN current_rows ms ON ms.domain='execution.mailSource' AND ms.id=m.id
  LEFT JOIN current_rows mv ON mv.domain='conversations.membershipVersion'
    AND mv.id=json_array(m.value_json ->> '$.conversationId', m.value_json ->> '$.memberVersion')
  WHERE d.domain='conversations.delivery'
    AND d.value_json ->> '$.recipient.roleId'=?
    AND d.value_json ->> '$.recipient.worldId'=?
    AND d.value_json ->> '$.recipient.deviceId'=?
    AND d.value_json ->> '$.recipient.instanceId'=?
    AND d.value_json ->> '$.memberVersion'=m.value_json ->> '$.memberVersion'
    AND d.value_json ->> '$.status' <> 'consumed'
    AND (a.id IS NULL OR (
      a.value_json ->> '$.offeredTo.roleId'=d.value_json ->> '$.recipient.roleId'
      AND a.value_json ->> '$.offeredTo.worldId'=d.value_json ->> '$.recipient.worldId'
      AND a.value_json ->> '$.offeredTo.deviceId'=d.value_json ->> '$.recipient.deviceId'
      AND a.value_json ->> '$.offeredTo.instanceId'=d.value_json ->> '$.recipient.instanceId'
    ))
    AND NOT EXISTS (SELECT 1 FROM current_rows i WHERE i.domain='execution.mailInput' AND i.id=d.id
      AND i.value_json ->> '$.attemptId' IS NOT NULL)
  ORDER BY m.commit_sequence, m.id`;

const ROLE_ENTRY_COLUMNS = `category, entry_key, conversation_id,
    created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
    updated_commit_sequence, updated_ordinal`;

// group-read.ts readGroupMailbox(): one page of a role's memory entries, newest first.
function mailboxPageSql(scoped, history) {
  return `SELECT ${ROLE_ENTRY_COLUMNS}
    FROM memory_entry_roles
    WHERE world_id = $world AND role_id = $role ${scoped ? 'AND conversation_id = $conv ' : ''}
      AND published_commit_sequence <= $pageW
      ${history ? 'AND (created_commit_sequence, created_ordinal, category, entry_key) < ($bSeq, $bOrd, $bCat, $bKey)' : ''}
    ORDER BY created_commit_sequence DESC, created_ordinal DESC, category DESC, entry_key DESC
    LIMIT $limit`;
}

// group-read.ts subscription: a role's memory entries changed strictly after a commit end, up to the watermark.
function mailboxChangesSql(scoped) {
  return `SELECT ${ROLE_ENTRY_COLUMNS}
    FROM memory_entry_roles
    WHERE world_id = ? AND role_id = ? ${scoped ? 'AND conversation_id = ? ' : ''}
      AND updated_commit_sequence > ? AND updated_commit_sequence <= ?
    ORDER BY updated_commit_sequence ASC, updated_ordinal ASC, category ASC, entry_key ASC`;
}

const CURRENT_OCCURRENCE = `CASE o.value_json ->> '$.kind'
  WHEN 'schedule' THEN EXISTS (
    SELECT 1 FROM current_rows s WHERE s.domain='wakeups.schedule' AND s.id=o.value_json ->> '$.ruleId'
      AND s.value_json ->> '$.active'=1 AND s.version=o.value_json ->> '$.ruleVersion')
  WHEN 'loop' THEN EXISTS (
    SELECT 1 FROM current_rows l WHERE l.domain='wakeups.loop' AND l.id=o.value_json ->> '$.loopId'
      AND l.value_json ->> '$.loop.active'=1
      AND l.value_json ->> '$.loop.scope.scope'=o.value_json ->> '$.scope.scope'
      AND l.value_json ->> '$.loop.scope.worldId'=o.value_json ->> '$.scope.worldId'
      AND l.value_json ->> '$.loop.scope.scopeId' IS o.value_json ->> '$.scope.scopeId'
      AND l.commit_sequence < o.value_json ->> '$.receipt.commitSequence')
    AND NOT EXISTS (
      SELECT 1 FROM current_rows newer WHERE newer.domain='wakeups.occurrence'
        AND newer.value_json ->> '$.kind'='loop' AND newer.value_json ->> '$.loopId'=o.value_json ->> '$.loopId'
        AND newer.value_json ->> '$.receipt.commitSequence' > o.value_json ->> '$.receipt.commitSequence')
  ELSE 1 END`;

export function buildHotExplainQueries({ meta, sampleMsg, after, rawId = 'raw' }) {
  const ownerConv = `owner/${rawId}`;
  const roleAddr = [rawId, meta.world.worldId, meta.world.deviceId, meta.world.instanceId];
  const page = { $world: meta.world.worldId, $role: rawId, $pageW: meta.finalWatermark, $limit: 100 };
  const history = { $bSeq: after, $bOrd: 0, $bCat: 'message', $bKey: sampleMsg.id };
  return [
    {
      name: '1. [wake] wake.ts readInFlightMailbox(db, role)',
      sql: IN_FLIGHT_MAILBOX,
      params: roleAddr,
    },
    {
      name: '2. [delete] final-collection.ts letterCompletion() review keys',
      sql: 'SELECT message_id FROM mail_completion_reviews LIMIT 100',
      params: [],
    },
    {
      name: '3. [delete] final-collection.ts letterCompletion() received copies by message ID',
      sql: `SELECT id FROM current_rows WHERE domain='devices.peerLetter' AND value_json ->> '$.messageId'=?`,
      params: [sampleMsg.id],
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
      sql: `SELECT a.id AS id FROM current_rows a CROSS JOIN outbox action
        ON CAST(action.payload_json ->> '$.attemptId' AS TEXT)=a.id
        WHERE a.domain='occupancy.attempt'
          AND a.value_json ->> '$.state'='starting' AND a.value_json ->> '$.inputState'='intentRecorded'
          AND action.kind IN ('execution.openRound', 'execution.openOccurrence')
          AND NOT EXISTS (
            SELECT 1 FROM current_rows w WHERE w.domain='organization.worker'
              AND w.id=a.value_json ->> '$.binding.round.role.roleId' AND w.value_json ->> '$.archived'=1
          )
        ORDER BY action.commit_sequence, a.id`,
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
      name: '11. [read] group-read.ts readGroupMailbox() first page (scoped owner/ceo)',
      sql: mailboxPageSql(true, false),
      params: { ...page, $conv: ownerConv },
    },
    {
      name: '12. [read] group-read.ts readGroupMailbox() first page (unscoped mailbox)',
      sql: mailboxPageSql(false, false),
      params: page,
    },
    {
      name: '13. [read] group-read.ts readGroupMailbox() history page (scoped owner/ceo)',
      sql: mailboxPageSql(true, true),
      params: { ...page, ...history, $conv: ownerConv },
    },
    {
      name: '14. [read] group-read.ts readGroupMailbox() history page (unscoped mailbox)',
      sql: mailboxPageSql(false, true),
      params: { ...page, ...history },
    },
    {
      name: '15. [read] group-read.ts readDeliveries() receipts of an in-flight letter (per message N+1)',
      sql: `SELECT d.id, d.commit_sequence, d.value_json,
          fo.commit_sequence AS fact_seq, fo.ordinal AS fact_ord
        FROM current_rows d
        LEFT JOIN memory_fact_ordinals fo ON fo.fact_domain = 'conversations.delivery' AND fo.fact_key = d.id
        WHERE d.domain = 'conversations.delivery' AND (d.value_json ->> '$.messageId') = ?`,
      params: [sampleMsg.id],
    },
    {
      name: '16. [read] group-read.ts blindReplies() (scoped)',
      sql: `SELECT * FROM memory_blind_originals WHERE conversation_id = ?
        AND published_commit_sequence > ? ORDER BY published_commit_sequence, conversation_id, reply_id`,
      params: [ownerConv, 0],
    },
    {
      name: '17. [read] group-read.ts directMailSource() (memory_blind_source_refs)',
      sql: `SELECT author_json, collector_json FROM memory_blind_source_refs
        WHERE holder_device_id=? AND holder_instance_id=? AND source_id=?`,
      params: [meta.instance.deviceId, meta.instance.instanceId, sampleMsg.id],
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
      name: '21. [subscribe] group-read.ts memory entry changes after a commit end (scoped owner/ceo)',
      sql: mailboxChangesSql(true),
      params: [meta.world.worldId, rawId, ownerConv, after, meta.finalWatermark],
    },
    {
      name: '22. [subscribe] group-read.ts memory entry changes after a commit end (unscoped mailbox)',
      sql: mailboxChangesSql(false),
      params: [meta.world.worldId, rawId, after, meta.finalWatermark],
    },
    {
      name: '23. [activity] role-activity-read.ts events() (world scope roleId=NULL)',
      sql: `SELECT e.event_json, ae.ordinal FROM activity_events ae
        JOIN events e USING (event_id) WHERE 1 = 1 AND ae.commit_sequence > ? AND ae.commit_sequence <= ?
        ORDER BY ae.commit_sequence DESC, ae.ordinal DESC, ae.event_id DESC`,
      params: [0, meta.finalWatermark],
    },
    {
      name: '24. [activity] role-activity-read.ts events() (role scope roleId=ceo)',
      sql: `SELECT e.event_json, are.ordinal FROM activity_role_events are
        JOIN events e USING (event_id) WHERE are.role_id = ? AND are.commit_sequence > ? AND are.commit_sequence <= ?
        ORDER BY are.commit_sequence DESC, are.ordinal DESC, are.event_id DESC`,
      params: [rawId, 0, meta.finalWatermark],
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
      sql: 'SELECT * FROM memory_blind_originals WHERE published_commit_sequence > ? ORDER BY published_commit_sequence, conversation_id, reply_id',
      params: [0],
    },
    {
      name: '33. [read] group-read.ts canReadRevealedMail() (per visible message N+1)',
      sql: `SELECT b.author_json, b.collector_json FROM current_rows r
        LEFT JOIN memory_blind_originals b ON b.conversation_id=r.value_json ->> '$.conversationId'
          AND b.reply_id=r.value_json ->> '$.replyId'
        WHERE r.domain='conversations.revealDelivery' AND r.value_json ->> '$.mail.messageId'=?`,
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
    {
      name: '37. [delete] final-collection.ts letterCompletion() sent routes by message ID',
      sql: `SELECT id FROM current_rows WHERE domain='devices.peerSentLetter' AND value_json ->> '$.messageId'=?`,
      params: [sampleMsg.id],
    },
    {
      name: '38. [delete] final-collection.ts letterCompletion() unpublished memory source',
      sql: 'SELECT 1 FROM memory_pending_sources WHERE message_id=? LIMIT 1',
      params: [sampleMsg.id],
    },
    {
      name: '39. [delete] writer.ts deletes a letter row by key and expected version',
      sql: 'DELETE FROM current_rows WHERE domain=? AND id=? AND version=?',
      params: ['conversations.message', sampleMsg.id, 1],
    },
  ];
}

export function collectExplainPlans(options) {
  const { dbDir, tiers } = options;
  if (!dbDir) throw new Error('collectExplainPlans requires dbDir');
  assertAllowedPath(dbDir, 'dbDir');

  let selectedTiers = tiers;
  if (!selectedTiers || selectedTiers.length === 0) {
    const defaults = ['1k-5', '1k-50', '1k-500'].filter(t => existsSync(join(dbDir, t, 'meta.json')));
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
      const rawId = 'raw';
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
