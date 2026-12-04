import { expect, it } from 'vitest';
import type * as D from '@rawdesk/contracts/driver';
import { reportForPeer } from '@rawdesk/contracts/harness';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { liveResourceRef } from '@rawdesk/occupancy/live-resources';
import { readSubagent, parentSubagent } from '@rawdesk/occupancy/subagents';
import { beginRoundReconnect, confirmRoundReconnect } from '../../../src/execution/dispatch.js';
import { recordProviderReply, takePermissionReply } from '../../../src/execution/provider-requests.js';
import { closeChildPermission, ingestSubagentReport, observeBackgroundTool, recordSubagentStopSend, releaseExitedResources,
  sessionResources, takeChildPermissionReply, takeSubagentStop } from '../../../src/execution/subagent-reports.js';
import { put } from '../../../src/execution/wake.js';
import { ceo, editor, host, owner, repo } from '../task-4/fixture.js';
import { decide, header, link, running, scope } from '../task-11/fixture.js';

const child = { taskId: 'native-1', taskGeneration: 1 };
const sibling = { taskId: 'native-2', taskGeneration: 1 };

function setup() {
  const f = running();
  const { target, session } = f;
  function report(id: string, fields: Partial<D.SubagentReport> & Pick<D.SubagentReport, 'event'>) {
    return { kind: 'driver.subagent' as const, header: header(id), target, session, child, sourceRef: 'raw/' + id, ...fields };
  }
  function ingest(id: string, fields: Parameters<typeof report>[1], directChild = false) {
    const frame = report(id, fields);
    return f.write(tx => ingestSubagentReport(f.db, tx, f.budget, { ...link,
      engineLaunchId: frame.header.engineLaunchId, connectionGeneration: frame.header.connectionGeneration }, session.tree, frame, 1000, directChild));
  }
  function resource(task: D.SubagentRef) {
    return sessionResources(f.db, target.round.sessionId).find(resource => resource.kind === 'subagent' &&
      resource.child?.taskId === task.taskId && resource.child.taskGeneration === task.taskGeneration)!;
  }
  return { ...f, buildReport: report, ingest, resource };
}

type Fixture = ReturnType<typeof setup>;

function observeOpen(f: Fixture, frame: D.OpenRound<'wire'>, target: D.VendorRoundRef, id: string) {
  const runtime: D.RuntimeIdentity = { driverId: 'fixture', platform: process.platform, execution: host, authMode: 'subscription',
    accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion,
    configurationDigest: 'cfg', actualHostBuild: 'host', actualDriverVersion: 'driver', actualExecutableVersion: 'vendor' };
  const opened: D.RoundOpenedV2 = { kind: 'driver.roundOpenedV2', header: header(id), sourceRef: id, runtime,
    session: f.session, target, openRequestId: frame.header.requestId,
    workspaceIdentity: { workspace: repo, volumeId: 'volume', fileId: repo.relativePath } };
  f.report(opened);
  return opened;
}

function openNext(f: Fixture, vendorRoundId?: string) {
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end-A'), state: 'completed', sourceRef: 'end-A' });
  f.post(scope, 'start-B', repo, editor);
  const next = f.open(editor, scope, repo);
  f.accept(next.frame);
  const target = { ...f.target, round: next.round, ...(vendorRoundId && { vendorRoundId }) };
  observeOpen(f, next.frame, target, 'open-B');
  return { frame: next.frame, target };
}

