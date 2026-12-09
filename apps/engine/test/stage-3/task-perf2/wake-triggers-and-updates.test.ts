import { expect, it } from 'vitest';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { orderedUuid } from '@rawdesk/command-runtime/round-ports';
import type { RoundRef } from '@rawdesk/contracts/round';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { openRoleActivityRead } from '@rawdesk/sqlite-store/role-activity-read';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { remoteActivity } from '../../../src/execution/remote-evidence.js';
import { recoverWakeWork } from '../../../src/execution/triggers.js';
import { markFreshWakeRequest, prepareMailWake, put } from '../../../src/execution/wake.js';
import { readWorldActivity } from '../../../src/runtime/activity-page.js';
import { RoundUpdates } from '../../../src/runtime/round-updates.js';

const world = { deviceId: 'mac', instanceId: 'p2-eng', worldId: 'world-p2-eng' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const roleActive = { ...world, roleId: 'active' };
const roleArchived = { ...world, roleId: 'archived' };
const ownerCaller = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const wire = (method: string, commandId: string) => ({ protocolMajor: 1 as const, target: world, method, commandId, params: {} });

it('recoverWakeWork uses partial indexes (occupancy_attempt_unsent / outbox_attempt_open) and filters archived workers', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  try {
    const planUnsent = (db.prepare(`EXPLAIN QUERY PLAN
      SELECT a.id AS id FROM current_rows a CROSS JOIN outbox action
      ON CAST(action.payload_json ->> '$.attemptId' AS TEXT)=a.id
      WHERE a.domain='occupancy.attempt'
        AND a.value_json ->> '$.state'='starting' AND a.value_json ->> '$.inputState'='intentRecorded'
        AND action.kind IN ('execution.openRound', 'execution.openOccurrence')
        AND NOT EXISTS (SELECT 1 FROM current_rows w WHERE w.domain='organization.worker' AND w.id=a.value_json ->> '$.binding.round.role.roleId' AND w.value_json ->> '$.archived'=1)
      ORDER BY action.commit_sequence, a.id`).all() as { detail: string }[]).map(r => r.detail).join(' | ');
    expect(planUnsent).toContain('occupancy_attempt_unsent');
    expect(planUnsent).toContain('outbox_attempt_open');
    expect(planUnsent).not.toMatch(/\bSCAN outbox\b/);

    const planMail = (db.prepare(`EXPLAIN QUERY PLAN
      SELECT value_json -> '$.recipient' AS role FROM current_rows
      WHERE domain='wakeups.mail' AND value_json ->> '$.status'='pending' ORDER BY id`).all() as { detail: string }[])
      .map(r => r.detail).join(' | ');
    expect(planMail).toContain('wakeups_mail_pending');
    expect(planMail).not.toMatch(/\bSCAN current_rows\b/);

    db.exec('BEGIN IMMEDIATE');
    db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES('organization.worker','archived',1,?,1)")
      .run(JSON.stringify({ role: roleArchived, version: 1, archived: true }));
    db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES('occupancy.attempt','att-act',1,?,1)")
      .run(JSON.stringify({ state: 'starting', inputState: 'intentRecorded', binding: { round: { role: roleActive, sessionId: 's1', attemptId: 'att-act', roundId: 'att-act', occupancyGeneration: 1 } } }));
    db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES('occupancy.attempt','att-arch',1,?,1)")
      .run(JSON.stringify({ state: 'starting', inputState: 'intentRecorded', binding: { round: { role: roleArchived, sessionId: 's2', attemptId: 'att-arch', roundId: 'att-arch', occupancyGeneration: 1 } } }));
    db.prepare("INSERT INTO outbox(action_id,command_id,kind,payload_json,commit_sequence) VALUES('act-1','c1','execution.openRound',?,2)")
      .run(JSON.stringify({ attemptId: 'att-act' }));
    db.prepare("INSERT INTO outbox(action_id,command_id,kind,payload_json,commit_sequence) VALUES('act-2','c2','execution.openRound',?,1)")
      .run(JSON.stringify({ attemptId: 'att-arch' }));
    db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES('wakeups.mail','active',1,?,2)")
      .run(JSON.stringify({ status: 'pending', recipient: roleActive }));
    db.exec('COMMIT');

    const recovered = recoverWakeWork(db, 10_000);
    expect(recovered.unsent).toEqual(['att-act']);
    expect(recovered.mail).toEqual([roleActive]);
  } finally {
    db.close();
  }
});

