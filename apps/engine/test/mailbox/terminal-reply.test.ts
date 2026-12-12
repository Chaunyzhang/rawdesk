import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import type { AuthenticatedCaller, RowRef, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { RoundRef } from '@rawdesk/contracts/driver';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { ingestInterventionReport, interventionMailHandler, takeInterventionMail } from '../../src/execution/intervene.js';
import { deliveryRef, prepareMailWake, put, roleWorkspace } from '../../src/execution/wake.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { mailHandlers } from '../../src/server.js';
import { borrowDiskWorldDb, drainDbPools } from '../support/db-pool.js';

afterAll(() => { drainDbPools(); });

const local = { deviceId: 'desk', instanceId: 'test' };
const world = { ...local, worldId: 'studio' };
const pm = { ...world, roleId: 'pm' };
const worker = { ...world, roleId: 'worker' };
const owner: AuthenticatedCaller = { source: local, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const asRole = (role: RoleAddress): AuthenticatedCaller => ({ ...owner, principal: 'role', subjectId: role.roleId });
const workspace = { ownerDeviceId: 'desk', rootId: 'repo', relativePath: '.' };
const conversationId = 'owner/pm';
const link = { local, peer: local, engineLaunchId: 'engine', connectionGeneration: 1 };
const header = (requestId: string) => ({ sender: local, receiver: local, protocolMajor: 1,
  requestId, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration });
const makeRound = (role: RoleAddress, id: string): RoundRef => ({
  role, occupancyGeneration: 1, sessionId: role.roleId, attemptId: id, roundId: id,
});
const vendorTarget = (round: RoundRef) => ({ round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 });
const messageRef = (id: string) => ({ domain: 'conversations.message', id });

function fixture() {
  const { path, db, release } = borrowDiskWorldDb('terminal-reply:' + world.worldId, world, 'world.sqlite', [], false);
  const options = { world, path, testSkipSync: true as const };
  const writer = worldTransactions(db, world);
  const reader = startWorldReader(options);
  onTestFinished(async () => {
    await reader.close();
    release();
  });
  const budget = createBudgetPort();
  function write<T>(run: (tx: WriteTransaction) => T): T {
    let result: T;
    writer.commit({ method: 'execution.test', commandId: 'internal', protocolMajor: 1, target: world, params: {} }, owner, tx => {
      result = run(tx);
      return { commandId: 'internal', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return result!;
  }
  const read = (ref: RowRef) => write(tx => tx.readRow(ref));
  async function messages(role: RoleAddress, conversationId?: string) {
    const snapshot = await reader.request({ mailbox: { roleId: role.roleId, ...(conversationId && { conversationId }) } });
    return snapshot.conversationSnapshot!.entries.filter(e => e.kind === 'message').map(e => e.value);
  }
  // The public delivery view, read in one transaction.
  async function deliveryStatus(role: RoleAddress, conversationId: string) {
    return write(tx => readWorldView(db, tx, { request: { method: 'conversation.deliveryStatus', target: role, protocolMajor: 1,
      commandId: 'delivery-status', params: { conversationId } }, caller: owner, trustedOwner: true }));
  }
  const send = interventionMailHandler(mailHandlers(world)('conversation.send'));
  function sendMail(messageId: string, recipient: RoleAddress, caller = owner, conversation = conversationId) {
    const receipt = execute(writer, { method: 'conversation.send', target: world,
      protocolMajor: 1, commandId: 'send/' + messageId, params: { messageId, conversationId: conversation, workspace,
        body: messageId, recipients: [recipient], mentions: [recipient] } }, caller, send);
    expect(receipt.status).toBe('received');
  }
  const treeFor = (round: RoundRef) => ({ treeId: round.role.roleId, launchId: round.role.roleId, treeGeneration: 1 });
  function prepare(round: RoundRef) {
    return write(tx => prepareMailWake(db, tx, budget, { round, tree: treeFor(round), workspace: roleWorkspace(db, tx, round.role, { scope: 'node', worldId: world.worldId, scopeId: 'biz' }), credentialRefs: [],
      estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 700, windows: [],
        basis: { kind: 'estimated', sourceRef: 'estimate', observedAtMs: 1 } } }));
  }
  function open(round: RoundRef) {
    const tree = treeFor(round);
    const challenge = { kind: 'tree.challenge' as const, challenge: 'nonce', tree, header: header('verify') };
    const frame = write(tx => takeOpen(tx, round.attemptId, link, challenge, 'build'))!;
    write(tx => {
      consumeOpenPermit(tx, budget, frame.permit);
      confirmTree(tx, round.attemptId, link, { kind: 'tree.identity', tree, header: header('verify'),
        challenge: 'nonce', bootId: 'boot', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 22, parentPid: 21, processGroupId: 21, startedAtUnixMicros: 2 },
        proxy: { pid: 21, parentPid: 1, processGroupId: 21, startedAtUnixMicros: 1 } });
      ingestInterventionReport(db, tx, budget, link, tree, {
        kind: 'driver.consumed', header: header('consumed'), target: vendorTarget(round),
        messageIds: frame.inputs.flatMap(input => 'messageId' in input ? [input.messageId] : []) as [string, ...string[]],
        vendorRequestId: 'open/' + round.attemptId, evidenceRef: 'echo' });
    });
  }
  function finish(round: RoundRef, body: string) {
    write(tx => ingestInterventionReport(db, tx, budget, link, treeFor(round), {
      kind: 'driver.terminal', header: header('terminal'), target: vendorTarget(round),
      sourceRef: 'terminal-source', state: 'completed', finalText: body,
    }));
    return JSON.stringify([round.attemptId, 'reply', 'terminal-source', null]);
  }
  write(tx => {
    put(tx, { domain: 'organization.world', id: world.worldId }, { office: workspace });
    const bizRoots = { preferredRoot: workspace, roots: [{ kind: 'folder', workspace }] };
    put(tx, { domain: 'organization.node', id: 'biz' }, {
      roots: bizRoots,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'biz' }, roots: bizRoots } },
    });
    for (const role of [pm, worker]) {
      put(tx, { domain: 'organization.role', id: role.roleId }, { address: role });
      tx.apply(assignOccupant(tx, role, { execution: local, sessionId: role.roleId, driverVersion: 'sdk', settingsVersion: 'settings',
        grantVersion: 0, relationVersion: 1, ruleVersion: 1, accountConfigVersion: 'cfg', accountRef: 'account',
        scope: 'node', worldId: world.worldId, scopeId: 'biz', model: 'model', accountWindowIds: [] }, 0));
    }
  });
  function startPm() {
    sendMail('owner-start', pm);
    const start = makeRound(pm, 'pm-1');
    expect(prepare(start)?.messageIds).toEqual(['owner-start']);
    open(start);
    return start;
  }
  function workerReply() {
    const unused = (): never => { throw new Error('Unexpected assignment service'); };
    const dispatch = assignmentHandlers({ settingsFor: unused, artifacts: { registered: unused }, sessions: { revoke: unused } });
    expect(execute(writer, { method: 'assignments.dispatch', target: pm, protocolMajor: 1, commandId: 'assign',
      params: { messageId: 'dispatch', conversationId, workspace, body: '请执行派单。', offeredTo: worker } },
    asRole(pm), dispatch['assignments.dispatch']).status).toBe('applied');

    const workerRound = makeRound(worker, 'worker-1');
    const intent = prepare(workerRound)!;
    expect(intent.messageIds).toEqual(['dispatch']);
    open(workerRound);
    return { messageId: finish(workerRound, '派单已处理。'), conversationId: intent.conversationId };
  }
  function consumeIntervention(round: RoundRef, messageId: string) {
    const batch = write(tx => takeInterventionMail(db, tx, round, 'inRound'))!;
    expect(batch.messageIds).toEqual([messageId]);
    write(tx => ingestInterventionReport(db, tx, budget, link, treeFor(round), {
      kind: 'driver.consumed', header: header(batch.promptId), target: batch.target,
      messageIds: batch.messageIds, vendorRequestId: batch.promptId, evidenceRef: 'intervention-echo',
    }));
  }
  const session = (round: RoundRef) => ({ ...asRole(round.role), session: { role: round.role, tree: treeFor(round) } });
  function card(round: RoundRef) {
    const inbox = inboxHandlers({ trustedOwner: caller => caller.principal === 'owner', canReadSource: () => true });
    return execute(writer, { method: 'inbox.ask', target: round.role, protocolMajor: 1, commandId: 'question',
      params: { itemId: 'choose', messageId: 'card', conversationId, body: '是否上线？',
        recipient: { ...world, kind: 'owner', subjectId: 'owner' } } }, session(round), inbox['inbox.ask']);
  }
  const questions = () => write(tx => readWorldView(db, tx, { request: { method: 'inbox.list', target: world,
    protocolMajor: 1, commandId: 'inbox', params: {} }, caller: owner, trustedOwner: true }));
  function interrupt(round: RoundRef) {
    write(tx => ingestInterventionReport(db, tx, budget, link, treeFor(round), {
      kind: 'driver.terminal', header: header('interrupt'), target: vendorTarget(round), sourceRef: 'stop', state: 'interrupted',
    }));
  }
  return { read, messages, deliveryStatus, sendMail, startPm, workerReply, prepare, open, finish, consumeIntervention,
    card, questions, interrupt };
}