function stopFixture(f: Fixture, native = child) {
  const subagentId = f.resource(native).subagentId!;
  const request = { method: 'occupancy.stopSubagent' as const, protocolMajor: 1, commandId: 'stop', target: editor,
    params: { parent: f.target, subagentId } };
  const opened = observeOpen(f, f.frame, f.target, 'actual-runtime');
  const { runtime } = opened;
  const unknown = { state: 'unknown' as const };
  const capabilities: D.HarnessCapabilities = { runtime, runtimeSourceRef: opened.sourceRef, features: {},
    subagents: { start: unknown, output: unknown, terminal: unknown, preExecutionApproval: unknown,
      independentStop: { state: 'supported', sourceRef: 'measured-stop' } } };
  const bound = { link, opened, child: native, capabilities, commandVersions: { 'harness.execute': 1 }, evidence: {
    runtime: (sourceRef: string) => sourceRef === opened.sourceRef ? { opened, runtime } : undefined, capability: () => undefined,
  } };
  const measured = { ...bound, evidence: { ...bound.evidence, capability: (sourceRef: string) => sourceRef === 'measured-stop' ?
    { runtime, state: 'supported' as const, feature: 'subagent.independentStop' as const } : undefined } };
  const prepare = (current: Parameters<typeof takeSubagentStop>[4] = measured) =>
    f.write(tx => takeSubagentStop(tx, request, owner, () => false, current));
  return { request, subagentId, bound, measured, prepare };
}

function reconnectHost(f: Fixture, frame: D.OpenRound<'wire'>, target: D.VendorRoundRef) {
  const id = target.round.attemptId;
  const original = f.row('execution.send', id)!.identity as TreeIdentityReport;
  const { request } = f.write(tx => beginRoundReconnect(tx, id, 'restarted-engine'));
  const { engineLaunchId, connectionGeneration } = request.header;
  const resumed = { ...link, engineLaunchId, connectionGeneration };
  const session = { ...f.session, driverLaunchId: 'host-2' };
  f.write(tx => confirmRoundReconnect(tx, id, resumed,
    { ...original, header: request.header, challenge: request.challenge, activeRound: target.round },
    { kind: 'driver.checkpoint', header: request.header, challenge: request.challenge, tree: frame.tree,
      driverLaunchId: session.driverLaunchId, positions: [], liveRound: { target, consumptionId: frame.permit.consumptionId, pendingRequests: [] } }));
  return { link: resumed, session };
}

it('keeps a late observation, its ancestry, and its occupancy on A while B is running', () => {
  const f = setup();
  const opened = f.ingest('start', { event: 'start' }, true);
  expect(f.ingest('start', { event: 'start' }, true).commitSequence).toBe(opened.commitSequence);
  const root = f.resource(child);
  expect(f.write(tx => readSubagent(tx, root.subagentId!))).toMatchObject({ scope, parent: { kind: 'round' } });
  const nested = { ...sibling, parentTaskId: child.taskId, parentTaskGeneration: child.taskGeneration };
  f.ingest('nested', { event: 'start', child: nested });
  const nestedResource = f.resource(nested);
  expect(f.write(tx => parentSubagent(tx, readSubagent(tx, nestedResource.subagentId!)!))?.subagentId).toBe(root.subagentId);

  const { target: nextTarget } = openNext(f, 'native-round-B');
  f.ingest('output', { event: 'output', target: nextTarget, output: 'late child result',
    header: { ...header('output'), connectionGeneration: 2 } });
  expect(f.resource(child)).toMatchObject({ target: f.target, subagentId: root.subagentId });
  expect(f.resource(child).target).toEqual(f.target);
  const rows = f.db.prepare(`SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence' AND value_json->>'$.originalRef'=?`)
    .all('raw/output').map(row => JSON.parse(String(row.value_json)));
  expect(rows).toEqual([expect.objectContaining({ ...scope, round: f.round, body: expect.stringContaining('late child result') })]);

  f.ingest('conflicting-start', { event: 'start', target: nextTarget });
  expect(f.row('execution.subagentReceipt', JSON.stringify([nextTarget.round.attemptId, 'conflicting-start']))).toMatchObject({
    unpaired: { event: 'start', sourceRef: 'raw/conflicting-start' } });
  const reused = { ...child, taskGeneration: 2 };
  f.ingest('reused', { event: 'start', target: nextTarget, child: reused });
  expect(f.resource(reused)).toMatchObject({ target: nextTarget });
  expect(f.resource(reused).subagentId).not.toBe(root.subagentId);
  expect(f.write(tx => readSubagent(tx, f.resource(reused).subagentId!))?.parent).toEqual({ kind: 'unknown' });

  f.ingest('done', { event: 'terminal', target: nextTarget, terminal: 'completed' });
  f.ingest('late-output', { event: 'output', target: nextTarget, output: 'out of order' });
  expect(f.resource(child)).toBeUndefined();
  expect(f.resource(nested).subagentId).toBe(nestedResource.subagentId);
});

