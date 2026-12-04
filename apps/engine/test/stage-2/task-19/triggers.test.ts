import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { expect, it } from 'vitest';
import { ledgerId } from '@rawdesk/budget/limits';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { waitHandlers } from '@rawdesk/command-runtime/wait-commands';
import type { RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { ScheduleRule, SourceDefinition } from '@rawdesk/contracts/collaboration';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { setDispatch } from '@rawdesk/occupancy/close-worker';
import { openCompanyDatabase, watermark } from '@rawdesk/sqlite-store/company-db';
import { readBlindReply } from '@rawdesk/sqlite-store/group-read';
import { startCompanyReader, type CompanySnapshot } from '@rawdesk/sqlite-store/read-worker';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { occurrenceRef, waitOccurrenceId } from '@rawdesk/wakeups/occurrences';
import { scheduleTimes } from '@rawdesk/wakeups/schedules';
import { consumeOpenPermit, markUnconfirmed, takeOpen } from '../../../src/execution/dispatch.js';
import { ingestInterventionReport, interruptHandler } from '../../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { deliveryRef, inputRef, occurrenceSelection, prepareMailWake, put, type WakeRequest } from '../../../src/execution/wake.js';
import { pollSource, recordTerminalLoops, recoverWakeWork, registeredSources, scanSchedules, startTriggerPolling, triggerHandlers,
  wakeReadDomains, wakeStatus, type SafeBoundary } from '../../../src/execution/triggers.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { account, ceo, company, editor, fixture, global, host, office, owner, repo } from '../task-4/fixture.js';
import { header, link, running, scope } from '../task-11/fixture.js';

const versions = { 'driver.openRoundV2': 1 };
const now = Date.parse('2026-11-01T10:00:00Z');
const rule: ScheduleRule = { ruleId: 'morning', scope, localTime: '2026-11-01T01:30:00',
  timeZone: 'America/Los_Angeles', overlap: 'both', gap: 'skip', missed: 'catchUp', prompt: 'Review open orders' };

function command(writer: ReturnType<typeof companyTransactions>, method: keyof ReturnType<typeof triggerHandlers>,
  params: Record<string, unknown>, expectedVersion?: number, clock = now, caller = owner as Parameters<typeof execute>[2]) {
  return execute(writer, { target: editor, method, params, protocolMajor: 1, commandId: randomUUID(),
    ...(expectedVersion !== undefined && { expectedVersion }) }, caller, triggerHandlers(() => clock)[method]);
}

function statusSnapshot(db: ReturnType<typeof openCompanyDatabase>): CompanySnapshot {
  const rows = db.prepare(`SELECT domain, id, value_json, version, commit_sequence FROM current_rows
    WHERE domain IN (SELECT value FROM json_each(?))`).all(JSON.stringify(wakeReadDomains));
  return { watermark: watermark(db), events: [], rows: rows.map(row => ({
    ref: { domain: String(row.domain), id: String(row.id) },
    row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
    commitSequence: Number(row.commit_sequence),
  })) };
}

const roleCaller = (role: RoleAddress) => ({ ...owner, principal: 'role' as const, subjectId: role.roleId });

function take(f: ReturnType<typeof fixture>, request: WakeRequest) {
  return f.write(tx => takeOpen(tx, request.round.attemptId, link,
    { kind: 'tree.challenge', challenge: 'verify', tree: request.tree, header: header('occurrence') }, 'build', versions));
}

function prepare(db: ReturnType<typeof openCompanyDatabase>, commit: ReturnType<typeof companyCommit>,
  budget: ReturnType<typeof fixture>['budget'], occurrenceId: string, commandVersions: Record<string, number> = versions,
  boundary: SafeBoundary = () => true): WakeRequest | undefined {
  return commit('prepare', tx => {
    const occurrence = { id: occurrenceId, nowMs: now, boundary, commandVersions };
    const selection = occurrenceSelection(db, tx, editor, occurrence);
    if (!selection) return;
    const input = settingsFor(tx, editor, selection);
    const session = prepareRoleSession(db, tx, editor, input, account, { hotReload: true });
    if (!session) return;
    const round = { role: editor, sessionId: session.sessionId, occupancyGeneration: session.occupancyGeneration,
      attemptId: randomUUID(), roundId: randomUUID() };
    const request = { round, tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 }, credentialRefs: [],
      workspace: selection.workspace, roleInput: input, occurrence,
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated' as const, sourceRef: 'estimate', observedAtMs: now } } };
    return prepareMailWake(db, tx, budget, request) ? request : undefined;
  });
}

it('keeps both offsets on a repeated wall time and applies the selected spring gap policy', () => {
  const times = (value: ScheduleRule) => [...scheduleTimes(value, 0)].map(t => t.scheduledAt);
  expect(times(rule)).toEqual(['2026-11-01T01:30:00-07:00', '2026-11-01T01:30:00-08:00']);
  expect(times({ ...rule, overlap: 'later' })).toEqual(['2026-11-01T01:30:00-08:00']);
  expect(times({ ...rule, overlap: 'earlier' })).toEqual(['2026-11-01T01:30:00-07:00']);
  const gap = { ...rule, localTime: '2026-03-08T02:30:00' };
  expect(times(gap)).toEqual([]);
  expect(times({ ...gap, gap: 'nextValid' })).toEqual(['2026-03-08T03:00:00-07:00']);
});

it.each([['catchUp', 2], ['coalesce', 1], ['skip', 0]] as const)(
  'applies %s to missed instants, replays the scan, and invalidates old pending versions after edit and removal', (missed, n) => {
    const f = fixture();
    try {
      expect(command(f.writer, 'wakeups.schedule', { ...rule, missed }).status).toBe('applied');
      const scan = () => f.write(tx => scanSchedules(f.db, tx, now, now, 'schedule-scan'));
      scan();
      scan();
      const { occurrences } = recoverWakeWork(f.db, now);
      expect(occurrences).toHaveLength(n);
      expect(new Set(occurrences.map(o => o.scheduledAt)).size).toBe(n);
      if (missed === 'coalesce') expect(occurrences[0]?.scheduledAt).toBe('2026-11-01T01:30:00-08:00');
      const edited = { ...rule, localTime: '2026-11-01T03:30:00', prompt: 'Revised schedule' };
      expect(command(f.writer, 'wakeups.update', { kind: 'schedule', active: true, rule: edited }, 1).status).toBe('applied');
      const commit = companyCommit(f.writer, company, owner);
      for (const old of occurrences) expect(prepare(f.db, commit, f.budget, old.occurrenceId)).toBeUndefined();
      expect(recoverWakeWork(f.db, now).occurrences).toEqual([]);
      expect(command(f.writer, 'wakeups.remove', { ruleId: rule.ruleId }, 1).status).toBe('failed');
      expect(command(f.writer, 'wakeups.remove', { ruleId: rule.ruleId }, 2).status).toBe('applied');
      f.write(tx => scanSchedules(f.db, tx, now + 3600_000 * 24, now, 'after-remove'));
      expect(recoverWakeWork(f.db, now + 3600_000 * 24).occurrences).toEqual([]);
      const status = f.write(() => wakeStatus(statusSnapshot(f.db), company, editor, { ruleId: rule.ruleId }));
      expect(status.schedules[0]).toMatchObject({ active: false, version: 3 });
      expect(status.occurrences).toHaveLength(n);
    } finally { f.db.close(); }
  });

it('opens a scheduled prompt without an invented letter or a mailbox marker', () => {
  const f = fixture();
  try {
    expect(command(f.writer, 'wakeups.schedule', { ...rule, overlap: 'earlier' }).status).toBe('applied');
    f.write(tx => scanSchedules(f.db, tx, now, now, 'schedule'));
    const [occurrence] = recoverWakeWork(f.db, now).occurrences;
    const commit = companyCommit(f.writer, company, owner);
    const request = prepare(f.db, commit, f.budget, occurrence!.occurrenceId)!;
    const frame = take(f, request);
    expect(frame?.inputs).toEqual([{ kind: 'occurrence', occurrenceId: occurrence!.occurrenceId, scope, prompt: rule.prompt }]);
    expect(f.write(tx => tx.readRow({ domain: 'wakeups.mail', id: editor.roleId }))).toBeUndefined();
  } finally { f.db.close(); }
});

it('holds due work when the host generation changes during the recovery scan', async () => {
  const observed: string[] = [];
  const reported: unknown[] = [];
  let scanned!: () => void;
  const scanFinished = new Promise<void>(resolve => { scanned = resolve; });
  const stop = startTriggerPolling({
    now: () => now,
    async observeHost() {
      const generation = String(observed.length + 1);
      observed.push(generation);
      if (observed.length === 2) scanned();
      return { ready: true, generation };
    },
    async scan() { return { occurrences: [], mail: [editor], unsent: ['persisted-intent'], nextSchedule: undefined, sources: [] }; },
    async poll() { throw new Error('No source is registered'); },
    async dispatch() { observed.push('dispatched'); },
    report(error) { reported.push(error); },
  });
  try {
    await scanFinished;
    await Promise.resolve();
    expect(observed).toEqual(['1', '2']);
    expect(reported).toEqual([]);
  } finally { stop(); }
});

it('creates a loop only from the authentic terminal and leaves it pending until the host boundary is safe', () => {
  const f = running();
  expect(command(f.writer, 'wakeups.setLoop', { loopId: 'next', active: true, scope }).status).toBe('applied');
  expect(recoverWakeWork(f.db, now).occurrences).toEqual([]);
  const terminal = { kind: 'driver.terminal' as const, header: header('terminal'), state: 'completed' as const,
    target: f.target, sourceRef: 'vendor/terminal' };
  f.report(terminal);
  f.report(terminal);
  f.write(tx => recordTerminalLoops(f.db, tx, editor));
  const { occurrences } = recoverWakeWork(f.db, now);
  expect(occurrences).toHaveLength(1);
  const [occurrence] = occurrences;
  expect(occurrence).toMatchObject({ terminalAttemptId: f.round.attemptId,
    reason: 'Previous round ended: vendor/terminal', occurredAt: 1000, scope, workspace: repo });
  const commit = companyCommit(f.writer, company, owner);
  expect(prepare(f.db, commit, f.budget, occurrence!.occurrenceId, versions, () => false)).toBeUndefined();
  expect(prepare(f.db, commit, f.budget, occurrence!.occurrenceId)).toBeDefined();
});

it('polls a real local command, survives a rollback and restart, and redeems an overlapping event once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk source-'));
  const options = { path: join(root, 'company.db'), company };
  const seeded = fixture();
  let db: ReturnType<typeof openCompanyDatabase> | undefined;
  try {
    seeded.post(scope, 'owner-mail', repo, editor);
    seeded.post(global, 'different-scope', undefined, editor);
    await backup(seeded.db, options.path);
    function restart() {
      db?.close();
      const current = db = openCompanyDatabase(options);
      const writer = companyTransactions(current, company);
      return { db: current, writer, commit: companyCommit(writer, company, owner) };
    }
    let runtime = restart();
    const executable = process.execPath;
    const script = `
      const fs = require('node:fs');
      const cursor = JSON.parse(fs.readFileSync(0, 'utf8'));
      process.stdout.write(JSON.stringify({ nextCursor: cursor === null ? 'first' : 'last',
        events: [{ eventId: 'stable-42', occurredAt: 500, payload: { cursor, cwd: process.cwd(),
          granted: process.env.TASK19_GRANTED === 'example', denied: Object.hasOwn(process.env, 'TASK19_DENIED') } }] }));
    `;
    const source: SourceDefinition = { sourceId: 'orders', scope, workspace: repo, executable,
      argv: ['-e', script], credentialRefs: ['ref', 'denied'] };
    expect(command(runtime.writer, 'wakeups.subscribeSource', source)).toMatchObject({ status: 'applied' });
    const read = () => Promise.resolve(runtime.commit('test.reader', tx => ({
      company: tx.company, commitSequence: tx.commitSequence, findReceipt: tx.findReceipt, readRow: tx.readRow,
    })));
    const resolveCredential = ({ credentialRef }: { credentialRef: string }) =>
      ({ name: credentialRef === 'ref' ? 'TASK19_GRANTED' : 'TASK19_DENIED', value: 'example' });
    function poll(commit = runtime.commit, registration = registeredSources(runtime.db)[0]!) {
      return pollSource(registration, 'poll', { read, commit, execution: host, resolveCredential,
        resolveWorkspace: async () => ({ cwd: root }), environment: {} });
    }
    const abort: typeof runtime.commit = (method, fn) => runtime.commit(method, tx => {
      fn(tx);
      throw Error('before commit');
    });
    await expect(poll(abort)).rejects.toThrow('before commit');
    runtime = restart();
    expect(registeredSources(runtime.db)[0]?.cursor).toBeNull();
    expect(recoverWakeWork(runtime.db, now).occurrences).toEqual([]);
    const first = await poll();
    runtime = restart();
    expect(registeredSources(runtime.db)[0]?.cursor).toBe('first');
    expect(await poll()).toEqual(first);
    expect(registeredSources(runtime.db)[0]?.cursor).toBe('last');
    const { occurrences, mail } = recoverWakeWork(runtime.db, now);
    expect(mail).toEqual([editor]);
    expect(occurrences).toHaveLength(1);
    const [occurrence] = occurrences;
    expect(occurrence?.payload).toEqual({ cursor: null, cwd: realpathSync(root), granted: true, denied: false });
    const ref = occurrenceRef(occurrence!.occurrenceId);
    const limit = { kind: 'company' as const, scopeId: company.companyId, currency: 'USD' };
    runtime.commit('limit', tx => put(tx, { domain: 'budget.limit', id: ledgerId(limit) }, { scope: limit, limit: 0 }));
    expect(prepare(runtime.db, runtime.commit, seeded.budget, ref.id)).toBeUndefined();
    expect(runtime.commit('read', tx => tx.readRow(ref)?.value)).toMatchObject({ status: 'pending' });
    runtime.commit('limit', tx => put(tx, { domain: 'budget.limit', id: ledgerId(limit) }, { scope: limit, limit: 100 }));
    runtime.commit('pause', tx => tx.apply(setDispatch(tx, editor, true, 0).changes));
    expect(prepare(runtime.db, runtime.commit, seeded.budget, ref.id)).toBeUndefined();
    runtime.commit('resume', tx => tx.apply(setDispatch(tx, editor, false, 1).changes));

    expect(prepare(runtime.db, runtime.commit, seeded.budget, ref.id, {})).toBeUndefined();
    const request = prepare(runtime.db, runtime.commit, seeded.budget, ref.id)!;
    runtime = restart();
    expect(recoverWakeWork(runtime.db, now).unsent).toEqual([request.round.attemptId]);
    expect(runtime.commit('prepare again', tx => prepareMailWake(runtime.db, tx, seeded.budget, request)?.round)).toEqual(request.round);
    const challenge = { kind: 'tree.challenge' as const, tree: request.tree, header: header('verify'), challenge: 'nonce' };
    expect(runtime.commit('legacy', tx => takeOpen(tx, request.round.attemptId, link, challenge, 'old'))).toBeUndefined();
    const frame = runtime.commit('send', tx => takeOpen(tx, request.round.attemptId, link, challenge, 'current', versions));
    expect(frame?.kind).toBe('driver.openRoundV2');
    if (frame?.kind !== 'driver.openRoundV2') throw new Error('Missing occurrence frame');
    expect(getValidator('#/definitions/OpenRoundV2')(frame)).toBe(true);
    expect(frame.parameterDigest).toBe(openRoundDigest(frame));
    expect(frame.inputs).toEqual([
      expect.objectContaining({ kind: 'occurrence', occurrenceId: ref.id, scope, reason: expect.stringContaining('stable-42') }),
      expect.objectContaining({ messageId: 'owner-mail', sender: expect.objectContaining({ kind: 'owner' }) }),
    ]);
    expect(runtime.commit('permit', tx => consumeOpenPermit(tx, seeded.budget, frame.permit))).toBe('consumed');
    expect(runtime.commit('duplicate', tx => takeOpen(tx, request.round.attemptId, link, challenge, 'current', versions))).toBeUndefined();
    expect(prepare(runtime.db, runtime.commit, seeded.budget, ref.id)).toBeUndefined();
    expect(runtime.commit('status', () => wakeStatus(statusSnapshot(runtime.db), company, editor, { occurrenceId: ref.id })).occurrences[0])
      .toMatchObject({ status: 'dispatched', round: request.round, inputPosition: 0, receipt: first?.[0]?.receipt });
    expect(runtime.db.prepare("SELECT count(*) AS count FROM current_rows WHERE domain='budget.reservation'").get()?.count).toBe(1);
    expect(runtime.db.prepare("SELECT count(*) AS count FROM current_rows WHERE domain='execution.send'").get()?.count).toBe(1);
    expect(runtime.db.prepare("SELECT count(*) AS count FROM current_rows WHERE domain='execution.mailInput' AND id=?").get(JSON.stringify(['different-scope', editor.roleId]))?.count).toBe(0);
  } finally {
    db?.close();
    seeded.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it('advances a periodic registration across the month and fall-back while retaining both offsets', () => {
  const f = fixture();
  const at = (text: string) => Date.parse(text);
  try {
    const repeated = { ...rule, localTime: '2026-10-31T01:30:00', recurrence: 'FREQ=DAILY;COUNT=3' };
    expect(command(f.writer, 'wakeups.schedule', repeated)).toMatchObject({ result: { nextDueAtMs: at('2026-10-31T08:30Z') } });
    const checkpoints = [
      ['2026-10-31T08:30Z', '2026-11-01T08:30Z'],
      ['2026-11-01T08:30Z', '2026-11-01T09:30Z'],
      ['2026-11-01T09:30Z', '2026-11-02T09:30Z'],
      ['2026-11-02T09:30Z', undefined],
    ] as const;
    for (const [current, next] of checkpoints) {
      f.write(tx => scanSchedules(f.db, tx, at(current), at(current), 'recurring'));
      expect(recoverWakeWork(f.db, at(current)).nextSchedule).toBe(next && at(next));
    }
    expect(recoverWakeWork(f.db, at('2026-11-10T00:00Z')).occurrences.map(value => value.scheduledAt)).toEqual([
      '2026-10-31T01:30:00-07:00', '2026-11-01T01:30:00-07:00', '2026-11-01T01:30:00-08:00', '2026-11-02T01:30:00-08:00',
    ]);
  } finally { f.db.close(); }
});

it('recovers only the latest loop terminal and never revives an occurrence across a rule change', () => {
  const f = running();
  const loop = { loopId: 'next', active: true, scope, prompt: 'Original' };
  const commit = companyCommit(f.writer, company, owner);
  expect(command(f.writer, 'wakeups.setLoop', loop).status).toBe('applied');
  f.report({ kind: 'driver.terminal', header: header('end-first'), target: f.target, sourceRef: 'vendor/first', state: 'completed' });
  const [original] = recoverWakeWork(f.db, now).occurrences;
  expect(original?.terminalAttemptId).toBe(f.round.attemptId);

  function endManual(id: string) {
    f.post(scope, id, repo, editor);
    const { round, frame } = f.open(editor, scope, repo);
    f.accept(frame);
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, frame.tree, {
      kind: 'driver.terminal', header: header('end/' + id), sourceRef: 'vendor/' + id, state: 'completed',
      target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
    }, 1000));
    return round;
  }

  const second = endManual('second');
  const [newer, ...others] = recoverWakeWork(f.db, now).occurrences;
  expect(others).toEqual([]);
  expect(newer?.terminalAttemptId).toBe(second.attemptId);
  expect(prepare(f.db, commit, f.budget, original!.occurrenceId)).toBeUndefined();

  expect(command(f.writer, 'wakeups.remove', { loopId: loop.loopId }, 1).status).toBe('applied');
  expect(recoverWakeWork(f.db, now).occurrences).toEqual([]);
  expect(command(f.writer, 'wakeups.setLoop', { ...loop, prompt: 'Re-enabled' }).status).toBe('applied');
  expect(prepare(f.db, commit, f.budget, newer!.occurrenceId)).toBeUndefined();
  expect(recoverWakeWork(f.db, now).occurrences).toEqual([]);
  const third = endManual('third');
  expect(recoverWakeWork(f.db, now).occurrences).toMatchObject([{ terminalAttemptId: third.attemptId, prompt: 'Re-enabled' }]);
});

