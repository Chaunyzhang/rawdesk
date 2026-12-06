import { readFileSync } from 'node:fs';
import { expect, expectTypeOf, it } from 'vitest';
import type * as D from '@rawdesk/contracts/driver';
import { getValidator as driver } from '@rawdesk/contracts/driver/validate';
import { getValidator as harness } from '@rawdesk/contracts/harness/validate';
import { getValidator as rounds } from '@rawdesk/contracts/round/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';
import { getValidator as intervention } from '@rawdesk/contracts/intervention/validate';
import { commandForPeer, operations, reportForPeer, type ExecutionIntent, type OpenedReport, type OpenRoundV2 } from '@rawdesk/contracts/harness';

const { opened: samples, events } = JSON.parse(readFileSync(new URL('./reports.json', import.meta.url), 'utf8')) as {
  opened: [D.RoundOpened, ...D.RoundOpenedV2[]]; events: [D.SubagentReport, D.AccountReport, D.UsageReport];
};
const [old, ...current] = samples;
const { target, tree, workspaceIdentity: { workspace } } = old;
const { role } = target.round;
const header = { ...old.header, sender: old.header.receiver, receiver: old.header.sender, requestId: 'open' };
const occurrence = { kind: 'occurrence', occurrenceId: 'due-17', scope: { scope: 'business', companyId: role.companyId, businessId: 'books' },
  prompt: 'Check the latest delivery' } as const;
const mail: D.RoundInput = { messageId: 'letter', conversationId: 'office', sender: {
  deviceId: role.deviceId, instanceId: role.instanceId, companyId: role.companyId, kind: 'role', subjectId: role.roleId },
  recipients: [role], workspace, body: 'Follow up' };
const open: OpenRoundV2 = { kind: 'driver.openRoundV2', header, workspace, tree, parameterDigest: 'input-digest',
  permit: { permitId: 'permit', intentId: 'intent', reservationId: 'reservation', consumptionId: 'usage',
    binding: { round: target.round, businessId: 'books', relationVersion: 1, execution: header.receiver,
      accountRef: 'account', accountConfigVersion: 'config', accountWindowIds: [], model: 'model',
      driverVersion: 'sdk', settingsVersion: 'settings', ruleVersion: 2, grantVersion: 0 } }, inputs: [mail, occurrence] };

it('dual-reads the original and three versioned reports, and can deliver an exact legacy report after rollback', () => {
  for (const sample of samples) expect(driver()(sample)).toBe(true);
  for (const event of events) {
    expect(driver()(event)).toBe(true);
    expect(reportForPeer(event)).toEqual({ state: 'localOnly' });
    expect(reportForPeer(event, { [event.kind]: 1 })).toEqual({ state: 'send', report: event });
  }
  expectTypeOf<OpenedReport>().toEqualTypeOf<D.RoundOpened | D.RoundOpenedV2>();
  expect(reportForPeer(old)).toEqual({ state: 'send', report: old });
  for (const report of current) {
    expect(reportForPeer(report, { 'driver.roundOpenedV2': 1 })).toEqual({ state: 'send', report });
    expect(report.target.round.attemptId).toBe('attempt-' + report.runtime.driverId);
    const legacy = reportForPeer(report, { 'driver.roundOpened': 1 });
    if (report.settings?.state === 'effective') {
      expect(legacy).toEqual({ state: 'send', report: { ...old, header: { ...old.header, requestId: report.openRequestId }, target: report.target } });
      if (legacy.state === 'send') expect(driver('#/definitions/RoundOpened')(legacy.report)).toBe(true);
      const sameId = { ...report, header: { ...report.header, requestId: report.openRequestId } };
      const retransmit = () => reportForPeer(sameId, { 'driver.roundOpenedV2': 1 });
      const rich = retransmit();
      expect(rich).toEqual(retransmit());
      expect(rich).toMatchObject({ state: 'send', report: { header: { requestId: JSON.stringify([report.kind, report.openRequestId]) } } });
      expect(reportForPeer(sameId)).toEqual(legacy);
    } else {
      expect(report.runtime.actualExecutableVersion).toBeUndefined();
      expect(legacy).toEqual({ state: 'retainLocally', report });
    }
  }
  const form: D.FormPending = { kind: 'driver.formPending', header, session: current[0]!.session,
    target, vendorRequestId: 'request', parameterDigest: 'form-digest', sourceRef: 'form', fields: [] };
  expect(reportForPeer(form)).toEqual({ state: 'retainLocally', report: form });
  const ad: D.CommandCapabilities = { kind: 'driver.commandCapabilities', tree, header, driverLaunchId: 'launch',
    commandVersions: { 'driver.openRoundV2': 1 } };
  expect(reportForPeer(ad)).toEqual({ state: 'localOnly' });
  expect(reportForPeer(ad, { [ad.kind]: 1 })).toEqual({ state: 'send', report: ad });
});

