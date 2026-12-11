import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { AgentModel, AgentPermissionMode } from '@rawdesk/contracts/harness';
import { HostedSessions } from '../../src/sessions.js';
import { vendorAdapter } from '../../src/vendor-adapter.js';
import { vendorSession, type VendorBoot } from '../../src/vendor-session.js';
import { device, header, setup } from '../sessions/fixtures.js';

type Message = Record<string, unknown>;
type Observed = { models: AgentModel[]; permissionModes?: AgentPermissionMode[] };
const recorded = JSON.parse(readFileSync(new URL('../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8'));
// The modes agy 1.5 lists in its session/new reply.
const modes = { currentModeId: 'default', availableModes: [
  { id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
  { id: 'accept-edits', name: 'Accept edits' },
  { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
  { id: 'plan', name: 'Plan' }] };

async function open(options: { permissionMode?: string; resume?: string;
  currentModeId?: string; setMode?: Message; expectedMode?: string } = {}) {
  const { tree, permit } = setup('editor', 'fixture');
  const session = { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' };
  const outgoing: Message[] = [];
  const observed: Observed[] = [];
  let next = Promise.withResolvers<Message>();
  let sequence = 0;
  const adapter = vendorAdapter('agy', { session, accountRef: permit.binding.accountRef, cwd: '/fixture', systemPrompt: '',
    url: 'http://localhost/fixture', milestone: async () => {}, report: () => {},
    ...(options.permissionMode && { permissionMode: options.permissionMode }),
    ...(options.resume && { resume: { vendorSessionId: options.resume, generation: 2 } }),
    observedModels: list => observed.push(list),
    live() { throw Error('No execution in this test'); },
    async write(frame) { outgoing.push(frame); next.resolve(frame); next = Promise.withResolvers<Message>(); } });
  const receive = (frame: Message) => {
    const evidence = { header: header(String(++sequence)), sequence, sourceRef: 'wire/' + sequence, observedAtMs: sequence };
    adapter.observe({ kind: 'tree.output', tree, header: evidence.header, sequence, stream: 'stdout', continued: false,
      bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64') }, evidence);
  };
  const booting = adapter.initialize();
  let request = next.promise;
  receive({ ...recorded.initialize, id: outgoing[0]!.id });
  const opening = await request;
  request = next.promise;
  const replyModes = { ...modes, ...(options.currentModeId && { currentModeId: options.currentModeId }) };
  receive({ jsonrpc: '2.0', id: opening.id, result: { sessionId: options.resume ?? 'session-A',
    models: recorded.opened.result.models, modes: replyModes } });
  if (options.setMode) {
    const choosing = await request;
    expect(choosing).toMatchObject({ method: 'session/set_mode',
      params: { sessionId: options.resume ?? 'session-A', modeId: options.expectedMode ?? options.permissionMode } });
    receive({ jsonrpc: '2.0', id: choosing.id, ...options.setMode });
  }
  return { booting, observed, outgoing };
}

it('reports all agy ACP modes plus full-access while keeping default marked isDefault', async () => {
  const { booting, observed } = await open();
  await booting;
  expect(observed[0]!.permissionModes).toEqual([
    { mode: 'default', displayName: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
    { mode: 'accept-edits', displayName: 'Accept edits', asks: true },
    { mode: 'auto', displayName: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.', asks: true },
    { mode: 'plan', displayName: 'Plan', asks: true },
    { mode: 'full-access', displayName: 'Full Access', description: '这一档下 Antigravity 自己执行的命令不经审批', asks: false }]);
});

it('switches to any reported ACP mode after opening, sends nothing when already in it, and rejects unlisted modes', async () => {
  for (const mode of ['plan', 'accept-edits', 'auto']) {
    const chosen = await open({ permissionMode: mode, setMode: { result: {} } });
    await chosen.booting;
    expect(chosen.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/set_mode']);
  }
  const same = await open({ permissionMode: 'default' });
  await same.booting;
  expect(same.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/new']);
  const rejected = await open({ permissionMode: 'nonexistent' });
  await expect(rejected.booting).rejects.toThrow('ACP mode not available');
  expect(rejected.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/new']);
});

it('fails the opening when agy refuses the chosen mode', async () => {
  const { booting } = await open({ permissionMode: 'plan', setMode: { error: { code: -32602, message: 'unknown mode' } } });
  await expect(booting).rejects.toThrow();
});

it('leaves a resumed agy session in its current mode when no permissionMode is chosen', async () => {
  const restored = await open({ resume: 'session-R', currentModeId: 'plan' });
  await restored.booting;
  expect(restored.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/resume']);

  const alreadyDefault = await open({ resume: 'session-R', currentModeId: 'default' });
  await alreadyDefault.booting;
  expect(alreadyDefault.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/resume']);
});

it('rejects codex and agy vendorSession open when config permissionMode disagrees with the permit', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-pm-vendor-s5-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  for (const driverId of ['codex', 'agy'] as const) {
    const { tree, workspace, permit, open: openFrame } = setup(driverId, '1.0.0');
    const hosts = new HostedSessions(driverId, '1.0.0', 'host-' + driverId);
    const boot: VendorBoot = {
      open: { tree, header: openFrame.header, permit: { ...permit, binding: { ...permit.binding, permissionMode: 'plan' } } },
      challenge: { kind: 'tree.challenge', tree, header: header('ch'), challenge: 'c' },
      registration: { ...device, engineLaunchId: 'engine' },
      checkpoint: join(dir, driverId, 'trees', 'checkpoint'), cwd: dir,
      workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' }, sockets: dir,
      config: { account: { accountRef: permit.binding.accountRef, version: Number(permit.binding.accountConfigVersion),
        registration: { execution: device, driverId, authMode: 'subscription', configRef: driverId } },
        executable: process.execPath, configDir: dir, driverVersion: '1.0.0', model: 'model', settingsVersion: 'config',
        systemPrompt: '', permissionMode: 'default' },
    };
    const session = await vendorSession(boot, hosts, async () => ({}) as never, () => {});
    await expect(session.open(boot)).rejects.toThrow('Vendor account or workspace changed');
  }
});
