import { randomUUID } from 'node:crypto';
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { waitHandlers } from '@rawdesk/command-runtime/wait-commands';
import type { KeepAwakeStatus, ScheduleRule } from '@rawdesk/contracts/collaboration';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { recordDriverAccountState } from '../../src/execution/account-recovery.js';
import { caffeinate, keepAwakeHandlers, keepAwakeStatus, startKeepAwake } from '../../src/execution/keep-awake.js';
import { scanSchedules, triggerHandlers } from '../../src/execution/triggers.js';
import { countUnsent } from '../../src/execution/unsent-streak.js';
import { waitServices } from '../../src/execution/world-commands.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { account as defaultAccount, ceo, editor, fixture, host, owner, world } from '../support/world.js';
import { header, link, running, scope } from '../support/role-commands.js';

const now = Date.parse('2026-11-01T10:00:00Z');

function idleWorld() {
  const f = fixture();
  onTestFinished(() => f.db.close());
  return f;
}

function status(f: ReturnType<typeof fixture>, at = now, supported = true): KeepAwakeStatus {
  return f.write(tx => keepAwakeStatus(f.db, tx, at, supported));
}

function configure(f: ReturnType<typeof fixture>, keepAwake: boolean, caller: Parameters<typeof execute>[2] = owner) {
  return execute(f.writer, { protocolMajor: 1, target: world, commandId: randomUUID(), method: 'power.configure', params: { keepAwake } },
    caller, keepAwakeHandlers(f.db, () => now, true)['power.configure']);
}

it('defaults to off when never set, and holds once turned on while a role has a round open', () => {
  const f = running();
  expect(status(f)).toMatchObject({ settings: { keepAwake: false }, version: 0, holding: false, roles: [editor] });
  expect(configure(f, true)).toMatchObject({ status: 'applied', result: { settings: { keepAwake: true }, version: 1, holding: true, roles: [editor] } });
  expect(status(f)).toMatchObject({ holding: true, roles: [editor] });
  f.report({ kind: 'driver.terminal', header: header('end'), target: f.target, state: 'completed', sourceRef: 'end/1' });
  expect(status(f)).toMatchObject({ holding: false, roles: [] });
});

it('keeps the computer awake for mail that waits to start a round', () => {
  const f = idleWorld();
  expect(configure(f, true).status).toBe('applied');
  expect(status(f)).toMatchObject({ holding: false, roles: [] });
  f.post(scope, 'brief', undefined, ceo);
  expect(status(f)).toMatchObject({ holding: true, roles: [ceo] });
});

it('keeps the computer awake when a schedule is due within five minutes, not earlier', () => {
  const f = idleWorld();
  expect(configure(f, true).status).toBe('applied');
  const rule: ScheduleRule = { ruleId: 'standup', scope, localTime: '2026-11-01T10:30:00', timeZone: 'UTC',
    overlap: 'both', gap: 'skip', missed: 'catchUp', prompt: 'Post the standup' };
  const registered = execute(f.writer, { protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'wakeups.schedule', params: rule },
    owner, triggerHandlers(() => now)['wakeups.schedule']);
  expect(registered).toMatchObject({ status: 'applied', result: { nextDueAtMs: Date.parse('2026-11-01T10:30:00Z') } });
  expect(status(f, Date.parse('2026-11-01T10:24:00Z'))).toMatchObject({ holding: false, roles: [] });
  expect(status(f, Date.parse('2026-11-01T10:25:00Z'))).toMatchObject({ holding: true, nextWakeAtMs: Date.parse('2026-11-01T10:30:00Z') });
});

it('stays off when turned off while roles work, and holds again when turned back on', () => {
  const f = running();
  expect(status(f)).toMatchObject({ settings: { keepAwake: false }, version: 0, holding: false, roles: [editor] });
  expect(configure(f, true)).toMatchObject({ status: 'applied', result: { settings: { keepAwake: true }, version: 1, holding: true, roles: [editor] } });
  expect(configure(f, false)).toMatchObject({ status: 'applied', result: { settings: { keepAwake: false }, version: 2, holding: false, roles: [editor] } });
  expect(status(f)).toMatchObject({ settings: { keepAwake: false }, version: 2, holding: false, roles: [editor] });
  expect(configure(f, true)).toMatchObject({ result: { settings: { keepAwake: true }, version: 3, holding: true } });
});

it('lets a role of this world change it, and refuses a role that is not in this world', () => {
  const f = idleWorld();
  const role = (roleId: string) => ({ ...owner, principal: 'role' as const, subjectId: roleId });
  expect(configure(f, true, role(ceo.roleId))).toMatchObject({ status: 'applied', result: { settings: { keepAwake: true } } });
  expect(configure(f, false, role('stranger'))).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
});

it('never holds where the platform has no sleep assertion', () => {
  const f = running();
  expect(configure(f, true).status).toBe('applied');
  expect(status(f, now, false)).toMatchObject({ supported: false, holding: false, roles: [editor] });
});

