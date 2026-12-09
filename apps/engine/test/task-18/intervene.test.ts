import { failureNotice } from '../../src/execution/failure-notice.js';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { CommandEnvelope } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import type { TreeControlEvidence } from '@rawdesk/contracts/intervention';
import { getValidator as interventionValidator } from '@rawdesk/contracts/intervention/validate';
import type { OriginalSource } from '@rawdesk/contracts/round';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailHandlers } from '../../src/server.js';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { dispatchIntervention, finishTreeControl, ingestControlResponse, ingestInterventionReport, interruptHandler, interruptUnconfirmed, interventionAssembly, interventionMailHandler,
  mailUnconfirmed, recordTreeControl, takeInterrupt, takeInterventionMail } from '../../src/execution/intervene.js';
import { prepareMailWake, put } from '../../src/execution/wake.js';
import { readWorldView } from '../../src/runtime/world-views.js';

const local = { deviceId: 'desk', instanceId: 'test' };
const world = { ...local, worldId: 'studio' };
const role = { ...world, roleId: 'worker' };
const owner: AuthenticatedCaller = { source: local, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const leader: AuthenticatedCaller = { ...owner, principal: 'role', subjectId: 'leader' };
const workspace = { ownerDeviceId: 'desk', rootId: 'repo', relativePath: '.' };
const round = { role, occupancyGeneration: 1, sessionId: 'session', attemptId: 'attempt', roundId: 'round' };
const tree = { treeId: 'tree', launchId: 'launch', treeGeneration: 1 };
const target = { round, vendorSessionId: 'vendor', vendorConnectionGeneration: 1 };
const link = { local, peer: local, engineLaunchId: 'engine', connectionGeneration: 1 };
const header = (requestId: string) => ({ sender: local, receiver: local, protocolMajor: 1,
  requestId, engineLaunchId: 'engine', connectionGeneration: 1 });
const challenge = { kind: 'tree.challenge' as const, challenge: 'nonce', tree, header: header('verify') };
const budget = createBudgetPort();
const validRequest = interventionValidator();
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'task18-'));
  const options = { world, path: join(dir, 'world.sqlite') };
  const db = openWorldDatabase({ ...options, testSkipFullfsync: true });
  const writer = worldTransactions(db, world);
  const reader = startWorldReader(options);
  cleanup.push(async () => { await reader.close(); db.close(); rmSync(dir, { recursive: true }); });
  const read = (domain: string, id: string) => {
    const row = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
    return row && JSON.parse(String(row.value_json));
  };
  const wire = { protocolMajor: 1, method: 'occupancy.interrupt', target: role, commandId: 'internal', params: { round } };
  function write<T>(fn: (tx: WriteTransaction) => T): T {
    let result: T;
    writer.commit(wire, owner, tx => {
      result = fn(tx);
      return { commandId: 'internal', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return result!;
  }
  const send = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../presets', import.meta.url)), world)('conversation.send'));
  function mail(id: string, caller = owner, causeId?: string) {
    const request: CommandEnvelope<'conversation.send'> = { protocolMajor: 1, method: 'conversation.send', target: world,
      commandId: 'send/' + id, params: { conversationId: caller.principal + '/worker', messageId: id,
        workspace, body: id + ' 原话。\n第二行', recipients: [role], ...(causeId && { causeId }) } };
    const receipt = execute(writer, request, caller, send);
    expect(receipt.status).toBe('received');
    if ('error' in receipt) throw new Error(receipt.error.code);
    return receipt.commitSequence;
  }
  const cancel = (id: string) => execute(writer, { ...wire, commandId: id }, owner, interruptHandler);
  const report = (frame: Parameters<typeof ingestInterventionReport>[5]) =>
    write(tx => ingestInterventionReport(db, tx, budget, link, tree, frame, 10));
  const ready = () => report({ kind: 'driver.cancelReady', header: header('ready'), target, evidenceRef: 'registered' });
  const take = () => write(tx => takeInterrupt(tx, round, link));
  const batch = (mode: 'inRound' | 'nextRound' = 'inRound') => write(tx => takeInterventionMail(db, tx, round, mode));
  async function query(method: string, lookup: string | { conversationId: string }, targetRole = role) {
    const signal = new AbortController().signal;
    const request = { ...wire, method, target: targetRole, params: typeof lookup === 'string' ? { commandId: lookup } : lookup };
    expect(validRequest(request)).toBe(true);
    // The public delivery view is read in one world transaction, as the engine's world reader does.
    if (method === 'conversation.deliveryStatus') return write(tx => readWorldView(db, tx, { request, caller: owner, trustedOwner: true }));
    const stream = interventionAssembly.readers![method]!(request,
      { caller: owner, signal, world: () => ({ changed: signal, read: q => reader.request(q ?? {}) }) });
    for await (const result of stream) return result;
  }
  write(tx => {
    put(tx, { domain: 'organization.world', id: world.worldId }, { office: workspace });
    const bizRoots = { preferredRoot: workspace, roots: [{ kind: 'folder', workspace }] };
    put(tx, { domain: 'organization.node', id: 'biz' }, {
      roots: bizRoots,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'biz' }, roots: bizRoots } },
    });
    put(tx, { domain: 'organization.role', id: role.roleId }, { address: role, scope: 'node', worldId: world.worldId, scopeId: 'biz' });
    tx.apply(assignOccupant(tx, role, { execution: local, sessionId: round.sessionId, driverVersion: 'sdk', settingsVersion: 'settings',
      grantVersion: 0, relationVersion: 1, ruleVersion: 1, accountConfigVersion: 'cfg', accountRef: 'account',
      scope: 'node', worldId: world.worldId, scopeId: 'biz', model: 'model', accountWindowIds: ['week'] }, 0));
  });
  mail('first');
  function prepare(selected: D.RoundRef, intentId: string) {
    return write(tx => prepareMailWake(db, tx, budget, { round: selected, tree, workspace, credentialRefs: [], estimate: { intentId,
      currency: 'USD', estimatedMicros: 700, windows: [{ windowId: 'week', reservedBps: 25 }],
      basis: { kind: 'estimated', sourceRef: 'estimate', observedAtMs: 1 } } }));
  }
  prepare(round, 'wake');
  function open(selected = round) {
    const frame = write(tx => takeOpen(tx, selected.attemptId, link, challenge, 'build'))!;
    const vendor = { ...target, round: selected };
    write(tx => {
      consumeOpenPermit(tx, budget, frame.permit);
      confirmTree(tx, selected.attemptId, link, { kind: 'tree.identity', tree, header: header('verify'),
        challenge: 'nonce', bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
        proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
    });
    report({ kind: 'driver.roundOpenedV2', header: header('open/' + selected.attemptId), target: vendor, openRequestId: frame.header.requestId,
      session: { tree, driverLaunchId: 'host', vendorInstanceId: 'vendor' }, sourceRef: 'open/' + selected.attemptId,
      runtime: { execution: local, driverId: 'claude', platform: process.platform, authMode: 'subscription',
        accountRef: frame.permit.binding.accountRef, accountConfigVersion: frame.permit.binding.accountConfigVersion,
        actualDriverVersion: frame.permit.binding.driverVersion, configurationDigest: 'cfg' },
      workspaceIdentity: { workspace, fileId: 'file', volumeId: 'vol' }, actualModel: 'model' });
    report({ kind: 'driver.consumed', header: header(selected.attemptId + '/echo'), target: vendor,
      messageIds: frame.inputs.flatMap(i => 'messageId' in i ? [i.messageId] : []) as [string, ...string[]],
      vendorRequestId: 'open/' + selected.attemptId, evidenceRef: selected.attemptId + '/echo' });
  }
  function releasedEvents() {
    return db.prepare("SELECT event_json FROM events WHERE event_json ->> '$.kind'='budget.released'").all()
      .map(row => JSON.parse(String(row.event_json)));
  }
  return { db, writer, write, read, releasedEvents, mail, cancel, report, ready, take, batch, open, prepare, query };
}

it('lists in-flight legacy letters at their original membership version and queues only those that wake the recipient', async () => {
  const f = fixture();
  const chat = { conversationId: 'owner/worker' };
  const other = { ...world, roleId: 'other' };
  f.write(tx => put(tx, { domain: 'organization.role', id: other.roleId }, { address: other }));
  const send = mailHandlers(fileURLToPath(new URL('../../../../presets', import.meta.url)), world)('conversation.send');
  function legacy(messageId: string, recipients = [role], mentions?: typeof recipients) {
    const request: CommandEnvelope<'conversation.send'> = { method: 'conversation.send', target: world,
      protocolMajor: 1, commandId: messageId, params: { ...chat, messageId, workspace, body: messageId, recipients,
        ...(mentions && { mentions }) } };
    expect(execute(f.writer, request, owner, send).status).toBe('received');
  }
  legacy('consumed');
  legacy('received');
  for (const status of ['consumed', 'received']) {
    const ref = { domain: 'conversations.delivery', id: JSON.stringify([status, role.roleId]) };
    f.write(tx => put(tx, ref, { ...tx.readRow(ref)!.value, status, commitSequence: tx.commitSequence }));
  }
  legacy('direct');
  legacy('group-unmentioned', [role, other], [other]);
  legacy('group-mentioned', [role], [role]);
  f.open(); // The first letter's recorded round evidence is newer than the legacy mail.
  expect(await f.query('conversation.deliveryStatus', chat)).toMatchObject({ messages: [
    { commandId: 'send/first', state: 'consumed' }, { commandId: 'received', state: 'queued' },
    { commandId: 'direct', state: 'queued' }, { commandId: 'group-unmentioned', state: 'nextRound' },
    { commandId: 'group-mentioned', state: 'queued' },
  ] });
  expect(await f.query('conversation.deliveryStatus', 'group-unmentioned')).toMatchObject({ messages: [{ state: 'nextRound' }] });
});

it('keeps an open offer out of the queue and tags dispatch, delivery and rework mail with the assignment', async () => {
  const f = fixture();
  const unused = (): never => { throw new Error('Unexpected assignment service'); };
  const handlers = assignmentHandlers({ settingsFor: unused, artifacts: { registered: unused }, sessions: { revoke: unused } });
  const chat = { conversationId: 'public-offers' };
  function command(method: keyof typeof handlers, params: Record<string, unknown>, expectedVersion?: number) {
    const receipt = execute(f.writer, { method, params, protocolMajor: 1, target: role, commandId: method,
      ...(expectedVersion !== undefined && { expectedVersion }) }, owner, handlers[method]);
    expect(receipt.status).toBe('applied');
  }
  command('assignments.dispatch', { ...chat, messageId: 'offer', body: 'open offer', workspace });
  const offer = f.read('conversations.message', 'offer');
  expect(offer).toMatchObject({ causeKind: 'assignment', causeId: expect.any(String) });
  expect(f.read('conversations.delivery', JSON.stringify(['offer', role.roleId])).status).toBe('pending');
  expect(await f.query('conversation.deliveryStatus', chat)).toMatchObject({ messages: [] });
  const assignmentId: string = offer.causeId;
  command('assignments.claim', { assignmentId }, 1);
  command('assignments.deliver', { assignmentId, claimVersion: 2, messageId: 'delivery', body: 'done', artifacts: [] });
  command('assignments.returnForRework', { assignmentId, messageId: 'rework', body: 'revise' });
  for (const id of ['delivery', 'rework'])
    expect(f.read('conversations.message', id)).toMatchObject({ causeKind: 'assignment', causeId: assignmentId });
  expect(await f.query('conversation.deliveryStatus', chat)).toMatchObject({ messages: [
    { message: { messageId: 'delivery' }, state: 'queued' }, { message: { messageId: 'rework' }, state: 'queued' },
  ] });
});

it('retains individual evidence across a missing receipt, a later consumed letter and a late echo', async () => {
  const f = fixture();
  f.open();
  const consumed = (...ids: string[]) =>
    ids.map(id => f.read('conversations.delivery', JSON.stringify([id, role.roleId]))?.status === 'consumed');
  const action: OriginalSource = { sourceId: 'tool/action', commandId: 'first', causeId: 'first', originalRef: 'wire/action',
    scope: 'node', worldId: world.worldId, scopeId: 'biz', holder: local, round, settingsVersion: 'settings' };
  f.write(tx => {
    put(tx, { domain: 'memory.roundSource', id: action.sourceId }, action);
    put(tx, { domain: 'execution.finalEvidence', id: action.sourceId }, { ...action, kind: 'action' });
  });
  f.mail('superior', leader);
  f.mail('owner', owner, action.sourceId);
  let first!: NonNullable<ReturnType<typeof f.batch>>;
  await expect(dispatchIntervention(async () => f.batch(), async batch => {
    first = batch;
    throw new Error('lost reply');
  }, async batch => f.write(tx => mailUnconfirmed(tx, batch.promptId)))).rejects.toThrow('lost reply');
  // #18 normalizes a role sender's legacy conversation hint.
  expect(first.inputs).toEqual([
    { messageId: 'superior', body: 'superior 原话。\n第二行', conversationId: 'direct/["leader","worker"]',
      sender: { ...world, kind: 'role', subjectId: 'leader' } },
    { messageId: 'owner', body: 'owner 原话。\n第二行', conversationId: 'owner/worker',
      sender: { ...world, kind: 'owner', subjectId: 'owner' } },
  ]);
  expect(f.batch()).toBeUndefined();
  expect(await f.query('conversation.deliveryStatus', 'send/owner')).toMatchObject({
    messages: [{ state: 'needsReconciliation', round }], corrections: [{ commandId: 'send/owner', originalAction: action }],
  });
  expect(f.read('conversations.message', 'owner')).toMatchObject({ body: 'owner 原话。\n第二行',
    causeId: action.sourceId, causeKind: 'correction' });
  f.mail('later');
  const second = f.batch()!;
  const echo = (batch: typeof first, accepted = false): D.InputConsumed | D.VendorAccepted => ({
    kind: accepted ? 'driver.accepted' : 'driver.consumed', target, header: header(batch.promptId + '/' + accepted),
    messageIds: batch.messageIds, vendorRequestId: batch.promptId, evidenceRef: 'echo/' + batch.promptId,
  });
  f.report(echo(second));
  f.report(echo(first, true));
  expect(consumed('superior', 'owner', 'later')).toEqual([false, false, true]);
  expect(await f.query('conversation.deliveryStatus', 'send/superior')).toMatchObject({ messages: [{ state: 'vendorAccepted' }] });
  const ack = f.report(echo(first));
  expect(f.report(echo(first))).toEqual(ack);
  expect(consumed('superior', 'owner', 'later')).toEqual([true, true, true]);
  expect(await f.query('conversation.deliveryStatus', 'send/owner')).toMatchObject({ messages: [{ state: 'consumed', round }] });
  f.mail('next');
  expect(f.batch('nextRound')).toBeUndefined();
  expect(await f.query('conversation.deliveryStatus', 'send/next')).toMatchObject({ messages: [{ state: 'nextRound' }] });
  const chat = { conversationId: 'owner/worker' };
  expect(await f.query('conversation.deliveryStatus', chat)).toMatchObject({
    messages: [
      { commandId: 'send/first', state: 'consumed' }, { commandId: 'send/owner', state: 'consumed' },
      { commandId: 'send/later', state: 'consumed' }, { commandId: 'send/next', state: 'nextRound' },
    ],
    corrections: [{ commandId: 'send/owner', originalAction: action }], position: { filter: chat },
  });
  expect(await f.query('conversation.deliveryStatus', chat, { ...role, roleId: 'other' }))
    .toMatchObject({ messages: [], corrections: [] });
  expect(f.read('execution.mailInput', JSON.stringify(['next', role.roleId]))).toBeUndefined();
});

it('sends once at cancelReady and retains an independent terminal before a late cancel reply', async () => {
  const f = fixture();
  f.open();
  f.cancel('cancel');
  expect(f.take()).toBeUndefined();
  f.ready();
  const command = f.take()!;
  expect(command.target).toEqual(target);
  f.cancel('also-cancel');
  expect(f.take()).toBeUndefined();
  f.write(tx => interruptUnconfirmed(tx, command));
  expect(await f.query('occupancy.interruptStatus', 'cancel')).toMatchObject({ cancelState: 'unconfirmed' });
  f.report({ kind: 'driver.terminal', target, header: header('terminal'), sourceRef: 'natural', state: 'completed', finalText: '完成' });
  // #18: a late natural completion keeps the reply on its own round.
  expect(f.read('execution.finalEvidence', JSON.stringify([round.attemptId, 'reply', 'natural', null])))
    .toMatchObject({ conversationId: 'owner/' + role.roleId, causeId: 'first', body: '完成' });
  const next = { ...round, attemptId: 'next-attempt', roundId: 'next-round' };
  f.mail('follow-up');
  f.prepare(next, 'next-wake');
  f.open(next);
  const response: D.ControlResponse = { kind: 'driver.controlResponse', header: header('reply'), subtype: 'success',
    vendorRequestId: command.header.requestId, vendorSessionId: target.vendorSessionId, vendorConnectionGeneration: 1, sourceSequence: 42 };
  f.write(tx => ingestControlResponse(f.db, tx, budget, link, tree, next.attemptId, { ...response, vendorRequestId: 'initialize' }));
  expect(await f.query('occupancy.interruptStatus', 'cancel')).toMatchObject({ cancelState: 'unconfirmed' });
  f.write(tx => ingestControlResponse(f.db, tx, budget, link, tree, next.attemptId, response));
  const expected = { commandId: 'cancel', cancelState: 'vendorAcknowledged', round, terminal: { state: 'completed', sourceRef: 'natural' },
    replyRef: JSON.stringify([tree.launchId, 'rawOutput', 42, command.header.requestId]) };
  expect(await f.query('occupancy.interruptStatus', 'cancel')).toEqual(expected);
  expect(await f.query('occupancy.interruptStatus', 'also-cancel')).toEqual(expected);
  expect(f.take()).toBeUndefined();
  expect(f.read('execution.cancelSend', next.attemptId)).toBeUndefined();
  expect(f.read('occupancy.attempt', next.attemptId)).toMatchObject({ state: 'inRound', binding: { round: next } });
});

it('joins a late OS receipt to its committed terminal by the original command and round', async () => {
  const f = fixture();
  f.open();
  f.ready();
  f.cancel('client-stop');
  const sent = f.take()!;
  expect(sent.header.requestId).toBe('client-stop');
  f.report({ kind: 'driver.terminal', target, header: header('end'), state: 'interrupted', sourceRef: 'vendor/end' });
  const evidence: TreeControlEvidence = { receipt: { kind: 'tree.controlReceipt', header: sent.header, round, tree,
    outcome: 'osAcknowledged', persisted: false }, controlMs: 1, awaitingVendor: { round, positions: [] } };
  expect(() => f.write(tx => recordTreeControl(tx, { ...evidence, receipt: { ...evidence.receipt, header: header('another') } })))
    .toThrow('original interrupt');
  const stored = finishTreeControl(evidence, entry => f.write(tx => recordTreeControl(tx, entry)));
  expect(stored.commitMs).toBeGreaterThan(0);
  expect(stored.receipt.persisted).toBe(true);
  f.write(tx => interruptUnconfirmed(tx, sent)); // Transport to the caller closed after the writer committed.
  expect(await f.query('occupancy.interruptStatus', 'client-stop')).toEqual({ round, commandId: 'client-stop', cancelState: 'sent',
    terminal: { state: 'interrupted', sourceRef: 'vendor/end' },
    treeControl: stored });
  expect(f.take()).toBeUndefined();
});

it('withdraws the unopened attempt and only its budget holds in the interrupt transaction', async () => {
  const f = fixture();
  f.cancel('withdraw');
  expect(await f.query('occupancy.interruptStatus', 'withdraw')).toEqual({ commandId: 'withdraw', round, cancelState: 'withdrawnBeforeSend' });
  f.cancel('withdraw-again');
  expect(f.read('budget.reservation', 'wake')).not.toHaveProperty('rejectedRequestId');
  expect(f.read('budget.reservation', 'wake').state).toBe('released');
  expect(f.releasedEvents()).toMatchObject([{ commandId: 'withdraw', causeId: 'wake',
    data: { attemptId: round.attemptId, dispatch: 'notSent' } }]);
  expect(f.read('occupancy.attempt', round.attemptId).state).toBe('released');
  expect(f.write(tx => takeOpen(tx, round.attemptId, link, challenge, 'build'))).toBeUndefined();
  expect(f.read('execution.mailInput', JSON.stringify(['first', role.roleId])).attemptId).toBeNull();
  expect(await f.query('conversation.deliveryStatus', 'send/first')).toMatchObject({ messages: [{ state: 'nextRound' }] });
  for (const key of [['node', 'biz', null], ['world', 'studio', null], ['accountWindow', 'account', 'week']])
    expect(f.read('budget.ledger', JSON.stringify(key))).toMatchObject({ used: 0, reserved: 0 });
  const next = { ...round, attemptId: 'retry-attempt', roundId: 'retry-round' };
  expect(f.prepare(next, 'retry-wake')?.messageIds).toEqual(['first']);
  f.open(next);
  expect(await f.query('conversation.deliveryStatus', 'send/first')).toMatchObject({ messages: [{ state: 'consumed', round: next }] });
});

it('resolves a waiting interrupt from the matched notSent open rejection', async () => {
  const f = fixture();
  const open = f.write(tx => takeOpen(tx, round.attemptId, link, challenge, 'build'))!;
  f.cancel('during-open');
  const refusal: D.OpenRoundRejected = { kind: 'driver.openRejected', header: header(open.header.requestId),
    attemptId: round.attemptId, permitId: open.permit.permitId, dispatch: 'notSent', error: {
      code: 'WRITE_CONFLICT', correlationId: 'rejection', location: 'open', retry: 'reconcileFirst',
    } };
  const ack = f.report(refusal);
  expect(f.report(refusal)).toEqual(ack);
  expect(f.read('budget.reservation', 'wake')).toMatchObject({ state: 'released', rejectedRequestId: refusal.header.requestId });
  expect(f.releasedEvents()).toMatchObject([{ commandId: 'wake', causeId: refusal.header.requestId,
    data: { attemptId: round.attemptId, dispatch: 'notSent', error: refusal.error } }]);
  for (const key of [['node', 'biz', null], ['world', 'studio', null], ['accountWindow', 'account', 'week']])
    expect(f.read('budget.ledger', JSON.stringify(key))).toMatchObject({ used: 0, reserved: 0 });
  expect(await f.query('occupancy.interruptStatus', 'during-open')).toEqual({
    round, commandId: 'during-open', cancelState: 'withdrawnBeforeSend', replyRef: JSON.stringify([round.attemptId, open.header.requestId]),
  });
  expect(f.take()).toBeUndefined();
});


it('writes an update failure as system mail without adding the runtime as a member', () => {
  const { write, read } = fixture();
  const mail = mailHandlers(fileURLToPath(new URL('../../../../presets', import.meta.url)), world);
  const before = read('conversations.membership', 'owner/worker');
  write(tx => failureNotice(tx, mail, owner, 'update-1', role, 'failure-1', '更新失败，已退回。'));
  expect(read('conversations.message', 'failure-1')).toMatchObject({
    sender: { ...world, kind: 'system', subjectId: 'runtime' }, causeId: 'update-1', body: '更新失败，已退回。',
  });
  expect(read('conversations.membership', 'owner/worker')).toEqual(before);
  expect(read('owner-inbox.item', 'failure-1').kind).toBe('runtime.failed');
});