it('keeps a question out of the inbox until the interrupted round stops without an answer', () => {
  const engine = fixture();
  const round = engine.startPm();
  expect(engine.card(round)).toMatchObject({ status: 'applied', result: { round, questionState: 'held' } });
  expect(engine.questions()).toMatchObject({ items: [] });
  engine.interrupt(round);
  expect(engine.questions()).toMatchObject({ items: [{ round, status: 'resolved', questionState: 'stopped' }] });
});

// Desktop #18: final reports stay in the reporting role's owner conversation.
it('keeps the wake cause and delivers only the explicit Worker letter', async () => {
  const f = fixture();
  const ownerReply = f.finish(f.startPm(), '已收到老板的要求。');
  const reply = (id: string) => f.read({ domain: 'execution.finalEvidence', id })?.value;
  expect(reply(ownerReply)).toMatchObject({ conversationId, body: '已收到老板的要求。', causeId: 'owner-start', round: { role: pm } });
  const pmWake = f.read(mailWakeupRef(pm));
  const { messageId: workerReply, conversationId: workerChat } = f.workerReply();
  expect(workerChat).not.toBe(conversationId);
  expect(f.read(mailWakeupRef(pm))).toEqual(pmWake);
  const next = makeRound(pm, 'pm-2');
  expect(f.prepare(next)).toBeUndefined();
  expect(reply(workerReply)).toMatchObject({ conversationId: 'owner/worker', body: '派单已处理。', causeId: 'dispatch' });
  for (const chat of [undefined, workerChat, conversationId])
    expect(await f.messages(pm, chat)).not.toContainEqual(expect.objectContaining({ messageId: workerReply }));
  const receipt = deliveryRef(workerReply, pm.roleId);
  expect(f.read(receipt)).toBeUndefined();
  expect(await f.deliveryStatus(pm, workerChat)).toMatchObject({ messages: [] });
  expect(await f.deliveryStatus(pm, conversationId)).toMatchObject({
    messages: [{ state: 'consumed', message: { messageId: 'owner-start' } }],
  });

  f.sendMail('explicit-message', pm, asRole(worker), workerChat);
  expect(f.read(mailWakeupRef(pm))?.value).toMatchObject({ status: 'pending', messageId: 'explicit-message' });
  const source = { conversationId: workerChat, causeId: 'explicit-message', commandId: 'send/explicit-message' };
  expect(f.prepare(next)).toMatchObject({ ...source, messageIds: ['explicit-message'] });
  f.open(next);
  expect(f.read(receipt)).toBeUndefined();
  const workerWake = f.read(mailWakeupRef(worker));
  const pmReply = f.finish(next, '老板，您要选哪个方案？');
  expect(f.read(mailWakeupRef(worker))).toEqual(workerWake);
  expect(f.prepare(makeRound(worker, 'worker-2'))).toBeUndefined();
  expect(f.read(deliveryRef(pmReply, worker.roleId))).toBeUndefined();
  expect(reply(pmReply)).toMatchObject({ ...source, conversationId, body: '老板，您要选哪个方案？' });
});