it.each(['notSent rejection', 'unconfirmed send'] as const)(
  'returns the occurrence and unmentioned group mail after %s, then retries without waking from the letter', failure => {
    const f = running();
    f.report({ kind: 'driver.terminal', header: header('old-end'), target: f.target, sourceRef: 'vendor/old-end', state: 'completed' });
    const conversationId = 'group';
    const reviewer = { ...company, roleId: 'reviewer' };
    f.write(tx => f.configure(tx, reviewer, scope, 'Review', 1));
    const group = groupHandlers({ readBlindReply: (...args) => readBlindReply(f.db, ...args), trustedOwner: caller => caller === owner });
    const members = [reviewer, editor].map(({ roleId, ...address }) => ({ ...address, subjectId: roleId, kind: 'role' }));
    const envelope = { protocolMajor: 1, target: company };
    expect(execute(f.writer, { ...envelope, method: 'conversation.open', commandId: 'group',
      params: { conversationId, members } }, owner, group['conversation.open']).status).toBe('applied');
    expect(execute(f.writer, { ...envelope, method: 'conversation.send', commandId: 'unmentioned',
      params: { kind: 'post', conversationId, messageId: 'unmentioned', body: 'For the next round' } },
    roleCaller(reviewer), group['conversation.send']).status).toBe('received');

    expect(f.row('wakeups.mail', editor.roleId)?.status).toBe('idle');
    expect(command(f.writer, 'wakeups.schedule', { ...rule, overlap: 'earlier' }).status).toBe('applied');
    f.write(tx => scanSchedules(f.db, tx, now, now, 'schedule'));
    const [occurrence] = recoverWakeWork(f.db, now).occurrences;
    const commit = companyCommit(f.writer, company, owner);
    const positiveBoundary = (round: typeof f.round) => round.attemptId === f.round.attemptId;
    const request = prepare(f.db, commit, f.budget, occurrence!.occurrenceId, versions, positiveBoundary)!;
    const frame = take(f, request)!;
    expect(frame.inputs).toMatchObject([
      { occurrenceId: occurrence?.occurrenceId }, { messageId: 'unmentioned', sender: { kind: 'role', subjectId: reviewer.roleId } },
    ]);

    if (failure === 'notSent rejection') {
      f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, request.tree, {
        kind: 'driver.openRejected', header: header(frame.header.requestId), attemptId: request.round.attemptId,
        permitId: frame.permit.permitId, dispatch: 'notSent',
        error: { code: 'WRITE_CONFLICT', correlationId: 'refused', location: 'open', retry: 'reconcileFirst' },
      }));
    } else {
      f.write(tx => markUnconfirmed(tx, { attemptId: request.round.attemptId, reason: 'No committed permit use' }));
    }
    expect(f.row('occupancy.attempt', request.round.attemptId)?.state).toBe('released');
    expect(f.row('budget.reservation', request.estimate.intentId)?.state).toBe('released');
    expect(f.row('wakeups.mail', editor.roleId)?.status).toBe('idle');
    const input = inputRef(deliveryRef('unmentioned', editor.roleId));
    expect(f.row(input.domain, input.id)).toEqual({ attemptId: null });
    expect(recoverWakeWork(f.db, now).occurrences).toEqual([occurrence]);
    const retry = prepare(f.db, commit, f.budget, occurrence!.occurrenceId, versions, positiveBoundary)!;
    expect(retry.round.attemptId).not.toBe(request.round.attemptId);
    expect(take(f, retry)?.inputs).toEqual(frame.inputs);
  });