it('keeps a nonempty occurrence or mixed batch intact until the host declares its command support', () => {
  for (const inputs of [[occurrence], [mail, occurrence]] as const) {
    const frame: OpenRoundV2 = { ...open, inputs: [inputs[0], ...inputs.slice(1)] };
    expect(driver()(frame)).toBe(true);
    expect(commandForPeer(frame, {})).toEqual({ state: 'pending', frame });
    expect(commandForPeer(frame, { 'driver.openRoundV2': 1 })).toEqual({ state: 'ready', frame });
  }
  for (const inputs of [[], [{ ...occurrence, prompt: '' }], [{ ...occurrence, prompt: undefined }],
    [{ ...occurrence, scope: { scope: 'company', companyId: role.companyId, businessId: 'books' } }]]) {
    expect(driver()({ ...open, inputs })).toBe(false);
  }
  const legacy = commandForPeer({ ...open, inputs: [mail] });
  const newMail: OpenRoundV2 = { ...open, inputs: [mail] };
  expect(commandForPeer(newMail, { 'driver.openRoundV2': 1 })).toEqual({ state: 'ready', frame: newMail });
  expect(legacy.state).toBe('ready');
  expect(driver('#/definitions/OpenRound')(legacy.frame)).toBe(true);
  expect(legacy.frame.inputs).toEqual([mail]);
  expect(driver()({ ...legacy.frame, inputs: [occurrence] })).toBe(false);
  const frame = { kind: 'harness.execute', header, session: current[0]!.session, target, permit: open.permit,
    originalRequestId: 'control', parameterDigest: 'digest', intent: { kind: 'interrupt' } } as const;
  expect(commandForPeer(frame).state).toBe('legacy');
  expect(commandForPeer(frame, { 'harness.execute': 1 }).state).toBe('ready');
  expectTypeOf<Extract<ExecutionIntent, { kind: 'submit' }>['inputs'][0]>().toMatchTypeOf<D.RoundInput | D.OccurrenceInput>();
});

it('routes existing controls immediately on legacy hosts and retains occurrence batches intact', () => {
  const shell = { kind: 'harness.execute', header, session: current[0]!.session, target, permit: open.permit,
    originalRequestId: 'control', parameterDigest: 'original' } as const;
  const permission = { kind: 'permissionReply', basis: 'ownerDecision', actionId: 'action', toolCallId: 'tool',
    decision: 'allow', decisionId: 'decision' } as const;
  const legacy: ExecutionIntent[] = [{ kind: 'interrupt' }, { kind: 'close' }, { kind: 'intervene', inputs: [mail] },
    { kind: 'submit', inputs: [mail] }, permission];
  const child = { taskId: 'native', taskGeneration: 2 };
  const newOnly: ExecutionIntent[] = [{ kind: 'stopSubagent', child }, { ...permission, child }, { kind: 'formReply', answers: [] }];
  for (const intent of [...legacy, ...newOnly]) {
    const frame = { ...shell, intent };
    expect(commandForPeer(frame)).toEqual({ state: legacy.includes(intent) ? 'legacy' : 'unsupported', frame });
    expect(commandForPeer(frame, { 'harness.execute': 1 })).toEqual({ state: 'ready', frame });
  }
  const submit = { ...shell, intent: { kind: 'submit', inputs: open.inputs } } as const;
  for (const versions of [{}, { 'driver.openRoundV2': 1 }, { 'harness.execute': 1 }]) {
    expect(commandForPeer(submit, versions)).toEqual({ state: 'pending', frame: submit });
  }
  expect(commandForPeer(submit, { 'driver.openRoundV2': 1, 'harness.execute': 1 })).toEqual({ state: 'ready', frame: submit });
});

