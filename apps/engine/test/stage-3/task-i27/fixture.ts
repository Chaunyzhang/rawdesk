import type * as D from '@rawdesk/contracts/driver';
import { childRequestLiveness } from '@rawdesk/command-runtime/managed-action';
import { ingestSubagentReport, takeChildPermissionReply, sessionResources } from '../../../src/execution/subagent-reports.js';
import { put } from '../../../src/execution/wake.js';
import { header, link, running } from '../../stage-2/task-11/fixture.js';

export const child = { taskId: 'native-1', taskGeneration: 1 };

// A background subagent asks for a tool through a PreToolUse hook on round A.
export function setup() {
  const f = running();
  const { target, session } = f;
  function ingest(id: string, fields: Partial<D.SubagentReport> & Pick<D.SubagentReport, 'event'>, directChild = false) {
    const frame = { kind: 'driver.subagent' as const, header: header(id), target, session, child, sourceRef: 'raw/' + id, ...fields };
    return f.write(tx => ingestSubagentReport(f.db, tx, f.budget, link, session.tree, frame, 1000, directChild));
  }
  ingest('start', { event: 'start' }, true);
  f.report(f.permission);
  ingest('permission', { event: 'approvalPending', requestId: f.permission.vendorRequestId });
  f.write(tx => put(tx, { domain: 'approvals.rules', id: 'world' }, { version: 1,
    rules: [{ ruleId: 'publish', operation: f.action.binding.operation }] }));
  const subagentId = sessionResources(f.db, f.round.sessionId).find(item => item.kind === 'subagent')!.subagentId!;
  const reply = () => f.write(tx => takeChildPermissionReply(tx, subagentId, link, f.session, f.permission, f.action, child, 'answer', 1000));
  const { actionId } = f.action.binding;
  const liveness = (withAction = true) => f.write(tx => childRequestLiveness(tx, target, f.permission.vendorRequestId,
    withAction ? actionId : undefined));
  const endParent = () => f.report({ kind: 'driver.terminal', target, header: header('end-A'), state: 'completed', sourceRef: 'end-A' });
  return { ...f, ingest, reply, liveness, endParent, actionId };
}
