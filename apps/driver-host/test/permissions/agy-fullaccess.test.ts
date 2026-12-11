import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executionDigest, openRoundDigest, type ExecutionFrame, type SessionObservation } from '@rawdesk/contracts/harness';
import type { ApprovalPending } from '@rawdesk/contracts/driver';
import { expect, it, onTestFinished } from 'vitest';
import { HostedSessions } from '../../src/sessions.js';
import { vendorAdapter } from '../../src/vendor-adapter.js';
import { vendorSession, type VendorBoot } from '../../src/vendor-session.js';
import { device, header, setup } from '../sessions/fixtures.js';

const sessionFixture = JSON.parse(readFileSync(new URL('../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8')) as {
  initialize: Record<string, unknown>;
  opened: { result: Record<string, unknown> };
};
const roundFixture = JSON.parse(readFileSync(new URL('../../../../fixtures/provider-streams/agy/round.json', import.meta.url), 'utf8')) as {
  permission: Record<string, unknown>;
};

const availableModes = [
  { id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
  { id: 'accept-edits', name: 'Accept edits' },
  { id: 'auto', name: 'Auto' },
  { id: 'plan', name: 'Plan' },
];

async function captureAgyLaunch(permissionMode?: string) {
  const root = await mkdtemp(join(tmpdir(), 'rd-agy-launch-'));
  const { open, tree, workspace } = setup('editor', 'fixture');
  const openWithMode = permissionMode !== undefined
    ? { ...open, permit: { ...open.permit, binding: { ...open.permit.binding, permissionMode } } }
    : open;
  const negotiated = { ...openWithMode, kind: 'driver.openRoundV2', parameterDigest: openRoundDigest(openWithMode) };
  const boot: VendorBoot = {
    open: openWithMode,
    registration: { ...device, engineLaunchId: 'engine' },
    cwd: root,
    sockets: root,
    challenge: { kind: 'tree.challenge', tree, header: header('challenge'), challenge: 'nonce' },
    checkpoint: join(root, 'driver.json'),
    workspaceIdentity: { workspace, volumeId: 'device', fileId: 'test' },
    config: {
      executable: process.execPath,
      configDir: root,
      systemPrompt: '',
      model: 'gemini-4-neon-high',
      settingsVersion: '1',
      driverVersion: 'fixture',
      ...(permissionMode !== undefined && { permissionMode }),
      account: { version: 1, accountRef: open.permit.binding.accountRef,
        registration: { execution: device, authMode: 'subscription', driverId: 'agy', configRef: 'fixture' } },
    },
  };
  let launchedArgs: string[] | undefined;
  let session: Awaited<ReturnType<typeof vendorSession>> | undefined;
  onTestFinished(async () => {
    await session?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  session = await vendorSession(boot, new HostedSessions('agy', 'fixture', 'host'), async <T>(method: string, params?: unknown) => {
    if (method === 'launch') {
      launchedArgs = (params as { args: string[] }).args;
      throw Error('captured launch args');
    }
    if (method === 'credentials') return {} as T;
    if ((params as { kind?: string })?.kind === 'driver.checkpoint')
      return { open: negotiated, issued: { ...negotiated, originalRequestId: open.header.requestId } } as T;
    return {} as T;
  }, () => {});
  await expect(session.open(boot)).rejects.toThrow('captured launch args');
  return launchedArgs!;
}

async function openAdapter(options: { permissionMode?: string; resume?: string; currentModeId?: string }) {
  const { tree, permit, workspace } = setup('editor', 'fixture');
  const session = { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' };
  const sessionId = options.resume ?? 'session-A';
  const target = { round: permit.binding.round, vendorSessionId: sessionId, vendorConnectionGeneration: 1 };
  const mail = {
    messageId: 'm-1',
    conversationId: 'office',
    body: 'go',
    workspace,
    recipients: [permit.binding.round.role],
    sender: { ...device, worldId: permit.binding.worldId, subjectId: 'owner', kind: 'owner' as const },
  };
  const submitBase = { intent: { kind: 'submit' as const, inputs: [mail] as [typeof mail] }, permit, target, session, originalRequestId: 'submit-1' };
  const submit: ExecutionFrame = { kind: 'harness.execute', header: header('submit-1'), ...submitBase, parameterDigest: executionDigest(submitBase) };
  const outgoing: Record<string, unknown>[] = [];
  const reports: SessionObservation[] = [];
  let sequence = 0;
  let next = Promise.withResolvers<Record<string, unknown>>();
  const adapter = vendorAdapter('agy', {
    session,
    accountRef: permit.binding.accountRef,
    cwd: '/fixture',
    systemPrompt: '',
    url: 'http://localhost/fixture',
    ...(options.permissionMode && { permissionMode: options.permissionMode }),
    ...(options.resume && { resume: { vendorSessionId: options.resume, generation: 1 } }),
    milestone: async () => {},
    report: r => reports.push(r),
    live() { return { link: { ...header('live'), local: device, peer: device }, execution: submit }; },
    async write(frame) {
      outgoing.push(frame);
      next.resolve(frame);
      next = Promise.withResolvers<Record<string, unknown>>();
    },
  });
  const receive = (frame: Record<string, unknown>) => {
    const evidence = { header: header(String(++sequence)), sequence, sourceRef: 'wire/' + sequence, observedAtMs: sequence };
    adapter.observe({
      kind: 'tree.output',
      tree,
      header: evidence.header,
      sequence,
      stream: 'stdout',
      continued: false,
      bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64'),
    }, evidence);
  };
  const booting = adapter.initialize();
  receive({ ...sessionFixture.initialize, id: outgoing[0]!.id });
  const openFrame = await next.promise;
  receive({
    jsonrpc: '2.0',
    id: openFrame.id,
    result: {
      ...sessionFixture.opened.result,
      sessionId,
      modes: { currentModeId: options.currentModeId ?? 'default', availableModes },
    },
  });
  const current = options.currentModeId ?? 'default';
  const needsSetMode = ((options.permissionMode === undefined || options.permissionMode === 'full-access') && current !== 'default')
    || (options.permissionMode !== undefined && options.permissionMode !== 'full-access' && current !== options.permissionMode);
  if (needsSetMode) {
    const modeFrame = await next.promise;
    receive({ jsonrpc: '2.0', id: modeFrame.id, result: {} });
  }
  await booting;
  await adapter.execute(submit);
  return { outgoing, receive, reports };
}

it('launches agy vendorSession with --dangerously-skip-permissions in omitted and full-access, omitting it for asking modes', async () => {
  expect(await captureAgyLaunch(undefined)).toContain('--dangerously-skip-permissions');
  expect(await captureAgyLaunch('full-access')).toContain('--dangerously-skip-permissions');
  for (const mode of ['default', 'accept-edits', 'auto', 'plan'] as const) {
    expect(await captureAgyLaunch(mode)).not.toContain('--dangerously-skip-permissions');
  }
});

it('treats omitted and full-access uniformly as Full Access, and switches any explicit ACP mode with ownerAsk', async () => {
  const newDefault = await openAdapter({});
  expect(newDefault.outgoing.map(f => f.method)).toEqual(['initialize', 'session/new', 'session/prompt']);
  newDefault.receive(roundFixture.permission);
  const noModePending = newDefault.reports.find(r => r.kind === 'driver.approvalPending') as ApprovalPending;
  expect(noModePending).toBeDefined();
  expect(noModePending).not.toHaveProperty('ownerAsk');

  // Resuming a session with no permissionMode selected resets ACP mode from plan back to default (same as full-access).
  const resumedNoMode = await openAdapter({ resume: 'session-A', currentModeId: 'plan' });
  expect(resumedNoMode.outgoing.map(f => f.method)).toEqual(['initialize', 'session/resume', 'session/set_mode', 'session/prompt']);
  expect(resumedNoMode.outgoing[2]).toMatchObject({ method: 'session/set_mode', params: { sessionId: 'session-A', modeId: 'default' } });

  const newFull = await openAdapter({ permissionMode: 'full-access' });
  expect(newFull.outgoing.map(f => f.method)).toEqual(['initialize', 'session/new', 'session/prompt']);
  newFull.receive(roundFixture.permission);
  const fullPending = newFull.reports.find(r => r.kind === 'driver.approvalPending') as ApprovalPending;
  expect(fullPending).toBeDefined();
  expect(fullPending).not.toHaveProperty('ownerAsk');

  // Resuming from plan into full-access switches ACP session mode back to default, never invalid full-access.
  const resumedFromPlan = await openAdapter({ permissionMode: 'full-access', resume: 'session-A', currentModeId: 'plan' });
  expect(resumedFromPlan.outgoing.map(f => f.method)).toEqual(['initialize', 'session/resume', 'session/set_mode', 'session/prompt']);
  expect(resumedFromPlan.outgoing[2]).toMatchObject({ method: 'session/set_mode', params: { sessionId: 'session-A', modeId: 'default' } });

  // Explicit ACP modes (default, accept-edits, auto, plan) mark ownerAsk: true and switch via session/set_mode when needed.
  const askingDefault = await openAdapter({ permissionMode: 'default' });
  expect(askingDefault.outgoing.map(f => f.method)).toEqual(['initialize', 'session/new', 'session/prompt']);
  askingDefault.receive(roundFixture.permission);
  expect(askingDefault.reports.find(r => r.kind === 'driver.approvalPending')).toMatchObject({ ownerAsk: true });

  for (const mode of ['accept-edits', 'auto', 'plan'] as const) {
    const switched = await openAdapter({ permissionMode: mode });
    expect(switched.outgoing.map(f => f.method)).toEqual(['initialize', 'session/new', 'session/set_mode', 'session/prompt']);
    expect(switched.outgoing[2]).toMatchObject({ method: 'session/set_mode', params: { sessionId: 'session-A', modeId: mode } });
    switched.receive(roundFixture.permission);
    expect(switched.reports.find(r => r.kind === 'driver.approvalPending')).toMatchObject({ ownerAsk: true });
  }
});