it('answers power.status through the world read view', () => {
  const f = running();
  const request = { protocolMajor: 1, target: world, commandId: randomUUID(), method: 'power.status', params: {} };
  const initial = f.write(tx => readWorldView(f.db, tx, { request, caller: owner, trustedOwner: true })) as KeepAwakeStatus;
  expect(initial).toMatchObject({ roles: [editor], settings: { keepAwake: false }, holding: false, version: 0 });
  expect(configure(f, true).status).toBe('applied');
  const enabled = f.write(tx => readWorldView(f.db, tx, { request, caller: owner, trustedOwner: true })) as KeepAwakeStatus;
  expect(enabled).toMatchObject({ roles: [editor], settings: { keepAwake: true }, holding: true, version: 1 });
});

it('excludes paused roles with pending mail or due occurrences, and resumes holding when unpaused', () => {
  const f = idleWorld();
  expect(configure(f, true).status).toBe('applied');
  f.post(scope, 'queued', undefined, ceo);
  expect(status(f)).toMatchObject({ holding: true, roles: [ceo] });

  expect(execute(f.writer, { protocolMajor: 1, target: ceo, commandId: randomUUID(), method: 'occupancy.pause',
    expectedVersion: 0, params: {} }, owner, f.assignments['occupancy.pause']).status).toBe('applied');
  expect(status(f)).toEqual({ settings: { keepAwake: true }, version: 1, supported: true, holding: false, roles: [] });

  const rule: ScheduleRule = { ruleId: 'due-paused', scope, localTime: '2026-11-01T10:00:00', timeZone: 'UTC',
    overlap: 'both', gap: 'skip', missed: 'catchUp', prompt: 'Due while paused' };
  expect(execute(f.writer, { protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'wakeups.schedule', params: rule },
    owner, triggerHandlers(() => now)['wakeups.schedule']).status).toBe('applied');
  f.write(tx => scanSchedules(f.db, tx, now, now, 'scan-paused'));
  expect(execute(f.writer, { protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'occupancy.pause',
    expectedVersion: 0, params: {} }, owner, f.assignments['occupancy.pause']).status).toBe('applied');
  expect(status(f)).toEqual({ settings: { keepAwake: true }, version: 1, supported: true, holding: false, roles: [] });

  expect(execute(f.writer, { protocolMajor: 1, target: ceo, commandId: randomUUID(), method: 'occupancy.resume',
    expectedVersion: 1, params: {} }, owner, f.assignments['occupancy.resume']).status).toBe('applied');
  expect(status(f)).toMatchObject({ holding: true, roles: [ceo] });
});

it('releases during failure backoff beyond five minutes and holds within five minutes of retry', () => {
  const f = idleWorld();
  expect(configure(f, true).status).toBe('applied');
  f.post(scope, 'retry-mail', undefined, editor);
  const retryAt = now + 30 * 60_000;
  f.write(tx => { for (let n = 0; n < 5; n++) countUnsent(tx, editor, now); });
  expect(status(f, now + 1_000)).toEqual({ settings: { keepAwake: true }, version: 1, supported: true, holding: false, roles: [] });
  expect(status(f, retryAt - 5 * 60_000)).toMatchObject({ holding: true, roles: [], nextWakeAtMs: retryAt });
  expect(status(f, retryAt)).toMatchObject({ holding: true, roles: [editor] });

  expect(execute(f.writer, { protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'occupancy.pause',
    expectedVersion: 0, params: {} }, owner, f.assignments['occupancy.pause']).status).toBe('applied');
  expect(status(f, retryAt - 5 * 60_000)).toEqual({ settings: { keepAwake: true }, version: 1, supported: true, holding: false, roles: [] });
});

it('ignores stale occurrences left behind when a schedule is removed', () => {
  const f = idleWorld();
  expect(configure(f, true).status).toBe('applied');
  const rule: ScheduleRule = { ruleId: 'removed-standup', scope, localTime: '2026-11-01T10:00:00', timeZone: 'UTC',
    overlap: 'both', gap: 'skip', missed: 'catchUp', prompt: 'Check inbox' };
  expect(execute(f.writer, { protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'wakeups.schedule', params: rule },
    owner, triggerHandlers(() => now)['wakeups.schedule']).status).toBe('applied');
  f.write(tx => scanSchedules(f.db, tx, now, now, 'scan-remove'));
  expect(status(f, now)).toMatchObject({ holding: true, roles: [editor] });

  expect(execute(f.writer, { protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'wakeups.remove',
    expectedVersion: 1, params: { ruleId: rule.ruleId } }, owner, triggerHandlers(() => now)['wakeups.remove']).status).toBe('applied');
  const retained = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='wakeups.occurrence'").all();
  expect(retained).toHaveLength(1);
  expect(JSON.parse(String(retained[0]!.value_json))).toMatchObject({ status: 'pending', ruleId: rule.ruleId });
  expect(status(f, now)).toEqual({ settings: { keepAwake: true }, version: 1, supported: true, holding: false, roles: [] });
});

