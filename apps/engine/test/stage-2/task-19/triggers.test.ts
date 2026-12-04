import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { backup } from 'node:sqlite';
import { expect, it } from 'vitest';
import { ledgerId } from '@rawdesk/budget/limits';
import { execute } from '@rawdesk/command-runtime/execute';
import type { ScheduleRule, SourceDefinition } from '@rawdesk/contracts/collaboration';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/driver/validate';
import { setDispatch } from '@rawdesk/occupancy/close-worker';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { occurrenceRef } from '@rawdesk/wakeups/occurrences';
import { scheduleTimes } from '@rawdesk/wakeups/schedules';
import { consumeOpenPermit, takeOpen } from '../../../src/execution/dispatch.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { occurrenceSelection, prepareMailWake, put, type WakeRequest } from '../../../src/execution/wake.js';
import { pollSource, recordTerminalLoops, recoverWakeWork, registeredSources, scanSchedules, startTriggerPolling, triggerHandlers,
  wakeStatus } from '../../../src/execution/triggers.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { account, company, editor, fixture, global, host, owner, repo } from '../task-4/fixture.js';
import { header, link, running, scope } from '../task-11/fixture.js';

const versions = { 'driver.openRoundV2': 1 };
const now = Date.parse('2026-11-01T10:00:00Z');
const rule: ScheduleRule = { ruleId: 'morning', scope, localTime: '2026-11-01T01:30:00',
  timeZone: 'America/Los_Angeles', overlap: 'both', gap: 'skip', missed: 'catchUp', prompt: 'Review open orders' };

function command(writer: ReturnType<typeof companyTransactions>, method: keyof ReturnType<typeof triggerHandlers>,
  params: Record<string, unknown>, expectedVersion?: number, clock = now) {
  return execute(writer, { target: editor, method, params, protocolMajor: 1, commandId: randomUUID(),
    ...(expectedVersion !== undefined && { expectedVersion }) }, owner, triggerHandlers(() => clock)[method]);
}

function prepare(db: ReturnType<typeof openCompanyDatabase>, commit: ReturnType<typeof companyCommit>,
  budget: ReturnType<typeof fixture>['budget'], occurrenceId: string, commandVersions: Record<string, number> = versions,
  boundary = () => true): WakeRequest | undefined {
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
      expect(command(f.writer, 'wakeups.remove', { ruleId: rule.ruleId }, 1).status).toBe('failed');
      expect(command(f.writer, 'wakeups.remove', { ruleId: rule.ruleId }, 2).status).toBe('applied');
      f.write(tx => scanSchedules(f.db, tx, now + 3600_000 * 24, now, 'after-remove'));
      expect(recoverWakeWork(f.db, now).occurrences).toEqual(occurrences);
      expect(f.write(tx => wakeStatus(f.db, tx, editor, { ruleId: rule.ruleId })).schedules[0]).toMatchObject({ active: false, version: 3 });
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
    const frame = f.write(tx => takeOpen(tx, request.round.attemptId, link,
      { kind: 'tree.challenge', challenge: 'verify', tree: request.tree, header: header('schedule') }, 'build', versions));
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
    expect(runtime.commit('status', tx => wakeStatus(runtime.db, tx, editor, { occurrenceId: ref.id })).occurrences[0])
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
