import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { operations as base, type CommandEnvelope, type Message, type RecipientReceipt, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { operations as approval } from '@rawdesk/contracts/approval/operations';
import { getValidator as validateApproval } from '@rawdesk/contracts/approval/validate';
import { operations as intervention } from '@rawdesk/contracts/intervention/operations';
import { getValidator as validateIntervention } from '@rawdesk/contracts/intervention/validate';
import { operations as original } from '@rawdesk/contracts/original/operations';
import { getValidator as validateOriginal } from '@rawdesk/contracts/original/validate';
import { operations as ownerOps } from '@rawdesk/contracts/owner/operations';
import { operations as roundOps } from '@rawdesk/contracts/round/operations';
import { operations as work } from '@rawdesk/contracts/work/operations';
import type { WorkerView } from '@rawdesk/contracts/work';
import { getValidator as validateWork } from '@rawdesk/contracts/work/validate';
import type { ApprovalPending, RoundTerminal } from '@rawdesk/contracts/driver';
import type { OriginalSource } from '@rawdesk/contracts/round';
import { sessionOperations, type ApprovalInboxItem, type ApprovalPort, type AssignmentPort, type InterventionPort,
  type ManagedAction, type WorkRequest, type WorkRows } from '@rawdesk/command-runtime/work-ports';
import type { RoundRows } from '@rawdesk/command-runtime/round-ports';
import type { AuthenticatedCaller, DomainChanges, TransactionReader } from '@rawdesk/command-runtime/ports';
import { openWorldDatabase, worldSchemaVersion } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';

const holder = { deviceId: 'desk', instanceId: 'dev' };
const world = { ...holder, worldId: 'studio' };
const execution = { deviceId: 'runner', instanceId: 'dev' };
const parent = { ...world, roleId: 'leader' };
const worker = { ...world, roleId: 'worker-2' };
const round = { role: worker, occupancyGeneration: 3, sessionId: 'session-2', roundId: 'round-4', attemptId: 'attempt-5' };
const placement = { role: worker, occupancyGeneration: round.occupancyGeneration };
const roleCaller: AuthenticatedCaller = { source: execution, principal: 'role', subjectId: worker.roleId, sourceGeneration: 3 };
const ownerCaller: AuthenticatedCaller = { source: holder, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const roleAuthor: Message['sender'] = { ...world, kind: 'role', subjectId: roleCaller.subjectId };
const ownerAuthor: Message['sender'] = { ...world, kind: 'owner', subjectId: ownerCaller.subjectId };
const workspace = { ownerDeviceId: execution.deviceId, rootId: 'repo', relativePath: '.' };

const nodeScope = { scope: 'node', worldId: world.worldId, scopeId: 'engineering' } as const;
const assignment: WorkRows['assignments.assignment'] = {
  assignmentId: 'work-7', ...nodeScope, dispatchCommandId: 'dispatch-1', workspace,
  origin: { role: parent, conversationId: 'owner/leader', messageId: 'dispatch-letter' },
};
const claim: WorkRows['assignments.claim'] = {
  assignmentId: assignment.assignmentId, commandId: 'claim-2', claimant: placement, claimVersion: 2,
};
const artifact = {
  ref: { holder: execution, artifactId: 'change', version: 2, digest: 'c'.repeat(64) },
  assignmentId: assignment.assignmentId, worktreeId: 'checkout-2', commit: '1'.repeat(40),
  contentRef: 'blob-2', byteLength: 37, tests: [{ command: 'pnpm test', result: 'passed' }],
  pullRequest: { repository: 'studio/app', number: 12 },
} satisfies WorkRows['artifacts.version'];
const parameters = { head: artifact.commit };
const mergeTarget = { kind: 'pullRequestMerge', pullRequest: artifact.pullRequest,
  targetBranch: 'main', headSha: artifact.commit, strategy: 'squash' } as const;
const callback: ApprovalPending = {
  kind: 'driver.approvalPending', header: { protocolMajor: 1, sender: execution, receiver: holder,
    engineLaunchId: 'engine-1', connectionGeneration: 2, requestId: 'frame-3' },
  target: { round, vendorSessionId: 'vendor-session', vendorConnectionGeneration: 1, vendorRoundId: 'vendor-round' },
  vendorRequestId: 'vendor-request', toolCallId: 'call-6',
  parameterDigest: canonicalDigest({ tool: 'git.merge', input: parameters }), sourceRef: 'vendor-session/vendor-request',
};
const actionSource: OriginalSource = {
  sourceId: 'action-source', commandId: 'tool-command', holder, round, settingsVersion: 'worker-settings-4',
  ...nodeScope, causeId: assignment.assignmentId, originalRef: callback.sourceRef,
};
const deliver: WorkRequest<'assignments.deliver'> = {
  method: 'assignments.deliver', protocolMajor: 1, commandId: 'deliver-4', target: worker,
  params: { assignmentId: assignment.assignmentId, claimVersion: claim.claimVersion, messageId: 'delivery-letter',
    body: '提交和测试结果在附件里。', artifacts: [artifact.ref] },
};
const mail: CommandEnvelope<'conversation.send'> = {
  method: 'conversation.send', protocolMajor: 1, commandId: 'correct-5', target: world,
  params: { conversationId: 'owner/worker-2', messageId: 'correction-letter', body: '保留现有入口。',
    recipients: [parent, worker], causeId: actionSource.sourceId, workspace },
};
const request = {
  method: 'approvals.request', protocolMajor: 1, commandId: 'ask-6', target: world,
  params: { actionId: 'action-8', operation: 'git.merge', parameters, target: mergeTarget },
} satisfies WorkRequest<'approvals.request'>;

type FixtureRows = WorkRows & Pick<RoundRows, 'budget.limit' | 'owner-inbox.item' | 'owner.challenge' | 'owner.decision'> & {
  'conversations.message': Message;
  'conversations.delivery': RecipientReceipt;
};
function put<D extends keyof FixtureRows>(domain: D, id: string, value: FixtureRows[D], version = 1) {
  return { ref: { domain, id }, next: { version, value } };
}

// Typed consumers stand in for the three later handlers. Each returns ordinary
// domain changes, which the test applies through the real world writer.
const deliverSample: AssignmentPort['deliver'] = (tx, command, dispatch, won, sender, initiator, versions) => {
  const { messageId, body } = command.params;
  const letter = mailboxSample(tx, { method: 'conversation.send', protocolMajor: command.protocolMajor,
    commandId: command.commandId, target: tx.world, params: { conversationId: dispatch.origin.conversationId,
      messageId, body, workspace: dispatch.workspace, recipients: [dispatch.origin.role], causeId: dispatch.assignmentId } }, initiator);
  const result = {
    deliveryId: 'delivery/' + command.commandId, assignmentId: dispatch.assignmentId,
    ...(won && { claimVersion: command.params.claimVersion ?? won.claimVersion }), commandId: command.commandId, sender,
    initiator: letter.message.sender, mail: { ...dispatch.origin, messageId },
    artifacts: versions.map(version => version.ref),
  };
  return { result, changes: { rows: [...letter.rows, put('assignments.delivery', result.deliveryId, result)] } };
};
const correctSample: InterventionPort['correct'] = (_tx, message, delivery, originalAction) => {
  const { recipient: role, messageId } = delivery;
  const result = { commandId: message.commandId, message: { role, conversationId: message.conversationId, messageId }, originalAction };
  return { result, changes: { rows: [put('conversations.correction', messageId, result)] } };
};
const approvalSample: ApprovalPort['request'] = (_tx, action, item) => {
  const result = { approvalId: 'approval-9', actionId: action.binding.actionId, itemId: item.itemId, state: 'pending' as const };
  return { result, changes: { rows: [put('approvals.action', result.actionId, action), put('approvals.approval', result.approvalId, result)] } };
};

function canonicalDigest(value: unknown) {
  const json = JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : item);
  return createHash('sha256').update(json).digest('hex');
}

function mailboxSample(tx: TransactionReader, command: typeof mail, sender: Message['sender']) {
  const message: Message = { ...command.params, ...nodeScope, commandId: command.commandId, sender, commitSequence: tx.commitSequence, memberVersion: 1 };
  const deliveries: RecipientReceipt[] = message.recipients.map(recipient => ({
    recipient, messageId: message.messageId, commitSequence: message.commitSequence, memberVersion: message.memberVersion, status: 'pending',
  }));
  const rows = [put('conversations.message', message.messageId, message), ...deliveries.map(delivery =>
    put('conversations.delivery', JSON.stringify([delivery.messageId, delivery.recipient.roleId]), delivery))];
  return { message, deliveries, rows };
}

function fixtureWriter(db: ReturnType<typeof openWorldDatabase>) {
  const writer = worldTransactions(db, world);
  return (command: WireCommandEnvelope, caller: AuthenticatedCaller, changes: (tx: TransactionReader) => DomainChanges) =>
    writer.commit(command, caller, tx => {
      tx.apply(changes(tx));
      return { commandId: command.commandId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
}

it('carries the original assignment, action and live request into all three handlers and the migrated rows', () => {
  const db = openWorldDatabase({ world, path: ':memory:' });
  try {
    const commit = fixtureWriter(db);
    const versionRef = artifact.ref;
    const versionKey = JSON.stringify([versionRef.holder.deviceId, versionRef.holder.instanceId, versionRef.artifactId, versionRef.version]);
    commit(deliver, roleCaller, tx => {
      const delivery = deliverSample(tx, deliver, assignment, claim, { ...placement, round }, roleAuthor, [artifact]);
      return { rows: [put('assignments.assignment', assignment.assignmentId, assignment, claim.claimVersion),
        put('assignments.claim', assignment.assignmentId, claim), put('artifacts.version', versionKey, artifact),
        ...delivery.changes.rows!] };
    });
    commit(mail, ownerCaller, tx => {
      const { message, deliveries, rows } = mailboxSample(tx, mail, ownerAuthor);
      const receipt = deliveries.find(delivery => delivery.recipient.roleId === actionSource.round.role.roleId);
      if (!receipt) throw new Error('Missing the original role’s delivery');
      const correction = correctSample(tx, message, receipt, actionSource);
      return { rows: [...rows, ...correction.changes.rows!] };
    });
    const toOwner: typeof mail = { ...mail, commandId: 'reply-to-owner', params: {
      ...mail.params, recipients: [], messageId: 'owner-letter', body: '已收到。' } };
    commit(toOwner, roleCaller, tx => {
      const { deliveries, rows } = mailboxSample(tx, toOwner, roleAuthor);
      expect(deliveries).toEqual([]);
      return { rows };
    });
    const binding: ManagedAction['binding'] = {
      actionId: request.params.actionId, operation: request.params.operation, originalAction: actionSource, execution,
      mailbox: { role: worker, conversationId: mail.params.conversationId, messageId: 'approval-letter' },
      ...nodeScope, parameterDigest: callback.parameterDigest, grantVersion: 3, ruleVersion: 1,
      expiresAtMs: 2000, target: mergeTarget,
      request: { kind: 'vendor', target: callback.target, toolCallId: callback.toolCallId, vendorRequestId: callback.vendorRequestId },
    };
    const action = { binding, bindingDigest: canonicalDigest(binding), coverage: [] };
    const record: WorkRows['memory.original'] = { ...actionSource, kind: 'action', recordId: 'record-8',
      ...nodeScope, role: worker, author: roleAuthor,
      occurredAtMs: 900, body: JSON.stringify(parameters) };
    const item: ApprovalInboxItem = {
      itemId: 'inbox-10', kind: 'approval', visibility: 'node', ...nodeScope, status: 'open',
      sourceId: binding.actionId, sourceRole: binding.mailbox.role, conversationId: binding.mailbox.conversationId, body: '申请合并',
    };
    commit(request, roleCaller, tx => {
      const letter = mailboxSample(tx, { ...mail, commandId: request.commandId, params: { ...mail.params,
        messageId: binding.mailbox.messageId, conversationId: binding.mailbox.conversationId, body: item.body,
        recipients: [binding.mailbox.role], causeId: binding.actionId } }, roleAuthor);
      return { rows: [...letter.rows, put('memory.original', record.recordId, record), put('owner-inbox.item', item.itemId, item),
        ...approvalSample(tx, action, item).changes.rows!] };
    });

    const fetch = db.prepare('SELECT value_json FROM current_rows WHERE domain = ? AND id = ?');
    const read = <D extends keyof FixtureRows>(domain: D, id: string): FixtureRows[D] =>
      JSON.parse(String(fetch.get(domain, id)?.value_json));
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(worldSchemaVersion);
    const delivery = read('assignments.delivery', 'delivery/' + deliver.commandId);
    expect(delivery).toMatchObject({ assignmentId: assignment.assignmentId, claimVersion: 2, mail: {
      role: parent, conversationId: assignment.origin.conversationId, messageId: deliver.params.messageId }, artifacts: [versionRef] });
    expect(validateWork(work['assignments.deliver'].result)(delivery)).toBe(true);
    expect(delivery.sender.round).toEqual(round);
    expect(delivery.initiator).toEqual(read('conversations.message', delivery.mail.messageId).sender);
    expect(read('artifacts.version', versionKey).commit).toBe(request.params.target.headSha);
    const correction = read('conversations.correction', mail.params.messageId);
    expect(correction.message.role).toEqual(worker);
    expect(read('conversations.message', toOwner.params.messageId).recipients).toEqual([]);
    expect(fetch.get('conversations.correction', toOwner.params.messageId)).toBeUndefined();
    const ownerLetter = { ...correction.message, messageId: toOwner.params.messageId };
    expect(() => commit(toOwner, roleCaller, () => ({ rows: [put('conversations.correction', ownerLetter.messageId, {
      ...correction, commandId: toOwner.commandId, message: ownerLetter,
    })] }))).toThrow('intervention does not match a role mailbox delivery');
    expect(() => commit(mail, ownerCaller, () => ({ rows: [put('conversations.correction', mail.params.messageId, {
      ...correction, message: { ...correction.message, role: parent },
    })] }))).toThrow('intervention does not match a role mailbox delivery');
    const approvalRow = read('approvals.approval', 'approval-9');
    const saved = read('approvals.action', approvalRow.actionId).binding;
    const approvalLetter = read('conversations.message', saved.mailbox.messageId);
    const approvalSequence = db.prepare("SELECT commit_sequence FROM current_rows WHERE domain = 'approvals.approval' AND id = ?")
      .get(approvalRow.approvalId)?.commit_sequence;
    expect(approvalLetter).toMatchObject({ conversationId: saved.mailbox.conversationId, recipients: [saved.mailbox.role],
      causeId: saved.actionId, commandId: request.commandId, commitSequence: approvalSequence });
    expect(approvalRow.itemId).toBe('inbox-10');
    expect(read('owner-inbox.item', approvalRow.itemId).sourceId).toBe(saved.actionId);
    expect(correction.originalAction).toEqual(actionSource);
    expect(saved.originalAction).toEqual(correction.originalAction);
    const archived = read('memory.original', record.recordId);
    expect(validateOriginal('#/definitions/OriginalRecord')(archived)).toBe(true);
    expect(archived.originalRef).toBe(callback.sourceRef);
    expect(archived).toMatchObject(saved.originalAction);
    expect(saved.target).toEqual(request.params.target);
    expect(saved.request).toEqual({ kind: 'vendor', target: callback.target,
      vendorRequestId: callback.vendorRequestId, toolCallId: callback.toolCallId });
    expect(validateApproval('#/definitions/ActionBinding')(saved)).toBe(true);

    expect(() => commit({ ...deliver, commandId: 'other-claim' }, roleCaller, () => ({ rows: [put('assignments.claim', claim.assignmentId, {
      ...claim, claimant: { ...placement, role: parent },
    })] }))).toThrow('work evidence already recorded');
    const duplicate: ManagedAction['binding'] = { ...binding, actionId: 'another-action', request: {
      kind: 'vendor', target: callback.target, vendorRequestId: callback.vendorRequestId, toolCallId: 'another-call',
    } };
    expect(() => commit({ ...request, commandId: 'other-request' }, roleCaller, () => ({ rows: [
      put('approvals.action', duplicate.actionId, { ...action, binding: duplicate, bindingDigest: canonicalDigest(duplicate) }),
    ] }))).toThrow(/work_vendor_action/);

    // Fixed owner evidence exercises the v2 -> v3 reference; presence verification
    // remains on the trusted control. The approval is still at version 1 here.
    const decideParams = { approvalId: approvalRow.approvalId, actionId: saved.actionId, bindingDigest: action.bindingDigest };
    const unsigned = { method: 'approvals.approve', target: world, params: decideParams, expectedVersion: 1 } as const;
    const challenge = { challengeId: 'challenge-1', controlId: 'owner-ui', world, expiresAtMs: 1800, request: {
      targetId: approvalRow.approvalId, targetVersion: 1, operation: unsigned.method, operationDigest: canonicalDigest(unsigned),
    } };
    const approve: WorkRequest<'approvals.approve'> = { ...unsigned, protocolMajor: 1, commandId: 'approve-1',
      params: { ...decideParams, proof: { challenge, signature: 'fixture' } } };
    const owner = { ...challenge.request, challengeId: challenge.challengeId, controlId: challenge.controlId,
      decisionId: 'decision-1', commandId: approve.commandId, decidedAtMs: 1000 };
    const decision = { approvalId: approvalRow.approvalId, actionId: saved.actionId, decisionId: owner.decisionId,
      outcome: 'approved' } as const;

    // A budget decision can be valid owner evidence in the same database.
    // Its target, operation and version authorize only the limit change.
    const limit: RoundRows['budget.limit'] = { scope: { kind: 'node', scopeId: nodeScope.scopeId, currency: 'USD' }, limit: 2500 };
    const limitKey = JSON.stringify([limit.scope.kind, limit.scope.scopeId, null]);
    const setLimit = { method: 'budget.setLimit', target: world, expectedVersion: 0, params: { limit } };
    const limitChallenge = { ...challenge, challengeId: 'limit-challenge', request: { operation: setLimit.method,
      targetId: 'budget.limit:node:' + nodeScope.scopeId, targetVersion: setLimit.expectedVersion, operationDigest: canonicalDigest(setLimit) } };
    const limitDecision = { ...owner, ...limitChallenge.request, commandId: 'set-limit', challengeId: limitChallenge.challengeId,
      decisionId: 'limit-decision' };
    commit({ ...setLimit, protocolMajor: 1, commandId: limitDecision.commandId, params: {
      limit, proof: { challenge: limitChallenge, signature: 'fixture' },
    } }, ownerCaller, () => ({ rows: [put('owner.challenge', limitChallenge.challengeId, limitChallenge),
      put('owner.decision', limitDecision.decisionId, limitDecision), put('budget.limit', limitKey, limit, setLimit.expectedVersion + 1)] }));
    expect(read('budget.limit', limitKey)).toEqual(limit);
    expect(() => commit(approve, ownerCaller, () => ({ rows: [put('approvals.decision', limitDecision.decisionId,
      { ...decision, decisionId: limitDecision.decisionId })] }))).toThrow('approval decision does not match owner evidence');

    commit(approve, ownerCaller, () => ({ rows: [put('owner.challenge', challenge.challengeId, challenge),
      put('owner.decision', owner.decisionId, owner), put('approvals.decision', owner.decisionId, decision),
      put('approvals.approval', approvalRow.approvalId, { ...approvalRow, state: 'approved' }, 2)] }));
    const use: WorkRows['approvals.consumption'] = { approvalId: decision.approvalId, decisionId: decision.decisionId,
      actionId: decision.actionId, consumptionId: 'use-1', commandId: 'execute-1', consumedAtMs: 1200, dispatchState: 'possiblySent' };
    const consume = (value: typeof use) => commit({ ...request, commandId: value.commandId }, roleCaller,
      () => ({ rows: [put('approvals.consumption', value.consumptionId, value)] }));
    consume(use);
    expect(() => consume({ ...use, consumptionId: 'use-2', commandId: 'execute-2' })).toThrow(/UNIQUE/);
    expect(read('approvals.consumption', use.consumptionId)).toEqual(use);
  } finally { db.close(); }
});

it('delivers before a claim, from another role, and after the claimant’s generation changes', () => {
  const db = openWorldDatabase({ world, path: ':memory:' });
  try {
    const commit = fixtureWriter(db);
    const dispatch: WorkRequest<'assignments.dispatch'> = { method: 'assignments.dispatch', protocolMajor: 1,
      commandId: assignment.dispatchCommandId, target: parent, params: { conversationId: assignment.origin.conversationId,
        messageId: assignment.origin.messageId, body: '交办', workspace } };
    commit(dispatch, ownerCaller, () => ({ rows: [put('assignments.assignment', assignment.assignmentId, assignment)] }));
    const direct: typeof deliver = { ...deliver, commandId: 'owner-delivery', params: { assignmentId: assignment.assignmentId,
      messageId: 'direct-mail', body: '老板直接交货', artifacts: [] } };
    const rework: WorkRequest<'assignments.returnForRework'> = { method: 'assignments.returnForRework', protocolMajor: 1,
      commandId: 'rework', target: parent, params: { assignmentId: assignment.assignmentId, messageId: 'rework-mail', body: '请补充说明' } };
    const validate = validateWork();
    for (const command of [direct, rework]) {
      expect(validate(command)).toBe(true);
      expect(validate({ ...command, expectedVersion: 1 })).toBe(true);
    }
    function submit(command: typeof deliver, generation: number, caller: AuthenticatedCaller, won?: typeof claim) {
      const sender = { role: command.target, occupancyGeneration: generation };
      const initiator: Message['sender'] = { ...world, kind: caller.principal, subjectId: caller.subjectId };
      commit(command, caller, tx => deliverSample(tx, command, assignment, won, sender, initiator, []).changes);
    }
    submit(direct, placement.occupancyGeneration, ownerCaller);
    const take: WorkRequest<'assignments.claim'> = { method: 'assignments.claim', protocolMajor: 1, commandId: claim.commandId,
      expectedVersion: 1, target: worker, params: { assignmentId: assignment.assignmentId } };
    expect(validateWork(work['assignments.claim'].result)(claim)).toBe(true);
    commit(take, ownerCaller, () => ({ rows: [put('assignments.assignment', assignment.assignmentId, assignment, claim.claimVersion),
      put('assignments.claim', assignment.assignmentId, claim)] }));

    const byParent: typeof deliver = { ...direct, commandId: 'parent-delivery', target: parent,
      params: { ...direct.params, messageId: 'parent-mail', claimVersion: claim.claimVersion } };
    submit(byParent, placement.occupancyGeneration, { ...roleCaller, subjectId: parent.roleId }, claim);
    const next: typeof deliver = { ...direct, commandId: 'next-generation', params: { ...byParent.params, messageId: 'next-mail' } };
    submit(next, placement.occupancyGeneration + 1, { ...roleCaller, sourceGeneration: placement.occupancyGeneration + 1 }, claim);

    const rows = db.prepare("SELECT value_json FROM current_rows WHERE domain = 'assignments.delivery' ORDER BY commit_sequence").all();
    const deliveries = rows.map(row => JSON.parse(String(row.value_json)) as WorkRows['assignments.delivery']);
    expect(deliveries.map(d => [d.sender, d.claimVersion, d.initiator.kind, d.initiator.subjectId])).toEqual([
      [placement, undefined, 'owner', ownerCaller.subjectId],
      [{ role: parent, occupancyGeneration: placement.occupancyGeneration }, claim.claimVersion, 'role', parent.roleId],
      [{ role: worker, occupancyGeneration: placement.occupancyGeneration + 1 }, claim.claimVersion, 'role', worker.roleId],
    ]);
    const validateDelivery = validateWork(work['assignments.deliver'].result);
    expect(validateDelivery({ ...deliveries[0], sender: { ...placement, round } })).toBe(false);
    for (const d of deliveries) {
      expect(validateDelivery(d)).toBe(true);
      const message = db.prepare("SELECT value_json FROM current_rows WHERE domain = 'conversations.message' AND id = ?").get(d.mail.messageId);
      expect(JSON.parse(String(message?.value_json))).toMatchObject({ sender: d.initiator, conversationId: assignment.origin.conversationId });
      expect(d.mail.role).toEqual(assignment.origin.role);
    }
    const stale: typeof deliver = { ...direct, commandId: 'stale', params: { ...direct.params, messageId: 'stale-mail', claimVersion: 9 } };
    expect(() => submit(stale, placement.occupancyGeneration, ownerCaller, claim)).toThrow('delivery references a missing claim version');
  } finally { db.close(); }
});

it('preserves the classified terminal evidence for the original interrupted round', () => {
  const terminal = { kind: 'driver.terminal', header: callback.header, target: callback.target, state: 'failed',
    sourceRef: 'vendor-session/end', error: { code: 'VENDOR_ERROR', evidenceLevel: 'direct',
      vendorReason: 'tool execution failed', vendorRequestId: callback.vendorRequestId } } satisfies RoundTerminal;
  const end = { state: terminal.state, sourceRef: terminal.sourceRef, error: terminal.error };
  const receipt: WorkRows['occupancy.interrupt'] = { commandId: 'interrupt', round, cancelState: 'unconfirmed', terminal: end };
  const validate = validateIntervention(intervention['occupancy.interrupt'].result);
  expect(validate(receipt)).toBe(true);
  const db = openWorldDatabase({ world, path: ':memory:' });
  try {
    const commit = fixtureWriter(db);
    const interrupt: WorkRequest<'occupancy.interrupt'> = { method: 'occupancy.interrupt', protocolMajor: 1,
      commandId: receipt.commandId, target: worker, params: { round } };
    commit(interrupt, ownerCaller, () => ({ rows: [put('occupancy.interrupt', round.attemptId, receipt)] }));
    const row = db.prepare("SELECT value_json FROM current_rows WHERE domain = 'occupancy.interrupt' AND id = ?").get(round.attemptId);
    expect(JSON.parse(String(row?.value_json)).terminal).toEqual(end);
  } finally { db.close(); }
});

it('exposes the generation needed to close a worker before its first round', () => {
  const view = { worker: { role: worker, version: 1, ...nodeScope, commandId: 'spawn', initiatorRole: parent, baseRoleId: parent.roleId, archived: false },
    displayName: '工程岗', conversationId: mail.params.conversationId, occupancy: { role: worker, paused: false, commitSequence: 4 },
    occupancyGeneration: 1 } satisfies WorkerView;
  const validate = validateWork('#/definitions/WorkerView');
  const { occupancyGeneration, ...withoutGeneration } = view;
  expect(validate(view)).toBe(true);
  expect(validate(withoutGeneration)).toBe(false);
  expect(validate({ ...withoutGeneration, worker: { ...view.worker, archived: true } })).toBe(true);
  const close: WorkRequest<'occupancy.close'> = { protocolMajor: 1, commandId: 'close-new-worker', method: 'occupancy.close',
    target: view.worker.role, expectedVersion: view.worker.version, params: { occupancyGeneration } };
  expect(validateWork()(close)).toBe(true);
});

it('lists only installed ordinary operations through both generated session mappings', () => {
  const catalog = { ...base, ...roundOps, ...ownerOps, ...work, ...original, ...intervention, ...approval };
  const installed = new Set<keyof typeof catalog>(['assignments.deliver', 'conversation.send', 'occupancy.interrupt',
    'workspaces.createWorktree', 'approvals.request', 'approvals.read', 'approvals.approve', 'approvals.reject',
    'approvals.setRules', 'approvals.readRules', 'budget.read', 'budget.setLimit', 'privacy.setGrant', 'privacy.listGrants']);
  const entries = sessionOperations(catalog, method => installed.has(method));
  expect(entries.map(entry => entry.method).sort()).toEqual([
    'approvals.read', 'approvals.request', 'assignments.deliver', 'budget.read', 'conversation.send', 'occupancy.interrupt', 'workspaces.createWorktree',
  ]);
  expect(entries.find(entry => entry.method === 'workspaces.createWorktree')).toMatchObject({
    cli: ['workspaces', 'create-worktree'], mcp: 'workspaces_create_worktree',
  });
  expect(sessionOperations(catalog, () => false)).toEqual([]);
  for (const method of ['approvals.approve', 'approvals.reject', 'approvals.setRules'] as const) {
    expect(approval[method]).toMatchObject({ callers: ['trustedOwner'], cli: null, mcp: null });
  }
});