it('stops only a measured child on its original host, and keeps a rejected stop separate from terminal evidence', () => {
  const f = setup();
  f.ingest('start', { event: 'start' });
  const { request, subagentId, bound, measured, prepare } = stopFixture(f);
  expect(prepare(bound)).toEqual({ receipt: { ...request.params, state: 'cannotStopIndependently', impact: 'unknown' } });
  expect(f.write(tx => takeSubagentStop(tx, request, owner, () => false, { ...measured, commandVersions: {} }))).not.toHaveProperty('frame');
  const supervisor = { source: host, principal: 'role' as const, subjectId: ceo.roleId, sourceGeneration: 1, session: {
    execution: host, role: ceo, occupancyGeneration: 1, sessionId: 'ceo-session', tokenDigest: 'digest', tree: f.session.tree, revoked: false,
  } };
  expect(() => f.write(tx => takeSubagentStop(tx, request, supervisor, () => false, measured))).toThrow('ACCESS_DENIED');
  const issued = f.write(tx => takeSubagentStop(tx, request, supervisor, (_, target) => target.roleId === editor.roleId, measured));
  const frame = issued.frame!;
  expect(frame).toMatchObject({ target: f.target, session: f.session, intent: { kind: 'stopSubagent', child } });
  expect(issued.receipt.state).toBe('requested');
  const send = { state: 'vendorAccepted' as const, sourceRef: 'stop-write' };
  f.write(tx => recordSubagentStopSend(tx, subagentId, frame, send));
  f.ingest('refused', { event: 'stopReply', requestId: frame.header.requestId, stopOutcome: 'rejected' });
  expect(prepare()).toEqual({ receipt: { ...request.params, state: 'unconfirmed', impact: 'childOnly', sourceRef: 'raw/refused' } });
  expect(f.resource(child).state).toBe('live');
  expect(f.row('occupancy.interrupt', f.round.attemptId)).toBeUndefined();
  f.ingest('actual-stop', { event: 'terminal', terminal: 'stopped' });
  expect(prepare()).toMatchObject({ receipt: { state: 'stopped', sourceRef: 'raw/actual-stop' } });
  expect(f.resource(child)).toBeUndefined();
});

it.each(['the original round', 'the next round'] as const)('stops the original child on a host reconnected during %s', mode => {
  const f = setup();
  f.ingest('start-A', { event: 'start' });
  const { measured, prepare } = stopFixture(f);
  const current = mode === 'the next round' ? openNext(f) : f;
  const resumed = reconnectHost(f, current.frame, current.target);
  expect(prepare(measured)).not.toHaveProperty('frame');
  expect(prepare({ ...measured, ...resumed, session: { ...resumed.session, vendorInstanceId: 'another-vendor' } })).not.toHaveProperty('frame');
  const issued = prepare({ ...measured, ...resumed });
  expect(issued.frame).toMatchObject({ target: f.target, session: resumed.session,
    permit: f.frame.permit, header: { engineLaunchId: resumed.link.engineLaunchId, connectionGeneration: resumed.link.connectionGeneration } });

  const terminalHeader: D.FrameHeader = { ...header('A-child-terminal'), engineLaunchId: resumed.link.engineLaunchId,
    connectionGeneration: resumed.link.connectionGeneration };
  f.ingest('A-child-terminal', { event: 'terminal', terminal: 'stopped', header: terminalHeader, session: resumed.session });
  expect(f.row('execution.subagentReceipt', JSON.stringify([f.round.attemptId, 'A-child-terminal']))).not.toHaveProperty('unpaired');
  expect(f.resource(child)).toBeUndefined();
  expect(prepare({ ...measured, ...resumed }).receipt).toMatchObject({ state: 'stopped', sourceRef: 'raw/A-child-terminal' });
});

