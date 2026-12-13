import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { issueSessionToken, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import type { SessionToken } from '@rawdesk/contracts/work';
import type { RoundTerminal } from '@rawdesk/contracts/driver';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { readBlindReply } from '@rawdesk/sqlite-store/group-read';
import { beginRoundReconnect, confirmRoundReconnect, consumeOpenPermit, dispatchWake, prepareDispatch,
  requireReconnectedReport, takeOpen } from '../../src/execution/dispatch.js';
import { invalidReportItemId, InvalidDriverReport } from '../../src/execution/ingest.js';
import { ingestInterventionReport, interruptHandler, recordMailSend, recordRoundFailure, takeHarnessMail } from '../../src/execution/intervene.js';
import { roundReportMessages, type RoundMessageContext } from '../../src/execution/round-messages.js';
import { worldCommit } from '../../src/runtime/writer-commands.js';
import { reconcileAction } from '../../src/execution/provider-requests.js';
import { prepareRoleSession, settingsFor } from '../../src/execution/role-input.js';
import { prepareMailWake, type WakeRequest } from '../../src/execution/wake.js';
import { account, ceo, world, editor, fixture, host, owner, repo, studio } from '../support/world.js';
import { header, link, running, scope } from '../support/role-commands.js';

function issuing() {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.post(scope, 'new', repo, editor);
  const request: WakeRequest = f.write(tx => {
    const roleInput = settingsFor(tx, editor, { scope, workspace: repo });
    const { sessionId, occupancyGeneration } = prepareRoleSession(f.db, tx, editor, roleInput, account, { hotReload: true })!;
    const round = { role: editor, sessionId, occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
    return { roleInput, round, tree: { launchId: sessionId, treeId: sessionId, treeGeneration: 1 }, workspace: repo, credentialRefs: [],
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
        basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } } };
  });
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  return { ...f, request, row };
}

it.each([
  ['non-JSON', true], ['invalid report', true], ['MCP publish failed', true],
  ['permit consumed and reply lost', true], ['MCP publish failed before permit use', false],
] as const)('reconciles the original reservation and records the reason after %s', async (fault, consumed) => {
  const f = issuing();
  const { request, request: { round, tree } } = f;
  const id = round.attemptId;
  let reason = '';
  const dispatch = f.write(tx => prepareDispatch(tx, prepareMailWake(f.db, tx, f.budget, request)!, link, 'build'))!;
  await expect(dispatchWake(dispatch, {
    open: async frame => {
      if (consumed) expect(f.write(tx => consumeOpenPermit(tx, f.budget, frame.permit))).toBe('consumed');
      if (fault === 'non-JSON') JSON.parse('unframed output');
      if (fault === 'invalid report') {
        const ingest = () => f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, tree, JSON.parse('{"kind":"driver.terminal"}')));
        expect(ingest).toThrow(InvalidDriverReport);
        ingest();
      }
      throw Error(fault);
    },
    unconfirmed: async failure => {
      reason = failure.reason;
      f.write(tx => recordRoundFailure(f.db, tx, failure));
    },
  })).rejects.toThrow();
  const notice = invalidReportItemId(id);
  expect(reason).toBeTruthy();
  if (consumed) {
    // An unrecorded local result is not the boss's to-do (boss 2026-12-09): no card, the reason is kept for diagnosis.
    expect(f.row('owner-inbox.item', notice)).toBeUndefined();
    expect(f.row('execution.lostRound', id)).toEqual({ reason, hostLost: false, invalidFormat: fault === 'non-JSON' || fault === 'invalid report' });
  } else {
    const reminder = JSON.stringify(['execution.unsent', editor.roleId]);
    expect(f.row('owner-inbox.item', notice)).toBeUndefined();
    expect(f.row('owner-inbox.systemDetails', reminder)).toMatchObject({ reason });
    expect(f.row('owner-inbox.item', reminder)).toMatchObject({
      kind: 'execution.unsent', status: 'open', sourceId: id, sourceRole: editor,
      body: 'editor 连续 1 次没能把消息发给 Agent，即将重试。',
    });
  }
  expect(f.row('budget.reservation', id)).toMatchObject({ state: consumed ? 'settled' : 'released', ...(consumed && { netMicros: 20 }) });
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: consumed ? 'needsReconciliation' : 'released' });
  expect(f.row('execution.mailInput', JSON.stringify(['new', editor.roleId]))?.attemptId).toBe(consumed ? id : null);
  expect(f.row('conversations.roundDelivery', JSON.stringify(['new', editor.roleId]))).toMatchObject(consumed
    ? { state: 'needsReconciliation' } : { state: 'queued', reasonCode: 'startFailed' });
  const result = execute(f.writer, { protocolMajor: 1, target: editor, method: 'actions.reconcile', commandId: 'check',
    params: { round, disposition: 'check', originalRequestId: id } }, owner, reconcileAction(f.db));
  expect(result).toMatchObject({ result: { round, state: consumed ? 'unknown' : 'notApplied' } });
});

