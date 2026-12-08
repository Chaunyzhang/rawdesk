import { expect, it } from 'vitest';
import type { ActionBinding } from '@rawdesk/contracts/approval';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator as driver } from '@rawdesk/contracts/driver/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';
import { getValidator as roundValidator } from '@rawdesk/contracts/round/validate';
import type { ExecutionFrame, OpenRoundV2 } from '@rawdesk/contracts/harness';
import { checkExecutionFrame, checkHarnessCaller, checkOpenRound, executionDigest, openRoundDigest, placementStatus, readCapability, readOpened,
  type HarnessEvidenceReader, type HarnessRequest, type LiveExecution } from '@rawdesk/command-runtime/harness-ports';
import type { AuthenticatedRoundLink } from '@rawdesk/command-runtime/round-ports';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { workViews } from '@rawdesk/command-runtime/assignment-commands';
import { closeOccupant } from '@rawdesk/occupancy/close-worker';

const peer = { deviceId: 'holder', instanceId: 'prod' };
const local = { deviceId: 'executor', instanceId: 'dev' };
const role = { ...peer, worldId: 'studio', roleId: 'editor' };
const round = { role, occupancyGeneration: 2, sessionId: 'seat-session', roundId: 'round', attemptId: 'attempt' };
const target = { round, vendorSessionId: 'vendor-session', vendorConnectionGeneration: 5 };
const header = { protocolMajor: 1, engineLaunchId: 'engine', connectionGeneration: 3, requestId: 'request', sender: peer, receiver: local };
const link: AuthenticatedRoundLink = { local, peer, engineLaunchId: 'engine', connectionGeneration: 3 };
const binding = { round, execution: local, scope: 'node' as const, worldId: role.worldId, scopeId: 'books', accountRef: 'account', accountConfigVersion: '2',
  accountWindowIds: [], driverVersion: 'sdk', model: 'model', settingsVersion: '7', relationVersion: 3, grantVersion: 1, ruleVersion: 2 };
const permit = { permitId: 'permit', intentId: 'intent', consumptionId: 'usage', reservationId: 'reservation', binding };
const session = { tree: { treeId: 'tree', launchId: 'tree-start', treeGeneration: 2 }, driverLaunchId: 'host-start', vendorInstanceId: 'vendor' };
const workspace = { rootId: 'work', ownerDeviceId: local.deviceId, relativePath: '.' };
const interrupt = { target, permit, session, originalRequestId: 'original', intent: { kind: 'interrupt' } } as const;
const frame: ExecutionFrame = { kind: 'harness.execute', header, ...interrupt, parameterDigest: executionDigest(interrupt) };

it('checks endpoints, generations, the entire issued permit, original request and allowed payload on the authenticated link', () => {
  expect(checkExecutionFrame(link, frame, frame)).toBeUndefined();
  for (const foreign of [{ ...header, receiver: peer }, { ...header, sender: { ...peer, instanceId: 'other' } }]) {
    expect(checkExecutionFrame(link, { ...frame, header: foreign }, frame)).toBe('INSTANCE_MISMATCH');
  }
  for (const changed of [{ header: { ...header, connectionGeneration: 4 } }, { header: { ...header, engineLaunchId: 'old' } },
    { target: { ...target, round: { ...round, attemptId: 'another' } } }, { target: { ...target, vendorSessionId: 'other' } },
    { target: { ...target, vendorConnectionGeneration: 6 } }, { target: { ...target, round: { ...round, occupancyGeneration: 1 } } },
    { session: { ...session, driverLaunchId: 'restarted' } }, { session: { ...session, vendorInstanceId: 'another' } },
    { originalRequestId: 'reused' }]) {
    expect(checkExecutionFrame(link, { ...frame, ...changed }, frame)).toBe('WRITE_CONFLICT');
  }
  for (const changed of [{ permit: { ...permit, reservationId: 'other' } }, { permit: { ...permit, permitId: 'other' } },
    { permit: { ...permit, binding: { ...binding, accountRef: 'other' } } }, { parameterDigest: 'different' },
    { intent: { kind: 'close' } as const }]) {
    expect(checkExecutionFrame(link, { ...frame, ...changed }, frame)).toBe('ACCESS_DENIED');
  }
  const openParams: Pick<OpenRoundV2, 'workspace' | 'tree' | 'permit' | 'inputs'> = { workspace, tree: session.tree, permit,
    inputs: [{ kind: 'occurrence', occurrenceId: 'tick', scope: {
      scope: 'node', worldId: role.worldId, scopeId: 'books' }, reason: 'due' }] };
  const open: OpenRoundV2 = { kind: 'driver.openRoundV2', header, ...openParams, parameterDigest: openRoundDigest(openParams) };
  const expected = { ...open, originalRequestId: header.requestId };
  expect(checkOpenRound(link, open, expected)).toBeUndefined();
  expect(checkOpenRound(link, { ...open, parameterDigest: 'wrong' }, expected)).toBe('ACCESS_DENIED');
  const wrongScope: OpenRoundV2 = { ...open, inputs: [{ kind: 'occurrence', occurrenceId: 'tick',
    scope: { scope: 'world', worldId: 'studio' }, reason: 'due' }] };
  wrongScope.parameterDigest = openRoundDigest(wrongScope);
  expect(checkOpenRound(link, wrongScope, { ...wrongScope, originalRequestId: header.requestId })).toBe('ACCESS_DENIED');
});

