import { digest } from '@rawdesk/diagnostics/fields';
import { expect, it, vi, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { interruptHandler } from '../../src/execution/intervene.js';
import { issuedPermission, takeNativePermissions } from '../../src/execution/provider-requests.js';
import { ingestSubagentReport } from '../../src/execution/subagent-reports.js';
import { put } from '../../src/execution/wake.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { mailSchedule } from '../../src/execution/schedule.js';
import { world, editor, owner } from '../support/world.js';
import { header, link, running } from '../support/role-commands.js';
import { readApprovalCard } from '@rawdesk/command-runtime/managed-action';
import { lookupTool } from '../../src/execution/approval-commands.js';

function children(listed: boolean, ids: string[]) {
  const f = running();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1001);
  onTestFinished(() => clock.mockRestore());
  f.write(tx => {
    put(tx, { domain: 'execution.hostCommands', id: f.session.tree.launchId }, { tree: f.session.tree, link,
      capabilities: { permissionReply: true, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false } });
    if (listed) put(tx, { domain: 'approvals.rules', id: 'world' }, { rules: [{ ruleId: 'publish', operation: 'publish' }], version: 1 });
  });
  const actions = ids.map(id => {
    const child = { taskId: id, taskGeneration: 1 };
    const childReport = (event: 'start' | 'approvalPending') => f.write(tx => ingestSubagentReport(f.db, tx, f.budget, link, f.session.tree,
      { kind: 'driver.subagent', session: f.session, target: f.target, header: header(id + event), child, event, sourceRef: id + '/' + event,
        ...(event === 'approvalPending' && { requestId: id }) }, 1000));
    childReport('start');
    f.report({ ...f.permission, header: header(id), vendorRequestId: id, sourceRef: 'raw/' + id, toolName: 'publish' });
    childReport('approvalPending');
    return JSON.stringify([f.round.attemptId, 'action', 'raw/' + id, f.permission.toolCallId]);
  });
  execute(f.writer, { protocolMajor: 1, method: 'occupancy.interrupt', target: editor, commandId: 'stop', params: { round: f.round } }, owner, interruptHandler);
  return { f, actions };
}

it.each([true, false])('keeps a surviving child callback after parent interrupt (listed=%s)', listed => {
  const { f, actions } = children(listed, ['child']);
  const child = { taskId: 'child', taskGeneration: 1 };
  f.report({ kind: 'driver.terminal', target: f.target, header: header('end'), state: 'interrupted', sourceRef: 'raw/end' });
  const { frames } = f.write(tx => takeNativePermissions(f.db, tx, f.round, link, true));
  if (listed) {
    const card = f.write(tx => readApprovalCard(tx, { actionId: actions[0]! }, owner, lookupTool()));
    expect(card.approval.state).toBe('pending');
  } else {
    expect(frames[0]?.intent).toMatchObject({ kind: 'permissionReply', decision: 'allow', child });
    expect(f.write(tx => issuedPermission(tx, frames[0]!.header.requestId, f.round, link))?.intent).toEqual(frames[0]!.intent);
  }
});

it('continues scheduling the next child after one record fails before the parent terminal arrives', () => {
  const { f, actions } = children(true, ['first', 'second']);
  // With no log installed, a fault comes out as one allowlisted JSON line on stderr.
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const faults = () => stderr.mock.calls.flatMap(([chunk]) => { try { return [JSON.parse(String(chunk))]; } catch { return []; } });
  onTestFinished(() => { stderr.mockRestore(); });
  const commit = worldCommit(f.writer, world, owner);
  let visits = 0;
  const scheduler = mailSchedule({ options: {} as never, world, db: f.db, state: { active: true, relinquished: false, closing: false },
    commit(method, run, caller) {
      if (method === 'execution.takeChildPermissions' && ++visits === 1) throw Error('unreadable record');
      return commit(method, run, caller);
    }, committed: { postMessage() {} }, forget() {}, liveControls: new Map(), async wake() {} });
  try {
    scheduler.schedule(f.round.attemptId);
    expect(faults()).toEqual([expect.objectContaining({ kind: 'fault', segment: 'wake-scheduler' })]);
    expect(visits).toBe(2);
    const failed = faults()[0].callId;
    // Ids outside the id alphabet are logged as their digest.
    expect(actions.map(digest)).toContain(failed);
    const other = actions.find(action => digest(action) !== failed)!;
    expect(f.row('approvals.approval', 'approval/' + other)?.state).toBe('pending');
  } finally { scheduler.close(); }
});
