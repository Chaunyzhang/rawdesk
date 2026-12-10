import { readFileSync } from 'node:fs';
import { expect, expectTypeOf, it } from 'vitest';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator as driver } from '@rawdesk/contracts/driver/validate';
import { getValidator as harness } from '@rawdesk/contracts/harness/validate';
import { getValidator as rounds } from '@rawdesk/contracts/round/validate';
import type { Worker } from '@rawdesk/contracts/work';
import { operations, openRoundDigest, type CloseOccupancyResult, type ExecutionIntent, type InterruptStatusLookup,
  type OpenedReport, type OpenRoundV2 } from '@rawdesk/contracts/harness';

const { opened: current, events } = JSON.parse(readFileSync(new URL('./reports.json', import.meta.url), 'utf8')) as {
  opened: D.RoundOpenedV2[]; events: [D.SubagentReport, D.AccountReport, D.UsageReport];
};
const sample = current[0]!;
const { target, session: { tree }, workspaceIdentity: { workspace } } = sample;
const { role } = target.round;
const header = { ...sample.header, sender: sample.header.receiver, receiver: sample.header.sender, requestId: 'open' };
const occurrence = { kind: 'occurrence', occurrenceId: 'due-17', scope: { scope: 'node', worldId: role.worldId, scopeId: 'books' },
  prompt: 'Check the latest delivery' } as const;
const mail: D.RoundInput = { messageId: 'letter', conversationId: 'office', sender: {
  deviceId: role.deviceId, instanceId: role.instanceId, worldId: role.worldId, kind: 'role', subjectId: role.roleId },
  recipients: [role], workspace, body: 'Follow up' };
const baseOpen = { header, workspace, tree,
  permit: { permitId: 'permit', intentId: 'intent', reservationId: 'reservation', consumptionId: 'usage',
    binding: { round: target.round, scope: 'node' as const, worldId: role.worldId, scopeId: 'books', relationVersion: 1, execution: header.receiver,
      accountRef: 'account', accountConfigVersion: 'config', accountWindowIds: [], model: 'model',
      driverVersion: 'sdk', settingsVersion: 'settings', ruleVersion: 2, grantVersion: 0 } } };
const open: OpenRoundV2 = { ...baseOpen, kind: 'driver.openRoundV2', inputs: [mail, occurrence],
  parameterDigest: openRoundDigest({ ...baseOpen, inputs: [mail, occurrence] }) };

it('accepts current OpenRoundV2, RoundOpenedV2, FormPending and event frames', () => {
  for (const sample of current) {
    expect(driver()(sample)).toBe(true);
    expect(sample.target.round.attemptId).toBe('attempt-' + sample.runtime.driverId);
  }
  for (const event of events) expect(driver()(event)).toBe(true);
  expectTypeOf<OpenedReport>().toEqualTypeOf<D.RoundOpenedV2>();
  const form: D.FormPending = { kind: 'driver.formPending', header, session: current[0]!.session,
    target, vendorRequestId: 'request', parameterDigest: 'form-digest', sourceRef: 'form', fields: [] };
  expect(driver()(form)).toBe(true);
});

it('validates OpenRoundV2 occurrence, mixed and explicit-scope batches', () => {
  for (const inputs of [[mail], [occurrence], [mail, occurrence]] as const) {
    const frame: OpenRoundV2 = { ...open, inputs: [inputs[0], ...inputs.slice(1)] };
    expect(driver()(frame)).toBe(true);
  }
  for (const inputs of [[], [{ ...occurrence, prompt: '' }], [{ ...occurrence, prompt: undefined }],
    [{ ...occurrence, scope: { scope: 'world', worldId: role.worldId, scopeId: 'books' } }]]) {
    expect(driver()({ ...open, inputs })).toBe(false);
  }
  const { scope: _scope, scopeId, ...common } = open.permit.binding;
  for (const binding of [
    { ...common, scope: 'world', worldId: role.worldId },
    { ...common, scope: 'node', worldId: role.worldId, scopeId: scopeId! },
  ] as const) {
    const scoped: OpenRoundV2 = { ...open, permit: { ...open.permit, binding }, inputs: [mail] };
    expect(driver()(scoped)).toBe(true);
  }
  expectTypeOf<Extract<ExecutionIntent, { kind: 'submit' }>['inputs'][0]>().toMatchTypeOf<D.RoundInput | D.OccurrenceInput>();
});