it('remoteActivity and readWorldActivity reflect remoteLaunch state and RoundUpdates handles lazy init safely', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  try {
    const viewer = { author: { ...world, kind: 'owner' as const, subjectId: 'owner' }, trustedOwner: true };
    const reader = remoteActivity(db, world, viewer);
    const activityReader = openRoleActivityRead(db, { world }, viewer);
    const roundRef: RoundRef = { role: roleActive, sessionId: 's1', attemptId: 'a1', roundId: 'r1', occupancyGeneration: 1 };
    expect(reader.readRoleEvidence(roleActive, roundRef, activityReader)).toBeUndefined();

    db.exec('BEGIN IMMEDIATE');
    db.prepare('UPDATE world_state SET commit_sequence = 1 WHERE singleton = 1').run();
    db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES('execution.remoteLaunch','l1',1,?,1)")
      .run(JSON.stringify({ round: roundRef, execution: { deviceId: 'peer', instanceId: 'p1' }, status: 'running' }));
    db.exec('COMMIT');

    expect(() => reader.readRoleEvidence(roleActive, roundRef, activityReader)).not.toThrow();
    const page = readWorldActivity(db, world, {
      request: { protocolMajor: 1, commandId: 'act-q1', method: 'activity.query', target: world, params: {} },
      caller: ownerCaller,
      trustedOwner: true,
    }, { connectionGeneration: 1 });
    expect(page).toMatchObject({ committedThrough: 1, position: { watermark: 1 } });

    const updates = new RoundUpdates(() => {});
    expect(updates.read(db, roleActive, viewer, false, false)).toEqual({ speechDraft: undefined });
    updates.committed({ commitSequence: 1, committedAtMs: 1000, changes: [] });
    expect(updates.read(db, roleActive, viewer, false, false)).toEqual({ speechDraft: undefined });
  } finally {
    db.close();
  }
});