it('withdraws a schedule-only reservation before send and returns the original occurrence without creating mail', () => {
  const f = fixture();
  try {
    expect(command(f.writer, 'wakeups.schedule', { ...rule, overlap: 'earlier' }).status).toBe('applied');
    f.write(tx => scanSchedules(f.db, tx, now, now, 'schedule'));
    const [occurrence] = recoverWakeWork(f.db, now).occurrences;
    const commit = companyCommit(f.writer, company, owner);
    const request = prepare(f.db, commit, f.budget, occurrence!.occurrenceId)!;
    const interrupt = { protocolMajor: 1, target: editor, method: 'occupancy.interrupt',
      commandId: 'withdraw-schedule', params: { round: request.round } };
    expect(execute(f.writer, interrupt, owner, interruptHandler)).toMatchObject({ result: { cancelState: 'withdrawnBeforeSend' } });
    expect(commit('reservation', tx => tx.readRow({ domain: 'budget.reservation', id: request.estimate.intentId })?.value.state)).toBe('released');
    expect(recoverWakeWork(f.db, now)).toMatchObject({ occurrences: [occurrence], mail: [], unsent: [] });
    const retry = prepare(f.db, commit, f.budget, occurrence!.occurrenceId)!;
    expect(retry.round.attemptId).not.toBe(request.round.attemptId);
  } finally { f.db.close(); }
});

