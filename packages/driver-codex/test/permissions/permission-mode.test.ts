import { expect, it, vi } from 'vitest';
import type { ApprovalPending, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { ExecutionFrame, LiveExecution, SessionObservation } from '@rawdesk/contracts/harness';
import { CodexAppServer, openCodexThread, type CodexHost, type CodexStdio, type ThreadSettings } from '../../src/app-server.js';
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

it('passes native sandbox, approvalPolicy, and developerInstructions without approvalsReviewer to openCodexThread', async () => {
  const settings = { cwd: '/work', model: 'gpt-5', developerInstructions: 'work',
    roleMcp: { name: 'role', url: 'http://127.0.0.1:1234/mcp' } };
  for (const [permissionMode, sandbox, approvalPolicy] of [
    [undefined, 'danger-full-access', 'never'],
    ['read-only', 'read-only', 'on-request'],
    ['auto', 'workspace-write', 'on-request'],
    ['full-access', 'danger-full-access', 'never'],
  ] as const) {
    const { io } = codexRig(permissionMode);
    await openCodexThread(io, { ...settings, ...(permissionMode && { permissionMode }) });
    expect(io.request).toHaveBeenCalledWith('thread/start', expect.objectContaining({
      approvalPolicy, sandbox, developerInstructions: 'work',
    }));
    const params = vi.mocked(io.request).mock.calls.at(-1)![1] as Record<string, unknown>;
    expect(params).not.toHaveProperty('baseInstructions');
    expect(params).not.toHaveProperty('approvalsReviewer');
  }
});

const treeUrl = 'http://127.0.0.1:51234/' + Buffer.alloc(32, 1).toString('base64url');
const readOnly: ThreadSettings = {
  cwd: '/work', developerInstructions: 'role prompt', permissionMode: 'read-only',
  roleMcp: { name: 'rawdesk', url: treeUrl, source: 'treeProxy' },
  mcpServers: [{ name: 'other', transport: 'http', url: 'http://127.0.0.1:53456/mcp', headers: { test: 'value' } }],
};

it('declares only local collaboration on the current tree endpoint on start and resume', async () => {
  const { io } = codexRig('read-only');
  const nextUrl = 'http://127.0.0.1:53456/' + Buffer.alloc(32, 2).toString('base64url');
  for (const [method, url] of [['thread/start', treeUrl], ['thread/resume', nextUrl]] as const) {
    const thread = await openCodexThread(io, { ...readOnly, roleMcp: { ...readOnly.roleMcp, url } },
      method === 'thread/resume' ? 'thread-1' : undefined);
    expect(thread.collaboration).toBe(true);
    expect(io.request).toHaveBeenLastCalledWith(method, expect.objectContaining({
      sandbox: 'read-only', approvalPolicy: 'on-request', developerInstructions: 'role prompt',
      config: expect.objectContaining({
        'mcp_servers.rawdesk': { url, enabled: true, http_headers: { 'X-RawDesk-Collaboration': '1' },
          tools: { tools_search: { approval_mode: 'approve' }, tools_describe: { approval_mode: 'approve' },
            tools_collaborate: { approval_mode: 'approve' }, organization_read: { approval_mode: 'approve' } } },
        'mcp_servers.other': { url: 'http://127.0.0.1:53456/mcp', http_headers: { test: 'value' }, enabled: true },
      }),
    }));
  }
  const resumed = await openCodexThread(io, { ...readOnly, permissionMode: 'auto' }, 'thread-1');
  expect(resumed.collaboration).toBe(false);
  expect(io.request).toHaveBeenLastCalledWith('thread/resume', expect.objectContaining({
    sandbox: 'workspace-write', approvalPolicy: 'on-request',
    config: expect.objectContaining({ 'mcp_servers.rawdesk': { url: treeUrl, enabled: true } }),
  }));
});

it('does not grant by name, endpoint shape alone, conflicting registration, or an unknown mode', async () => {
  const { io } = codexRig();
  const cases: Partial<ThreadSettings>[] = [
    { roleMcp: { name: 'rawdesk', url: treeUrl } },
    { roleMcp: { ...readOnly.roleMcp, name: 'notes' } },
    { mcpServers: [{ name: 'RawDesk', transport: 'http', url: 'https://other.invalid', headers: {} }] },
    { permissionMode: 'full-access' }, { permissionMode: 'unknown' },
    ...['http://127.0.0.1:51234/mcp', treeUrl + '?x=1', treeUrl + '#extra', treeUrl.replace('51234', '99999'),
      treeUrl.replace('127.0.0.1', '127.0.0.1.example.com'), treeUrl.replace('127.0.0.1', 'other@127.0.0.1')]
      .map(url => ({ roleMcp: { ...readOnly.roleMcp, url } })),
  ];
  for (const options of cases) {
    const settings = { ...readOnly, ...options };
    const opened = await openCodexThread(io, settings);
    expect(opened.collaboration).toBe(false);
    expect(io.request).toHaveBeenLastCalledWith('thread/start', expect.objectContaining({ config: expect.objectContaining({
      ['mcp_servers.' + settings.roleMcp.name]: { url: settings.roleMcp.url, enabled: true },
    }) }));
  }
});

it('never answers a live elicitation, even for an empty form with a matching name and approval marker', async () => {
  const { driver, io } = codexRig('read-only');
  await openCodexThread(io, readOnly);
  for (const [id, serverName, properties] of [
    [1, 'rawdesk', {}], [2, 'other', {}], [3, 'rawdesk', { answer: { type: 'string' } }],
  ] as const) {
    const form = { id, method: 'mcpServer/elicitation/request', params: {
      threadId: 'thread-1', turnId: 'turn-1', serverName, mode: 'form', message: 'Continue?',
      _meta: { codex_approval_kind: 'mcp_tool_call', tool_name: 'tools_collaborate' },
      requestedSchema: { type: 'object', properties },
    } };
    expect(driver.observe(form, evidence)).toMatchObject([
      { kind: 'driver.activity', body: JSON.stringify(form) },
      { kind: 'driver.formPending', vendorRequestId: String(id),
        fields: id === 3 ? [{ kind: 'text', fieldId: 'answer' }] : [] },
    ]);
  }
  expect(io.respond).not.toHaveBeenCalled();
  expect(io.finishRequest).not.toHaveBeenCalled();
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

it('relays verbatim Codex multi-option choices across commandExecution, fileChange, and permissions requests and never sends baseInstructions', async () => {
  const { io } = codexRig('auto');
  await openCodexThread(io, { cwd: '/work', model: 'gpt-5', developerInstructions: 'keep built-in instructions',
    roleMcp: { name: 'role', url: 'http://127.0.0.1:1/mcp' } });
  const startCall = vi.mocked(io.request).mock.calls[0]!;
  expect(startCall[1]).toHaveProperty('developerInstructions', 'keep built-in instructions');
  expect(startCall[1]).not.toHaveProperty('baseInstructions');

  const execAmend = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } };
  const netAmend = { applyNetworkPolicyAmendment: { network_policy_amendment: { action: 'allow', host: 'api.github.com' } } };
  const rig = codexRig('auto');
  const cmdFrame = {
    id: 'cmd-multi', method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'call-multi',
      command: 'curl https://api.github.com', reason: 'needs network',
      availableDecisions: ['accept', 'acceptForSession', execAmend, netAmend, 'decline', 'cancel'],
    },
  };
  const [cmdReport] = rig.driver.observe(cmdFrame, evidence) as [ApprovalPending];
  expect(cmdReport).toMatchObject({
    kind: 'driver.approvalPending', ownerAsk: true, supportsMessage: false,
    title: 'curl https://api.github.com', description: 'needs network',
    options: [
      { optionId: 'accept', kind: 'allow_once' },
      { optionId: 'acceptForSession', kind: 'allow_always' },
      { optionId: 'acceptWithExecpolicyAmendment', kind: 'allow_always', payload: { decision: execAmend } },
      { optionId: 'applyNetworkPolicyAmendment:3', kind: 'allow_always', payload: { decision: netAmend } },
      { optionId: 'decline', kind: 'reject_once' },
      { optionId: 'cancel', kind: 'cancel' },
    ],
  });
  const replyFrame: ExecutionFrame = {
    kind: 'harness.execute', header, session, target, permit,
    originalRequestId: cmdReport.vendorRequestId, parameterDigest: cmdReport.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-net', toolCallId: cmdReport.toolCallId,
      decision: 'allow', basis: 'ownerAnswer', optionId: 'applyNetworkPolicyAmendment:3' },
  };
  rig.grant(replyFrame, { permission: { basis: 'ownerAnswer', request: cmdReport } });
  await rig.driver.execute(replyFrame);
  expect(rig.io.respond).toHaveBeenLastCalledWith('cmd-multi', { decision: netAmend });

  // fileChange with grantRoot + cancel option
  const fcRig = codexRig('auto');
  const [fcReport] = fcRig.driver.observe({
    id: 'fc-1', method: 'item/fileChange/requestApproval',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'fc-call', reason: 'write outside workspace', grantRoot: '/tmp/out' },
  }, evidence) as [ApprovalPending];
  expect(fcReport).toMatchObject({ blockedPath: '/tmp/out', supportsMessage: false });
  expect(fcReport.options?.map(o => o.optionId)).toEqual(['accept', 'acceptForSession', 'decline', 'cancel']);
  const fcCancel: ExecutionFrame = {
    kind: 'harness.execute', header, session, target, permit,
    originalRequestId: fcReport.vendorRequestId, parameterDigest: fcReport.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-fc', toolCallId: fcReport.toolCallId,
      decision: 'deny', basis: 'ownerAnswer', optionId: 'cancel' },
  };
  fcRig.grant(fcCancel, { permission: { basis: 'ownerAnswer', request: fcReport } });
  await fcRig.driver.execute(fcCancel);
  expect(fcRig.io.respond).toHaveBeenLastCalledWith('fc-1', { decision: 'cancel' });

  // item/permissions/requestApproval: turn vs session scope vs decline
  const permRig = codexRig('read-only');
  const requestedPerms = { network: { allowedHosts: ['api.github.com'] } };
  const [permReport] = permRig.driver.observe({
    id: 'perm-1', method: 'item/permissions/requestApproval',
    params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'perm-call', reason: 'network access', permissions: requestedPerms },
  }, evidence) as [ApprovalPending];
  expect(permReport.options?.map(o => o.optionId)).toEqual(['grantTurn', 'grantSession', 'decline']);
  const permSession: ExecutionFrame = {
    kind: 'harness.execute', header, session, target, permit,
    originalRequestId: permReport.vendorRequestId, parameterDigest: permReport.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-perm', toolCallId: permReport.toolCallId,
      decision: 'allow', basis: 'ownerAnswer', optionId: 'grantSession' },
  };
  permRig.grant(permSession, { permission: { basis: 'ownerAnswer', request: permReport } });
  await permRig.driver.execute(permSession);
  expect(permRig.io.respond).toHaveBeenLastCalledWith('perm-1', { permissions: requestedPerms, scope: 'session' });
});