it('validates current execution intents including subagent stop and form answers', () => {
  const shell = { kind: 'harness.execute', header, session: current[0]!.session, target, permit: open.permit,
    originalRequestId: 'control', parameterDigest: 'original' } as const;
  const permission = { kind: 'permissionReply', basis: 'ownerDecision', actionId: 'action', toolCallId: 'tool',
    decision: 'allow', decisionId: 'decision' } as const;
  const child = { taskId: 'native', taskGeneration: 2 };
  const intents: ExecutionIntent[] = [{ kind: 'interrupt' }, { kind: 'close' }, { kind: 'intervene', inputs: [mail] },
    { kind: 'submit', inputs: open.inputs }, permission, { kind: 'stopSubagent', child }, { ...permission, child },
    { kind: 'formReply', answers: [] }];
  for (const intent of intents) {
    expect(harness('#/definitions/ExecutionFrame')({ ...shell, intent })).toBe(true);
  }
});

it('reports a nested child using only the native parent task ID and its use generation', () => {
  const [event] = events;
  const child = { taskId: event.child.taskId, taskGeneration: event.child.taskGeneration };
  expect(driver()({ ...event, child })).toBe(true);
  for (const parentTaskGeneration of [3, 4]) {
    const report: D.SubagentReport = { ...event, child: { ...child, parentTaskId: 'native-parent', parentTaskGeneration } };
    expect(driver()(report)).toBe(true);
  }
  for (const parent of [{ parentTaskId: 'native-parent' }, { parentTaskGeneration: 3 },
    { parentTaskId: 'native-parent', parentTaskGeneration: 0 }, { parentSubagentId: 'engine-parent' }]) {
    expect(driver()({ ...event, child: { ...child, ...parent } })).toBe(false);
  }
  expect(driver()({ ...event, subagentId: 'engine-child' })).toBe(false);
});

it('uses the engine-assigned child ID from a public blocker for single-child stop when a native task ID is reused', () => {
  const [event, account] = events;
  const blockers = [1, 2].map(taskGeneration => ({
    kind: 'subagent', state: 'live', subagentId: 'engine-child-' + taskGeneration, child: { ...event.child, taskGeneration },
    target: event.target, requestId: 'start', sourceRef: event.sourceRef,
  } as const));
  const handoff = { session: event.session, state: 'blocked', target: event.target, positions: [], blockers };
  expect(rounds('#/definitions/OccupancyStatus')({ role, paused: false, commitSequence: 7, handoff })).toBe(true);
  expect(harness('#/definitions/RecoveryStatus')({ role, state: 'waiting', account: account.account, commitSequence: 7, blockers })).toBe(true);
  expect(blockers.map(b => b.child.taskId)).toEqual([event.child.taskId, event.child.taskId]);
  expect(blockers.map(b => b.subagentId)).toEqual(['engine-child-1', 'engine-child-2']);
  for (const blocker of blockers) {
    expect(harness()({ protocolMajor: 1, commandId: 'stop', target: role, method: 'occupancy.stopSubagent',
      params: { parent: blocker.target, subagentId: blocker.subagentId } })).toBe(true);
  }
});

