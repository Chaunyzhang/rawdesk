// The SDK callback, waiting supervisor and company writer run in one process.
// Only their IPC transport and the remote gh process are substituted.
import assert from 'node:assert/strict';
import { getValidator } from '@rawdesk/contracts/approval/validate';
import { randomUUID } from 'node:crypto';
import { ClaudePermissions } from '../../../../apps/driver-host/target/src/permission.js';
import { recordPreToolUse } from '../../../../packages/driver-claude/target/src/pre-tool.js';
import { hookGate } from '../../../../apps/supervisor/target/src/hook-gate.js';
import { managedToolAdmission } from '../../../../apps/engine/target/src/execution/managed-tool-admission.js';
import { readApprovalCard } from '@rawdesk/command-runtime/managed-action';
import { bindManagedTool, createManagedToolLedger, observeManagedTool, waitingHookCard } from '@rawdesk/system-integrations/git/managed-tools';
import { withReportEntries } from './report-entry.mjs';

export async function proveVendorReport(context, legacySupervisor) {
  const { db, writer, company, owner, worker, round, original, tools, invocation, env, base, approve } = context;
  const target = { round, vendorSessionId: 'vendor', vendorConnectionGeneration: 1 };
  const active = { live: { target, pendingRequests: [] } };
  const input = { session_id: 'vendor', cwd: invocation.cwd, tool_name: 'Bash', tool_input: { command: ['gh', ...invocation.args].join(' ') },
    hook_event_name: 'PreToolUse', tool_use_id: 'tool', transcript_path: '', permission_mode: 'default' };
  recordPreToolUse(active, { request_id: 'callback', request: { subtype: 'hook_callback', tool_use_id: 'tool', input } }, Date.now());
  let firstAction, originalCall, source, look, observedPins = 0;
  const caller = { pinBase: false };
  const assertGate = [];
  const ready = [Promise.withResolvers(), Promise.withResolvers()];
  const controller = new AbortController();
  const ledger = createManagedToolLedger(writer, company, worker, () => originalCall);
  async function observe(_id, pin) {
    const value = await observeManagedTool(tools, invocation, env, pin);
    look = () => bindManagedTool(originalCall, value);
    return look;
  }
  async function send(method) {
    const observed = await observeManagedTool(tools, invocation, env, !legacySupervisor && caller.pinBase);
    if (legacySupervisor) delete observed.observedBaseSha;
    source = { binding: originalCall.binding, round, coverage: originalCall.coverage, observed };
    const result = await managedToolAdmission(db, ledger, method, source, undefined, async () => {
      observedPins++;
      return { ...source, observed: await observeManagedTool(tools, invocation, env, true) };
    }, () => {});
    if (firstAction && result.card) {
      if (legacySupervisor) assert.deepEqual(result.card.action, firstAction);
      else assert.equal(result.card.action.binding.target.baseSha, base);
    }
    return result;
  }
  const host = new ClaudePermissions({ snapshot: () => ({ active }) }, controller.signal, async action => {
    originalCall = { ...original, binding: { ...original.binding, actionId: action.actionId, parameterDigest: action.parameterDigest,
      expiresAtMs: action.deadlineMs, request: action.request } };
    const gate = await hookGate(caller, async () => (await send('prior')).card, () => send('admit'));
    assertGate.push(gate);
    ready[assertGate.length - 1]?.resolve(gate);
    return gate;
  }, () => {});

  await withReportEntries({ ...context, observe }, async mcp => {
    const reply = host.hooks.PreToolUse[0].hooks[0](input, 'tool', { signal: controller.signal });
    const beforeReply = gate => Promise.race([gate.promise, reply.then(r => assert.fail(JSON.stringify(r)))]);
    try {
      const first = (await beforeReply(ready[0])).card;
      firstAction = first.action;
      const validCard = getValidator('#/definitions/ApprovalCard');
      assert.ok(validCard(first), JSON.stringify(validCard.errors));
      assert.equal(first.approval.state, 'pending');
      assert.equal(first.action.binding.target.baseSha, undefined);
      const report = await mcp({ operation: 'git.merge', target: { kind: 'pullRequestMerge',
        pullRequest: { repository: 'Studio/App', number: 22 }, targetBranch: 'main', baseSha: base }, report: '岗位要求双端校验。' });
      assert.equal(report.result.approvalId, first.approval.approvalId);
      const request = originalCall.binding.request;
      host.changed(request);
      const second = (await beforeReply(ready[1])).card;
      assert.deepEqual(second.action, first.action);
      assert.equal(second.report, '岗位要求双端校验。');
      if (!legacySupervisor) assert.equal(caller.pinBase, true);

      await observe(first.action.binding.actionId, true);
      let actual;
      const cmd = { protocolMajor: 1, target: company, commandId: randomUUID(), method: 'preview', params: {} };
      writer.commit(cmd, owner, tx => {
        actual = readApprovalCard(tx, { approvalId: first.approval.approvalId }, owner, look);
        return { commandId: cmd.commandId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
      });
      assert.equal(actual.action.binding.target.baseSha, base);
      assert.equal(waitingHookCard(actual, 'a different invocation').action, actual.action);
      approve(actual, look);
      host.changed(request);
      const decision = await reply;
      assert.equal(decision.hookSpecificOutput.permissionDecision, 'deny');
      assert.match(decision.hookSpecificOutput.permissionDecisionReason, /原子/);
      const final = assertGate.at(-1).card;
      assert.deepEqual(final.action, first.action);
      assert.equal(final.result.state, 'notApplied');
      // The prior branch is used on reconnect after the final result.
      const prior = await hookGate(caller, async () => (await send('prior')).card, () => assert.fail('terminal action admitted again'));
      assert.deepEqual(prior.card.action, first.action);
      assert.equal(observedPins > 0, legacySupervisor);
    } finally {
      controller.abort();
      await reply;
    }
  });
}
