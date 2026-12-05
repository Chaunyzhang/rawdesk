import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import type { CompanyAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { WakeStatus } from '@rawdesk/contracts/collaboration';
import type { Host } from '../../../src/host-session.js';
import { expect, vi } from 'vitest';

export async function proveWakeups(f: {
  company: CompanyAddress; scope: object; workspace: WorkspaceRef; root: string; home: string;
  hosts: Map<string, Host>; db: DatabaseSync; accountRef: string;
  cmd(method: string, target: CompanyAddress, params: object, version?: number): Promise<any>;
  authorise(method: string, target: string, params: Record<string, unknown>, version: number): Promise<void>;
  restart(): Promise<void>;
}) {
  const { company, scope, workspace, root, db } = f;
  const role = (roleId: string) => ({ ...company, roleId });
  const pm = role('pm'), lead = role('leader');
  for (const target of [pm, lead]) await f.cmd('occupancy.bindAccount', target,
    { scope, occupancyGeneration: 0, selection: { accountRef: f.accountRef, driverId: 'codex', model: 'fixture-model' } }, 0);
  const cli = async (command: string, target: typeof pm, params: object, token?: string) => {
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../../../../apps/cli/target/src/main.js', import.meta.url)), 'wakeups', command,
      '--instance', company.instanceId, '--target', JSON.stringify(target), '--params', JSON.stringify(params)],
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
  const row = (domain: string, id: string) => JSON.parse(String(db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?')
    .get(domain, id)?.value_json ?? 'null'));
  const until = (check: () => unknown) => vi.waitFor(check, { interval: 50, timeout: 8000 });
  const budget = (limit: number, version: number) => f.authorise('budget.setLimit', 'budget.limit:business:business',
    { limit: { scope: { kind: 'business', scopeId: 'business', currency: 'USD' }, limit } }, version);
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
    if (first) { fs.writeFileSync('page-ready',''); setInterval(() => {}, 1000); }`] };
  const execution = { deviceId: company.deviceId, instanceId: company.instanceId };
  await f.authorise('privacy.setGrant', ['privacy.grant','business',execution.deviceId,execution.instanceId,'allowed'].join(':'),
    { grant: { businessId: 'business', execution, credentialRef: 'allowed', granted: true } }, 0);
  expect(await cli('subscribe-source', pm, source)).toMatchObject({ result: { cursor: null } });
  await until(() => expect(existsSync(join(root, 'page-ready'))).toBe(true));
  expect((await status(pm, { sourceId: 'files' })).occurrences).toHaveLength(0);
  await f.restart();
  await until(async () => expect((await status(pm, { sourceId: 'files' })).sources[0]?.cursor).toBe('p1'));
  const [pending] = (await status(pm, { sourceId: 'files' })).occurrences;
  expect(pending).toMatchObject({ status: 'pending', eventId: 'same' });
  expect(pending?.round).toBeUndefined();
  expect(inputs()).toHaveLength(0);
  expect(lines('poll-cursors').slice(0, 2)).toEqual([null, null]);
  expect(lines('source-environment')[1]).toEqual({ allowed: true, denied: false });
  // Disable then enable the identical definition. Both version changes occur inside the polling interval.
  await f.cmd('wakeups.update', pm, { kind: 'source', active: false, source }, 2);
  await f.cmd('wakeups.update', pm, { kind: 'source', active: true, source }, 3);
  await until(() => expect(lines('poll-cursors')).toContain('p1'));
  await budget(1000, 1);
  await until(() => expect(inputs().filter(i => i.occurrenceId === pending!.occurrenceId)).toHaveLength(1));
  const [sent] = (await status(pm, { sourceId: 'files' })).occurrences;
  expect(sent).toMatchObject({ status: 'dispatched', occurrenceId: pending!.occurrenceId, receipt: pending!.receipt });
  expect(row('budget.reservation', row('execution.mailIntent', sent!.round!.attemptId).intentId).permit.binding.round).toEqual(sent!.round);
  await until(() => expect(row('occupancy.attempt', sent!.round!.attemptId)?.terminalSourceId).toBeTruthy());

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
  });

  writeFileSync(join(root, 'clock-offset'), '0');
  await f.cmd('conversation.open', company, { conversationId: 'replies', members: [
    { ...company, kind: 'owner', subjectId: 'owner' }, { ...company, kind: 'role', subjectId: lead.roleId },
  ] });
  const mail = (messageId: string, causeId: string) => f.cmd('conversation.send', company, {
    kind: 'post', messageId, conversationId: 'replies', body: 'collect', causeKind: 'message', causeId,
    ...(messageId === 'first' && { mentions: [lead] }),
  });
  writeFileSync(join(root, 'meter-wait'), '');
  await mail('first', 'source-a');
  await until(() => expect(inputs().some(i => i.messageId === 'first')).toBe(true));
  const host = [...f.hosts.values()].find(h => h.seat.role.roleId === 'leader')!;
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
  await until(() => expect(row('occupancy.attempt', original.attemptId).terminalSourceId).toBeTruthy());
  await until(() => expect(row('wakeups.finishRound', original.attemptId).disposition).toBe('released'));
  const first = inputs().find(i => i.messageId === 'first');
  expect(lines('interrupts')).toContainEqual({ thread: first.thread, status: 'interrupted' });
  expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='execution.report' AND value_json->>'$.fact.kind'='driver.consumed' AND value_json->>'$.fact.target.round.attemptId'=?").get(original.attemptId)?.n).toBe(1);
  const pid = first.pid;
  expect(() => process.kill(pid, 0)).toThrow();
  await expect(cli('status', lead, { waitId: 'collect' }, token)).rejects.toThrow();
  expect((await status(lead, { waitId: 'collect' })).occurrences).toHaveLength(0);
  // Both reply and elapsed fallback are visible on the same company recheck.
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
    const reservation = row('execution.mailIntent', read.occurrences[0]!.round!.attemptId).intentId;
    const consumption = row('budget.reservation', reservation).permit.consumptionId;
    const usage = db.prepare("SELECT value_json FROM current_rows WHERE domain='budget.usage' AND value_json->>'$.reading.consumptionId'=?")
      .all(consumption);
    expect(usage.map(value => JSON.parse(String(value.value_json)).reading.tokens.output)).toEqual([4]);
    expect(new Set(inputs().filter(i => i.messageId === 'duplicate' || i.messageId === 'second').map(i => i.pid))).toEqual(new Set([next[0].pid]));
  });

  const pmHost = [...f.hosts.values()].find(h => h.seat.role.roleId === 'pm')!;
  await cli('set-loop', pm, { scope, loopId: 'follow', prompt: 'one loop', active: true }, pmHost.environment.RAWDESK_SESSION_TOKEN);
  await f.cmd('conversation.send', company, { ...scope, workspace, recipients: [pm], mentions: [pm],
    messageId: 'start-loop', conversationId: 'routine', body: 'start routine' });
  await until(() => expect(inputs().some(i => i.messageId === 'start-loop')).toBe(true));
  const delivery = row('execution.mailInput', JSON.stringify(['start-loop', pm.roleId]));
  const loopParent = row('occupancy.attempt', delivery.attemptId).binding.round;
  let loopAttempt: string;
  await until(async () => {
    const results = (await status(pm, { loopId: 'follow' })).occurrences;
    const first = results.find(i => i.terminalAttemptId === loopParent.attemptId)!;
    expect(first.reason).toContain(row('occupancy.attempt', loopParent.attemptId).terminalSourceId);
    expect(inputs().filter(i => i.occurrenceId === first.occurrenceId)).toHaveLength(1);
    loopAttempt = first.round!.attemptId;
    const start = db.prepare("SELECT commit_sequence FROM current_rows WHERE domain='execution.send' AND id=?").get(first.round!.attemptId)!;
    expect(Number(start.commit_sequence)).toBeGreaterThan(first.receipt.commitSequence);
  });
  await f.cmd('wakeups.remove', pm, { loopId: 'follow' }, 1);
  writeFileSync(join(root, 'finish-loop'), '');
  await until(() => expect(row('occupancy.attempt', loopAttempt).terminalSourceId).toBeTruthy());
}

export async function proveWaitRecovery(scenario: string, f: {
  company: CompanyAddress; scope: object; workspace: WorkspaceRef; root: string; hosts: Map<string, Host>; db: DatabaseSync;
  holdBudget?(): Promise<void>; changeBoundary?(role: CompanyAddress & { roleId: string }): Promise<void>;
  accountRef: string; driver: string; activity(roleId: string): Promise<any>; unblock(): void;
  cmd(method: string, target: CompanyAddress, params: object, version?: number): Promise<any>;
}) {
  const { company, scope, workspace, root, hosts, db, cmd, accountRef, driver, unblock } = f;
  const role = { ...company, roleId: 'leader' }, pm = { ...company, roleId: 'pm' };
  for (const target of [pm, role]) await cmd('occupancy.bindAccount', target, { scope, occupancyGeneration: 0,
    selection: { accountRef, driverId: driver, model: 'fixture-model' } }, 0);
  if (scenario === 'agy-load') writeFileSync(join(root, 'load-only'), '');
  const body = scenario === 'wait-resident' ? 'resident' : 'collect';
  const rows = (name: string): any[] => existsSync(join(root, name))
    ? readFileSync(join(root, name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  if (scenario !== 'clock-race') await cmd('conversation.send', company, { ...scope, workspace, recipients: [role], mentions: [role],
    messageId: 'open', conversationId: 'collect', body });
  if (scenario === 'concurrent' || scenario === 'clock-race') {
    try {
      if (scenario === 'concurrent') await vi.waitFor(() => expect([...hosts.values()].some(h => h.seat.role.roleId === 'leader' && !h.verified)).toBe(true), { timeout: 8000 });
      await cmd('wakeups.subscribeSource', pm, { sourceId: 'concurrent', scope, workspace, executable: process.execPath,
        argv: ['-e', 'console.log(JSON.stringify({events:[{eventId:"first",occurredAt:1,payload:{}}],nextCursor:1}))'], credentialRefs: [] });
      await vi.waitFor(() => expect(rows('vendor-inputs').filter(r => r.body.inputs[0].kind === 'occurrence')).toHaveLength(1), { timeout: 8000 });
      if (scenario === 'concurrent') {
        expect([...hosts.values()].find(h => h.seat.role.roleId === 'leader')?.verified).toBe(false);
      } else {
        const attempts = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt'").all()
          .map(row => JSON.parse(String(row.value_json)));
        expect(attempts).toHaveLength(2);
        expect(attempts.filter(a => a.state === 'released')).toHaveLength(1);
        expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='budget.permitUse'").get()?.n).toBe(1);
      }
    } finally { unblock(); }
    if (scenario === 'concurrent') {
      const ready = () => db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.cancelReady' AND value_json->>'$.target.round.role.roleId'='leader'").get();
      await vi.waitFor(() => expect(ready()).toBeDefined(), { timeout: 8000 });
      const { target } = JSON.parse(String(ready()!.value_json));
      await cmd('occupancy.interrupt', role, { round: target.round });
    }
    expect(db.prepare("SELECT 1 FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='execution.invalidReport'").get()).toBeUndefined();
  } else {
    const until = (fn: () => unknown) => vi.waitFor(fn, { timeout: 10000 });
    await until(() => expect(db.prepare("SELECT 1 FROM current_rows WHERE domain='execution.cancelReady'").get()).toBeDefined());
    const versionedIdle = scenario === 'agy-resume' || scenario.startsWith('agy-carry');
    const receipt = await cmd('wakeups.wait', role, { scope, waitId: 'wait', conversationId: 'collect',
      condition: { kind: 'deadline', atMs: Date.now() + (versionedIdle ? 24 * 3600000 : 0) } });
    let prewarmed: { pid: number; native: string } | undefined;
    if (versionedIdle) {
      await until(async () => expect((await f.activity(role.roleId)).state).toBe('idleReleased'));
      await f.holdBudget?.();
      if (scenario.startsWith('agy-carry')) writeFileSync(join(root, 'missing-native'), '');
      await cmd('conversation.send', company, { ...scope, workspace, recipients: [role], mentions: [role],
        messageId: 'resume-mail', conversationId: 'collect', body: 'wake up' });
      if (f.changeBoundary) {
        prewarmed = await vi.waitFor(() => {
          const row = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.sessionHandoff' AND value_json->>'$.phase'='committed'").get();
          expect(row).toBeDefined();
          const restored = JSON.parse(String(row!.value_json)).restored;
          return { pid: Number(restored.agent.pid), native: String(restored.vendorSessionId) };
        }, { timeout: 15000 });
        await f.changeBoundary(role);
      }
    }
    const id = receipt.result.round.attemptId;
    await until(() => expect(rows('vendor-inputs')).toHaveLength(2));
    const [first, next] = rows('vendor-inputs');
    expect(rows('interrupts')).toEqual([{ thread: first.thread, status: 'cancelled' }]);
    if (!versionedIdle) expect(next.body.inputs[0].kind).toBe('occurrence');
    else expect(next.body.inputs[0].messageId).toBe('resume-mail');
    const wait = JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='wakeups.finishRound' AND id=?").get(id)!.value_json));
    if (scenario.startsWith('agy-')) {
      expect(wait.disposition).toBe('released');
      expect(next.pid).not.toBe(first.pid);
      if (scenario.startsWith('agy-carry')) {
        expect(next.thread).not.toBe(first.thread);
        const material = JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.handoffInput'").get()!.value_json)).input;
        expect(rows('carry-settings')).toHaveLength(scenario === 'agy-carry-revoke' ? 2 : 1);
        if (prewarmed) {
          await vi.waitFor(async () => expect((await f.activity(role.roleId)).version?.connection.vendorSessionId).toBe(next.thread), { timeout: 5000 });
          if (scenario === 'agy-carry-revoke') {
            expect(next.pid).not.toBe(prewarmed.pid);
            expect(next.thread).not.toBe(prewarmed.native);
            expect(next.grants).toEqual([false, false]);
            expect(rows('restores').some(row => row.thread === prewarmed!.native)).toBe(false);
            expect(rows('carry-settings')[1].params._meta.antigravity.systemPrompt.append).toContain(material.input.body);
          } else expect(next.pid).toBe(prewarmed.pid);
        }
        expect(rows('carry-settings')[0].params._meta.antigravity.systemPrompt.append).toContain(material.input.body);
      } else {
      expect(rows('restores')).toEqual([{ method: scenario === 'agy-load' ? 'session/load' : 'session/resume', thread: first.thread, pid: next.pid }]);
      expect(next.thread).toBe(first.thread);
      }
    } else {
      expect(wait.disposition).toBe('retained');
      expect(wait.resume).toBeUndefined();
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
  const opened = db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='budget.permitUse'").get()!.n;
  await vi.waitFor(() => expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='occupancy.attempt' AND value_json->>'$.terminalSourceId' IS NOT NULL").get()?.n).toBe(opened), { timeout: 8000 });
}