it('releases an interrupt recorded before any host send in the same world transaction', () => {
  const f = issuing();
  const { round } = f.request;
  f.write(tx => prepareMailWake(f.db, tx, f.budget, f.request));
  expect(execute(f.writer, { protocolMajor: 1, target: editor, method: 'occupancy.interrupt', commandId: 'withdraw',
    params: { round } }, owner, interruptHandler)).toMatchObject({ result: { cancelState: 'withdrawnBeforeSend' } });
  expect(f.row('budget.reservation', round.attemptId)?.state).toBe('released');
  expect(f.row('execution.send', round.attemptId)).toBeUndefined();
  expect(f.open(editor, scope, repo).intent.messageIds).toEqual(['new']);
});

it.each(['ACCOUNT_LOGIN_REQUIRED', 'ACCOUNT_QUOTA_EXHAUSTED', 'VENDOR_ERROR'] as const)(
  'matches a reconnected terminal to the original attempt and preserves %s with its raw reason', code => {
    const f = running();
    const { round, target, frame: { permit, tree } } = f;
    const id = round.attemptId;
    f.write(tx => recordRoundFailure(f.db, tx, { attemptId: id, reason: 'driver disconnected' }));
    // No card for the boss; the recorded reason is the evidence for the unknown result.
    const notice = JSON.stringify(['execution.lostRound', id]);
    expect(f.row('owner-inbox.item', invalidReportItemId(id))).toBeUndefined();
    expect(f.check(id, 'check', { sourceRef: notice })).toMatchObject({ result: { state: 'unknown' } });
    expect(f.check(id, 'check', { sourceRef: 'unrelated' })).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    const { request } = f.write(tx => beginRoundReconnect(tx, id, 'new-engine'));
    const resumed = { local: host, peer: host, engineLaunchId: request.header.engineLaunchId, connectionGeneration: request.header.connectionGeneration };
    const previous = f.row('execution.send', id)!.identity as TreeIdentityReport;
    const identity = { ...previous, header: request.header, challenge: request.challenge, activeRound: round };
    f.write(tx => confirmRoundReconnect(tx, id, resumed, identity, { kind: 'driver.checkpoint', tree, header: request.header,
      challenge: request.challenge, driverLaunchId: f.session.driverLaunchId, positions: [],
      capabilities: { permissionReply: false, formReply: false, interrupt: false, intervene: false, stopSubagent: false, accountProbe: false, accountIdentityAnchor: false },
      liveRound: { consumptionId: permit.consumptionId, target, pendingRequests: [] } }));
    const terminal: RoundTerminal = { kind: 'driver.terminal', header: { ...request.header, requestId: 'end' }, target, state: 'failed', sourceRef: 'vendor/end',
      error: { code, evidenceLevel: 'direct', vendorReason: 'provider-specific original reason', vendorRequestId: 'vendor/request' } };
    f.write(tx => {
      requireReconnectedReport(tx, id, resumed, tree, terminal);
      ingestInterventionReport(f.db, tx, f.budget, resumed, tree, terminal);
    });
    expect(f.check(id)).toMatchObject({ result: { state: 'confirmed', sourceRef: 'vendor/end', round } });
    expect(f.row('owner-inbox.item', invalidReportItemId(id))).toBeUndefined();
    expect(f.row('budget.reservation', id)).toMatchObject({ state: 'settled', netMicros: 20 });
    const itemId = JSON.stringify(code === 'VENDOR_ERROR' ? ['execution.' + code, id] : ['execution.' + code, 'account', permit.binding.accountRef]);
    const failure = f.row('owner-inbox.item', itemId);
    expect(failure).toMatchObject({ kind: 'execution.' + code, sourceId: terminal.sourceRef });
    expect(failure?.body).not.toContain(terminal.error!.vendorReason);
    expect(f.row('owner-inbox.systemDetails', itemId)).toMatchObject(terminal.error!);
    expect(f.row('execution.report', JSON.stringify([id, 'end']))).toMatchObject({ header: terminal.header, fact: { error: terminal.error } });
    expect(() => f.write(tx => ingestInterventionReport(f.db, tx, f.budget, resumed, tree,
      { ...terminal, state: 'completed', header: { ...terminal.header, requestId: 'different' } }))).toThrow();
  });

