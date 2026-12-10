import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { archiveWorker } from '@rawdesk/organization/workers';
import type { ScheduleRule } from '@rawdesk/contracts/collaboration';
import { setDispatch } from '@rawdesk/occupancy/close-worker';
import { systemMessage } from '@rawdesk/owner-inbox/system-messages';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import * as holder from '../../../src/execution/broker.js';
import { confirmTree, consumeOpenPermit, dispatchWake, markUnconfirmed, prepareDispatch, takeOpen } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport, recordRoundFailure } from '../../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { mailSchedule } from '../../../src/execution/schedule.js';
import { recoverWakeWork, scanSchedules, triggerHandlers } from '../../../src/execution/triggers.js';
import { countUnsent, unsentReminderId, unsentStreakRef } from '../../../src/execution/unsent-streak.js';
import { clearRetiredWorkerWakes, prepareMailWake, refreshWake, seatWorkspace, type WakeRequest } from '../../../src/execution/wake.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { account, editor, fixture, host, owner, repo, studio, world } from '../../stage-2/task-4/fixture.js';
import { header, link, scope } from '../../stage-2/task-11/fixture.js';

const reminderId = unsentReminderId(editor.roleId);
const backoffStepsMs = [60_000, 300_000, 1_800_000, 3_600_000, 3_600_000] as const;

function utcClock(atMs: number) {
  return new Date(atMs).toISOString().slice(11, 19) + ' UTC';
}