// #18 preserves the triggering letter as cause, without delivering the report.
it('keeps a later owner round and its final reply attached to the new owner message', async () => {
  const f = fixture();
  f.finish(f.startPm(), '已派单。');
  f.workerReply();
  f.sendMail('owner-choice', pm);
  const next = makeRound(pm, 'pm-2');
  const source = { conversationId, causeId: 'owner-choice', commandId: 'send/owner-choice' };
  expect(f.prepare(next)).toMatchObject({ ...source, messageIds: ['owner-choice'] });
  f.open(next);
  const final = f.finish(next, '老板，已按您的选择继续。');
  expect(f.read({ domain: 'execution.finalEvidence', id: final })?.value).toMatchObject({ ...source, body: '老板，已按您的选择继续。' });
  expect(f.read(deliveryRef(final, worker.roleId))).toBeUndefined();
});

// #18: only real deliveries are consumed.
it('consumes only the waking letter when the Worker reports later', () => {
  const f = fixture();
  const running = f.startPm();
  f.sendMail('owner-next', pm);
  const wakeSequence = Number(f.read(messageRef('owner-next'))!.value.commitSequence);
  const { messageId: workerReply } = f.workerReply();
  expect(f.read(mailWakeupRef(pm))?.value.throughSequence).toBe(wakeSequence);
  f.finish(running, '已派单。');

  const next = makeRound(pm, 'pm-2');
  expect(f.prepare(next)).toMatchObject({ conversationId, causeId: 'owner-next', commandId: 'send/owner-next',
    messageIds: ['owner-next'] });
  f.open(next);
  expect(f.read(deliveryRef(workerReply, pm.roleId))).toBeUndefined();
  expect(f.read(deliveryRef('owner-next', pm.roleId))?.value.status).toBe('consumed');
});