it('recomputes request digests from independent parameters and preserves ordered input', () => {
  const scope = { scope: 'node', worldId: role.worldId, scopeId: 'books' } as const;
  const first = { kind: 'occurrence', occurrenceId: 'a', reason: '待发', scope } as const;
  const second = { kind: 'occurrence', occurrenceId: 'b', reason: '第二封', scope } as const;
  const inputs: OpenRoundV2['inputs'] = [first, second];
  const params = { inputs, workspace, permit, tree: session.tree };
  const digest = openRoundDigest(params);
  // Independent SHA-256 vectors, including UTF-8 input.
  expect(digest).toBe('31fd21866980e3578c1990a968c12262b89820f44f531004ef2fac27e7a9b084');
  expect(executionDigest(interrupt)).toBe('b00135debf020fcccb9ed97f2afe02dc75891929d709bc7b8508a6d13d2f4183');
  expect(openRoundDigest({ ...params, inputs: [{ scope, reason: first.reason, occurrenceId: 'a', kind: 'occurrence' }, second] })).toBe(digest);
  expect(openRoundDigest({ ...params, inputs: [second, first] })).not.toBe(digest);
  const open = { ...params, header, kind: 'driver.openRoundV2', parameterDigest: 'agreed-but-wrong' } as const;
  const expected = { ...params, kind: open.kind, originalRequestId: header.requestId };
  expect(checkOpenRound(link, { ...open, parameterDigest: digest }, expected)).toBeUndefined();
  expect(checkOpenRound(link, open, { ...expected, parameterDigest: open.parameterDigest })).toBe('ACCESS_DENIED');
  const forged = { ...frame, parameterDigest: 'agreed-but-wrong' };
  expect(checkExecutionFrame(link, forged, forged)).toBe('ACCESS_DENIED');
  const changed = { ...frame, intent: { kind: 'submit', inputs } } as const;
  expect(checkExecutionFrame(link, changed, changed)).toBe('ACCESS_DENIED');
  const submitted = { ...changed, parameterDigest: executionDigest(changed) };
  expect(checkExecutionFrame(link, submitted, submitted)).toBeUndefined();
});