it('uses the original native round ID once known and honors the exact child reference observed by the host', () => {
  const f = setup();
  const nested = { ...child, parentTaskId: sibling.taskId, parentTaskGeneration: sibling.taskGeneration };
  f.ingest('start-nested', { event: 'start', child: nested });
  f.ingest('start-sibling', { event: 'start', child: sibling });
  const { measured, prepare, subagentId } = stopFixture(f, nested);
  const observed = { ...f.target, vendorRoundId: 'native-round-A' };
  f.ingest('with-round-id', { event: 'output', target: observed, child: sibling, output: 'native output' });
  expect(f.write(tx => readSubagent(tx, f.resource(sibling).subagentId!)?.target)).toEqual(observed);
  expect(f.write(tx => readSubagent(tx, subagentId)?.target)).toEqual(f.target);
  expect(prepare({ ...measured, child: { ...nested, parentTaskGeneration: 2 } })).not.toHaveProperty('frame');
  const { frame } = prepare({ ...measured, child });
  expect(frame?.target).toEqual(observed);
  expect(frame?.intent).toEqual({ kind: 'stopSubagent', child });
});

it('advances a stop send receipt from possibly sent to accepted and keeps that acceptance', () => {
  const f = setup();
  f.ingest('start', { event: 'start' });
  const { subagentId, prepare } = stopFixture(f);
  const { frame } = prepare();
  const save = (state: 'possiblySent' | 'vendorAccepted' | 'notSent', sourceRef: string) =>
    f.write(tx => recordSubagentStopSend(tx, subagentId, frame!, { state, sourceRef }));
  expect(save('possiblySent', 'write-intent')).toMatchObject({ state: 'requested', sourceRef: 'write-intent' });
  expect(prepare()).not.toHaveProperty('frame');
  expect(save('vendorAccepted', 'accepted')).toMatchObject({ state: 'requested', sourceRef: 'accepted' });
  expect(save('vendorAccepted', 'accepted').sourceRef).toBe('accepted');
  expect(save('possiblySent', 'late-write-intent').sourceRef).toBe('accepted');
  expect(() => save('notSent', 'conflicting')).toThrow('Conflicting child stop send receipt');
});

it('allows a new explicit stop after a verified unsent attempt and leaves replies to the old request unpaired', () => {
  const f = setup();
  f.ingest('start', { event: 'start' });
  const { subagentId, prepare } = stopFixture(f);
  const first = prepare().frame!;
  f.write(tx => recordSubagentStopSend(tx, subagentId, first, { state: 'notSent', sourceRef: 'verified-unsent' }));
  const misplaced = (id: string) => {
    f.ingest(id, { event: 'stopReply', requestId: first.header.requestId, stopOutcome: 'acknowledged' });
    expect(f.row('execution.subagentReceipt', JSON.stringify([f.round.attemptId, id]))).toHaveProperty('unpaired');
  };
  misplaced('before-new-stop');
  expect(f.write(tx => recordSubagentStopSend(tx, subagentId, first, { state: 'notSent', sourceRef: 'verified-unsent' })))
    .toMatchObject({ state: 'unconfirmed', sourceRef: 'verified-unsent' });
  const second = prepare().frame!;
  expect(second.header.requestId).not.toBe(first.header.requestId);
  expect(second.intent).toEqual(first.intent);
  misplaced('after-new-stop');
  expect(() => f.write(tx => recordSubagentStopSend(tx, subagentId, first, { state: 'vendorAccepted', sourceRef: 'old' })))
    .toThrow('Send result does not match child stop');
  expect(prepare().receipt.sourceRef).toBe(second.header.requestId);
});

it('requires an internal subagent ID for a live resource key', () => {
  const f = setup();
  const identity = { kind: 'subagent' as const, requestId: child.taskId, target: f.target, child };
  expect(() => liveResourceRef(identity)).toThrow('Missing internal subagent ID');
  expect(liveResourceRef({ ...identity, subagentId: 'one' })).not.toEqual(liveResourceRef({ ...identity, subagentId: 'two' }));
});