function failing(initialClockMs = Date.parse('2026-12-09T10:00:00Z'), db = openWorldDatabase({ path: ':memory:', world })) {
  const f = fixture(db);
  onTestFinished(() => f.db.close());
  f.post(scope, 'new', repo, editor);
  let clockMs = initialClockMs;
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  async function failOnce(invalidFormat = false, occurrence?: WakeRequest['occurrence']) {
    const request: WakeRequest = f.write(tx => {
      const workspace = occurrence ? seatWorkspace(f.db, tx, editor, scope) : repo;
      const roleInput = settingsFor(tx, editor, { scope, workspace });
      const { sessionId, occupancyGeneration } = prepareRoleSession(f.db, tx, editor, roleInput, account, { hotReload: true })!;
      const round = { role: editor, sessionId, occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
      return {
        roleInput, round, ...(occurrence && { occurrence }),
        tree: { launchId: sessionId, treeId: sessionId, treeGeneration: 1 }, workspace, credentialRefs: [],
        estimate: {
          intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
          basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' },
        },
      };
    });
    const intent = f.write(tx => prepareMailWake(f.db, tx, f.budget, request));
    expect(intent, 'the returned input prepares an attempt').toBeTruthy();
    const dispatch = f.write(tx => prepareDispatch(tx, intent!, link, 'build'))!;
    await expect(dispatchWake(dispatch, {
      open: async () => { if (invalidFormat) JSON.parse('unframed output'); throw Error('Cannot match ACP session response'); },
      unconfirmed: async failure => { f.write(tx => recordRoundFailure(f.db, tx, { ...failure, nowMs: clockMs })); },
    })).rejects.toThrow();
    return request.round.attemptId;
  }
  const openReminders = (kind: 'execution.unsent' | 'execution.invalidReport' = 'execution.unsent') =>
    f.write(() => f.db.prepare(`SELECT id FROM current_rows WHERE domain='owner-inbox.item'
      AND value_json->>'$.kind'=? AND value_json->>'$.status'='open'`).all(kind).map(r => String(r.id)));
  const projected = (id = reminderId) => f.write(tx => {
    const item = tx.readRow({ domain: 'owner-inbox.item', id })?.value;
    return item && systemMessage(tx, item as Parameters<typeof systemMessage>[1]);
  });
  return {
    ...f, row, failOnce, openReminders, projected,
    now: () => clockMs,
    advance: (ms: number) => { clockMs += ms; return clockMs; },
    setClock: (ms: number) => { clockMs = ms; },
  };
}

// Updated PR #36 test 1 + backoff steps 1m/5m/30m/1h/1h + recoverWakeWork gating.
it('keeps one per-role reminder across consecutive unsent rounds and backs off starting at attempt 3', async () => {
  const f = failing();
  const base = f.now();

  await f.failOnce();
  expect(f.openReminders('execution.unsent')).toEqual([reminderId]);
  expect(f.openReminders('execution.invalidReport')).toEqual([]);
  expect(f.row('owner-inbox.item', reminderId)).toMatchObject({
    kind: 'execution.unsent', status: 'open',
    body: 'editor 连续 1 次没能把消息发给 Agent，即将重试。',
  });
  expect(f.projected()).toMatchObject({ category: 'reminder', kind: 'execution.unsent', state: 'active' });
  expect(f.row('wakeups.mail', editor.roleId)?.status).toBe('pending');
  expect(recoverWakeWork(f.db, base).mail).toEqual([editor]);

  f.advance(1000);
  const second = await f.failOnce();
  expect(f.openReminders('execution.unsent')).toEqual([reminderId]);
  expect(f.row('owner-inbox.systemDetails', reminderId)).toMatchObject({
    attemptId: second, unsent: true, invalidFormat: false, unsentCount: 2, reason: 'Cannot match ACP session response',
  });
  expect(recoverWakeWork(f.db, f.now()).mail).toEqual([editor]);

  for (const [index, waitMs] of backoffStepsMs.entries()) {
    f.advance(1000);
    const failedAt = f.now();
    const expectedDue = failedAt + waitMs;
    await f.failOnce();
    const count = index + 3;
    expect(f.openReminders('execution.unsent')).toEqual([reminderId]);
    expect(f.row('owner-inbox.item', reminderId)).toMatchObject({
      body: `editor 连续 ${count} 次没能把消息发给 Agent，将于 ${utcClock(expectedDue)} 再试。`,
    });
    expect(f.row('owner-inbox.systemDetails', reminderId)).toMatchObject({ unsentCount: count, nextRetryAtMs: expectedDue });
    expect(f.row('execution.unsentStreak', editor.roleId)).toEqual({ count, nextRetryAtMs: expectedDue });
    expect(f.row('execution.mailInput', JSON.stringify(['new', editor.roleId]))?.attemptId).toBeNull();
    expect(f.row('wakeups.mail', editor.roleId)?.status).toBe('pending');

    expect(recoverWakeWork(f.db, expectedDue - 1)).toMatchObject({ mail: [], nextSchedule: expectedDue });
    expect(recoverWakeWork(f.db, expectedDue).mail).toEqual([editor]);
    f.setClock(expectedDue);
  }
});

// Updated PR #36 test 2: invalidFormat unsent rounds share the same per-role reminder, streak, and backoff.
it('counts invalidFormat unsent rounds in the same per-role reminder and backoff without separate invalidReport rows', async () => {
  const f = failing();
  await f.failOnce(true);
  await f.failOnce(false);
  f.advance(1000);
  const thirdAt = f.now();
  await f.failOnce(true);

  expect(f.openReminders('execution.invalidReport')).toEqual([]);
  expect(f.openReminders('execution.unsent')).toEqual([reminderId]);
  expect(f.row('owner-inbox.systemDetails', reminderId)).toMatchObject({
    unsentCount: 3, invalidFormat: true, nextRetryAtMs: thirdAt + 60_000, reason: expect.any(String),
  });
  expect(recoverWakeWork(f.db, thirdAt + 59_999)).toMatchObject({ mail: [], nextSchedule: thirdAt + 60_000 });
  expect(recoverWakeWork(f.db, thirdAt + 60_000).mail).toEqual([editor]);
});

// Requirement 8 bullet 2 + mailSchedule timer: scheduled occurrence rounds share backoff and do not busy-loop.
it('applies the backoff schedule to occurrence rounds and arms the scheduler timer cleanly without sleeping', async () => {
  const f = failing();
  const dueAt = f.now();
  const rule: ScheduleRule = {
    ruleId: 'hourly', scope, localTime: '2026-12-09T10:00:00',
    timeZone: 'UTC', overlap: 'earlier', gap: 'skip', missed: 'catchUp', prompt: 'Scheduled check',
  };
  expect(execute(f.writer, {
    target: editor, method: 'wakeups.schedule', params: rule, protocolMajor: 1, commandId: 'sched-1',
  }, owner, triggerHandlers(() => dueAt)['wakeups.schedule']).status).toBe('applied');
  f.write(tx => scanSchedules(f.db, tx, dueAt, dueAt, 'scan-1'));
  // Remove mail so we drive pure occurrence wakes (with no queued mail clearing).
  f.write(tx => {
    const mailWake = tx.readRow({ domain: 'wakeups.mail', id: editor.roleId });
    if (mailWake) tx.apply({ rows: [{ ref: { domain: 'wakeups.mail', id: editor.roleId }, expectedVersion: mailWake.version, next: { version: mailWake.version + 1, value: { ...mailWake.value, status: 'idle' } } }] });
  });
  const [occ] = recoverWakeWork(f.db, dueAt).occurrences;
  expect(occ).toBeDefined();
  const occReq: WakeRequest['occurrence'] = { id: occ!.occurrenceId, nowMs: dueAt, boundary: () => true };

  await f.failOnce(false, occReq);
  expect(recoverWakeWork(f.db, f.now()).occurrences).toEqual([occ]);
  await f.failOnce(false, occReq);
  expect(recoverWakeWork(f.db, f.now()).occurrences).toEqual([occ]);
  const thirdAt = f.advance(500);
  await f.failOnce(false, occReq);

  const expectedDue = thirdAt + 60_000;
  expect(recoverWakeWork(f.db, expectedDue - 1)).toMatchObject({ occurrences: [], mail: [], nextSchedule: expectedDue });
  expect(recoverWakeWork(f.db, expectedDue).occurrences).toEqual([occ]);

  // Verify mailSchedule + startTriggerPolling holds the occurrence until expectedDue without tight-looping.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'], now: thirdAt });
  const broker = vi.spyOn(holder, 'broker').mockResolvedValue({ ready: true, generation: 'engine' });
  const wakes: Array<string | undefined> = [];
  const scheduler = mailSchedule({
    options: { instance: host, endpoint: { instanceRoot: '', instanceId: host.instanceId }, launch: 'engine', buildId: 'b', previous: [], build: { buildId: 'b', artifactDigest: '1'.repeat(64) } },
    world, db: f.db, state: { active: true, closing: false, relinquished: false },
    commit: worldCommit(f.writer, world, owner), committed: { postMessage() {} }, forget() {}, liveControls: new Map(),
    now: () => Date.now(),
    async wake(_role, _unsent, occurrence) { wakes.push(occurrence?.id); },
  });
  try {
    scheduler.schedule();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(wakes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(wakes).toEqual([occ!.occurrenceId]);
  } finally {
    scheduler.close();
    broker.mockRestore();
    vi.useRealTimers();
  }
});

// Requirement 8 bullet 4 + Req 6 (no attemptId): persisted backoff survives simulated restart.
it('persists backoff without attemptId and resumes the remaining wait after an engine restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-unsent-restart-'));
  const dbPath = join(dir, 'world.sqlite');
  let clockMs = Date.parse('2026-12-09T11:00:00Z');
  const firstDb = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
  const first = fixture(firstDb);
  let closedFirst = false;
  let reopenDb: ReturnType<typeof openWorldDatabase> | undefined;
  let scheduler: ReturnType<typeof mailSchedule> | undefined;
  let brokerSpy: ReturnType<typeof vi.spyOn> | undefined;
  onTestFinished(() => {
    scheduler?.close();
    brokerSpy?.mockRestore();
    vi.useRealTimers();
    if (!closedFirst) firstDb.close();
    reopenDb?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  first.post(scope, 'persist-mail', repo, editor);
  for (let n = 1; n <= 3; n++) {
    clockMs += 1000;
    const req: WakeRequest = first.write(tx => {
      const roleInput = settingsFor(tx, editor, { scope, workspace: repo });
      const { sessionId, occupancyGeneration } = prepareRoleSession(firstDb, tx, editor, roleInput, account, { hotReload: true })!;
      const round = { role: editor, sessionId, occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
      return {
        roleInput, round, tree: { launchId: sessionId, treeId: sessionId, treeGeneration: 1 }, workspace: repo, credentialRefs: [],
        estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
          basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } },
      };
    });
    const intent = first.write(tx => prepareMailWake(firstDb, tx, first.budget, req))!;
    const dispatch = first.write(tx => prepareDispatch(tx, intent, link, 'build'))!;
    await expect(dispatchWake(dispatch, {
      open: async () => { throw Error('offline'); },
      unconfirmed: async failure => { first.write(tx => recordRoundFailure(firstDb, tx, { ...failure, nowMs: clockMs })); },
    })).rejects.toThrow();
  }
  const streak = first.write(tx => tx.readRow(unsentStreakRef(editor.roleId))?.value);
  expect(streak).toEqual({ count: 3, nextRetryAtMs: clockMs + 60_000 });
  expect(streak).not.toHaveProperty('attemptId');
  firstDb.close();
  closedFirst = true;

  // Simulated restart 20s later: remaining backoff is 40_000ms.
  const restartAt = clockMs + 20_000;
  reopenDb = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
  expect(recoverWakeWork(reopenDb, restartAt)).toMatchObject({ mail: [], nextSchedule: clockMs + 60_000 });

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'], now: restartAt });
  brokerSpy = vi.spyOn(holder, 'broker').mockResolvedValue({ ready: true, generation: 'restarted-engine' });
  const woken: string[] = [];
  const restartedWriter = worldTransactions(reopenDb, world);
  scheduler = mailSchedule({
    options: { instance: host, endpoint: { instanceRoot: '', instanceId: host.instanceId }, launch: 'restarted-engine', buildId: 'b', previous: [], build: { buildId: 'b', artifactDigest: '1'.repeat(64) } },
    world, db: reopenDb, state: { active: true, closing: false, relinquished: false },
    commit: worldCommit(restartedWriter, world, owner), committed: { postMessage() {} }, forget() {}, liveControls: new Map(),
    now: () => Date.now(),
    async wake(role) { woken.push(role.roleId); },
  });
  scheduler.recover();
  await vi.advanceTimersByTimeAsync(39_999);
  expect(woken).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(woken).toEqual([editor.roleId]);
});

