import { expect, it } from 'vitest';
import type { SubagentReport } from '@rawdesk/contracts/driver';
import { reportWithApprovals } from '../../../src/execution/approval-commands.js';
import { safeWakeBoundary } from '../../../src/execution/wait-boundary.js';
import { sessionResources } from '../../../src/execution/subagent-reports.js';
import { header, link, running } from '../task-11/fixture.js';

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
