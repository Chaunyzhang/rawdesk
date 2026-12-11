import { expect, it, vi } from 'vitest';
import type { ApprovalPending, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { ExecutionFrame, LiveExecution, SessionObservation } from '@rawdesk/contracts/harness';
import { CodexAppServer, openCodexThread, type CodexHost, type CodexStdio } from '../../src/app-server.js';
import { codexAsksOwner, codexPermissionModes, codexSandbox, codexThreadSettings } from '../../src/capabilities.js';
import type { Fields } from '../../src/events.js';

const device = { deviceId: 'mac', instanceId: 'instance' };
const role = { ...device, worldId: 'c', roleId: 'worker' };
const header = { protocolMajor: 1, connectionGeneration: 1, engineLaunchId: 'engine', requestId: 'cmd', sender: device, receiver: device };
const session = { tree: { treeId: 'tree', launchId: 'agent', treeGeneration: 1 }, vendorInstanceId: 'cli', driverLaunchId: 'host' };
const evidence = { header, sourceRef: 'raw:1', sequence: 1, observedAtMs: 1 };
const target: VendorRoundRef = { vendorConnectionGeneration: 1, vendorRoundId: 'turn-1', vendorSessionId: 'thread-1',
  round: { role, roundId: 'turn-1', attemptId: 'attempt-1', sessionId: 's', occupancyGeneration: 1 } };
const permit = { permitId: 'p', consumptionId: 'usage', intentId: 'i', reservationId: 'r', binding: {
  round: target.round, execution: device, scope: 'node' as const, worldId: role.worldId, scopeId: 'b', relationVersion: 1, ruleVersion: 1, grantVersion: 1,
  accountRef: 'account', accountConfigVersion: '1', accountWindowIds: [], driverVersion: 'cli', model: 'm', settingsVersion: 'v1' } };

function codexRig(permissionMode?: string) {
  const reports: SessionObservation[] = [];
  const io: CodexStdio = {
    request: vi.fn(async () => ({ result: { thread: { id: 'thread-1' }, approvalPolicy: 'never' } as Fields, evidence })),
    finishRequest: vi.fn(),
    respond: vi.fn(async () => ({ state: 'possiblySent', sourceRef: 'reply' } as const)),
    initialized: vi.fn(async () => {}),
  };
  const host: CodexHost = {
    session, accountRef: 'account', vendorConnectionGeneration: 1,
    activeTurn: vi.fn(), sessionEvent: vi.fn(), live: vi.fn(), claim: vi.fn(), bindTurn: vi.fn(),
    credential: vi.fn(), report: r => reports.push(r),
    lookupTurn: () => ({ target, consumptionId: 'usage' }),
  };
  const driver = new CodexAppServer(io, host, 'thread-1', 'start', undefined, undefined, undefined, permissionMode);
  const grant = (frame: ExecutionFrame, extra: Partial<LiveExecution> = {}) =>
    vi.mocked(host.live).mockReturnValue({ link: { ...header, local: device, peer: device }, execution: { ...frame, ...extra } });
  return { driver, io, host, grant, reports };
}

it('pairs each Codex preset with its native sandbox and approvalPolicy combination', () => {
  expect(codexPermissionModes.map(row => [row.mode, row.sandbox, row.approvalPolicy, row.asks])).toEqual([
    ['read-only', 'read-only', 'on-request', true],
    ['auto', 'workspace-write', 'on-request', true],
    ['full-access', 'danger-full-access', 'never', false],
  ]);
  expect(codexPermissionModes.filter(row => 'isDefault' in row && row.isDefault).map(row => row.mode)).toEqual(['full-access']);
  expect(codexThreadSettings('read-only')).toEqual({ sandbox: 'read-only', approvalPolicy: 'on-request' });
  expect(codexThreadSettings('auto')).toEqual({ sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  expect(codexThreadSettings('full-access')).toEqual({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
  expect(codexThreadSettings(undefined)).toEqual({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
  expect(codexThreadSettings('unknown')).toEqual({ sandbox: 'danger-full-access', approvalPolicy: 'never' });
  expect(codexSandbox(undefined)).toBe('danger-full-access');
});

it('puts every permission request from Codex asking modes to the owner without guessing on reason', () => {
  expect(codexAsksOwner(undefined)).toBe(false);
  expect(codexAsksOwner('full-access')).toBe(false);
  expect(codexAsksOwner('auto')).toBe(true);
  expect(codexAsksOwner('read-only')).toBe(true);
});

it('passes native sandbox and approvalPolicy without approvalsReviewer to openCodexThread', async () => {
  const settings = { cwd: '/work', model: 'gpt-5', baseInstructions: 'work', skillPaths: [],
    roleMcp: { name: 'role', url: 'http://127.0.0.1:1234/mcp' } };
  for (const [permissionMode, sandbox, approvalPolicy] of [
    [undefined, 'danger-full-access', 'never'],
    ['read-only', 'read-only', 'on-request'],
    ['auto', 'workspace-write', 'on-request'],
    ['full-access', 'danger-full-access', 'never'],
  ] as const) {
    const { io } = codexRig(permissionMode);
    await openCodexThread(io, { ...settings, ...(permissionMode && { permissionMode }) });
    expect(io.request).toHaveBeenCalledWith('thread/start', expect.objectContaining({ approvalPolicy, sandbox }));
    const params = vi.mocked(io.request).mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(params).not.toHaveProperty('approvalsReviewer');
  }
});

it('stamps ownerAsk on every approval request in asking modes and rejects forged ownerAnswer replies', async () => {
  const escalated = { id: 'req-1', method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'call-1', command: 'curl https://example.com', reason: 'needs network' } };
  const ordinary = { id: 'req-2', method: 'item/commandExecution/requestApproval',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'call-2', command: 'ls' } };
  const fileChange = { id: 'req-3', method: 'item/fileChange/requestApproval',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'call-3' } };

  const autoRig = codexRig('auto');
  const [askReport] = autoRig.driver.observe(escalated, evidence) as [ApprovalPending];
  expect(askReport).toMatchObject({ kind: 'driver.approvalPending', vendorRequestId: '"req-1"', ownerAsk: true });
  const [ordReport] = autoRig.driver.observe(ordinary, evidence) as [ApprovalPending];
  expect(ordReport).toMatchObject({ kind: 'driver.approvalPending', vendorRequestId: '"req-2"', ownerAsk: true });

  const okReply: ExecutionFrame = { kind: 'harness.execute', header, session, target, permit,
    originalRequestId: '"req-2"', parameterDigest: ordReport.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-1', toolCallId: ordReport.toolCallId, decision: 'allow', basis: 'ownerAnswer' } };
  autoRig.grant(okReply, { permission: { basis: 'ownerAnswer', request: ordReport } });
  await expect(autoRig.driver.execute(okReply)).resolves.toMatchObject({ state: 'possiblySent' });

  const roRig = codexRig('read-only');
  const [roFile] = roRig.driver.observe(fileChange, evidence) as [ApprovalPending];
  expect(roFile).toMatchObject({ kind: 'driver.approvalPending', ownerAsk: true });

  const defaultRig = codexRig(undefined);
  const [noMode] = defaultRig.driver.observe(escalated, evidence) as [ApprovalPending];
  expect(noMode).not.toHaveProperty('ownerAsk');

  const forged: ExecutionFrame = { kind: 'harness.execute', header, session, target, permit,
    originalRequestId: '"req-1"', parameterDigest: noMode.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-2', toolCallId: noMode.toolCallId, decision: 'allow', basis: 'ownerAnswer' } };
  defaultRig.grant(forged, { permission: { basis: 'ownerAnswer', request: { ...noMode, ownerAsk: true } } });
  await expect(defaultRig.driver.execute(forged)).rejects.toThrow('ACCESS_DENIED');
});