it('markFreshWakeRequest produces identical committed rows vs normal prepareMailWake and still honors existing intent/conflicts', () => {
  const runCase = (markFresh: boolean) => {
    const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
    try {
      const writer = worldTransactions(db, world);
      const budget = createBudgetPort();
      const workspace = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
      const sessionId = 'sess-w1';
      let accountRef = '';
      writer.commit(wire('fixture.setup', 'setup-1'), ownerCaller, (tx) => {
        const reg = registerAccount(tx, { driverId: 'codex', configRef: 'cfg', authMode: 'subscription', execution: host });
        accountRef = reg.result.accountRef;
        tx.apply(reg.changes);
        tx.apply(assignOccupant(tx, roleActive, {
          scope: 'world', worldId: world.worldId, execution: host, driverVersion: '1', accountConfigVersion: '1',
          accountRef, model: 'codex-default', relationVersion: 1, ruleVersion: 0, grantVersion: 0, settingsVersion: '1',
          accountWindowIds: [], sessionId,
        }, 0));
        put(tx, { domain: 'organization.world', id: world.worldId }, { office: workspace, roleIds: ['active'] });
        put(tx, { domain: 'organization.role', id: 'active' }, { displayName: 'active', scope: 'world', worldId: world.worldId });
        put(tx, { domain: 'conversations.membership', id: 'panel' }, {
          kind: 'group',
          members: [{ ...world, kind: 'owner', subjectId: 'owner' }, { ...world, kind: 'role', subjectId: 'active' }],
        });
        put(tx, { domain: 'conversations.message', id: 'mail-w1' }, {
          messageId: 'mail-w1', commandId: 'setup-1', conversationId: 'panel', memberVersion: 1, workspace,
          sender: { ...world, kind: 'owner', subjectId: 'owner' }, recipients: [roleActive], mentions: [roleActive],
          scope: 'world', worldId: world.worldId, body: 'wake up',
        });
        put(tx, { domain: 'conversations.delivery', id: JSON.stringify(['mail-w1', roleActive.roleId]) }, {
          messageId: 'mail-w1', memberVersion: 1, recipient: roleActive, status: 'pending',
        });
        put(tx, mailWakeupRef(roleActive), { role: roleActive, status: 'pending' });
        return { status: 'applied', commandId: 'setup-1', result: {}, commitSequence: tx.commitSequence };
      });

      const attemptId = orderedUuid();
      const round: RoundRef = { role: roleActive, occupancyGeneration: 1, sessionId, roundId: attemptId, attemptId };
      const req = {
        round,
        tree: { treeId: orderedUuid(), launchId: orderedUuid(), treeGeneration: 1 },
        workspace,
        credentialRefs: [],
        estimate: {
          intentId: `mail/${attemptId}`, currency: 'USD', estimatedMicros: 10,
          windows: [],
          basis: { kind: 'estimated' as const, observedAtMs: 1, sourceRef: 'estimate' },
        },
      };
      if (markFresh) markFreshWakeRequest(req);

      const first = writer.commit(wire('fixture.wake', 'wake-1'), ownerCaller, (tx) => ({
        status: 'applied', commandId: 'wake-1', commitSequence: tx.commitSequence,
        result: { prepared: prepareMailWake(db, tx, budget, req) },
      })) as { result: { prepared?: { round: RoundRef; messageIds: string[] } } };
      // Idempotent retry with the same request returns the existing intent without creating duplicate rows.
      const second = writer.commit(wire('fixture.wake2', 'wake-2'), ownerCaller, (tx) => ({
        status: 'applied', commandId: 'wake-2', commitSequence: tx.commitSequence,
        result: { prepared: prepareMailWake(db, tx, budget, req) },
      })) as { result: { prepared?: { round: RoundRef; messageIds: string[] } } };
      // A subsequent attempt after the wake is already inRound/occupied returns undefined cleanly (even if marked fresh).
      const attempt2 = orderedUuid();
      const req2 = {
        round: { role: roleActive, occupancyGeneration: 1, sessionId, roundId: attempt2, attemptId: attempt2 },
        tree: { treeId: orderedUuid(), launchId: orderedUuid(), treeGeneration: 1 },
        workspace,
        credentialRefs: [],
        estimate: {
          intentId: `mail/${attempt2}`, currency: 'USD', estimatedMicros: 10,
          windows: [],
          basis: { kind: 'estimated' as const, observedAtMs: 2, sourceRef: 'estimate' },
        },
      };
      if (markFresh) markFreshWakeRequest(req2);
      const third = writer.commit(wire('fixture.wake3', 'wake-3'), ownerCaller, (tx) => ({
        status: 'applied', commandId: 'wake-3', commitSequence: tx.commitSequence,
        result: { prepared: prepareMailWake(db, tx, budget, req2) },
      })) as { result: { prepared?: unknown } };
      const domains = db.prepare("SELECT domain, count(*) AS c FROM current_rows GROUP BY domain ORDER BY domain").all();
      return {
        firstPrepared: first.result.prepared,
        secondPrepared: second.result.prepared,
        thirdPrepared: third.result.prepared,
        domains,
      };
    } finally {
      db.close();
    }
  };

  const normal = runCase(false);
  const fresh = runCase(true);
  expect(normal.firstPrepared?.messageIds).toEqual(['mail-w1']);
  expect(fresh.firstPrepared?.messageIds).toEqual(['mail-w1']);
  expect(normal.secondPrepared).toEqual(normal.firstPrepared);
  expect(fresh.secondPrepared).toEqual(fresh.firstPrepared);
  expect(normal.thirdPrepared).toBeUndefined();
  expect(fresh.thirdPrepared).toBeUndefined();
  expect(fresh.domains).toEqual(normal.domains);
});
