import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { canonicalOwnerJSON } from '@rawdesk/command-runtime/owner-authorize';
import type { ScheduleRule } from '@rawdesk/contracts/collaboration';
import type * as D from '@rawdesk/contracts/driver';
import { setDispatch } from '@rawdesk/occupancy/close-worker';
import { endSummary, holdForSummary, type SummaryHandoff } from '@rawdesk/occupancy/handoff';
import { systemMessage } from '@rawdesk/owner-inbox/system-messages';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { accountProfileSnapshotRef } from '../../src/execution/account-recovery.js';
import * as holder from '../../src/execution/broker.js';
import { confirmTree, consumeOpenPermit, dispatchWake, markUnconfirmed, prepareDispatch, takeOpen } from '../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import type { IdleRound } from '../../src/execution/round-preparation.js';
import { mailSchedule } from '../../src/execution/schedule.js';
import { recoverWakeWork, scanSchedules, triggerHandlers } from '../../src/execution/triggers.js';
import { unsentReminderId, unsentStreakRef } from '../../src/execution/unsent-streak.js';
import { prepareAdoption } from '../../src/execution/vendor-turn.js';
import { clearRetiredWorkerWakes, prepareMailWake, put, requeueUnsentMail, seatWorkspace, type MailIntent, type WakeRequest } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { account, ceo, editor, fixture, host, owner, repo, studio, world } from '../support/world.js';
import { borrowMemoryWorldDb } from '../support/db-pool.js';
import { header, link, scope } from '../support/role-commands.js';

const reminderId = unsentReminderId(editor.roleId);
const backoffStepsMs = [60_000, 300_000, 1_800_000, 3_600_000, 3_600_000] as const;

