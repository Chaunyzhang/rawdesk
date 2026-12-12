import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import type { ApprovalPending } from '@rawdesk/contracts/driver';
import { executionDigest, type ExecutionFrame, type LiveExecution } from '@rawdesk/contracts/harness';
import { agyLaunchArguments } from '../../src/capabilities.js';
import { AgyConnection } from '../../src/acp.js';
import { type Fields } from '../../src/events.js';
import { agyAcpModes, agyAsksOwner, agyFullAccessMode, agyModeTable } from '../../src/models.js';

function fixture<T>(name: string): T {
  return JSON.parse(readFileSync(new URL('../../../../fixtures/provider-streams/agy/' + name + '.json', import.meta.url), 'utf8'));
}
const setup = fixture<{ initialize: Fields; opened: { result: { sessionId: string; models: Fields } } }>('session');
const samples = fixture<Record<'permission', Fields>>('round');
const peer = { deviceId: 'holder', instanceId: 'prod' };
const local = { deviceId: 'executor', instanceId: 'dev' };
const link = { peer, local, engineLaunchId: 'engine', connectionGeneration: 2 };
const header = { sender: peer, receiver: local, engineLaunchId: 'engine', connectionGeneration: 2, requestId: 'request', protocolMajor: 1 };
const role = { ...peer, worldId: 'books', roleId: 'editor' };
const round = { role, occupancyGeneration: 2, sessionId: 'seat', roundId: 'round', attemptId: 'attempt' };
const target = { round, vendorSessionId: 'session-A', vendorConnectionGeneration: 3 };
const hostSession = { tree: { treeId: 'tree', treeGeneration: 1, launchId: 'launch' }, driverLaunchId: 'host', vendorInstanceId: 'agy' };
const config = { cwd: '/work', rolePrompt: 'Read.', skillPaths: [], mcpServers: [] };
const mail = { messageId: 'letter', conversationId: 'office', body: 'go', workspace: { rootId: 'work', relativePath: '.', ownerDeviceId: local.deviceId },
  recipients: [role], sender: { ...peer, worldId: 'books', subjectId: 'editor', kind: 'role' as const } };
const permit = { permitId: 'permit', intentId: 'intent', reservationId: 'reservation', consumptionId: 'usage',
  binding: { round, scope: 'node' as const, worldId: role.worldId, scopeId: 'business', relationVersion: 1, execution: local, accountRef: 'official',
    accountConfigVersion: '1', accountWindowIds: [], model: 'model', driverVersion: '1', settingsVersion: 'v2', ruleVersion: 2, grantVersion: 1 } };

