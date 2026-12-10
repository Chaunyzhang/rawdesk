import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { WorldAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { WakeStatus } from '@rawdesk/contracts/collaboration';
import type { Host } from '../../src/host-session.js';
import { expect } from 'vitest';
import { mailboxCompanyIds } from '../stage-2/task-wire/mailbox-proof.js';

type WaitUntil = <T>(label: string, check: () => T | Promise<T>, options?: { files?: string[]; timeoutMs?: number }) => Promise<T>;

export async function proveWakeups(f: {
  world: WorldAddress; scope: { scope: string; worldId: string; scopeId: string }; workspace: WorkspaceRef; root: string; home: string;
  hosts: Map<string, Host>; accountRef: string;
  cmd(method: string, target: WorldAddress, params: object, version?: number): Promise<any>;
  query(method: string, target: WorldAddress, params: object): Promise<any>;
  authorise(method: string, target: string, params: Record<string, unknown>, version: number): Promise<void>;
  waitUntil: WaitUntil; activity(roleId: string): Promise<any>; consumedCount(attemptId: string): number;
  restart(): Promise<void>;
}) {
  const { world, scope, workspace, root } = f;
  const ids = mailboxCompanyIds(world.worldId);
  const role = (key: string) => ({ ...world, roleId: key === 'raw' ? 'raw'
    : key === 'leader' ? ids.leadId : key === 'pm' ? ids.coordinatorId : ids.executorId });
  const pm = role('pm'), lead = role('leader');
  for (const target of [pm, lead]) await f.cmd('occupancy.selectAgent', target,
    { scope, occupancyGeneration: 0, agent: { execution: { deviceId: world.deviceId, instanceId: world.instanceId }, driverId: 'codex' },
      loginRef: f.accountRef, model: 'fixture-model' }, 0);
  const cli = async (command: string, target: typeof pm, params: object, token?: string) => {
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../../../apps/cli/target/src/main.js', import.meta.url)), 'wakeups', command,
      '--instance', world.instanceId, '--target', JSON.stringify(target), '--params', JSON.stringify(params)],
      { env: { PATH: process.env.PATH, HOME: f.home, RAWDESK_INSTANCE_ROOT: root,
        ...(token && { RAWDESK_SESSION_TOKEN: token, RAWDESK_ROLE: JSON.stringify(target) }) } });
    return JSON.parse(stdout);
  };
  const status = (target: typeof pm, params: object): Promise<WakeStatus> => cli('status', target, params);
  function lines(file: string): any[] {
    const path = join(root, file);
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  }
  const inputs = () => lines('vendor-inputs').flatMap(row => row.body.inputs.map((input: object) => ({ ...input, pid: row.pid, thread: row.thread })));
  const until = <T>(check: () => T | Promise<T>, files: string[] = []) =>
    f.waitUntil('wakeups step', check, { files, timeoutMs: 8_000 });
  const pageReady = join(root, 'page-ready');
  const pollCursors = join(root, 'poll-cursors');
  const vendorInputs = join(root, 'vendor-inputs');
  const budget = (limit: number, version: number) => f.authorise('budget.setLimit', `budget.limit:node:${scope.scopeId}`,
    { limit: { scope: { kind: 'node', scopeId: scope.scopeId, currency: 'USD' }, limit } }, version);
  await budget(0, 0);

  // The command emits a complete JSON page before the first engine dies, but does not exit.
  // The holder therefore cannot confirm it to the writer. After restart it sees the original cursor.
  const source = { sourceId: 'files', scope, workspace, executable: process.execPath, credentialRefs: ['allowed','ungranted'], argv: ['-e', `
    const fs = require('node:fs');
    const cursor = JSON.parse(fs.readFileSync(0, 'utf8'));
    fs.appendFileSync('poll-cursors', JSON.stringify(cursor) + '\\n');
    fs.appendFileSync('source-environment', JSON.stringify({ allowed: process.env.SOURCE_ALLOWED === 'fixture-allowed',
      denied: process.env.SOURCE_DENIED !== undefined }) + '\\n');
    const first = !fs.existsSync('page-ready');
    process.stdout.write(JSON.stringify({ events: [{ eventId:'same', occurredAt:1, payload:{ file:'brief' } }], nextCursor:'p1' }));
    if (first) { fs.writeFileSync('page-ready',''); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); }`] };
  const execution = { deviceId: world.deviceId, instanceId: world.instanceId };
  await f.authorise('privacy.setGrant', ['privacy.grant', 'node', world.worldId, scope.scopeId, execution.deviceId, execution.instanceId, 'allowed'].join(':'),
    { grant: { scope: 'node', worldId: world.worldId, scopeId: scope.scopeId, execution, credentialRef: 'allowed', granted: true } }, 0);
  expect(await cli('subscribe-source', pm, source)).toMatchObject({ result: { cursor: null } });
  await until(() => expect(existsSync(pageReady)).toBe(true), [pageReady]);
  expect((await status(pm, { sourceId: 'files' })).occurrences).toHaveLength(0);
  await f.restart();
  await until(async () => expect((await status(pm, { sourceId: 'files' })).sources[0]?.cursor).toBe('p1'), [pollCursors]);
  const [pending] = (await status(pm, { sourceId: 'files' })).occurrences;
  expect(pending).toMatchObject({ status: 'pending', eventId: 'same' });
  expect(pending?.round).toBeUndefined();
  expect(inputs()).toHaveLength(0);
  expect(lines('poll-cursors').slice(0, 2)).toEqual([null, null]);
  expect(lines('source-environment')[1]).toEqual({ allowed: true, denied: false });
  // Disable then enable the identical definition. Both version changes occur inside the polling interval.
  await f.cmd('wakeups.update', pm, { kind: 'source', active: false, source }, 2);
  await f.cmd('wakeups.update', pm, { kind: 'source', active: true, source }, 3);
  await until(() => expect(lines('poll-cursors')).toContain('p1'), [pollCursors]);
  await budget(1000, 1);
  await until(() => expect(inputs().filter(i => i.occurrenceId === pending!.occurrenceId)).toHaveLength(1), [vendorInputs]);
  const [sent] = (await status(pm, { sourceId: 'files' })).occurrences;
  expect(sent).toMatchObject({ status: 'dispatched', occurrenceId: pending!.occurrenceId, receipt: pending!.receipt });
  await until(async () => {
    const r = await f.query('conversation.readRounds', pm, { attemptId: sent!.round!.attemptId });
    expect(r.rounds[0]?.round).toEqual(sent!.round);
    expect(r.rounds[0]?.terminalSourceId).toBeTruthy();
  });

  const rule = { ruleId: 'fall', scope, prompt: 'read the brief', timeZone: 'America/Los_Angeles',
    localTime: '2026-11-01T01:30:00', overlap: 'both', gap: 'skip', missed: 'catchUp' };
  const clock = (iso: string) => writeFileSync(join(root, 'clock-offset'), String(Date.parse(iso) - Date.now()));
  clock('2026-11-01T08:29:00Z');
  await cli('schedule', pm, rule);
  expect((await status(pm, { ruleId: 'fall' })).occurrences).toHaveLength(0);
  const tick = (loopId: string) => cli('set-loop', pm, { scope, loopId, prompt: 'clock observation', active: false });
  clock('2026-11-01T08:30:01Z');
  await tick('first-offset');
  await until(async () => expect((await status(pm, { ruleId: 'fall' })).occurrences.map(i => i.scheduledAt))
    .toEqual(['2026-11-01T01:30:00-07:00']));
  clock('2026-11-01T09:30:01Z');
  await tick('second-offset');
  await until(async () => {
    const items = (await status(pm, { ruleId: 'fall' })).occurrences;
    expect(items.map(i => i.scheduledAt).sort()).toEqual(['2026-11-01T01:30:00-07:00','2026-11-01T01:30:00-08:00']);
    expect(new Set(items.map(i => i.occurrenceId)).size).toBe(2);
    for (const item of items) expect(inputs().filter(i => i.occurrenceId === item.occurrenceId && i.prompt === rule.prompt)).toHaveLength(1);
  }, [vendorInputs]);

  writeFileSync(join(root, 'clock-offset'), '0');
  await f.cmd('conversation.open', world, { conversationId: 'replies', members: [
    { ...world, kind: 'owner', subjectId: 'owner' }, { ...world, kind: 'role', subjectId: lead.roleId },
  ] });
  const mail = (messageId: string, causeId: string) => f.cmd('conversation.send', world, {
    kind: 'post', messageId, conversationId: 'replies', body: 'collect', causeKind: 'message', causeId,
    ...(messageId === 'first' && { mentions: [lead] }),
  });
  writeFileSync(join(root, 'meter-wait'), '');
  await mail('first', 'source-a');
  await until(() => expect(inputs().some(i => i.messageId === 'first')).toBe(true), [vendorInputs]);
  const host = [...f.hosts.values()].find(h => h.seat.role.roleId === lead.roleId)!;
  const token = host.environment.RAWDESK_SESSION_TOKEN!;
  expect(token).toBeTruthy();
  const original = host.open.permit.binding.round;
  const deadline = Date.now() + 120_000;
  const wait = await cli('wait', lead, { scope, waitId: 'collect', conversationId: 'replies', condition: { kind: 'anyOf', conditions: [
    { kind: 'quorum', count: 2, sources: ['source-a','source-b'], dedupeKey: 'sourceId' },
    { kind: 'deadline', atMs: deadline },
  ] } }, token);
  expect(wait.result).toMatchObject({ waitId: 'collect', round: original, seenSources: ['source-a'], missingSources: ['source-b'] });
  await mail('duplicate', 'source-a');
  const first = inputs().find(i => i.messageId === 'first');
  const pid = first.pid;
  await until(async () => {
    const view = await f.activity(lead.roleId);
    expect(view.terminalSourceId).toBeTruthy();
    expect(view.attemptState).toBe('idle');
    expect(view.state).toBe('waitingCondition');
    expect(() => process.kill(pid, 0)).toThrow();
  });
  expect(lines('interrupts')).toContainEqual({ thread: first.thread, status: 'interrupted' });
  expect(f.consumedCount(original.attemptId)).toBe(1);
  await expect(cli('status', lead, { waitId: 'collect' }, token)).rejects.toThrow();
  expect((await status(lead, { waitId: 'collect' })).occurrences).toHaveLength(0);
  // Both reply and elapsed fallback are visible on the same world recheck.
  clock(new Date(deadline).toISOString());
  await mail('second', 'source-b');
  await until(async () => {
    const read = await status(lead, { waitId: 'collect' });
    expect(read.occurrences).toHaveLength(1);
    expect(read.occurrences[0]).toMatchObject({ status: 'dispatched', reason: 'Waiting condition satisfied' });
    expect(read.waits[0]?.seenSources).toEqual(['source-a','source-b']);
    const prior = inputs().find(i => i.messageId === 'first');
    const next = inputs().filter(i => i.occurrenceId === read.occurrences[0]!.occurrenceId);
    expect(next).toHaveLength(1);
    expect(next[0].thread).toBe(prior.thread);
    expect(next[0].pid).not.toBe(prior.pid);
    const ledger = await f.query('budget.read', world, { ...scope, accountRef: f.accountRef, includeAccountLimits: true,
      consumptionId: 'round/' + read.occurrences[0]!.round!.attemptId });
    expect(ledger.consumption.usage.map((value: any) => value.reading.tokens.output)).toEqual([4]);
    expect(new Set(inputs().filter(i => i.messageId === 'duplicate' || i.messageId === 'second').map(i => i.pid))).toEqual(new Set([next[0].pid]));
  }, [vendorInputs]);

  const pmHost = [...f.hosts.values()].find(h => h.seat.role.roleId === pm.roleId)!;
  await cli('set-loop', pm, { scope, loopId: 'follow', prompt: 'one loop', active: true }, pmHost.environment.RAWDESK_SESSION_TOKEN);
  await f.cmd('conversation.send', world, { ...scope, workspace, recipients: [pm], mentions: [pm],
    messageId: 'start-loop', conversationId: 'routine', body: 'start routine' });
  await until(() => expect(inputs().some(i => i.messageId === 'start-loop')).toBe(true), [vendorInputs]);
  let startLoopAttemptId: string | undefined;
  const loopParent = await until(async () => {
    const view = await f.activity(pm.roleId);
    if (view.openRequest?.messageIds?.includes('start-loop') && view.round?.attemptId) {
      startLoopAttemptId = view.round.attemptId;
    }
    const ds = await f.query('conversation.deliveryStatus', pm, { conversationId: 'routine' });
    const inFlight = ds.messages?.find((m: any) => m.message.messageId === 'start-loop');
    if (inFlight?.round?.attemptId) startLoopAttemptId = inFlight.round.attemptId;
    const processed = ds.processed?.some((p: any) => p.messageId === 'start-loop') || inFlight?.state === 'consumed';
    const attemptId = startLoopAttemptId ?? (processed ? view.round?.attemptId : undefined);
    expect(attemptId).toBeTruthy();
    const rounds = (await f.query('conversation.readRounds', pm, { attemptId })).rounds;
    expect(rounds[0]?.terminalSourceId).toBeTruthy();
    return rounds[0] as { round: any; terminalSourceId: string };
  });
  let loopAttempt = '';
  await until(async () => {
    const results = (await status(pm, { loopId: 'follow' })).occurrences;
    const item = results.find(i => i.terminalAttemptId === loopParent.round.attemptId)!;
    expect(item).toBeDefined();
    expect(item.reason).toContain(loopParent.terminalSourceId);
    expect(inputs().filter(i => i.occurrenceId === item.occurrenceId)).toHaveLength(1);
    loopAttempt = item.round!.attemptId;
    const [view, occ] = await Promise.all([f.activity(pm.roleId), f.query('occupancy.status', pm, {})]);
    expect(view.round?.attemptId).toBe(loopAttempt);
    expect(occ.commitSequence).toBeGreaterThan(item.receipt.commitSequence);
  }, [vendorInputs]);
  await f.cmd('wakeups.remove', pm, { loopId: 'follow' }, 1);
  writeFileSync(join(root, 'finish-loop'), '');
  await until(async () => {
    const r = await f.query('conversation.readRounds', pm, { attemptId: loopAttempt });
    expect(r.rounds[0]?.terminalSourceId).toBeTruthy();
  });
}