function failing(initialClockMs = Date.parse('2026-12-09T10:00:00Z'), db = borrowMemoryWorldDb(world, false).db) {
  const f = fixture(db);
  onTestFinished(() => f.db.close());
  f.post(scope, 'new', repo, editor);
  let clockMs = initialClockMs;
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  async function failOnce(invalidFormat = false, occurrence?: WakeRequest['occurrence'], reason = 'Cannot match ACP session response') {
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
      open: async () => { if (invalidFormat) JSON.parse('unframed output'); throw Error(reason); },
      unconfirmed: async failure => { f.write(tx => markUnconfirmed(tx, failure, clockMs)); },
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

it('backs off the first unavailable workspace, annotates only returned letters and clears the issue at retry', async () => {
  const f = failing();
  expect(f.offer(scope, 'review', repo).status).toBe('applied');
  f.post(scope, 'other-root', studio, editor);
  const queued = (id: string, role = editor) => f.row('conversations.roundDelivery', JSON.stringify([id, role.roleId]));
  const originCopy = queued('review', ceo);
  const unrelated = queued('other-root');
  const first = await f.failOnce(false, undefined, 'WORKSPACE_UNAVAILABLE');
  const due = f.now() + 60_000;
  for (const id of ['review', 'new']) expect(queued(id)).toMatchObject({
    state: 'queued', reasonCode: 'workspaceUnavailable', reason: expect.stringContaining('工作区目录'), retryAtMs: due,
  });
  expect(queued('review', ceo)).toEqual(originCopy);
  expect(queued('other-root')).toEqual(unrelated);
  expect(f.projected()?.body).toContain('工作区目录');
  expect(f.row('execution.unsentStreak', editor.roleId)).toEqual({ count: 1, nextRetryAtMs: due });
  expect(recoverWakeWork(f.db, due - 1)).toMatchObject({ mail: [], nextSchedule: due });
  expect(recoverWakeWork(f.db, due).mail).toEqual([editor]);

  f.setClock(due);
  await f.failOnce(false, undefined, 'WORKSPACE_UNAVAILABLE');
  const next = due + 300_000;
  expect(queued('review')?.retryAtMs).toBe(next);
  expect(f.openReminders()).toEqual([reminderId]);
  f.setClock(next);
  const retry = f.open(editor, scope, repo);
  expect(retry.intent.messageIds).toContain('review');
  const stale = f.row('execution.mailIntent', first) as MailIntent;
  const failure = { reasonCode: 'workspaceUnavailable' as const, reason: '工作区不可用', retryAtMs: due };
  f.write(tx => {
    markUnconfirmed(tx, { attemptId: first, reason: 'WORKSPACE_UNAVAILABLE' }, next);
    requeueUnsentMail(tx, stale, failure);
  });
  expect(f.row('execution.mailInput', JSON.stringify(['review', editor.roleId]))?.attemptId).toBe(retry.round.attemptId);
  for (const key of ['reasonCode', 'reason', 'retryAtMs']) expect(queued('review')).not.toHaveProperty(key);
  f.accept(retry.frame);
  f.write(tx => requeueUnsentMail(tx, retry.intent, failure));
  expect(queued('review')).toMatchObject({ state: 'consumed' });
  expect(queued('review')).not.toHaveProperty('reasonCode');
  expect(f.openReminders()).toEqual([]);
  expect(f.row('execution.unsentStreak', editor.roleId)).toEqual({ count: 0 });
});

it('does not infer a workspace failure or expose paths from arbitrary startup errors', async () => {
  const f = failing();
  const reason = 'ENOENT: no such file or directory, spawn /private/secret/Agent';
  await f.failOnce(false, undefined, reason);
  const id = JSON.stringify(['new', editor.roleId]);
  const queued = () => f.row('conversations.roundDelivery', id);
  expect(queued()).toMatchObject({ state: 'queued', reasonCode: 'startFailed', reason: expect.stringContaining('启动失败') });
  expect(queued()).not.toHaveProperty('retryAtMs');
  expect(JSON.stringify(queued())).not.toContain('/private/');
  expect(f.projected()?.body).not.toContain('/private/');
  await f.failOnce();
  await f.failOnce();
  expect(queued()).toMatchObject({ reasonCode: 'startFailed', retryAtMs: f.now() + 60_000 });
});

// Protects single per-role reminder reuse, immediate first two retries, and 1m/5m/30m/1h/1h backoff with recoverWakeWork gating.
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
      body: `editor 连续 ${count} 次没能把消息发给 Agent，稍后再试。`,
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

// Protects counting unparsed/invalid-format unsent sends into the same per-role reminder and backoff without stray error cards.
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

// Protects backoff enforcement for scheduled occurrence retries and timer scheduling in mailSchedule without busy-looping.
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

// Protects persisted backoff deadlines across DB close/reopen and engine scheduler recovery.
it('persists backoff deadlines in storage and resumes the remaining wait after an engine restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-unsent-restart-'));
  const dbPath = join(dir, 'world.sqlite');
  let clockMs = Date.parse('2026-12-09T11:00:00Z');
  const firstDb = openWorldDatabase({ path: dbPath, world, testSkipSync: true });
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
      unconfirmed: async failure => { first.write(tx => markUnconfirmed(tx, failure, clockMs)); },
    })).rejects.toThrow();
  }
  expect(first.write(tx => tx.readRow(unsentStreakRef(editor.roleId))?.value)).toEqual({ count: 3, nextRetryAtMs: clockMs + 60_000 });
  firstDb.close();
  closedFirst = true;

  const restartAt = clockMs + 20_000;
  reopenDb = openWorldDatabase({ path: dbPath, world, testSkipSync: true });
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

// Protects single early-retry bypass on new mail (mail only) and on resumed dispatch (mail and scheduled occurrences).
it('allows one early retry on new incoming mail or resumed dispatch while keeping backoff for subsequent failures', async () => {
  const f = failing();
  const occDueAt = f.now();
  const rule: ScheduleRule = {
    ruleId: 'early-occ', scope, localTime: '2026-12-09T10:00:00',
    timeZone: 'UTC', overlap: 'earlier', gap: 'skip', missed: 'catchUp', prompt: 'Early check',
  };
  expect(execute(f.writer, {
    target: editor, method: 'wakeups.schedule', params: rule, protocolMajor: 1, commandId: 'sched-early',
  }, owner, triggerHandlers(() => occDueAt)['wakeups.schedule']).status).toBe('applied');
  f.write(tx => scanSchedules(f.db, tx, occDueAt, occDueAt, 'scan-early'));
  const [occ] = recoverWakeWork(f.db, occDueAt).occurrences;
  expect(occ).toBeDefined();

  for (let n = 1; n <= 3; n++) { f.advance(1000); await f.failOnce(); }
  expect(recoverWakeWork(f.db, f.now() + 1000)).toMatchObject({ mail: [], occurrences: [] });

  f.advance(1000);
  f.post(scope, 'urgent-mail', repo, editor);
  expect(recoverWakeWork(f.db, f.now())).toMatchObject({ mail: [editor], occurrences: [] });

  const fourthAt = f.now();
  await f.failOnce();
  expect(recoverWakeWork(f.db, fourthAt + 1000)).toMatchObject({ mail: [], occurrences: [], nextSchedule: fourthAt + 300_000 });

  f.advance(1000);
  f.write(tx => tx.apply(setDispatch(tx, editor, true, 0).changes));
  expect(recoverWakeWork(f.db, f.now())).toMatchObject({ mail: [], occurrences: [] });
  f.write(tx => tx.apply(setDispatch(tx, editor, false, 1).changes));
  expect(recoverWakeWork(f.db, f.now())).toMatchObject({ mail: [editor], occurrences: [occ] });

  const fifthAt = f.now();
  await f.failOnce();
  expect(recoverWakeWork(f.db, fifthAt + 1000)).toMatchObject({ mail: [], occurrences: [], nextSchedule: fifthAt + 1_800_000 });
});

