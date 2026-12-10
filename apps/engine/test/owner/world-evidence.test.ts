import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { limitTarget } from '@rawdesk/budget/limits';
import { execute } from '@rawdesk/command-runtime/execute';
import { consumeManagedAction, executeApprovalOwnerChange, readApprovalCard, recheckManagedApproval, requestApprovalHandler,
  type LiveManagedAction, type LookupManagedAction } from '@rawdesk/command-runtime/managed-action';
import { canonicalOwnerJSON, challengeRequest, executeOwnerChange, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import { issueSessionToken, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { ExecutionScope, Message, Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { queuedDelivery, recordDelivery } from '@rawdesk/conversations/delivery';
import { takeInterventionMail } from '../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { dispatchWorkspace } from '../../src/execution/wake.js';
import { account, business, ceo, world, editor, fixture, global, host, office, owner, repo } from '../support/world.js';

type Fixture = ReturnType<typeof fixture>;
const now = () => 1000;
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control = { address: world, controlId: 'test-desktop', publicKey };
const header = { target: world, protocolMajor: 1 };

function applied<T extends Record<string, unknown>>(receipt: Receipt<T>): T {
  if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
  return receipt.result;
}

function signed(f: Fixture, command: WireCommandEnvelope, targetId: string) {
  const challenge = applied(issueOwnerChallenge(f.writer, { ...header, method: 'owner.challenge', commandId: randomUUID(),
    params: challengeRequest(command, targetId) }, owner, control, now));
  return { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64') };
}

it('emits one world inbox alert at each crossing of 80 and 100 percent', () => {
  const f = fixture();
  try {
    const limit = { scope: { kind: 'world' as const, scopeId: world.worldId, currency: 'USD' }, limit: 100 };
    const target = limitTarget(limit.scope);
    const command = { ...header, method: 'budget.setLimit', commandId: 'set-budget', expectedVersion: 0, params: { limit } };
    applied(executeOwnerChange(f.writer, { ...command, params: { limit, proof: signed(f, command, target.targetId) } },
      owner, control, target, (tx, decision) => f.budget.setLimit(tx, limit, decision), now));
    const alerts = () => f.db.prepare(`SELECT event_id AS id, event_json ->> '$.data.threshold' AS threshold FROM events
      WHERE event_json ->> '$.kind'='budget.threshold' ORDER BY commit_sequence`).all();
    for (let i = 1; i <= 5; i++) {
      f.post(global, 'charge-' + i, undefined);
      const { frame } = f.open(ceo, global, office);
      f.finish(frame);
      expect(alerts().map(row => row.threshold)).toEqual(i < 4 ? [] : i === 4 ? [80] : [80, 100]);
    }
    f.write(tx => {
      for (const { id, threshold } of alerts()) {
        const item = tx.readRow({ domain: 'owner-inbox.item', id: String(id) })?.value;
        expect(item).toMatchObject({ ...global, kind: 'budget.alert', sourceId: id, sourceRole: ceo, visibility: 'world', status: 'open' });
        expect(item).not.toHaveProperty('businessId');
        expect(item?.body).toContain(threshold === 80 ? '80%' : '已用满');
      }
    });
  } finally { f.db.close(); }
});

function requestDecision(f: Fixture, scope: ExecutionScope, open: ReturnType<Fixture['open']>, outcome: 'approve' | 'reject') {
  const { round, input } = open;
  const target = { kind: 'pullRequestMerge', pullRequest: { repository: 'repo', number: 4 }, targetBranch: 'main',
    headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), strategy: 'squash' } as const;
  const actionId = 'action/' + round.attemptId;
  const live: LiveManagedAction = { binding: { ...scope, actionId, operation: 'git.merge', target, execution: host,
    originalAction: { ...scope, sourceId: 'tool', originalRef: 'tool', commandId: 'tool-command', causeId: 'job', holder: host, round, settingsVersion: input.settingsVersion },
    mailbox: { role: round.role, conversationId: 'owner/' + round.role.roleId, messageId: 'tool-mail' }, parameterDigest: 'tool-digest',
    request: { kind: 'vendor', target: { round, vendorConnectionGeneration: 1, vendorSessionId: round.sessionId },
      toolCallId: 'tool', vendorRequestId: 'request' }, expiresAtMs: 2000 }, parameters: { strategy: 'squash' }, coverage: [] };
  const lookup: LookupManagedAction = (_tx, id) => id === actionId ? live : undefined;
  const approval = applied(execute(f.writer, { ...header, method: 'approvals.request', commandId: 'ask',
    params: { actionId, target, operation: live.binding.operation, parameters: live.parameters } }, owner, requestApprovalHandler(lookup, now)));
  const { approvalId } = approval;
  const card = f.write(tx => readApprovalCard(tx, { approvalId }, owner, lookup, now()));
  expect(card).toMatchObject({ round, approval: { state: 'pending' }, action: { binding: { ...scope, request: live.binding.request } } });
  const ids = { approvalId, actionId, bindingDigest: card.action.bindingDigest };
  const base = { ...header, commandId: 'decision', expectedVersion: card.version };
  const command = outcome === 'approve' ? { ...base, method: 'approvals.approve' as const, params: ids } :
    { ...base, method: 'approvals.reject' as const, params: { ...ids, reason: '请修改' } };
  const proof = signed(f, command, approvalId);
  const decision = applied(executeApprovalOwnerChange(f.writer, command.method === 'approvals.reject'
    ? { ...command, params: { ...command.params, proof } } : { ...command, params: { ...ids, proof } }, owner, control, lookup, now));
  return { approval, decision, lookup, live };
}

it('keeps a signed world approval on its original tool request when a new session opens in the same generation', () => {
  const f = fixture();
  try {
    f.post(global, 'first', office);
    const hot = f.open(ceo, global, office);
    f.accept(hot.frame);
    const { approval, decision, lookup, live } = requestDecision(f, global, hot, 'approve');
    f.write(tx => {
      const item = tx.readRow({ domain: 'owner-inbox.item', id: approval.itemId })?.value;
      expect(item).toMatchObject({ ...global, kind: 'approval', visibility: 'world', sourceRole: ceo, status: 'resolved' });
      expect(item).not.toHaveProperty('businessId');
      expect(recheckManagedApproval(tx, approval.approvalId, lookup, now())).toMatchObject({ ...global, request: live.binding.request });
    });
    f.finish(hot.frame);
    f.write(tx => f.configure(tx, ceo, global, '另一人设', 2));
    const reopened = f.write(tx => prepareRoleSession(f.db, tx, ceo, settingsFor(tx, ceo, { scope: global }), account, { resumeRefused: true }))!;
    expect(reopened.retiredSessionId).toBe(hot.round.sessionId);
    f.post(global, 'cold', office);
    const cold = f.open(ceo, global, office);
    expect(cold.round.sessionId).toBe(reopened.sessionId);
    expect(cold.round.sessionId).not.toBe(hot.round.sessionId);
    expect(cold.round.occupancyGeneration).toBe(hot.round.occupancyGeneration);
    const caller = f.write(tx => {
      expect(recheckManagedApproval(tx, approval.approvalId, lookup, now())).toMatchObject({ state: 'requestClosed' });
      const token = issueSessionToken({ ...global, role: ceo, execution: host, tree: cold.frame.tree,
        sessionId: cold.round.sessionId, occupancyGeneration: cold.round.occupancyGeneration });
      tx.apply(token.changes);
      return sessionCaller(tx.readRow({ domain: 'session.token', id: sessionDigest(token.secret) })!.value as SessionToken);
    });
    const result = consumeManagedAction(f.writer, { ...header, method: 'approvals.consume', commandId: 'consume',
      params: { approvalId: approval.approvalId, decisionId: decision.decisionId } }, caller, lookup, now);
    expect(result.receipt).toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED', location: 'approvals.source' } });
    expect(result.dispatch).toBeUndefined();
    expect(f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='approvals.consumption'").get()?.n).toBe(0);
    const card = f.write(tx => readApprovalCard(tx, { approvalId: approval.approvalId }, owner, lookup, now()));
    expect(card.action.binding.request).toEqual(live.binding.request);
    expect(card.decision?.decisionId).toBe(decision.decisionId);
  } finally { f.db.close(); }
});

it('delivers a signed rejection to a running Worker inside its checkout', () => {
  const f = fixture();
  const scope = business('a');
  const checkout = { ...repo, relativePath: 'worktrees/editor' };
  try {
    f.post(scope, 'start', checkout, editor);
    const worker = f.open(editor, scope, checkout);
    f.accept(worker.frame);
    const { decision } = requestDecision(f, scope, worker, 'reject');
    expect(decision.outcome).toBe('rejected');
    const row = f.db.prepare("SELECT event_json ->> '$.data.message.messageId' AS id FROM events WHERE event_json ->> '$.kind'='approvals.correction'").get()!;
    f.write(tx => {
      const message = tx.readRow({ domain: 'conversations.message', id: String(row.id) })!.value as Message;
      expect(message).toMatchObject({ ...scope, causeKind: 'action', causeId: decision.actionId, recipients: [editor] });
      expect(message).not.toHaveProperty('workspace');
      expect(dispatchWorkspace(tx, editor, { ...message, workspace: repo })).toBeUndefined();
      tx.apply(recordDelivery(tx, queuedDelivery(message, editor)));
      expect(takeInterventionMail(f.db, tx, worker.round, 'inRound')?.messageIds).toEqual([message.messageId]);
    });
  } finally { f.db.close(); }
});