it('downgrades only an implicitly business-scoped mail open and preserves every explicit scope', () => {
  const { businessId, ...common } = open.permit.binding;
  const bindings = [
    { ...common, scope: 'company', companyId: role.companyId },
    { ...common, scope: 'business', companyId: role.companyId, businessId: businessId! },
  ] as const;
  for (const binding of bindings) {
    const scoped: OpenRoundV2 = { ...open, permit: { ...open.permit, binding }, inputs: [mail] };
    expect(driver()(scoped)).toBe(true);
    expect(commandForPeer(scoped)).toEqual({ state: 'pending', frame: scoped });
    expect(commandForPeer(scoped, { 'driver.openRoundV2': 1 })).toEqual({ state: 'ready', frame: scoped });
  }
});

it('reports a nested child using only the native parent task ID and its use generation', () => {
  const [event] = events;
  const child = { taskId: event.child.taskId, taskGeneration: event.child.taskGeneration };
  expect(driver()({ ...event, child })).toBe(true);
  for (const parentTaskGeneration of [3, 4]) {
    const report: D.SubagentReport = { ...event, child: { ...child, parentTaskId: 'native-parent', parentTaskGeneration } };
    expect(driver()(report)).toBe(true);
    expect(reportForPeer(report, { 'driver.subagent': 1 })).toEqual({ state: 'send', report });
    expect(reportForPeer(report)).toEqual({ state: 'localOnly' });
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

it('keeps existing worker and interrupt calls and exposes the versioned selectors under the same public method', () => {
  const base = { protocolMajor: 1, commandId: 'change', target: role };
  const close = { ...base, method: 'occupancy.close', expectedVersion: 3, params: { occupancyGeneration: 3 } };
  const lookup = { ...base, method: 'occupancy.interruptStatus', params: { commandId: 'original' } };
  const byAttempt = { ...lookup, params: { attemptId: target.round.attemptId } };
  const placed = { ...close, params: { kind: 'placement', occupancyGeneration: 3 } };
  expect(work()(close)).toBe(true);
  expect(intervention()(lookup)).toBe(true);
  for (const request of [close, placed, lookup, byAttempt]) {
    expect(harness()(request)).toBe(true);
    expect(harness(operations[request.method as 'occupancy.close' | 'occupancy.interruptStatus'].params)(request.params)).toBe(true);
  }
  expect(work()(placed)).toBe(false);
  expect(intervention()(byAttempt)).toBe(false);
  expect(harness()({ ...byAttempt, params: { ...byAttempt.params, ...lookup.params } })).toBe(false);
  expect(Object.keys(operations).sort()).toEqual(['actions.reconcile','agents.bindings','agents.list','agents.login','agents.rescan','occupancy.bindAccount','occupancy.capabilities',
    'occupancy.capacity','occupancy.close','occupancy.interruptStatus','occupancy.recoveryStatus',
    'occupancy.registerAccount','occupancy.replace','occupancy.reset','occupancy.selectAgent','occupancy.start','occupancy.stopSubagent']);
  expect(operations['occupancy.selectAgent'].mcp).toBe('occupancy_select_agent');
  expect(operations['agents.login'].mcp).toBeNull();
  expect(operations['occupancy.close'].mcp).toBe('occupancy_close');
  const replace = { ...base, method: 'occupancy.replace',
    params: { mode: 'carry', selection: { accountRef: 'official' }, occupancyGeneration: 3 } };
  expect(harness()(replace)).toBe(true);
  expect(harness()({ ...replace, params: { ...replace.params, caller: role } })).toBe(false);
});