it('keeps ordinary form answers, original approvals, and a trusted unlisted callback distinct', () => {
  const frame = { ...interrupt, header, kind: 'harness.execute', parameterDigest: 'digest-from-original-callback' } as const;
  const pending: D.ApprovalPending = { kind: 'driver.approvalPending', header, target, vendorRequestId: 'original',
    parameterDigest: frame.parameterDigest, sourceRef: 'callback', toolCallId: 'call' };
  const intent = { kind: 'permissionReply', basis: 'ownerDecision', toolCallId: 'call', decision: 'allow', actionId: 'action', decisionId: 'once' } as const;
  const allow = { ...frame, intent };
  const action: ActionBinding = { actionId: 'action', scope: 'node', worldId: role.worldId, scopeId: 'books', execution: local, operation: 'apply',
    originalAction: { sourceId: 'input', commandId: 'open', round, scope: 'node', worldId: role.worldId, scopeId: 'books', holder: peer, causeId: 'input', settingsVersion: '7', originalRef: 'raw' },
    mailbox: { role, messageId: 'mail', conversationId: 'chat' }, request: { kind: 'vendor', target, vendorRequestId: 'original', toolCallId: 'call' },
    target: { kind: 'object', objectId: 'file', version: '1' }, parameterDigest: frame.parameterDigest, expiresAtMs: 20, ruleVersion: 2, grantVersion: 1 };
  const decision = { actionId: 'action', decisionId: 'once', approvalId: 'approval', outcome: 'approved' } as const;
  const consumption = { actionId: 'action', decisionId: 'once', approvalId: 'approval', consumptionId: 'single-use',
    consumedAtMs: 8, commandId: 'decision', dispatchState: 'releasedUnconfirmed' } as const;
  const permission = { basis: 'ownerDecision' as const, binding: action, decision, consumption, nowMs: 9 };
  expect(checkExecutionFrame(link, allow, { ...allow, permission })).toBeUndefined();
  for (const wrong of [{ ...permission, nowMs: 20 }, { ...permission, child: { taskId: 'sibling', taskGeneration: 1 } },
    { ...permission, decision: { ...decision, decisionId: 'different' } },
    { ...permission, consumption: { ...consumption, actionId: 'another-action' } }]) {
    expect(checkExecutionFrame(link, allow, { ...allow, permission: wrong })).toBe('ACCESS_DENIED');
  }
  const pass = { ...frame, intent: { kind: 'permissionReply', basis: 'notListed', toolCallId: 'call', actionId: 'action', decision: 'allow' } } as const;
  expect(checkExecutionFrame(link, pass, { ...pass, permission: { basis: 'notListed', request: pending } })).toBeUndefined();
  expect(checkExecutionFrame(link, allow, { ...allow, permission: { basis: 'notListed', request: pending } })).toBe('ACCESS_DENIED');

  const form: D.FormPending = { kind: 'driver.formPending', header, session, target, vendorRequestId: 'original', parameterDigest: frame.parameterDigest,
    sourceRef: 'question', fields: [{ kind: 'secret', fieldId: 'access', label: 'Credential' }] };
  const reply = { ...frame, intent: { kind: 'formReply', answers: [{ fieldId: 'access', credentialRef: 'authorized-ref' }] } } satisfies ExecutionFrame;
  const live: LiveExecution = { ...reply, form };
  expect(checkExecutionFrame(link, reply, live)).toBeUndefined();
  const text = { ...frame, intent: { kind: 'formReply', answers: [{ fieldId: 'access', text: 'typed-in-text' }] } } satisfies ExecutionFrame;
  expect(checkExecutionFrame(link, text, { ...text, form })).toBe('ACCESS_DENIED');
  expect(checkExecutionFrame(link, allow, { ...allow, form })).toBe('ACCESS_DENIED');
});

it('allows both an owner and a world agent to check or abandon the same original attempt', () => {
  const agent = sessionCaller({ tokenDigest: 'digest', role, sessionId: round.sessionId, execution: local,
    tree: session.tree, scope: 'node', worldId: role.worldId, scopeId: 'books', revoked: false, occupancyGeneration: round.occupancyGeneration });
  const owner = { principal: 'owner', source: peer, subjectId: 'owner', sourceGeneration: 1 } as const;
  for (const disposition of ['check', 'abandon'] as const) {
    const request: HarnessRequest<'actions.reconcile'> = { protocolMajor: 1, commandId: 'reconcile', method: 'actions.reconcile',
      target: role, params: { round, originalRequestId: frame.originalRequestId, disposition } };
    expect(checkHarnessCaller(request, agent)).toBeUndefined();
    expect(checkHarnessCaller(request, owner)).toBeUndefined();
    expect(checkHarnessCaller({ ...request, target: { ...role, worldId: 'other' } }, agent)).toBe('ACCESS_DENIED');
  }
});

it('clears the visible placement generation after the real close while retaining the historical row', () => {
  const { roleId, ...world } = role;
  const seat = { version: 1, value: { role, sessionId: round.sessionId, occupancyGeneration: 2, attemptId: 'last' } };
  const status = { role, paused: true, commitSequence: 8, occupancyGeneration: 2 };
  const change = closeOccupant({ world, readRow: () => seat }, role, 2).rows[0]!;
  expect(change.next.value).toEqual({ role, occupancyGeneration: 2, attemptId: 'last' });
  const rows = [
    change,
    { ref: { domain: 'organization.role', id: roleId }, next: { version: 1, value: { displayName: 'Editor' } } },
    { ref: { domain: 'organization.worker', id: roleId }, next: { version: 2,
      value: { role, version: 2, scope: 'node', worldId: role.worldId, scopeId: 'books', commandId: 'spawn', initiatorRole: { ...role, roleId: 'lead' }, presetRoleKey: 'worker', archived: true } } },
  ].map(({ ref, next }) => ({ ref, row: next }));
  const [worker] = workViews({ watermark: 8, rows }, () => undefined)['organization.listWorkers']({
    protocolMajor: 1, commandId: 'list', method: 'organization.listWorkers', target: world, params: {} }, 1).workers;
  expect(worker!.occupancyGeneration).toBeUndefined();
  for (const historical of [change.next, undefined]) {
    expect(placementStatus({ readRow: () => historical }, status)).toEqual({ role, paused: true, commitSequence: 8 });
  }
});