it('redeems a registered wait only after its own terminal and a confirmed safe boundary', () => {
  const f = running();
  const waitId = 'wait-until';
  const handler = waitHandlers({ now: () => 500, readRows: () => [], canReadMailSource: () => false,
    readMailbox: () => { throw Error('Deadline does not require mailbox facts'); } })['wakeups.wait'];
  expect(execute(f.writer, { protocolMajor: 1, target: editor, method: 'wakeups.wait', commandId: 'wait',
    params: { waitId, scope, condition: { kind: 'deadline', atMs: 400 } } }, owner, handler))
    .toMatchObject({ status: 'applied', result: { occurrenceId: waitOccurrenceId(waitId) } });
  const id = waitOccurrenceId(waitId);
  const commit = companyCommit(f.writer, company, owner);
  expect(prepare(f.db, commit, f.budget, id)).toBeUndefined();
  f.report({ kind: 'driver.terminal', header: header('wait-terminal'), target: f.target, sourceRef: 'vendor/wait', state: 'completed' });
  expect(prepare(f.db, commit, f.budget, id, versions, () => false)).toBeUndefined();
  const request = prepare(f.db, commit, f.budget, id, versions, round => round.attemptId === f.round.attemptId)!;
  expect(take(f, request)?.inputs).toEqual([{ kind: 'occurrence', occurrenceId: id, reason: 'Waiting deadline reached (400 ms UTC)', scope }]);
});