export async function proveWaitRecovery(scenario: string, f: {
  world: WorldAddress; scope: object; workspace: WorkspaceRef; root: string; hosts: Map<string, Host>;
  accountRef: string; driver: string; activity(roleId: string): Promise<any>; unblock(): void;
  cmd(method: string, target: WorldAddress, params: object, version?: number): Promise<any>;
  query(method: string, target: WorldAddress, params: object): Promise<any>;
  waitUntil: WaitUntil; cancelReadyTarget(roleId: string): any;
}) {
  const { world, scope, workspace, root, hosts, cmd, accountRef, driver, unblock } = f;
  const ids = mailboxCompanyIds(world.worldId);
  const presetRole = (key: string) => ({ ...world, roleId: key === 'leader' ? ids.leadId : key === 'pm' ? ids.coordinatorId : ids.executorId });
  const role = presetRole('leader'), pm = presetRole('pm');
  for (const target of [pm, role]) await cmd('occupancy.selectAgent', target, { scope, occupancyGeneration: 0,
    agent: { execution: { deviceId: world.deviceId, instanceId: world.instanceId }, driverId: driver }, loginRef: accountRef, model: 'fixture-model' }, 0);
  if (scenario === 'agy-load') writeFileSync(join(root, 'load-only'), '');
  const body = scenario === 'wait-resident' ? 'resident' : 'collect';
  const rows = (name: string): any[] => existsSync(join(root, name))
    ? readFileSync(join(root, name), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const vendorInputs = join(root, 'vendor-inputs');
  if (scenario !== 'clock-race') await cmd('conversation.send', world, { ...scope, workspace, recipients: [role], mentions: [role],
    messageId: 'open', conversationId: 'collect', body });
  if (scenario === 'concurrent' || scenario === 'clock-race') {
    try {
      if (scenario === 'concurrent') await f.waitUntil('unverified host ready',
        () => expect([...hosts.values()].some(h => h.seat.role.roleId === role.roleId && !h.verified)).toBe(true), { timeoutMs: 8_000 });
      await cmd('wakeups.subscribeSource', pm, { sourceId: 'concurrent', scope, workspace, executable: process.execPath,
        argv: ['-e', 'console.log(JSON.stringify({events:[{eventId:"first",occurredAt:1,payload:{}}],nextCursor:1}))'], credentialRefs: [] });
      await f.waitUntil('occurrence input', () => expect(rows('vendor-inputs').filter(r => r.body.inputs[0].kind === 'occurrence')).toHaveLength(1),
        { timeoutMs: 8_000, files: [vendorInputs] });
      if (scenario === 'concurrent') {
        expect([...hosts.values()].find(h => h.seat.role.roleId === role.roleId)?.verified).toBe(false);
      } else {
        const rounds = (await f.query('conversation.readRounds', pm, {})).rounds;
        expect(rounds).toHaveLength(2);
        expect(rounds.filter((a: any) => a.state === 'released')).toHaveLength(1);
        expect(rounds.filter((a: any) => a.terminalSourceId || a.state === 'inRound')).toHaveLength(1);
      }
    } finally { unblock(); }
    if (scenario === 'concurrent') {
      const target = await f.waitUntil('role cancelReady', () => {
        const ready = f.cancelReadyTarget(role.roleId);
        expect(ready).toBeDefined();
        return ready;
      }, { timeoutMs: 8_000 });
      await cmd('occupancy.interrupt', role, { round: target.round });
    }
    const inbox = await f.query('inbox.list', world, {});
    expect(inbox.items.filter((i: any) => i.kind === 'execution.invalidReport')).toHaveLength(0);
    const sys = await f.query('system.messages', world, {});
    expect(sys.messages.filter((m: any) => m.kind === 'execution.invalidReport')).toHaveLength(0);
  } else {
    await f.waitUntil('cancelReady before wait', () => expect(f.cancelReadyTarget(role.roleId)).toBeDefined(), { timeoutMs: 10_000 });
    await cmd('wakeups.wait', role, { scope, waitId: 'wait', conversationId: 'collect',
      condition: { kind: 'deadline', atMs: Date.now() } });
    await f.waitUntil('two vendor inputs', () => expect(rows('vendor-inputs')).toHaveLength(2), { timeoutMs: 10_000, files: [vendorInputs] });
    const [first, next] = rows('vendor-inputs');
    expect(rows('interrupts')).toEqual([{ thread: first.thread, status: 'cancelled' }]);
    expect(next.body.inputs[0].kind).toBe('occurrence');
    if (scenario === 'agy-load') {
      expect(next.pid).not.toBe(first.pid);
      expect(rows('restores')).toEqual([{ method: 'session/load', thread: first.thread, pid: next.pid }]);
      expect(next.thread).toBe(first.thread);
    } else {
      expect(rows('restores')).toEqual([]);
      if (scenario === 'wait-resident') {
        expect(next.pid).toBe(first.pid);
        process.kill(Number(readFileSync(join(root, 'resident-pid'), 'utf8')), 0);
      } else {
        expect(next.pid).not.toBe(first.pid);
        expect(next.thread).not.toBe(first.thread);
        expect(() => process.kill(first.pid, 0)).toThrow();
      }
    }
  }
  await f.waitUntil('all rounds settled', async () => {
    for (const target of [role, pm]) {
      const rounds = (await f.query('conversation.readRounds', target, {})).rounds;
      for (const r of rounds) {
        if (r.state !== 'released') expect(r.terminalSourceId).toBeTruthy();
      }
    }
    const ledger = await f.query('budget.read', world, { ...scope, accountRef, includeAccountLimits: true });
    expect(ledger.world.reserved).toBe(0);
    expect(ledger.node.reserved).toBe(0);
  }, { timeoutMs: 8_000 });
}