function openAgy(ownerAsk = false) {
  let sequence = 0;
  let live: LiveExecution;
  const written: Fields[] = [];
  const acp = new AgyConnection({ session: hostSession, vendorConnectionGeneration: 3, ownerAsk,
    authorize: () => ({ link, live }), write: frame => written.push(frame), disconnect: () => {} });
  const input = (frame: unknown) => acp.observe({ kind: 'tree.output', tree: hostSession.tree, header, sequence: ++sequence,
    stream: 'stdout', continued: false, bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64') });
  expect(acp.initialize()).toBe(1);
  input(setup.initialize);
  const id = acp.open(config);
  input({ ...setup.opened, id, result: { ...setup.opened.result, sessionId: target.vendorSessionId,
    modes: { currentModeId: 'default', availableModes: [
      { id: 'default', name: 'Default' }, { id: 'accept-edits', name: 'Accept edits' },
      { id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] } } });
  const submitBase = { intent: { kind: 'submit' as const, inputs: [mail] as [typeof mail] }, permit, target, session: hostSession, originalRequestId: 'submit-1' };
  const submit: ExecutionFrame = { kind: 'harness.execute', header, ...submitBase, parameterDigest: executionDigest(submitBase) };
  live = submit;
  const execute = (frame: ExecutionFrame, authority: LiveExecution = frame) => { live = authority; return acp.execute(frame); };
  return { acp, written, input, submit, execute };
}

it('stamps ownerAsk on permission requests only when ownerAsk is enabled and rejects forged ownerAnswer replies', async () => {
  const askRun = openAgy(true);
  await askRun.execute(askRun.submit);
  const askPerm = askRun.input(samples.permission).find(item => item.kind === 'permission');
  expect(askPerm).toMatchObject({ kind: 'permission', request: { kind: 'driver.approvalPending', ownerAsk: true } });
  const asked: ApprovalPending = { ...(askPerm as unknown as { request: Omit<ApprovalPending, 'header'> }).request, header };
  const replyFrame: ExecutionFrame = { kind: 'harness.execute', header, session: hostSession, target, permit,
    originalRequestId: asked.vendorRequestId, parameterDigest: asked.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-1', toolCallId: asked.toolCallId, decision: 'allow', basis: 'ownerAnswer' } };
  await expect(askRun.execute(replyFrame, { ...replyFrame, permission: { basis: 'ownerAnswer', request: asked } }))
    .resolves.toMatchObject({ state: 'possiblySent' });

  const legacyRun = openAgy(false);
  await legacyRun.execute(legacyRun.submit);
  const legacyPerm = legacyRun.input(samples.permission).find(item => item.kind === 'permission');
  expect(legacyPerm).toMatchObject({ kind: 'permission', request: { kind: 'driver.approvalPending' } });
  const legacyReq: ApprovalPending = { ...(legacyPerm as unknown as { request: Omit<ApprovalPending, 'header'> }).request, header };
  expect(legacyReq).not.toHaveProperty('ownerAsk');
  // S4: even if an upstream layer forged an ownerAnswer frame, AgyConnection rejects it when the original request lacked ownerAsk.
  const forged: ExecutionFrame = { kind: 'harness.execute', header, session: hostSession, target, permit,
    originalRequestId: legacyReq.vendorRequestId, parameterDigest: legacyReq.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-2', toolCallId: legacyReq.toolCallId, decision: 'allow', basis: 'ownerAnswer' } };
  await expect(legacyRun.execute(forged, { ...forged, permission: { basis: 'ownerAnswer', request: { ...legacyReq, ownerAsk: true } } }))
    .rejects.toThrow('ACCESS_DENIED');
});

it('exposes all reported ACP modes verbatim with default on currentModeId and adds full-access (--dangerously-skip-permissions) without changing default', () => {
  const rawModes = {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
      { id: 'accept-edits', name: 'Accept edits' },
      { id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
      { id: 'plan', name: 'Plan' },
    ],
  };
  expect(agyModeTable(rawModes, true)).toEqual([
    { mode: 'default', displayName: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
    { mode: 'accept-edits', displayName: 'Accept edits', asks: true },
    { mode: 'auto', displayName: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.', asks: true },
    { mode: 'plan', displayName: 'Plan', asks: true },
    { mode: 'full-access', displayName: 'Full Access', description: '这一档下 Antigravity 自己执行的命令不经审批', asks: false },
  ]);
  // Resumed session (newSession = false) must not stamp isDefault on any mode.
  expect(agyModeTable(rawModes, false)!.some(row => row.isDefault)).toBe(false);
  expect(agyFullAccessMode).not.toHaveProperty('isDefault');

  expect(agyAsksOwner(undefined)).toBe(false);
  expect(agyAsksOwner('full-access')).toBe(false);
  expect(agyAsksOwner('default')).toBe(true);
  expect(agyAsksOwner('accept-edits')).toBe(true);
  expect(agyAsksOwner('auto')).toBe(true);
  expect(agyAsksOwner('plan')).toBe(true);

  expect(agyLaunchArguments('full-access')).not.toContain('--include-default-customizations=false');
  expect(agyLaunchArguments(undefined)).not.toContain('--dangerously-skip-permissions');
  expect(agyLaunchArguments('full-access')).toContain('--dangerously-skip-permissions');
  for (const mode of ['default', 'accept-edits', 'auto', 'plan']) {
    expect(agyLaunchArguments(mode)).not.toContain('--dangerously-skip-permissions');
  }

  expect(agyAcpModes(rawModes)).toEqual(['default', 'accept-edits', 'auto', 'plan']);

  // AgyConnection allows every reported ACP mode (accept-edits / auto / plan / default) while rejecting full-access/unknown wire IDs.
  const run = openAgy(true);
  expect(() => run.acp.setMode(target.vendorSessionId, 'accept-edits')).not.toThrow();
  expect(() => run.acp.setMode(target.vendorSessionId, 'full-access')).toThrow('ACP mode not available at this boundary');
});