it('allows an in-company peer to create and manage another role’s wakeups with conditional versions', () => {
  const f = fixture();
  try {
    const caller = roleCaller(ceo);
    const source = { sourceId: 'peer-source', scope, workspace: repo, executable: process.execPath, argv: [], credentialRefs: [] };
    const loop = { loopId: 'peer-loop', scope, active: true };
    expect(command(f.writer, 'wakeups.schedule', rule, 0, now, caller)).toMatchObject({ result: { role: editor, version: 1 } });
    expect(command(f.writer, 'wakeups.subscribeSource', source, 0, now, caller)).toMatchObject({ result: { role: editor, version: 1 } });
    expect(command(f.writer, 'wakeups.setLoop', loop, 0, now, caller)).toMatchObject({ result: { role: editor, version: 1 } });
    const wire: WireCommandEnvelope = { target: editor, method: 'wakeups.schedule', protocolMajor: 1,
      params: { ...rule, ruleId: 'explicit-undefined' }, commandId: 'explicit-undefined' };
    Object.defineProperty(wire, 'expectedVersion', { value: undefined, enumerable: true });
    expect(execute(f.writer, wire, caller, triggerHandlers(() => now)['wakeups.schedule']).status).toBe('applied');
    expect(command(f.writer, 'wakeups.update', { kind: 'schedule', active: true, rule: { ...rule, prompt: 'Update' } },
      1, now, caller)).toMatchObject({ result: { rule: { prompt: 'Update' }, version: 2 } });
    expect(command(f.writer, 'wakeups.remove', { sourceId: source.sourceId }, 1, now, caller))
      .toMatchObject({ result: { active: false, version: 2 } });
    expect(command(f.writer, 'wakeups.remove', { ruleId: 'missing' }, 0, now, caller))
      .toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(command(f.writer, 'wakeups.setLoop', { ...loop, loopId: 'foreign' }, 0, now,
      roleCaller({ ...ceo, roleId: 'unknown' }))).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  } finally { f.db.close(); }
});

