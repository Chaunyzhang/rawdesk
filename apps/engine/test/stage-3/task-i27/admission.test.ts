import { expect, it, vi } from 'vitest';
import type * as D from '@rawdesk/contracts/driver';
import type { ManagedToolLedger, ManagedToolSource } from '@rawdesk/system-integrations/git/managed-tools';
import { executeApprovalOwnerChange } from '@rawdesk/command-runtime/managed-action';
import { lookupTool, originalDenial, reportWithApprovals } from '../../../src/execution/approval-commands.js';
import { managedToolAdmission } from '../../../src/execution/managed-tool-admission.js';
import { liveChildRequest } from '../../../src/execution/provider-requests.js';
import { closeChildPermission } from '../../../src/execution/subagent-reports.js';
import { liveBoundaryBlockers, safeWakeBoundary } from '../../../src/execution/wait-boundary.js';
import { owner } from '../../stage-2/task-4/fixture.js';
import { decide, header, link, signedDecision } from '../../stage-2/task-11/fixture.js';
import { setup } from './fixture.js';

// The managed-tool source the supervisor observes for the subagent's call on round A.
function source(f: ReturnType<typeof setup>): ManagedToolSource {
  const { target, permission, action } = f;
  return { round: f.round, tree: f.frame.tree, coverage: [], binding: { actionId: action.binding.actionId, parameterDigest: permission.parameterDigest,
    expiresAtMs: action.binding.expiresAtMs, request: { kind: 'vendor', target, vendorRequestId: permission.vendorRequestId, toolCallId: permission.toolCallId } },
    observed: { operation: action.binding.operation, target: action.binding.target, parameters: {} } } as ManagedToolSource;
}
const reply = (f: ReturnType<typeof setup>, outcome: D.VendorReply['outcome']) => {
  const report: D.VendorReply = { kind: 'driver.vendorReply', header: header('reply-' + outcome), target: f.target,
    vendorRequestId: f.permission.vendorRequestId, outcome, sourceRef: 'raw/' + outcome };
  f.report(report);
  f.write(tx => closeChildPermission(tx, report));
};
const terminal = (f: ReturnType<typeof setup>) => f.write(tx => reportWithApprovals(f.db, tx, f.budget, link, f.session.tree,
  { kind: 'driver.terminal', target: f.target, header: header('end-A'), state: 'completed', sourceRef: 'end-A' }));

it('refuses a call that may no longer run before any rule or card (review 2a #5, managed-tool-admission.ts)', async () => {
  const ledger = { admit: vi.fn(async () => ({ kind: 'unlisted' as const })), prior: vi.fn(), record: vi.fn() } as unknown as ManagedToolLedger;
  const rule = vi.fn();
  const observed = { operation: 'Read', target: { kind: 'object' as const, objectId: 'notes', version: 'v' }, parameters: {} };
  const call = { binding: { actionId: 'a' }, observed } as unknown as ManagedToolSource;
  const admit = (denial?: () => 'childStopped' | undefined) =>
    managedToolAdmission(undefined as never, ledger, 'admit', call, undefined, async () => undefined, rule, denial);
  expect(await admit(() => 'childStopped')).toEqual({ kind: 'denied', reason: 'childStopped' });
  expect(rule).not.toHaveBeenCalled();
  expect(ledger.admit).not.toHaveBeenCalled();
  expect(await admit()).toEqual({ kind: 'unlisted' });
  expect(rule).toHaveBeenCalledTimes(1);
});

it('lets the approved subagent call run after its round ended, through the action lookup and the denial check (review 2a #5, approval-commands.ts)', () => {
  const f = setup();
  const tool = source(f);
  f.reply();
  decide(f, 'approve');
  f.reply();
  reply(f, 'acknowledged');
  terminal(f);
  // checkRelease and the wrapper's admit read these after the hook was answered.
  expect(f.write(tx => lookupTool(tool)(tx, f.actionId)?.childAttempt?.(tx))).toMatchObject({ binding: { round: f.round } });
  expect(f.write(tx => originalDenial(tx, tool))).toBeUndefined();
  // Review 2a #6.2: the running call keeps its card at a terminal reported from another host.
  expect(f.write(tx => liveChildRequest(tx, f.actionId))).toBe(true);
  f.ingest('stopped', { event: 'terminal', terminal: 'stopped' });
  expect(f.write(tx => originalDenial(tx, tool))).toBe('childStopped');
  expect(f.write(tx => lookupTool(tool)(tx, f.actionId)?.childAttempt?.(tx))).toBeUndefined();
});

it('refuses the ended round\'s own call as parentEnded', () => {
  const f = setup();
  // Same round, a request with no subagent.
  const own = source(f);
  own.binding = { ...own.binding, request: { ...own.binding.request, vendorRequestId: 'own-request' } as never };
  expect(f.write(tx => originalDenial(tx, own))).toBeUndefined();
  terminal(f);
  expect(f.write(tx => originalDenial(tx, own))).toBe('parentEnded');
});

it('keeps the child card through the round terminal, and frees the boundary once the reply and the subagent end (review 2a #5, line 177)', () => {
  const f = setup();
  f.reply();
  terminal(f);
  const approval = 'approval/' + f.actionId;
  expect(f.row('approvals.approval', approval)).toMatchObject({ state: 'pending' });
  const blockers = () => f.write(tx => liveBoundaryBlockers(f.db, tx, f.target).map(item => item.kind).sort());
  const safe = () => f.write(tx => safeWakeBoundary(f.db, tx, f.round));
  expect(blockers()).toEqual(['approval', 'approval', 'subagent']);
  expect(safe()).toBe(false);
  const { signed, control, lookup } = signedDecision(f, 'reject');
  expect(executeApprovalOwnerChange(f.writer, signed, owner, control, { localRejection: lookup }, () => 1000)).toHaveProperty('result');
  reply(f, 'rejected');
  expect(blockers()).toEqual(['subagent']);
  f.ingest('done', { event: 'terminal', terminal: 'completed' });
  expect(blockers()).toEqual([]);
  expect(safe()).toBe(true);
});