it('resolves actual versions and each capability against evidence of the tested configuration', () => {
  const runtime: D.RuntimeIdentity = { execution: local, driverId: 'test-adapter', authMode: 'subscription', accountRef: 'account',
    accountConfigVersion: '2', configurationDigest: 'mcp-config', platform: 'test-os', actualHostBuild: 'host-a',
    actualDriverVersion: 'sdk-a', actualExecutableVersion: 'program-a' };
  const unknown = { state: 'unknown' } as const;
  const caps: D.HarnessCapabilities = { runtime, runtimeSourceRef: 'live-version', features: {},
    subagents: { start: { state: 'supported', sourceRef: 'started' }, output: unknown, terminal: unknown, preExecutionApproval: unknown, independentStop: unknown } };
  const evidence: HarnessEvidenceReader = {
    runtime: source => source === 'live-version' ? { runtime, opened: { session, target, openRequestId: 'original' } } : undefined,
    capability: source => source === 'started' ? { runtime, feature: 'subagent.start', state: 'supported' } : undefined,
  };
  const report: D.RoundOpenedV2 = { kind: 'driver.roundOpenedV2', header: { ...header, sender: local, receiver: peer },
    openRequestId: 'original', runtime, sourceRef: 'live-version', target, session, workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' } };
  expect(readOpened(report, evidence)).toMatchObject({ attemptId: round.attemptId, verifiedRuntime: runtime });
  expect(readOpened({ ...report, runtime: { ...runtime, actualExecutableVersion: 'configured-only' } }, evidence).verifiedRuntime).toBeUndefined();
  expect(readOpened({ ...report, session: { ...session, driverLaunchId: 'other-host' } }, evidence).verifiedRuntime).toBeUndefined();
  expect(readCapability(caps, 'subagent.start', evidence)).toBe('supported');
  expect(readCapability({ ...caps, runtime: { ...runtime, authMode: 'apiKey' } }, 'subagent.start', evidence)).toBe('unknown');
  expect(readCapability({ ...caps, subagents: { ...caps.subagents, independentStop: caps.subagents.start } },
    'subagent.independentStop', evidence)).toBe('unknown');
  expect(readCapability(caps, 'settings', evidence)).toBe('unknown');
  expect(driver('#/definitions/CapabilityEvidence')({ state: 'supported' })).toBe(false);
});

it('reads an unstarted worker’s placement from the current seat and takes a same-world caller from its session', () => {
  const { roleId, ...world } = role;
  const worker = { role, version: 1, scope: 'node', worldId: role.worldId, scopeId: 'books', commandId: 'spawn', initiatorRole: { ...role, roleId: 'lead' }, presetRoleKey: 'worker', archived: false };
  const rows = Object.entries({ 'organization.role': { displayName: 'Editor' }, 'organization.worker': worker,
    'occupancy.current': { role, occupancyGeneration: 7, sessionId: 'never-opened' } }).map(([domain, value]) =>
    ({ ref: { domain, id: roleId }, row: { version: 1, value } }));
  const [view] = workViews({ watermark: 8, rows }, () => undefined)['organization.listWorkers']({
    protocolMajor: 1, commandId: 'list', method: 'organization.listWorkers', target: world, params: {} }, 1).workers;
  expect(view?.occupancyGeneration).toBe(7);
  expect(work('#/definitions/WorkerView')(view)).toBe(true);
  const placed = placementStatus({ readRow: ref => rows.find(r => r.ref.domain === ref.domain && r.ref.id === ref.id)?.row }, view!.occupancy);
  expect(placed).toEqual({ role, paused: false, commitSequence: 8, occupancyGeneration: 7 });
  expect(roundValidator('#/definitions/OccupancyStatus')(placed)).toBe(true);
  const caller = sessionCaller({ tokenDigest: 'digest', role: { ...role, roleId: 'peer' }, sessionId: 'other-session', execution: local,
    tree: session.tree, scope: 'node', worldId: role.worldId, scopeId: 'books', revoked: false, occupancyGeneration: 2 });
  const request: HarnessRequest<'occupancy.start'> = { method: 'occupancy.start', protocolMajor: 1, commandId: 'start', target: role,
    params: { occupancyGeneration: 7 } };
  expect(checkHarnessCaller(request, caller)).toBeUndefined();
  expect(checkHarnessCaller({ ...request, target: { ...role, worldId: 'other' } }, caller)).toBe('ACCESS_DENIED');
  const stop: HarnessRequest<'occupancy.stopSubagent'> = { ...request, method: 'occupancy.stopSubagent', params: { parent: target, subagentId: 'child' } };
  expect(checkHarnessCaller(stop, caller)).toBeUndefined();
  expect(checkHarnessCaller({ ...stop, target: { ...role, worldId: 'other' } }, caller)).toBe('ACCESS_DENIED');
});