// Requirement 8 bullet 5: new incoming mail (and occupied dispatch bump) grant exactly one early retry.
it('allows one early retry on new incoming mail or resumed dispatch while keeping backoff for subsequent failures', async () => {
  const f = failing();
  for (let n = 1; n <= 3; n++) { f.advance(1000); await f.failOnce(); }
  const firstHoldDue = f.now() + 60_000;
  expect(recoverWakeWork(f.db, f.now() + 1000).mail).toEqual([]);

  // New mail re-marks wakeups.mail pending with a newer commit_sequence -> 1 early try allowed.
  f.advance(1000);
  f.post(scope, 'urgent-mail', repo, editor);
  expect(recoverWakeWork(f.db, f.now()).mail).toEqual([editor]);

  // If that early try fails too, backoff increases to 5m and suppresses further tries until due.
  const fourthAt = f.now();
  await f.failOnce();
  expect(recoverWakeWork(f.db, fourthAt + 1000)).toMatchObject({ mail: [], nextSchedule: fourthAt + 300_000 });
  expect(firstHoldDue).toBeLessThan(fourthAt + 300_000);

  // Pausing occupancy.dispatch must not bypass backoff; unpausing/handoff publish grants 1 early try.
  f.advance(1000);
  f.write(tx => tx.apply(setDispatch(tx, editor, true, 0).changes));
  expect(recoverWakeWork(f.db, f.now()).mail).toEqual([]);
  f.write(tx => tx.apply(setDispatch(tx, editor, false, 1).changes));
  expect(recoverWakeWork(f.db, f.now()).mail).toEqual([editor]);
  const fifthAt = f.now();
  await f.failOnce();
  expect(recoverWakeWork(f.db, fifthAt + 1000)).toMatchObject({ mail: [], nextSchedule: fifthAt + 1_800_000 });
});