it('preserves unknown external effects on explicit abandonment and attributes a late tool result to the old attempt', () => {
  const f = running();
  const { round, target } = f;
  const id = round.attemptId;
  f.report({ kind: 'driver.formPending', header: header('ask-form'), session: f.session, target, vendorRequestId: 'pending-form',
    parameterDigest: 'fields', fields: [{ kind: 'secret', fieldId: 'token', label: 'token' }], sourceRef: 'raw/form' });
  const formItem = JSON.stringify(['execution.formPending', JSON.stringify([id, 'pending-form'])]);
  expect(f.row('owner-inbox.item', formItem)?.status).toBe('open');
  f.write(tx => recordRoundFailure(f.db, tx, { attemptId: id, reason: 'no terminal evidence' }));
  expect(f.check('unrelated', 'abandon')).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
  expect(f.check(id, 'abandon', { sourceRef: 'owner/abandon' })).toMatchObject({ result: { state: 'abandoned', sourceRef: 'owner/abandon' } });
  expect(f.check(id)).toMatchObject({ result: { state: 'abandoned' } });
  expect(f.row('owner-inbox.item', formItem)?.status).toBe('resolved');
  expect(f.row('execution.reconciliation', JSON.stringify([id, id, null]))).toMatchObject({ externalEffect: { state: 'unknown' } });
  f.write(tx => recordRoundFailure(f.db, tx, { attemptId: id, reason: 'late failure on old connection' }));
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'terminated' });
  expect(f.row('occupancy.attempt', id)?.terminalSourceId).toBeUndefined();
  expect(f.row('wakeups.mail', editor.roleId)?.status).toBe('idle');
  f.post(scope, 'next', repo, editor);
  const next = f.open(editor, scope, repo);
  f.accept(next.frame);
  f.report({ kind: 'driver.toolResult', target, toolCallId: 'old', body: 'late tool', sourceRef: 'old/output', header: header('late') });
  f.report({ kind: 'driver.terminal', target, state: 'interrupted', sourceRef: 'old/end', header: header('end') });
  expect(f.check(id)).toMatchObject({ result: { state: 'confirmed', sourceRef: 'old/end' } });
  expect(f.row('execution.finalEvidence', JSON.stringify([id, 'result', 'old/output', 'old']))).toMatchObject({ round, body: 'late tool' });
  expect(f.row('occupancy.attempt', next.round.attemptId)).toMatchObject({ state: 'inRound', binding: { round: next.round } });
  expect(f.row('occupancy.current', editor.roleId)?.attemptId).toBe(next.round.attemptId);
});