it('exposes the expanded close and interrupt selectors under the public harness methods and types', () => {
  const base = { protocolMajor: 1, commandId: 'change', target: role };
  const close = { ...base, method: 'occupancy.close', expectedVersion: 3, params: { occupancyGeneration: 3 } };
  const lookup = { ...base, method: 'occupancy.interruptStatus', params: { commandId: 'original' } };
  const byAttempt = { ...lookup, params: { attemptId: target.round.attemptId } };
  const placed = { ...close, params: { kind: 'placement', occupancyGeneration: 3 } };
  for (const request of [close, placed, lookup, byAttempt]) {
    expect(harness()(request)).toBe(true);
    expect(harness(operations[request.method as 'occupancy.close' | 'occupancy.interruptStatus'].params)(request.params)).toBe(true);
  }
  expect(harness()({ ...byAttempt, params: { ...byAttempt.params, ...lookup.params } })).toBe(false);
  expect(operations['occupancy.selectAgent'].mcp).toBe('occupancy_select_agent');
  expect(operations['agents.login'].mcp).toBeNull();
  expect(operations['occupancy.close'].mcp).toBe('occupancy_close');
  const replace = { ...base, method: 'occupancy.replace',
    params: { carryContext: true, selection: { accountRef: 'official' }, occupancyGeneration: 3 } };
  expect(harness()(replace)).toBe(true);
  expect(harness()({ ...replace, params: { carryContext: false, selection: { accountRef: 'official' }, occupancyGeneration: 3 } })).toBe(true);
  expect(harness()({ ...replace, params: { selection: { accountRef: 'official' }, occupancyGeneration: 3 } })).toBe(false);
  expect(harness()({ ...replace, params: { carryContext: 'true', selection: { accountRef: 'official' }, occupancyGeneration: 3 } })).toBe(false);
  for (const oldMode of ['carry', 'summary', 'clear']) {
    expect(harness()({ ...replace, params: { mode: oldMode, selection: { accountRef: 'official' }, occupancyGeneration: 3 } })).toBe(false);
    expect(harness()({ ...replace, params: { carryContext: true, mode: oldMode, selection: { accountRef: 'official' }, occupancyGeneration: 3 } })).toBe(false);
  }
  const selectBase = { ...base, method: 'occupancy.selectAgent', expectedVersion: 1,
    params: { scope: { scope: 'world', worldId: role.worldId }, agent: { execution: { deviceId: 'mac', instanceId: 'i1' }, driverId: 'claude' }, occupancyGeneration: 1 } };
  expect(harness()(selectBase)).toBe(true);
  expect(harness()({ ...selectBase, params: { ...selectBase.params, carryContext: true } })).toBe(true);
  expect(harness()({ ...selectBase, params: { ...selectBase.params, carryContext: false } })).toBe(true);
  for (const oldMode of ['carry', 'summary', 'clear']) {
    expect(harness()({ ...selectBase, params: { ...selectBase.params, mode: oldMode } })).toBe(false);
  }
  expect(harness()({ ...replace, params: { ...replace.params, caller: role } })).toBe(false);

  const worker: Worker = {
    role, version: 1, scope: 'node', worldId: role.worldId, scopeId: 'books',
    commandId: 'spawn', initiatorRole: role, baseRoleId: 'pm', archived: false,
  };
  const validClose: CloseOccupancyResult = worker;
  const validQuery: InterruptStatusLookup = { attemptId: 'a' };
  expect(validClose.role).toEqual(role);
  expect(validQuery.attemptId).toBe('a');
  // @ts-expect-error A role address alone is neither a worker nor a placement receipt.
  const incomplete: CloseOccupancyResult = { role: worker.role };
  // @ts-expect-error These two closed result shapes cannot be merged.
  const ambiguous: CloseOccupancyResult = { ...worker, state: 'closed', occupancyGeneration: 2 };
  // @ts-expect-error Exactly one selector is required.
  const empty: InterruptStatusLookup = {};
  // @ts-expect-error One lookup cannot select two different records.
  const mixed: InterruptStatusLookup = { attemptId: 'a', commandId: 'c' };
  void [incomplete, ambiguous, empty, mixed];
});
