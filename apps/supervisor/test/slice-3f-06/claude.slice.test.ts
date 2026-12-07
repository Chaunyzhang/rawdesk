import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { runMailbox } from '../stage-2/task-wire/mailbox-proof.js';
import { installPreviousHost } from './previous-host.js';

const selected = vi.hoisted(() => ({ directory: '' }));
vi.mock('../../src/host-dispatch.js', async load => {
  const actual = await load<typeof import('../../src/host-dispatch.js')>();
  return { ...actual, hostDispatch(...args: Parameters<typeof actual.hostDispatch>) {
    const serve = actual.hostDispatch(...args);
    return Object.assign((...params: Parameters<typeof serve>) => serve(params[0], selected.directory || params[1], params[2]), serve);
  } };
});

it.runIf(process.platform === 'darwin').each([false, true])('resumes the Claude model alias and reads the served round version (previous host: %s)', async previous => {
  selected.directory = '';
  const program = fileURLToPath(new URL('../s1fix/fixture-cli.cjs', import.meta.url));
  await runMailbox('claude-upgrade', { driver: 'claude', program, async run({ client, world, workspace, scope, root, db }) {
    const role = { ...world, roleId: 'leader' };
    const directory = (n: number) => join(root, 'versions', 'v' + n + '-' + String(n).repeat(64));
    if (previous) installPreviousHost(directory(1));
    const resolved = 'claude-sonnet-4-5-20250929';
    for (const n of [1, 2]) {
      const vendor = join(directory(n), 'bin/vendor'), source = readFileSync(vendor, 'utf8');
      const initModel = "model: 'fixture-model', tools:";
      expect(source).toContain(initModel);
      // The selected alias reaches the real SDK. Only system/init reports its resolved name.
      writeFileSync(vendor, source.replace(initModel, "model: process.argv.includes('--model=sonnet') ? '" + resolved + "' : 'unexpected-model', tools:"));
    }
    const event = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 7500, interval: 25 });
    async function command(method: string, target: object, params: object, expectedVersion?: number) {
      const result: any = await client.command({ protocolMajor: 1, commandId: randomUUID(), method, target, params, expectedVersion } as any);
      expect(result.error, method).toBeUndefined();
    }
    const prompts = () => readFileSync(join(root, 'account/leader.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(p => p.prompt);
    const opened = () => db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.report'").all()
      .map(r => JSON.parse(String(r.value_json)).fact).filter(r => r.kind === 'driver.roundOpenedV2');
    const accountRef = String(db.prepare("SELECT id FROM current_rows WHERE domain='occupancy.account'").get()!.id);
    await command('occupancy.bindAccount', role, { scope, occupancyGeneration: 0, selection: { accountRef, driverId: 'claude', model: 'sonnet' } }, 0);
    selected.directory = directory(1);
    await command('conversation.send', world, { ...scope, workspace, recipients: [role], mentions: [role],
      conversationId: 'alias', messageId: 'first', body: 'first turn' });
    const first = await event(() => { expect(prompts()).toHaveLength(1); return prompts()[0]; });
    const original = await event(() => { const r = opened()[0]; expect(r?.actualModel).toBe(resolved); return r; });
    expect(Boolean(original.resumeEvidence)).toBe(!previous);
    selected.directory = directory(2);
    symlinkSync(join(selected.directory, 'bin/vendor'), join(root, 'bin/next'));
    renameSync(join(root, 'bin/next'), join(root, 'bin/vendor'));
    const loop = (active: boolean) => command('wakeups.setLoop', role, { scope, loopId: 'alias', active, prompt: 'second turn' });
    await loop(true);
    await event(async () => {
      const status: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'occupancy.status', target: role, params: {} } as any);
      expect(status.handoff?.state).toBe('blocked');
    });
    writeFileSync(join(root, 'account/finish-' + first.prompt), '');
    const second = await event(() => {
      expect(prompts()[1]).toMatchObject({ session: first.session, resumed: true, version: 2, partial: true });
      return prompts()[1];
    });
    expect(first.partial).toBe(false);
    await loop(false);
    writeFileSync(join(root, 'account/finish-' + second.prompt), '');
    const report = await event(() => { const r = opened().find(r => r.runtime.actualHostBuild === 'v2'); expect(r?.actualModel).toBe(resolved); return r; });
    if (!previous) expect(report.resumeEvidence).toMatchObject({ executionDigest: original.resumeEvidence.executionDigest,
      authorizationDigest: original.resumeEvidence.authorizationDigest });
    await event(async () => {
      const page: any = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'activity.query', target: world, params: { roleId: role.roleId } } as any);
      const snapshot = page.events.find((e: any) => e.kind === 'activity.roleSnapshot').data;
      expect(snapshot.terminalSourceId).toBeTruthy();
      expect(snapshot.version?.connection).toMatchObject({ vendorSessionId: first.session, generation: report.target.vendorConnectionGeneration,
        runtime: { actualHostBuild: 'v2' }, resumeEvidence: report.resumeEvidence });
    });
  } });
}, 30_000);