// #18: only real deliveries are consumed.
it('consumes the live intervention letter past unrelated Worker output', () => {
  const f = fixture();
  const running = f.startPm();
  const { messageId: workerReply } = f.workerReply();
  f.sendMail('owner-intervene', pm);
  f.consumeIntervention(running, 'owner-intervene');
  expect(f.read(deliveryRef('owner-intervene', pm.roleId))?.value.status).toBe('consumed');
  f.finish(running, '已处理插话。');
  expect(f.read(mailWakeupRef(pm))?.value).toMatchObject({ status: 'idle', messageId: 'owner-intervene' });
  expect(f.prepare(makeRound(pm, 'pm-2'))).toBeUndefined();
  expect(f.read(deliveryRef(workerReply, pm.roleId))).toBeUndefined();
});

// #18: an alternate incoming conversation does not redirect the final report.
it('keeps an alternate owner wake and its consumption while routing the report to the owner chat', () => {
  const f = fixture();
  f.finish(f.startPm(), '已派单。');
  const { messageId: workerReply } = f.workerReply();
  f.sendMail('owner-other', pm, owner, 'conv-other');
  const other = makeRound(pm, 'pm-2');
  expect(f.prepare(other)).toMatchObject({ conversationId: 'conv-other', causeId: 'owner-other',
    commandId: 'send/owner-other', messageIds: ['owner-other'] });
  f.open(other);
  const final = f.finish(other, '已在另一对话回复。');
  expect(f.read({ domain: 'execution.finalEvidence', id: final })?.value).toMatchObject({ conversationId, causeId: 'owner-other' });
  expect(f.read(deliveryRef('owner-other', pm.roleId))?.value.status).toBe('consumed');
  expect(f.read(deliveryRef(workerReply, pm.roleId))).toBeUndefined();
  const back = makeRound(pm, 'pm-3');
  expect(f.prepare(back)).toBeUndefined();
  f.sendMail('owner-return', pm);
  expect(f.prepare(back)).toMatchObject({ conversationId, causeId: 'owner-return',
    commandId: 'send/owner-return', messageIds: ['owner-return'] });
  f.open(back);
  expect(f.read(deliveryRef(workerReply, pm.roleId))).toBeUndefined();
});