// Protects clearing the reminder when a mail or scheduled occurrence round opens, while keeping it for summary or adopted vendor-turn rounds.
it('clears the reminder when a mail or occurrence round opens, but not for summary or adopted vendor-turn rounds', async () => {
  // Part A: role with only a scheduled occurrence fails 3 times and clears once its occurrence round opens.
  const occOnly = fixture();
  onTestFinished(() => occOnly.db.close());
  let clockMs = Date.parse('2026-12-09T12:00:00Z');
  const rule: ScheduleRule = {
    ruleId: 'occ-clears', scope, localTime: '2026-12-09T12:00:00',
    timeZone: 'UTC', overlap: 'earlier', gap: 'skip', missed: 'catchUp', prompt: 'Scheduled task',
  };
  expect(execute(occOnly.writer, {
    target: editor, method: 'wakeups.schedule', params: rule, protocolMajor: 1, commandId: 'sched-clear',
  }, owner, triggerHandlers(() => clockMs)['wakeups.schedule']).status).toBe('applied');
  occOnly.write(tx => scanSchedules(occOnly.db, tx, clockMs, clockMs, 'scan-clear'));
  const [occ] = recoverWakeWork(occOnly.db, clockMs).occurrences;
  const occReq: WakeRequest['occurrence'] = { id: occ!.occurrenceId, nowMs: clockMs, boundary: () => true };

  const openOccAttempt = () => occOnly.write(tx => {
    const workspace = seatWorkspace(occOnly.db, tx, editor, scope);
    const roleInput = settingsFor(tx, editor, { scope, workspace });
    const { sessionId, occupancyGeneration } = prepareRoleSession(occOnly.db, tx, editor, roleInput, account, { hotReload: true })!;
    const round = { role: editor, sessionId, occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
    const tree = { launchId: sessionId, treeId: sessionId, treeGeneration: 1 };
    const intent = prepareMailWake(occOnly.db, tx, occOnly.budget, {
      roleInput, round, tree, workspace, credentialRefs: [], occurrence: occReq,
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } },
    })!;
    expect(intent.messageIds).toEqual([]);
    return prepareDispatch(tx, intent, link, 'build')!;
  });

  for (let n = 1; n <= 3; n++) {
    clockMs += 1000;
    const dispatch = openOccAttempt();
    await expect(dispatchWake(dispatch, {
      open: async () => { throw Error('occ open error'); },
      unconfirmed: async failure => { occOnly.write(tx => markUnconfirmed(tx, failure, clockMs)); },
    })).rejects.toThrow();
  }
  expect(occOnly.write(tx => tx.readRow(unsentStreakRef(editor.roleId))?.value)).toEqual({ count: 3, nextRetryAtMs: clockMs + 60_000 });
  expect(occOnly.write(tx => tx.readRow({ domain: 'owner-inbox.item', id: reminderId })?.value)).toMatchObject({ status: 'open', kind: 'execution.unsent' });

  const confirmOpen = (
    targetFixture: ReturnType<typeof fixture>,
    dispatch: NonNullable<ReturnType<typeof prepareDispatch>>,
    tag: string,
    vendorSessionId: string,
    finish = false,
  ) => targetFixture.write(tx => {
    const { frame, challenge } = dispatch;
    if (frame.kind !== 'driver.openRoundV2' && frame.kind !== 'driver.adoptVendorTurn') throw Error('Unexpected dispatch kind');
    const target = { round: frame.permit.binding.round, vendorSessionId, vendorConnectionGeneration: 1 };
    confirmTree(tx, frame.permit.binding.round.attemptId, link, {
      kind: 'tree.identity', tree: frame.tree, header: { ...challenge.header, sender: host, receiver: host }, challenge: challenge.challenge,
      bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 }, proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 },
    });
    consumeOpenPermit(tx, targetFixture.budget, frame.permit);
    ingestInterventionReport(targetFixture.db, tx, targetFixture.budget, link, frame.tree, {
      kind: 'driver.roundOpenedV2', header: header(tag + '-open'), target,
      openRequestId: frame.header.requestId, sourceRef: tag + '-open',
      session: { tree: frame.tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
      workspaceIdentity: { workspace: frame.workspace, volumeId: 'volume', fileId: frame.workspace.relativePath },
      runtime: { execution: host, driverId: 'claude', platform: process.platform, authMode: 'subscription',
        accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion,
        actualDriverVersion: frame.permit.binding.driverVersion, configurationDigest: 'cfg' },
      actualModel: frame.permit.binding.model,
    });
    if (finish) ingestInterventionReport(targetFixture.db, tx, targetFixture.budget, link, frame.tree, {
      kind: 'driver.terminal', header: header(tag + '-end'), target,
      state: 'completed', sourceRef: tag + '-end',
    });
  });

  const dueOcc = clockMs + 60_000;
  expect(recoverWakeWork(occOnly.db, dueOcc).occurrences).toEqual([occ]);
  const succeededOcc = openOccAttempt();
  confirmOpen(occOnly, succeededOcc, 'occ', succeededOcc.frame.permit.binding.round.sessionId);
  expect(occOnly.write(tx => tx.readRow(unsentStreakRef(editor.roleId))?.value)).toEqual({ count: 0 });
  const clearedOcc = occOnly.write(tx => tx.readRow({ domain: 'owner-inbox.item', id: reminderId })?.value);
  expect(clearedOcc).toMatchObject({ status: 'resolved', kind: 'execution.unsent' });
  expect(occOnly.write(tx => systemMessage(tx, clearedOcc as Parameters<typeof systemMessage>[1]))).toMatchObject({
    category: 'reminder', kind: 'execution.unsent', state: 'cleared',
  });

  // Part B: summary handoff and adopted vendor-turn rounds must not clear an active unsent reminder, while queued mail does.
  const f = failing();
  const firstOpen = f.open(editor, scope, repo);
  f.accept(firstOpen.frame, true);
  const firstFrame = { round: firstOpen.round, tree: firstOpen.frame.tree, permit: firstOpen.frame.permit };

  f.write(tx => {
    const profile = {
      accountRef: firstFrame.permit.binding.accountRef, accountConfigVersion: firstFrame.permit.binding.accountConfigVersion,
      executable: '/bin/claude', configDir: '/config', model: firstFrame.permit.binding.model,
      driverVersion: firstFrame.permit.binding.driverVersion,
      currency: 'USD', estimatedMicros: 20, estimateSource: 'estimate', windows: [{ windowId: 'w', reservedBps: 1 }],
    };
    const snap = accountProfileSnapshotRef(profile);
    if (!tx.readRow(snap)) put(tx, snap, { contents: canonicalOwnerJSON(profile) });
    put(tx, { domain: 'execution.hostCommands', id: firstFrame.tree.launchId }, { tree: firstFrame.tree, driverLaunchId: 'host-1', link, capabilities: {} });
    ingestInterventionReport(f.db, tx, f.budget, link, firstFrame.tree, {
      kind: 'driver.terminal', header: header('end-init'), target: { round: firstFrame.round, vendorSessionId: firstFrame.round.sessionId, vendorConnectionGeneration: 1 },
      state: 'completed', sourceRef: 'end-init', finalText: 'done',
    });
  });

  // Re-open one failed queued mail round to create an active unsent reminder while keeping an established session.
  f.post(scope, 'queued-after-init', repo, editor);
  await f.failOnce();
  expect(f.row('execution.unsentStreak', editor.roleId)).toEqual({ count: 1 });
  expect(f.projected()).toMatchObject({ category: 'reminder', state: 'active' });

  // 1. Adopted vendor turn opens without clearing.
  const idle = new Map<string, IdleRound>([[editor.roleId, {
    tree: firstFrame.tree, generation: 1, proxyHeader: header('init'), configuration: 'same',
    systemPrompt: 'prompt', through: 0, cliSecret: 'secret', occupancyGeneration: firstFrame.round.occupancyGeneration,
  }]]);
  f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, firstFrame.tree, {
    kind: 'driver.vendorTurn', header: header('vt-start'), session: { tree: firstFrame.tree, driverLaunchId: 'host-1', vendorInstanceId: 'vendor-1' },
    target: { round: firstFrame.round, vendorSessionId: firstFrame.round.sessionId, vendorConnectionGeneration: 1 },
    vendorTurnId: 'vt-1', event: 'started', cause: { taskIds: ['t1'], runIds: ['r1'] }, sourceRef: 'vt-start',
  } as D.VendorTurnReport));
  const adoption = f.write(tx => prepareAdoption({ db: f.db, idle, prepareWake: prepareMailWake }, tx, editor));
  if (!adoption || typeof adoption !== 'object') throw Error('Expected vendorTurn adoption');
  const adoptedDispatch = f.write(tx => prepareDispatch(tx, adoption.intent, link, 'build'))!;
  confirmOpen(f, adoptedDispatch, 'vt', firstFrame.round.sessionId, true);
  expect(f.row('execution.unsentStreak', editor.roleId)).toEqual({ count: 1 });
  expect(f.row('owner-inbox.item', reminderId)).toMatchObject({ status: 'open' });

  // 2. Summary handoff round opens without clearing.
  const handoffId = 'handoff-no-clear';
  f.write(tx => {
    const summary: SummaryHandoff = {
      handoffId,
      record: { handoffId, commandId: 'sum-cmd', role: editor, generation: firstFrame.round.occupancyGeneration,
        operation: 'replace', state: 'pendingHandoff', sourceWatermark: tx.commitSequence - 1,
        operator: { principal: 'owner', subjectId: owner.subjectId, sourceGeneration: 1, source: host } },
      target: { selection: { accountRef: account.accountRef } },
      base: { settings: 'base', settingsVersion: '1', mailbox: editor, memoryTools: [] },
      prompt: 'Summarize state',
      session: { sessionId: firstFrame.round.sessionId, accountRef: account.accountRef, execution: host, scope },
      phase: 'waiting', waitUntil: f.now() + 60_000, writeUntil: f.now() + 120_000,
    };
    tx.apply(holdForSummary(tx, summary));
  });
  const sumDispatch = f.write(tx => {
    const round = { role: editor, sessionId: firstFrame.round.sessionId, occupancyGeneration: firstFrame.round.occupancyGeneration,
      attemptId: randomUUID(), roundId: randomUUID() };
    const intent = prepareMailWake(f.db, tx, f.budget, {
      round, tree: { treeId: round.attemptId, launchId: round.attemptId, treeGeneration: 1 },
      workspace: repo, credentialRefs: [], summary: { handoffId, nowMs: f.now() },
      resume: { vendorSessionId: firstFrame.round.sessionId, generation: 2 },
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } },
    })!;
    return prepareDispatch(tx, intent, link, 'build')!;
  });
  confirmOpen(f, sumDispatch, 'sum', firstFrame.round.sessionId, true);
  f.write(tx => tx.apply(endSummary(tx, editor)));
  expect(f.row('execution.unsentStreak', editor.roleId)).toEqual({ count: 1 });
  expect(f.row('owner-inbox.item', reminderId)).toMatchObject({ status: 'open' });

  // 3. Queued mail round opens and clears reminder and streak.
  const mailOpen = f.open(editor, scope, repo);
  expect(mailOpen.intent.messageIds).toContain('queued-after-init');
  f.accept(mailOpen.frame, true);
  expect(f.row('execution.unsentStreak', editor.roleId)).toEqual({ count: 0 });
  expect(f.row('owner-inbox.item', reminderId)).toMatchObject({ status: 'resolved', kind: 'execution.unsent' });
  expect(f.projected()).toMatchObject({ category: 'reminder', kind: 'execution.unsent', state: 'cleared' });
});

// Protects clearing the reminder and streak count when a temporary Worker retires.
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
  const delivery = JSON.stringify(['temp-mail', workerRole.roleId]);
  expect(f.row('conversations.roundDelivery', delivery)?.reasonCode).toBe('startFailed');

  f.write(tx => clearRetiredWorkerWakes(f.db, tx, workerRole));
  expect(f.row('conversations.roundDelivery', delivery)).not.toHaveProperty('reasonCode');
  expect(f.row('execution.unsentStreak', workerRole.roleId)).toEqual({ count: 0 });
  expect(f.row('wakeups.mail', workerRole.roleId)?.status).toBe('idle');
  expect(f.row('owner-inbox.item', tempReminderId)?.status).toBe('resolved');
  expect(f.projected(tempReminderId)).toMatchObject({ category: 'reminder', state: 'cleared' });
});