it('holds within five minutes of a wait deadline or account cooldown reset, not earlier', () => {
  const waitWorld = running();
  expect(configure(waitWorld, true).status).toBe('applied');
  const deadlineAt = now + 10 * 60_000;
  expect(execute(waitWorld.writer, { protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'wakeups.wait',
    params: { waitId: 'wait-deadline', scope, condition: { kind: 'deadline', atMs: deadlineAt } } },
    owner, waitHandlers(waitServices(waitWorld.db, () => now))['wakeups.wait']).status).toBe('applied');
  waitWorld.report({ kind: 'driver.terminal', header: header('wait-end'), target: waitWorld.target, state: 'completed', sourceRef: 'end/wait' });
  expect(status(waitWorld, deadlineAt - 6 * 60_000)).toEqual({ settings: { keepAwake: true }, version: 1, supported: true, holding: false, roles: [] });
  expect(status(waitWorld, deadlineAt - 5 * 60_000)).toMatchObject({ holding: true, roles: [], nextWakeAtMs: deadlineAt });

  const cooldownWorld = running(true, base => base.write(tx => {
    const registration = { execution: host, driverId: 'fixture', authMode: 'subscription' as const, configRef: 'fixture' };
    const identity = { registration, subjectId: 'subject/fixture', sourceRef: 'verified/fixture' };
    const reg = registerAccount(tx, { ...registration, identityEvidenceRef: identity.sourceRef }, identity);
    tx.apply(reg.changes);
    return { ...defaultAccount, accountRef: reg.result.accountRef, accountConfigVersion: String(reg.result.version) };
  }));
  expect(configure(cooldownWorld, true).status).toBe('applied');
  const resetAt = now + 10 * 60_000;
  cooldownWorld.write(tx => recordDriverAccountState(tx, link, cooldownWorld.frame.tree, {
    kind: 'driver.accountState', header: header('cooldown'), target: cooldownWorld.target, session: cooldownWorld.session,
    account: { accountRef: cooldownWorld.frame.permit.binding.accountRef, state: 'cooldown', sourceRef: 'raw/429', observedAtMs: now, retryAtMs: resetAt },
  }));
  cooldownWorld.report({ kind: 'driver.terminal', header: header('cooldown-end'), target: cooldownWorld.target, state: 'completed', sourceRef: 'end/cooldown' });
  expect(status(cooldownWorld, resetAt - 6 * 60_000)).toEqual({ settings: { keepAwake: true }, version: 1, supported: true, holding: false, roles: [] });
  expect(status(cooldownWorld, resetAt - 5 * 60_000)).toMatchObject({ holding: true, roles: [], nextWakeAtMs: resetAt });
  expect(status(cooldownWorld, resetAt)).toEqual({ settings: { keepAwake: true }, version: 1, supported: true, holding: false, roles: [] });
});

it('holds the assertion while the check finds work and releases it when work ends or the writer stops', () => {
  let work = true;
  const events: string[] = [];
  const timers: (() => void)[] = [];
  const stop = startKeepAwake({ check: () => work, assertion: { hold: () => events.push('hold'), release: () => events.push('release') },
    setTimer: run => { timers.push(run); return {}; }, clearTimer: () => {}, report: error => { throw error; } });
  work = false;
  timers.shift()!();
  work = true;
  timers.shift()!();
  stop();
  expect(events).toEqual(['hold', 'release', 'hold', 'release']);
});

it('runs one caffeinate tied to the engine process while held and stops it on release', () => {
  const calls: { file: string; args: readonly string[] }[] = [];
  const killed: string[] = [];
  const fake = ((file: string, args: readonly string[]) => {
    calls.push({ file, args });
    return Object.assign(new EventEmitter(), { unref() {}, kill: () => { killed.push(file); return true; } }) as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  const assertion = caffeinate(4242, fake);
  assertion.hold();
  assertion.hold();
  assertion.release();
  expect(calls).toEqual([{ file: '/usr/bin/caffeinate', args: ['-i', '-w', '4242'] }]);
  expect(killed).toEqual(['/usr/bin/caffeinate']);
});

it('clears the child when caffeinate fails to launch so the next hold retries', () => {
  // With no log installed, a fault comes out as one allowlisted JSON line on stderr.
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const faults = () => stderr.mock.calls.flatMap(([chunk]) => { try { return [JSON.parse(String(chunk))]; } catch { return []; } });
  onTestFinished(() => stderr.mockRestore());
  const children: (EventEmitter & { unref(): void; kill(): boolean })[] = [];
  const killed: number[] = [];
  const fake = (() => {
    const idx = children.length;
    const child = Object.assign(new EventEmitter(), { unref() {}, kill: () => { killed.push(idx); return true; } });
    children.push(child);
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  const assertion = caffeinate(4242, fake);
  assertion.hold();
  expect(children).toHaveLength(1);
  children[0]!.emit('error', new Error('spawn ENOENT'));
  expect(faults()).toEqual([expect.objectContaining({ kind: 'fault', segment: 'keep-awake' })]);
  assertion.hold();
  expect(children).toHaveLength(2);
  assertion.release();
  expect(killed).toEqual([1]);
});