// Updated PR #36 test 3 + Requirement 8 bullet 6 + handled removal.
it('clears the reminder only when a round carrying mail opens, not for occurrence-only rounds, and omits handled', async () => {
  const f = failing();
  for (let n = 1; n <= 3; n++) { f.advance(1000); await f.failOnce(); }
  const afterThird = f.row(unsentStreakRef(editor.roleId).domain, editor.roleId);
  expect(afterThird).toEqual({ count: 3, nextRetryAtMs: f.now() + 60_000 });

  // 1. Open a genuine occurrence-only round (messageIds: []): reminder and streak MUST stay active.
  const occTime = f.now();
  const rule: ScheduleRule = {
    ruleId: 'occ-no-clear', scope, localTime: '2026-12-09T10:00:00',
    timeZone: 'UTC', overlap: 'earlier', gap: 'skip', missed: 'catchUp', prompt: 'Occurrence only',
  };
  expect(execute(f.writer, {
    target: editor, method: 'wakeups.schedule', params: rule, protocolMajor: 1, commandId: 'sched-noclear',
  }, owner, triggerHandlers(() => occTime)['wakeups.schedule']).status).toBe('applied');
  f.write(tx => scanSchedules(f.db, tx, occTime, occTime, 'scan-noclear'));
  const [occ] = recoverWakeWork(f.db, occTime + 60_000).occurrences;
  expect(occ).toBeDefined();

  // Consume the earlier mail delivery so prepareMailWake constructs an occurrence-only intent (messageIds: []).
  const occOpen = f.write(tx => {
    const deliveryId = JSON.stringify(['new', editor.roleId]);
    const d = tx.readRow({ domain: 'conversations.delivery', id: deliveryId });
    if (d) tx.apply({ rows: [{ ref: { domain: 'conversations.delivery', id: deliveryId }, expectedVersion: d.version, next: { version: d.version + 1, value: { ...d.value, status: 'consumed' } } }] });
    const workspace = seatWorkspace(f.db, tx, editor, scope);
    const roleInput = settingsFor(tx, editor, { scope, workspace });
    const { sessionId, occupancyGeneration } = prepareRoleSession(f.db, tx, editor, roleInput, account, { hotReload: true })!;
    const round = { role: editor, sessionId, occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
    const tree = { launchId: sessionId, treeId: sessionId, treeGeneration: 1 };
    const req: WakeRequest = {
      roleInput, round, tree, workspace, credentialRefs: [],
      occurrence: { id: occ!.occurrenceId, nowMs: occTime, boundary: () => true },
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } },
    };
    const intent = prepareMailWake(f.db, tx, f.budget, req)!;
    expect(intent.messageIds).toEqual([]);
    const frame = takeOpen(tx, round.attemptId, link, { kind: 'tree.challenge', challenge: 'nonce', tree, header: header(round.attemptId) }, 'build')!;
    expect(consumeOpenPermit(tx, f.budget, frame.permit)).toBe('consumed');
    return { intent, frame, round, tree, workspace };
  });
  f.write(tx => {
    const reqHeader = { ...occOpen.frame.header, requestId: 'open-occ-' + occOpen.round.attemptId };
    confirmTree(tx, occOpen.round.attemptId, link, {
      kind: 'tree.identity', tree: occOpen.tree, header: occOpen.frame.header, challenge: 'nonce',
      bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
      proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 },
    });
    ingestInterventionReport(f.db, tx, f.budget, link, occOpen.tree, {
      kind: 'driver.roundOpenedV2', header: reqHeader, openRequestId: occOpen.frame.header.requestId,
      target: { round: occOpen.round, vendorSessionId: occOpen.round.sessionId, vendorConnectionGeneration: 1 }, sourceRef: 'raw/occ-open',
      session: { tree: occOpen.tree, driverLaunchId: 'h', vendorInstanceId: 'v' },
      runtime: { driverId: 'fixture', platform: process.platform, authMode: 'subscription', execution: host,
        configurationDigest: 'cfg', accountRef: occOpen.frame.permit.binding.accountRef, accountConfigVersion: occOpen.frame.permit.binding.accountConfigVersion },
      workspaceIdentity: { workspace: occOpen.workspace, volumeId: 'volume', fileId: occOpen.workspace.relativePath },
    });
  });
  expect(f.row(unsentStreakRef(editor.roleId).domain, editor.roleId)).toEqual(afterThird);
  expect(f.row('owner-inbox.item', reminderId)).toMatchObject({ status: 'open' });

  // End occurrence round, then post & open a real mail round (intent.messageIds.length > 0).
  f.finish(occOpen.frame);
  f.post(scope, 'real-mail', repo, editor);
  const mailOpen = f.open(editor, scope, repo);
  expect(mailOpen.intent.messageIds).toContain('real-mail');
  f.accept(mailOpen.frame, true);

  expect(f.row(unsentStreakRef(editor.roleId).domain, editor.roleId)).toEqual({ count: 0 });
  const settled = f.row('owner-inbox.item', reminderId);
  expect(settled).toMatchObject({ status: 'resolved', kind: 'execution.unsent' });
  const message = f.write(tx => systemMessage(tx, settled as Parameters<typeof systemMessage>[1]));
  expect(message).toMatchObject({ category: 'reminder', kind: 'execution.unsent', state: 'cleared' });
  expect(message?.details).not.toHaveProperty('handled');

  // Also confirm execution.invalidReport no longer carries details.handled even when resolved.
  const invalidMsg = f.write(tx => systemMessage(tx, {
    itemId: JSON.stringify(['execution.invalidReport', 'remote-1']),
    sourceId: 'remote-1', kind: 'execution.invalidReport', scope: 'node', scopeId: 'a', worldId: editor.worldId,
    sourceRole: editor, conversationId: 'owner/' + editor.roleId, body: '执行机已确认收到原启动号。',
    status: 'resolved', visibility: 'owner',
  }));
  expect(invalidMsg?.details).not.toHaveProperty('handled');
});

