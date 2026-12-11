import { randomUUID } from 'node:crypto';
import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import type { KeepAwakeStatus, ScheduleRule } from '@rawdesk/contracts/collaboration';
import { caffeinate, keepAwakeHandlers, keepAwakeStatus, startKeepAwake } from '../../src/execution/keep-awake.js';
import { triggerHandlers } from '../../src/execution/triggers.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { ceo, editor, fixture, owner, world } from '../support/world.js';
import { header, running, scope } from '../support/role-commands.js';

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

it('keeps the computer awake while a role has a round open, and lets go when the round ends', () => {
  const f = running();
  expect(status(f)).toMatchObject({ holding: true, roles: [editor] });
  f.report({ kind: 'driver.terminal', header: header('end'), target: f.target, state: 'completed', sourceRef: 'end/1' });
  expect(status(f)).toMatchObject({ holding: false, roles: [] });
});

it('keeps the computer awake for mail that waits to start a round', () => {
  const f = idleWorld();
  expect(status(f)).toMatchObject({ holding: false, roles: [] });
  f.post(scope, 'brief', undefined, ceo);
  expect(status(f)).toMatchObject({ holding: true, roles: [ceo] });
});

it('keeps the computer awake when a schedule is due within five minutes, not earlier', () => {
  const f = idleWorld();
  const rule: ScheduleRule = { ruleId: 'standup', scope, localTime: '2026-11-01T10:30:00', timeZone: 'UTC',
    overlap: 'both', gap: 'skip', missed: 'catchUp', prompt: 'Post the standup' };
  const registered = execute(f.writer, { protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'wakeups.schedule', params: rule },
    owner, triggerHandlers(() => now)['wakeups.schedule']);
  expect(registered).toMatchObject({ status: 'applied', result: { nextDueAtMs: Date.parse('2026-11-01T10:30:00Z') } });
  expect(status(f, Date.parse('2026-11-01T10:24:00Z'))).toMatchObject({ holding: false, roles: [] });
  expect(status(f, Date.parse('2026-11-01T10:25:00Z'))).toMatchObject({ holding: true, nextWakeAtMs: Date.parse('2026-11-01T10:30:00Z') });
});

it('stays on until the owner turns it off, and then does not hold while roles work', () => {
  const f = running();
  expect(status(f)).toMatchObject({ settings: { keepAwake: true }, version: 0 });
  expect(configure(f, false)).toMatchObject({ status: 'applied', result: { settings: { keepAwake: false }, version: 1, holding: false, roles: [editor] } });
  expect(status(f)).toMatchObject({ settings: { keepAwake: false }, version: 1, holding: false, roles: [editor] });
  expect(configure(f, true)).toMatchObject({ result: { settings: { keepAwake: true }, version: 2, holding: true } });
});

it('lets a role of this world change it, and refuses a role that is not in this world', () => {
  const f = idleWorld();
  const role = (roleId: string) => ({ ...owner, principal: 'role' as const, subjectId: roleId });
  expect(configure(f, false, role(ceo.roleId))).toMatchObject({ status: 'applied', result: { settings: { keepAwake: false } } });
  expect(configure(f, true, role('stranger'))).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
});

it('never holds where the platform has no sleep assertion', () => {
  const f = running();
  expect(status(f, now, false)).toMatchObject({ supported: false, holding: false, roles: [editor] });
});

it('answers power.status through the world read view', () => {
  const f = running();
  const request = { protocolMajor: 1, target: world, commandId: randomUUID(), method: 'power.status', params: {} };
  const read = f.write(tx => readWorldView(f.db, tx, { request, caller: owner, trustedOwner: true })) as KeepAwakeStatus;
  expect(read).toMatchObject({ roles: [editor], settings: { keepAwake: true } });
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