it('shows whole-round impact with verified evidence, and never reuses an unsent attempt as capability evidence', () => {
  const f = setup();
  f.ingest('start', { event: 'start' });
  const { measured, prepare, subagentId, request, bound } = stopFixture(f);
  const frame = prepare().frame!;
  f.write(tx => recordSubagentStopSend(tx, subagentId, frame, { state: 'notSent', sourceRef: 'not-a-capability-source' }));
  const unsupported: D.HarnessCapabilities = { ...bound.capabilities, subagents: { ...bound.capabilities.subagents,
    independentStop: { state: 'unsupported', sourceRef: 'tested-whole-round-only' } } };
  const unknownReceipt = { receipt: { ...request.params, state: 'cannotStopIndependently', impact: 'unknown' } };
  expect(prepare({ ...bound, capabilities: unsupported })).toEqual(unknownReceipt);
  expect(prepare({ ...measured, commandVersions: {} })).toEqual(unknownReceipt);
  expect(prepare({ ...bound, capabilities: unsupported, evidence: { ...bound.evidence, capability: sourceRef =>
    sourceRef === 'tested-whole-round-only' ? { runtime: unsupported.runtime, feature: 'subagent.independentStop', state: 'unsupported' } : undefined,
  } })).toEqual({ receipt: { ...request.params, state: 'cannotStopIndependently', impact: 'wholeRound', sourceRef: 'tested-whole-round-only' } });
  expect(f.row('occupancy.interrupt', f.round.attemptId)).toBeUndefined();
});

it('takes the signed permission for its nested child and original action when the callback omits ancestry', () => {
  const f = setup();
  f.ingest('sibling', { event: 'start', child: sibling });
  const nested = { ...child, parentTaskId: sibling.taskId, parentTaskGeneration: sibling.taskGeneration };
  f.ingest('nested', { event: 'start', child: nested });
  f.report(f.permission);
  f.ingest('permission', { event: 'approvalPending', requestId: f.permission.vendorRequestId });
  const original = f.resource(child).subagentId!;
  expect(f.resource(child).child).toEqual(nested);
  expect(sessionResources(f.db, f.round.sessionId).find(item => item.kind === 'approval')).toMatchObject({ child, subagentId: original });
  const other = f.resource(sibling).subagentId!;
  f.ingest('conflicting-permission', { event: 'approvalPending', child: sibling, requestId: f.permission.vendorRequestId });
  const reply = (id: string, native: D.SubagentRef) => f.write(tx =>
    takeChildPermissionReply(tx, id, link, f.session, f.permission, f.action, native, 'answer', 1000));
  f.write(tx => put(tx, { domain: 'approvals.rules', id: 'company' }, { version: 1,
    rules: [{ ruleId: 'publish', operation: f.action.binding.operation }] }));
  expect(reply(original, child)).toBeUndefined();
  const { decision, approvalId } = decide(f, 'approve');
  expect(() => reply(other, sibling)).toThrow('Permission does not belong to this child');
  expect(f.row('approvals.approval', approvalId)?.consumptionId).toBeUndefined();
  expect(reply(original, child)?.frame.intent).toMatchObject({ kind: 'permissionReply', decision: 'allow', decisionId: decision.decisionId, child });
  expect(reply(original, child)).toBeUndefined();
  const ack: D.VendorReply = { kind: 'driver.vendorReply', header: header('permission-ack'), target: f.target,
    vendorRequestId: f.permission.vendorRequestId, outcome: 'acknowledged', sourceRef: 'raw/approved' };
  f.report(ack);
  f.write(tx => closeChildPermission(tx, ack));
  expect(sessionResources(f.db, f.round.sessionId).map(item => item.kind)).toEqual(['subagent', 'subagent']);
});

it('keeps a sent parent reply intact when a late child claims that request', () => {
  const f = setup();
  f.report(f.permission);
  const issued = f.write(tx => takePermissionReply(tx, link, f.session, f.permission, f.action, undefined, 'parent-answer', 1000));
  const key = JSON.stringify([f.round.attemptId, f.permission.vendorRequestId]);
  const before = f.row('execution.providerRequest', key);
  expect(before?.answer).toBeDefined();
  f.ingest('mispaired', { event: 'approvalPending', requestId: f.permission.vendorRequestId });
  expect(f.row('execution.subagentReceipt', JSON.stringify([f.round.attemptId, 'mispaired']))).toHaveProperty('unpaired');
  expect(f.row('execution.providerRequest', key)).toEqual(before);
  expect(sessionResources(f.db, f.round.sessionId)).toEqual([]);
  f.write(tx => recordProviderReply(tx, issued!.frame, { state: 'vendorAccepted', sourceRef: 'accepted-parent-answer' }));
  expect(f.row('execution.providerRequest', key)).toMatchObject({ answer: { receipt: { state: 'vendorAccepted' } } });
});