// #18 keeps a group-triggered reply in the reporting role's owner conversation.
it('finishes the group-triggered round without delivering its report to group members', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const reviewer = { ...world, roleId: 'reviewer' };
  f.write(tx => f.configure(tx, reviewer, scope, '审稿', 1));
  const handlers = groupHandlers({ readBlindReply: (...args) => readBlindReply(f.db, ...args), trustedOwner: who => who === owner });
  const member = (role: typeof editor) => ({ ...world, kind: 'role', subjectId: role.roleId });
  const members = [editor, ceo, reviewer].map(member);
  const command = { target: world, protocolMajor: 1, params: {} };
  const conversationId = 'production';
  expect(execute(f.writer, { ...command, method: 'conversation.open', commandId: 'open',
    params: { conversationId, members } }, owner, handlers['conversation.open']).status).toBe('applied');
  expect(execute(f.writer, { ...command, method: 'conversation.send', commandId: 'ask',
    params: { kind: 'post', body: 'Review', conversationId, messageId: 'ask', mentions: [editor] } },
    { ...owner, principal: 'role', subjectId: reviewer.roleId }, handlers['conversation.send']).status).toBe('received');
  const { round, frame } = f.open(editor, scope, studio);
  f.accept(frame);
  expect(execute(f.writer, { ...command, method: 'conversation.setMembers', commandId: 'leave', expectedVersion: 1,
    params: { conversationId, members: [editor, reviewer].map(member) } }, owner, handlers['conversation.setMembers']).status).toBe('applied');
  f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link, frame.tree, { kind: 'driver.terminal', header: header('final'),
    target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 }, sourceRef: 'raw/final', state: 'completed', finalText: 'Reviewed' }));
  const replyId = JSON.stringify([round.attemptId, 'reply', 'raw/final', null]);
  f.write(tx => {
    expect(tx.readRow({ domain: 'execution.finalEvidence', id: replyId })?.value).toMatchObject({ conversationId: 'owner/editor', causeId: 'ask', body: 'Reviewed' });
    for (const role of [ceo, reviewer]) {
      expect(tx.readRow({ domain: 'conversations.delivery', id: JSON.stringify([replyId, role.roleId]) })).toBeUndefined();
      expect(tx.readRow({ domain: 'wakeups.mail', id: role.roleId })).toBeUndefined();
    }
  });
});

it('lets an authenticated world role abandon the failed attempt and wake the next unread workspace', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.post(scope, 'repo-letter', repo, editor);
  f.post(scope, 'studio-letter', studio, editor);
  const { round, frame } = f.open(editor, scope, repo);
  f.accept(frame);
  const status = () => f.write(tx => tx.readRow({ domain: 'wakeups.mail', id: editor.roleId })?.value.status);
  expect(status()).toBe('inRound');
  const caller = f.write(tx => {
    const token = issueSessionToken({ ...scope, role: editor, execution: host, tree: frame.tree, sessionId: round.sessionId,
      occupancyGeneration: round.occupancyGeneration });
    tx.apply(token.changes);
    return sessionCaller(tx.readRow({ domain: 'session.token', id: sessionDigest(token.secret) })!.value as SessionToken);
  });
  f.write(tx => recordRoundFailure(f.db, tx, { attemptId: round.attemptId, reason: 'host gone' }));
  const request = { protocolMajor: 1, target: editor, method: 'actions.reconcile', commandId: 'role-abandon',
    params: { round, disposition: 'abandon', originalRequestId: round.attemptId } };
  expect(execute(f.writer, { ...request, commandId: 'foreign' }, sessionCaller({ ...caller.session,
    role: { ...caller.session.role, worldId: 'other' } }), reconcileAction(f.db))).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(execute(f.writer, request, caller, reconcileAction(f.db))).toMatchObject({ result: { state: 'abandoned', round } });
  expect(status()).toBe('pending');
  expect(f.open(editor, scope, studio).intent.messageIds).toEqual(['studio-letter']);
  expect(execute(f.writer, { ...request, commandId: 'old-duplicate' }, caller, reconcileAction(f.db))).toMatchObject({ result: { state: 'abandoned' } });
  expect(status()).toBe('inRound');
});