it('filters each status selector and returns a single committed reader snapshot', async () => {
  const f = running();
  const directory = mkdtempSync(join(tmpdir(), 'wake-status-'));
  let db: ReturnType<typeof openCompanyDatabase> | undefined;
  let reader: ReturnType<typeof startCompanyReader> | undefined;
  try {
    const loopId = 'status-loop', sourceId = 'status-source', waitId = 'status-wait';
    expect(command(f.writer, 'wakeups.schedule', { ...rule, overlap: 'earlier' }).status).toBe('applied');
    expect(command(f.writer, 'wakeups.subscribeSource', { sourceId, scope, workspace: repo,
      executable: process.execPath, argv: [], credentialRefs: [] }).status).toBe('applied');
    expect(command(f.writer, 'wakeups.setLoop', { loopId, scope, active: true }).status).toBe('applied');
    const wait = waitHandlers({ now: () => 500, readRows: () => [], canReadMailSource: () => false,
      readMailbox: () => { throw Error('Deadline does not require mailbox facts'); } })['wakeups.wait'];
    expect(execute(f.writer, { target: editor, method: 'wakeups.wait', protocolMajor: 1, commandId: 'status-wait',
      params: { waitId, scope, condition: { kind: 'deadline', atMs: 400 } } }, owner, wait).status).toBe('applied');
    f.report({ kind: 'driver.terminal', header: header('status-terminal'), target: f.target, sourceRef: 'vendor/status', state: 'completed' });
    f.write(tx => scanSchedules(f.db, tx, now, now, 'status-schedule'));

    const options = { path: join(directory, 'status.db'), company };
    await backup(f.db, options.path);
    db = openCompanyDatabase(options);
    reader = startCompanyReader(options);
    const before = await reader.request({ domains: wakeReadDomains });
    companyCommit(companyTransactions(db, company), company, owner)('pause', tx => tx.apply(setDispatch(tx, editor, true, 0).changes));
    const after = await reader.request({ domains: wakeReadDomains });
    const read = (params: Parameters<typeof wakeStatus>[3], snapshot = after) => wakeStatus(snapshot, company, editor, params);
    expect(read({}, before)).toMatchObject({ watermark: before.watermark });
    expect(read({}, before)).not.toHaveProperty('pauseReason');
    expect(after.watermark).toBeGreaterThan(before.watermark);
    expect(read({})).toMatchObject({ watermark: after.watermark, pauseReason: 'Role dispatch paused',
      schedules: [expect.anything()], sources: [expect.anything()], loops: [expect.anything()], waits: [expect.anything()],
      occurrences: [expect.anything(), expect.anything(), expect.anything()] });
    expect(read({ ruleId: rule.ruleId })).toMatchObject({ schedules: [{ rule: { ruleId: rule.ruleId } }], sources: [], waits: [], loops: [],
      occurrences: [{ kind: 'schedule' }] });
    expect(read({ sourceId })).toMatchObject({ schedules: [], sources: [{ source: { sourceId } }], waits: [], loops: [], occurrences: [] });
    expect(read({ loopId })).toMatchObject({ schedules: [], sources: [], waits: [], loops: [{ loop: { loopId } }],
      occurrences: [{ kind: 'loop' }] });
    expect(read({ waitId })).toMatchObject({ schedules: [], sources: [], waits: [{ waitId }], loops: [], occurrences: [{ kind: 'wait' }] });
    expect(read({ occurrenceId: waitOccurrenceId(waitId) })).toEqual(read({ waitId }));
    expect(read({ occurrenceId: 'missing' })).toMatchObject({ schedules: [], sources: [], waits: [], loops: [], occurrences: [] });
    expect(wakeStatus(after, company, { ...editor, companyId: 'foreign' }, {})).toEqual({
      watermark: after.watermark, occurrences: [], schedules: [], waits: [], loops: [], sources: [],
    });
  } finally {
    await reader?.close();
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('only passes granted business credentials and skips root resolution for a stale source', async () => {
  const f = fixture();
  try {
    const keys = ['RAWDESK_EXECUTION_LINK', 'RAWDESK_SUPERVISOR_LOCK_FD', 'RAWDESK_SESSION_TOKEN', 'RAWDESK_TOOL_CALL',
      'RAWDESK_CREDENTIAL_OTHER_BUSINESS', 'GITHUB_TOKEN', 'TASK19_DENIED', 'TASK19_GRANTED'];
    const environment = { PATH: '/usr/bin:/bin', ...Object.fromEntries(keys.map(key => [key, 'ambient-value'])) };
    const script = `
      require('node:fs').readFileSync(0);
      const keys = JSON.parse(process.argv[1]);
      const payload = keys.map(key => process.env[key] ?? null);
      process.stdout.write(JSON.stringify({ nextCursor: 1, events: [{ eventId: 'env', occurredAt: 100, payload }] }));
    `;
    const base = { executable: process.execPath, argv: ['-e', script, JSON.stringify(keys)] };
    const bizSource = { ...base, scope, workspace: repo, credentialRefs: ['ref', 'denied'], sourceId: 'business-env' };
    const globalSource = { ...base, scope: global, workspace: office, credentialRefs: [], sourceId: 'company-env' };
    expect(command(f.writer, 'wakeups.subscribeSource', bizSource).status).toBe('applied');
    expect(command(f.writer, 'wakeups.subscribeSource', globalSource).status).toBe('applied');
    const [biz, officeSource] = registeredSources(f.db);
    let resolutions = 0;
    const commit = companyCommit(f.writer, company, owner);
    const ports = {
      read: async () => f.write(tx => ({ company: tx.company, commitSequence: tx.commitSequence,
        findReceipt: tx.findReceipt, readRow: tx.readRow })),
      commit, execution: host, environment,
      async resolveWorkspace() { resolutions++; return { cwd: process.cwd() }; },
      resolveCredential({ credentialRef }: { credentialRef: string }) {
        expect(credentialRef).toBe('ref');
        return { name: 'TASK19_GRANTED', value: 'granted-value' };
      },
    };
    await pollSource(biz!, 'business-poll', ports);
    await pollSource(officeSource!, 'company-poll', ports);
    const payload = (id: string) => recoverWakeWork(f.db, now).occurrences.find(item => item.sourceId === id)?.payload;
    expect(payload(bizSource.sourceId)).toEqual([...keys.slice(0, -1).map(() => null), 'granted-value']);
    expect(payload(globalSource.sourceId)).toEqual(keys.map(() => null));
    const [currentBiz] = registeredSources(f.db);
    expect(command(f.writer, 'wakeups.remove', { sourceId: bizSource.sourceId }, currentBiz!.version).status).toBe('applied');
    expect(await pollSource(currentBiz!, 'stale-poll', ports)).toBeUndefined();
    expect(resolutions).toBe(2);
  } finally { f.db.close(); }
});
