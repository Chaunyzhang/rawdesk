import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import * as sdk from '@rawdesk/driver-claude/sdk';
import { CheckpointFile } from '../../../src/checkpoint.js';
import type { EngineConnection } from '../../../src/engine-link.js';
import { claudeConfigurationDigest, claudeLaunchConfig } from '../../../src/claude-host.js';
import { HostedSession, launchModelMismatch, type HolderConfig } from '../../../src/session.js';
import { claudeProtocol, HostedSessions } from '../../../src/sessions.js';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

const boot = { accountRef: 'login', accountConfigVersion: '1', executable: '/bin/claude', configDir: '/config', model: 'sonnet',
  systemPrompt: '', settingsVersion: '1', authMode: 'subscription' as const, reasoningEffort: 'high' };

// Ruling r7, item 3: one normalization for resolve() and the attach() fallback.
it('leaves the model out only for an official default whose model is the permit model', () => {
  const { model: _model, ...rest } = boot;
  expect(claudeLaunchConfig({ ...boot, officialDefaultModel: true }, 'sonnet')).toEqual({ ...rest, officialDefaultModel: true });
  // A flag next to another model keeps that model, so the session refuses the mismatch instead of launching blind.
  expect(claudeLaunchConfig({ ...boot, model: 'opus', officialDefaultModel: true }, 'sonnet')).toEqual({ ...rest, model: 'opus' });
  expect(claudeLaunchConfig({ ...boot, officialDefaultModel: false }, 'sonnet')).toEqual(boot);
  expect(claudeLaunchConfig(boot, 'sonnet')).toEqual(boot);
});

it('gives the official default and a named model different launch evidence', () => {
  const args = ['--setting-sources='];
  const official = claudeConfigurationDigest({ ...boot, officialDefaultModel: true }, 'sonnet', args);
  const named = claudeConfigurationDigest(boot, 'sonnet', args);
  expect(official).not.toBe(named);
  expect(claudeConfigurationDigest({ ...boot, officialDefaultModel: false }, 'sonnet', args)).toBe(named);
});

it('accepts a launch without a model only when it is marked official default', () => {
  expect(launchModelMismatch({ officialDefaultModel: true }, 'sonnet')).toBe(false);
  expect(launchModelMismatch({ officialDefaultModel: true, model: 'sonnet' }, 'sonnet')).toBe(true);
  expect(launchModelMismatch({}, 'sonnet')).toBe(true);
  expect(launchModelMismatch({ model: 'sonnet' }, 'sonnet')).toBe(false);
  expect(launchModelMismatch({ model: 'opus' }, 'sonnet')).toBe(true);
});