it.each(['driver', 'host'] as const)('keeps late %s acceptance on the failed or abandoned attempt until consumption', via => {
  const f = running();
  const batches = ['failed', 'abandoned'].map(phase => {
    f.post(scope, phase, repo, editor);
    return { phase, frame: f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))! };
  });
  f.write(tx => recordRoundFailure(f.db, tx, { attemptId: f.round.attemptId, reason: 'lost' }));
  for (const { phase, frame } of batches) {
    const batch = frame.originalRequestId;
    expect(f.check(batch)).toMatchObject({ result: { state: 'unknown' } });
    if (phase === 'abandoned') expect(f.check(f.round.attemptId, 'abandon')).toMatchObject({ result: { state: 'abandoned' } });
    const source = via + '/accept/' + phase;
    if (via === 'driver') f.report({ kind: 'driver.accepted', header: header(phase), target: f.target,
      vendorRequestId: batch, messageIds: [phase], evidenceRef: source });
    else {
      f.write(tx => recordMailSend(tx, frame, { state: 'vendorAccepted', sourceRef: source }));
      expect(() => f.write(tx => recordMailSend(tx, frame, { state: 'notSent', sourceRef: 'later' }))).toThrow('Conflicting mail send receipt');
    }
    expect(f.row('conversations.roundDelivery', JSON.stringify([phase, editor.roleId]))).toMatchObject({
      round: f.round, state: 'needsReconciliation', evidenceRef: source });
    expect(f.check(batch)).toMatchObject({ result: { state: 'unknown', sourceRef: source } });
    f.report({ kind: 'driver.consumed', header: header('consume/' + phase), target: f.target, vendorRequestId: batch,
      messageIds: [phase], evidenceRef: 'vendor/consume/' + phase });
    expect(f.check(batch)).toMatchObject({ result: { state: 'confirmed', sourceRef: 'vendor/consume/' + phase } });
  }
});

it('finishes the original live control once and acknowledges its terminal replay after the next round opens', async () => {
  const f = running();
  const terminal: RoundTerminal = { kind: 'driver.terminal', header: header('old-end'), target: f.target,
    state: 'completed', sourceRef: 'raw/old-end' };
  const controls = { attemptId: f.round.attemptId, drive: () => undefined };
  const liveControls = new Map([[editor.roleId, controls]]);
  let sealed = 0, finished = 0;
  const context = { db: f.db, budget: f.budget, role: editor, link, intent: f.intent, handshaken: true, terminalHandled: false,
    writer: { relinquished: false }, liveControls, controls, committed: { postMessage() {} }, commit: worldCommit(f.writer, world, owner),
    async sealArchive() { sealed++; }, finishRound() { finished++; } } as unknown as RoundMessageContext;
  const message = { id: 'report', method: 'report', params: terminal };
  const first = await roundReportMessages.report!(context, message);
  expect(liveControls.has(editor.roleId)).toBe(false);
  expect(await roundReportMessages.report!(context, message)).toEqual(first);
  f.post(scope, 'next', repo, editor);
  const next = f.open(editor, scope, repo);
  f.accept(next.frame);
  const newer = { ...controls, attemptId: next.round.attemptId };
  liveControls.set(editor.roleId, newer);
  for (const replay of [context, { ...context, terminalHandled: false }, { ...context, terminalHandled: false, intent: next.intent, controls: newer }]) {
    expect(await roundReportMessages.report!(replay, message)).toEqual(first);
    expect(liveControls.get(editor.roleId)).toBe(newer);
  }
  liveControls.clear();
  expect(await roundReportMessages.report!({ ...context, terminalHandled: false }, message)).toEqual(first);
  expect([sealed, finished]).toEqual([1, 1]);
  await expect(roundReportMessages.report!(context, { ...message, params: { ...terminal, sourceRef: 'conflicting' } })).rejects.toThrow(InvalidDriverReport);
});
