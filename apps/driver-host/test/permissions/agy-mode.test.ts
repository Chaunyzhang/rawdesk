import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import type { AgentModel, AgentPermissionMode } from '@rawdesk/contracts/harness';
import type { LaunchToolServer } from '@rawdesk/contracts/tool-servers';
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
  currentModeId?: string; setMode?: Message; expectedMode?: string; toolServers?: LaunchToolServer[] } = {}) {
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
    ...(options.toolServers && { toolServers: options.toolServers, toolEnvironment: { RAWDESK_MCP_A: 'value-a' } }),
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

it('reports only verified asking agy modes (default and plan) and filters out accept-edits and auto', async () => {
  const { booting, observed } = await open();
  await booting;
  expect(observed[0]!.permissionModes).toEqual([
    { mode: 'default', displayName: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
    { mode: 'plan', displayName: 'Plan', asks: true }]);
});

it('switches to a verified chosen mode after opening, sends nothing when already in it, and rejects unverified modes', async () => {
  const chosen = await open({ permissionMode: 'plan', setMode: { result: {} } });
  await chosen.booting;
  expect(chosen.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/new', 'session/set_mode']);
  const same = await open({ permissionMode: 'default' });
  await same.booting;
  expect(same.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/new']);
  for (const unverified of ['auto', 'accept-edits']) {
    const rejected = await open({ permissionMode: unverified });
    await expect(rejected.booting).rejects.toThrow('ACP mode not available');
    expect(rejected.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/new']);
  }
});

it('opens the agy session with the role’s MCP servers before rawdesk, credentials as literal values', async () => {
  const { booting, outgoing } = await open({ toolServers: [
    { name: 'github', transport: 'stdio', command: 'npx', args: ['server'], env: [{ name: 'TOKEN', variable: 'RAWDESK_MCP_A' }] },
    { name: 'figma', transport: 'http', url: 'https://mcp.figma.com/mcp', headers: [{ name: 'Authorization', variable: 'RAWDESK_MCP_B' }] }] });
  await booting;
  expect(outgoing[1]).toMatchObject({ method: 'session/new', params: { mcpServers: [
    { name: 'github', command: 'npx', args: ['server'], env: [{ name: 'TOKEN', value: 'value-a' }] },
    { name: 'rawdesk', type: 'http', url: 'http://localhost/fixture', headers: [] }] } });
  expect((outgoing[1]!.params as { mcpServers: unknown[] }).mcpServers).toHaveLength(2);
});

it('fails the opening when agy refuses the chosen mode', async () => {
  const { booting } = await open({ permissionMode: 'plan', setMode: { error: { code: -32602, message: 'unknown mode' } } });
  await expect(booting).rejects.toThrow();
});

it('switches a resumed agy session back to its default mode when no permissionMode is chosen', async () => {
  const restored = await open({ resume: 'session-R', currentModeId: 'plan',
    expectedMode: 'default', setMode: { result: {} } });
  await restored.booting;
  expect(restored.outgoing.map(frame => frame.method)).toEqual(['initialize', 'session/resume', 'session/set_mode']);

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