// A hosted Claude session whose SDK is replaced: the test feeds the CLI's stdout lines itself.
async function hosted(resolved: Partial<HolderConfig>) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-i23-official-'));
  const { seat, tree, open, workspace, permit } = setup('A', sdk.claudeDriverVersion);
  const store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A');
  onTestFinished(async () => { await store.release(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });
  const launch = vi.fn(() => ({ events: new EventEmitter(), output: (async function* () {})(), killed: false,
    exitCode: null, kill: () => false, endInput: async () => {} }));
  let callbacks: Parameters<typeof sdk.startClaude>[3];
  const evidence = { sdkVersion: sdk.claudeDriverVersion, cwd: dir, args: [], promptDigest: 'a'.repeat(64) };
  const start = vi.spyOn(sdk, 'startClaude').mockImplementation((config, _id, port, handlers) => {
    callbacks = handlers;
    port.launch({ command: config.executable, args: [], cwd: dir, env: {}, signal: new AbortController().signal });
    return { finished: new Promise<void>(() => {}), launchEvidence: () => evidence, publishRawdeskMcp: async () => {}, send() {} };
  });
  const config = { executable: process.execPath, cwd: dir, configDir: dir, tree, environment: {}, systemPrompt: '',
    grantVersion: 1, driverVersion: sdk.claudeDriverVersion, settingsVersion: 'config', accountConfigVersion: '1', accountRef: permit.binding.accountRef,
    workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' }, ...resolved };
  const session = new HostedSession(store, { proxy: { tree, header, launch, write: vi.fn(), acknowledge: vi.fn() },
    pipe: { hasUnreadOutput: () => false, detach: async () => {} }, registration: async () => ({ ...device, engineLaunchId: 'engine' }),
    resolve: async () => config, consumePermit: async () => 'consumed' as const, decide: vi.fn(), admit: vi.fn(), bindWrapperDispatch: undefined,
    rawdeskMcpUrl: async () => 'http://localhost/test', modelUsageDifferences: vi.fn(),
    opening: launched => ({ session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId }, launch: launched,
      runtime: { execution: device, driverId: 'claude', platform: 'test', authMode: 'subscription', configurationDigest: 'b'.repeat(64) } }) }, 'host');
  const opens = new Map<string, typeof open>();
  const endpoint = await new HostedSessions('driver', sdk.claudeDriverVersion, 'host').bind(store, seat, 1, claudeProtocol(session), {
    issuedOpen: async id => { const original = opens.get(id); return original && { ...original, kind: 'driver.openRoundV2', originalRequestId: id }; },
    consumePermit: async () => 'consumed' as const, execution: () => undefined,
  });
  const connection: EngineConnection = { local: device, peer: device, generation: 1, engineLaunchId: 'engine',
    async deliver(report) { if (report.kind === 'driver.checkpoint') return {}; } };
  await endpoint.handshake(connection, { kind: 'driver.handshake', tree, header: header('connect', 1), challenge: 'q' });
  let sequence = 0;
  return {
    store, start,
    begin(n: number) {
      const id = 'open-' + n;
      const body = { ...open, header: header(id, 1), permit: { ...permit, consumptionId: 'usage-' + n, permitId: 'permit-' + n,
        binding: { ...permit.binding, round: { ...permit.binding.round, attemptId: 'attempt-' + n, roundId: 'round-' + n } } } };
      const frame = { ...body, parameterDigest: openRoundDigest(body) };
      opens.set(id, frame);
      return endpoint.open(connection, frame);
    },
    output(body: object) {
      const line = JSON.stringify({ uuid: 'raw-' + ++sequence, session_id: 'vendor-A', ...body });
      const frame: TreeOutput = { tree, header: header('raw'), kind: 'tree.output', stream: 'stdout', sequence,
        continued: false, bytesBase64: Buffer.from(line + '\n').toString('base64') };
      return callbacks.record(frame);
    },
  };
}

it('opens an official-default round without a model and refuses a launch that drops the model unmarked', async () => {
  const official = await hosted({ officialDefaultModel: true });
  expect(await official.begin(1)).toMatchObject({ state: 'possiblySent' });
  expect(official.start.mock.calls[0]![0]).not.toHaveProperty('model');
  const unmarked = await hosted({});
  await expect(unmarked.begin(1)).rejects.toThrow('Resolved launch configuration does not match');
});

// Ruling r7, item 4: a warm round gets no second init, so it starts from the model the CLI already reported.
it('counts a warm official-default round under the model Claude reported in the first round', async () => {
  const h = await hosted({ officialDefaultModel: true });
  await h.begin(1);
  // A cold round starts from the permit's model and takes Claude's own model from init.
  expect(h.store.snapshot().active?.model).toBe('model');
  await h.output({ type: 'system', subtype: 'init', model: 'claude-opus-x' });
  expect(h.store.snapshot().active?.model).toBe('claude-opus-x');
  await h.output({ type: 'user', isReplay: true, message: { role: 'user', content: 'input' }, uuid: h.store.snapshot().active!.promptId });
  await h.output({ type: 'result', subtype: 'success', result: 'ok' });
  await h.begin(2);
  expect(h.store.snapshot().active?.model).toBe('claude-opus-x');
  expect(h.start).toHaveBeenCalledTimes(1);
});