it('keeps background tools and unknown child occupancy until their own outcome or verified exit', () => {
  const f = setup();
  const tool = { kind: 'tool' as const, state: 'live' as const, target: f.target, requestId: 'background/tool', sourceRef: 'raw/tool-start' };
  f.write(tx => observeBackgroundTool(tx, tool));
  f.ingest('first-output', { event: 'output', output: 'only output observed' });
  expect(f.resource(child).state).toBe('unconfirmed');
  f.report({ kind: 'driver.terminal', target: f.target, header: header('done'), state: 'completed', sourceRef: 'raw/parent-end' });
  expect(sessionResources(f.db, f.round.sessionId)).toHaveLength(2);
  f.write(tx => releaseExitedResources(f.db, tx, f.round.sessionId, { ...f.session.tree, treeGeneration: 2 }, 'different-exit'));
  expect(sessionResources(f.db, f.round.sessionId)).toHaveLength(2);
  f.write(tx => observeBackgroundTool(tx, tool, 'raw/tool-end'));
  expect(sessionResources(f.db, f.round.sessionId)).toEqual([f.resource(child)]);
  f.write(tx => releaseExitedResources(f.db, tx, f.round.sessionId, f.session.tree, 'confirmed-exit'));
  f.ingest('late-first-output', { event: 'output', child: sibling, output: 'buffered before exit' });
  f.write(tx => observeBackgroundTool(tx, { ...tool, requestId: 'background/late' }));
  expect(sessionResources(f.db, f.round.sessionId)).toEqual([]);
});

it('preserves child meter provenance and only sends supplemental reports to a negotiated reader', () => {
  const f = setup();
  const consumptionId = f.frame.permit.consumptionId;
  const usage: D.MeterReading = { meterSequence: 1, parentInclusion: 'unknown', rawSourceId: 'vendor/usage/1', reading: {
    consumptionId, sourceId: 'child-usage', model: 'base', tokens: { input: 2, output: 3, cacheRead: 0, cacheCreation: 0 },
    basis: { kind: 'reported', sourceRef: 'vendor/usage/1', observedAtMs: 1000 },
  } };
  const report = f.buildReport('usage', { event: 'usage', usage });
  expect(reportForPeer(report, { 'driver.roundOpened': 1 }).state).toBe('localOnly');
  expect(reportForPeer(report, { 'driver.subagent': 1 })).toEqual({ state: 'send', report });
  f.ingest('usage', { event: 'usage', usage });
  f.ingest('usage-again', { event: 'usage', usage });
  expect(f.row('budget.usage', JSON.stringify([consumptionId, 'child-usage']))).toEqual({ ...usage, child: true });
  expect(f.row('budget.usageSource', JSON.stringify([consumptionId, 'child-usage']))).toBeUndefined();
  const included: D.MeterReading = { ...usage, meterSequence: 2, parentInclusion: 'included', parentSourceId: 'parent-total',
    rawSourceId: 'vendor/usage/2', reading: { ...usage.reading, sourceId: 'included-child' } };
  f.ingest('included', { event: 'usage', usage: included });
  expect(f.row('budget.usage', JSON.stringify([consumptionId, 'included-child']))).toEqual({ ...included, child: true });
  expect(f.row('budget.usageSource', JSON.stringify([consumptionId, 'included-child']))).toBeUndefined();
  const independent: D.MeterReading = { ...usage, meterSequence: 3, parentInclusion: 'independent', rawSourceId: 'vendor/usage/3',
    reading: { ...usage.reading, sourceId: 'independent-child' } };
  f.ingest('independent', { event: 'usage', usage: independent });
  expect(f.row('budget.usageSource', JSON.stringify([consumptionId, 'independent-child']))).toBeDefined();
});