// Requirement 8 bullet 7: retiring a temporary Worker clears its unsent reminder and resets streak count.
it('clears the unsent reminder and streak when a temporary Worker retires', async () => {
  const f = failing();
  const unused = (): never => { throw Error('Unexpected service'); };
  const workers = assignmentHandlers({
    settingsFor: () => ({ ...account, relationVersion: 1, settingsVersion: '1' }),
    sessions: { revoke: unused },
    artifacts: { registered: unused },
  });
  const spawned = execute(f.writer, {
    protocolMajor: 1, commandId: 'spawn-temp', method: 'organization.spawnWorker', target: editor,
    params: { baseRoleId: editor.roleId, displayName: '临时编辑' },
  }, owner, workers['organization.spawnWorker']);
  if ('error' in spawned) throw spawned.error;
  const workerRole = (spawned.result as { role: typeof editor }).role;

  f.post(scope, 'temp-mail', studio, workerRole);
  const request: WakeRequest = f.write(tx => {
    const roleInput = settingsFor(tx, workerRole, { scope, workspace: studio });
    const { sessionId, occupancyGeneration } = prepareRoleSession(f.db, tx, workerRole, roleInput, account, { hotReload: true })!;
    const round = { role: workerRole, sessionId, occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
    return {
      roleInput, round, tree: { launchId: sessionId, treeId: sessionId, treeGeneration: 1 }, workspace: studio, credentialRefs: [],
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } },
    };
  });
  const intent = f.write(tx => prepareMailWake(f.db, tx, f.budget, request))!;
  const dispatch = f.write(tx => prepareDispatch(tx, intent, link, 'build'))!;
  await expect(dispatchWake(dispatch, {
    open: async () => { throw Error('temp host error'); },
    unconfirmed: async failure => { f.write(tx => markUnconfirmed(tx, failure, f.now())); },
  })).rejects.toThrow();

  const tempReminderId = unsentReminderId(workerRole.roleId);
  expect(f.row('owner-inbox.item', tempReminderId)).toMatchObject({ status: 'open', kind: 'execution.unsent' });
  expect(f.row('execution.unsentStreak', workerRole.roleId)).toEqual({ count: 1 });

  f.write(tx => clearRetiredWorkerWakes(f.db, tx, workerRole));
  expect(f.row('execution.unsentStreak', workerRole.roleId)).toEqual({ count: 0 });
  expect(f.row('wakeups.mail', workerRole.roleId)?.status).toBe('idle');
  expect(f.row('owner-inbox.item', tempReminderId)?.status).toBe('resolved');
  expect(f.projected(tempReminderId)).toMatchObject({ category: 'reminder', state: 'cleared' });

  // refreshWake on an already-archived Worker also delegates to clearRetiredWorkerWakes and clears it.
  f.write(tx => {
    countUnsent(tx, workerRole, f.now());
    const item = tx.readRow({ domain: 'owner-inbox.item', id: tempReminderId })!;
    tx.apply({ rows: [{ ref: { domain: 'owner-inbox.item', id: tempReminderId }, expectedVersion: item.version, next: { version: item.version + 1, value: { ...item.value, status: 'open' } } }] });
    const w = tx.readRow({ domain: 'organization.worker', id: workerRole.roleId })!;
    tx.apply(archiveWorker(tx, workerRole, w.version).changes);
    expect(refreshWake(f.db, tx, workerRole)).toBe(false);
  });
  expect(f.row('owner-inbox.item', tempReminderId)?.status).toBe('resolved');
  expect(f.row('execution.unsentStreak', workerRole.roleId)).toEqual({ count: 0 });
});
