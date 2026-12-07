import { expect, it } from 'vitest';
import type { SubagentReport } from '@rawdesk/contracts/driver';
import { reportWithApprovals } from '../../../src/execution/approval-commands.js';
import { confirmTree } from '../../../src/execution/dispatch.js';
import { recordRoundFailure, takeInterventionMail } from '../../../src/execution/intervene.js';
import { takePermissionReply } from '../../../src/execution/provider-requests.js';
import { liveBoundaryBlockers, safeWakeBoundary } from '../../../src/execution/wait-boundary.js';
import { sessionResources } from '../../../src/execution/subagent-reports.js';
import { editor, repo } from '../task-4/fixture.js';
import { decide, header, link, requested, running, scope } from '../task-11/fixture.js';

it('settles child permission occupancy from the vendor reply on the report writer', () => {
  const f = running();
  const report = (message: Parameters<typeof reportWithApprovals>[5]) =>
    f.write(tx => reportWithApprovals(f.db, tx, f.budget, link, f.session.tree, message));
  const child = { taskId: 'child', taskGeneration: 1 };
  const event = (id: string, fact: Pick<SubagentReport, 'event'> & Partial<SubagentReport>) =>
    report({ kind: 'driver.subagent', header: header(id), target: f.target, session: f.session, child, sourceRef: id, ...fact });
  event('started', { event: 'start' });
  report({ kind: 'driver.toolResult', header: header('async'), target: f.target, sourceRef: 'raw/async',
    toolCallId: 'spawn', activity: { kind: 'toolResult', toolName: 'Task', taskId: 'other-child' }, body: 'spawned' });
  report({ kind: 'driver.activity', header: header('patch'), target: f.target, sourceRef: 'raw/patch',
    activity: { kind: 'backgroundTask', taskId: child.taskId }, body: JSON.stringify({ subtype: 'task_updated', task_id: child.taskId }) });
  report(f.permission);
  event('pending', { event: 'approvalPending', requestId: f.permission.vendorRequestId });
  event('finished', { event: 'terminal', terminal: 'completed' });
  report({ kind: 'driver.terminal', header: header('parent-end'), state: 'completed', target: f.target, sourceRef: 'parent-end' });
  const safe = () => f.write(tx => safeWakeBoundary(f.db, tx, f.round));
  expect(safe()).toBe(false);
  expect(sessionResources(f.db, f.round.sessionId)).toMatchObject([{ kind: 'approval', child }]);
  report({ kind: 'driver.vendorReply', header: header('vendor'), vendorRequestId: f.permission.vendorRequestId,
    target: f.target, outcome: 'acknowledged', sourceRef: 'raw/vendor' });
  expect(sessionResources(f.db, f.round.sessionId)).toEqual([]);
  expect(safe()).toBe(true);
});

it('keeps an input that failed before vendor open visible until the original attempt is abandoned', () => {
  const f = running(false);
  f.write(tx => recordRoundFailure(f.db, tx, { attemptId: f.round.attemptId, reason: 'lost before opened' }));
  expect(f.row('execution.vendorRound', f.round.attemptId)).toBeUndefined();
  const later = { ...f.target, round: { ...f.round, attemptId: 'later', roundId: 'later' } };
  const blockers = () => f.write(tx => liveBoundaryBlockers(f.db, tx, later));
  expect(blockers()).toMatchObject([{ target: { round: f.round }, kind: 'queuedInput', requestId: 'start' }]);
  expect(f.check(f.frame.header.requestId, 'abandon')).toMatchObject({ result: { state: 'abandoned' } });
  expect(blockers()).toEqual([]);
  expect(f.row('conversations.roundDelivery', JSON.stringify(['start', editor.roleId]))?.state).toBe('needsReconciliation');
});

it('unblocks safeWakeBoundary only after the pending permission, its unknown write and the independent input batch are reconciled', () => {
  const f = running();
  requested(f);
  f.post(scope, 'new-letter', repo, editor);
  const batch = f.write(tx => takeInterventionMail(f.db, tx, f.round, 'inRound'))!;
  const blockers = () => f.write(tx => liveBoundaryBlockers(f.db, tx, f.target));
  expect(blockers()).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'approval', requestId: f.action.binding.actionId }),
    expect.objectContaining({ kind: 'queuedInput', requestId: 'new-letter' })]));
  decide(f, 'approve');
  f.write(tx => takePermissionReply(tx, link, f.session, f.permission, f.action, undefined, 'allow', 1000));
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end'), sourceRef: 'end', state: 'completed' });
  expect(f.write(tx => safeWakeBoundary(f.db, tx, f.round))).toBe(false);
  expect(blockers()).toContainEqual(expect.objectContaining({ kind: 'unknownWrite' }));
  expect(f.check(f.permission.vendorRequestId, 'abandon', { actionId: f.action.binding.actionId }))
    .toMatchObject({ result: { state: 'abandoned' } });
  expect(f.write(tx => safeWakeBoundary(f.db, tx, f.round))).toBe(false);
  expect(blockers()).toMatchObject([{ kind: 'queuedInput' }]);
  expect(f.check(batch.promptId, 'abandon')).toMatchObject({ result: { state: 'abandoned' } });
  expect(blockers()).toEqual([]);
  expect(f.write(tx => safeWakeBoundary(f.db, tx, f.round))).toBe(true);
});

it('recognizes abandonment of an indexed original opening input separately from the whole attempt', () => {
  const f = running(false);
  const { tree, header: initialHeader } = f.frame;
  f.write(tx => confirmTree(tx, f.round.attemptId, link, { kind: 'tree.identity', tree, header: initialHeader, challenge: 'nonce',
    bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
    agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
    proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } }));
  f.openV2();
  f.report({ kind: 'driver.accepted', target: f.target, header: header('accepted'), vendorRequestId: 'opening-input',
    evidenceRef: 'vendor/accept', messageIds: ['start'] });
  f.write(tx => recordRoundFailure(f.db, tx, { attemptId: f.round.attemptId, reason: 'lost before consumption' }));
  const blockers = () => f.write(tx => liveBoundaryBlockers(f.db, tx, f.target));
  expect(blockers()).toMatchObject([{ kind: 'queuedInput', requestId: 'start' }]);
  expect(f.check('opening-input', 'abandon')).toMatchObject({ result: { state: 'abandoned' } });
  expect(blockers()).toEqual([]);
  expect(f.check(f.round.attemptId)).toMatchObject({ result: { state: 'unknown' } });
});
