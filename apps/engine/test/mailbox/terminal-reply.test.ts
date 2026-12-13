import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { inboxHandlers } from '@rawdesk/command-runtime/inbox-commands';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { AuthenticatedCaller, RowRef, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { RoundRef } from '@rawdesk/contracts/driver';
import type { TimelineSnapshot } from '@rawdesk/contracts/original';
import { getValidator } from '@rawdesk/contracts/original/validate';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { snapshotReader, startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { ingestInterventionReport, interventionMailHandler, takeInterventionMail } from '../../src/execution/intervene.js';
import { deliveryRef, prepareMailWake, put, roleWorkspace } from '../../src/execution/wake.js';
import { readWorldActivity, readWorldView } from '../../src/runtime/world-views.js';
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

function fixture(sourceRole = pm, otherRole = worker) {
  const pm = sourceRole;
  const worker = otherRole;
  const conversationId = 'owner/' + pm.roleId;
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
  const unused = (): never => { throw new Error('Unexpected assignment service'); };
  const dispatch = assignmentHandlers({ settingsFor: unused, artifacts: { registered: unused }, sessions: { revoke: unused } });
  function dispatchToWorker() {
    expect(execute(writer, { method: 'assignments.dispatch', target: pm, protocolMajor: 1, commandId: 'assign',
      params: { messageId: 'dispatch', conversationId, workspace, body: '请执行派单。', offeredTo: worker } },
    asRole(pm), dispatch['assignments.dispatch']).status).toBe('applied');
  }
  function workerReply() {
    dispatchToWorker();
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
  const session = (round: RoundRef) => ({ ...asRole(round.role), session: { role: round.role, sessionId: round.sessionId, tree: treeFor(round) } });
  function card(round: RoundRef, peer?: RoleAddress) {
    const inbox = inboxHandlers({ trustedOwner: caller => caller.principal === 'owner', canReadSource: () => true });
    return execute(writer, { method: 'inbox.ask', target: round.role, protocolMajor: 1, commandId: peer ? 'peer-question' : 'question',
      params: peer ? { itemId: 'legacy', messageId: 'peer-card', conversationId: 'peer', body: '何时上线？',
        recipient: { ...world, kind: 'role', subjectId: peer.roleId } } : {
        itemId: 'choose', messageId: 'card', conversationId, body: '是否上线？',
        recipient: { ...world, kind: 'owner', subjectId: 'owner' } } }, session(round), inbox['inbox.ask']);
  }
  const questions = () => write(tx => readWorldView(db, tx, { request: { method: 'inbox.list', target: world,
    protocolMajor: 1, commandId: 'inbox', params: {} }, caller: owner, trustedOwner: true }));
  function interrupt(round: RoundRef) {
    write(tx => ingestInterventionReport(db, tx, budget, link, treeFor(round), {
      kind: 'driver.terminal', header: header('interrupt'), target: vendorTarget(round), sourceRef: 'stop', state: 'interrupted',
    }));
  }
  function timeline(target = pm, trustedOwner = true, cursor?: string, ifTag?: string) {
    const snapshot = write(tx => readWorldView(db, tx, { request: { method: 'conversation.timeline', target,
      protocolMajor: 1, commandId: 'timeline', params: { ...(cursor && { cursor }), ...(ifTag && { ifTag }) } }, caller: owner, trustedOwner })) as TimelineSnapshot;
    const valid = getValidator('#/definitions/TimelineSnapshot');
    expect(valid(snapshot), JSON.stringify(valid.errors)).toBe(true);
    return snapshot;
  }
  function speak(round: RoundRef, sourceRef: string, body: string) {
    write(tx => ingestInterventionReport(db, tx, budget, link, treeFor(round), {
      kind: 'driver.activity', header: header(sourceRef), target: vendorTarget(round), sourceRef, activity: { kind: 'speech' }, body,
    }));
  }
  function askLeader(round: RoundRef) {
    const posted = execute(writer, { method: 'assignments.dispatch', target: pm, protocolMajor: 1, commandId: 'dispatch-tests',
      params: { messageId: 'task', workspace, body: '测试发布包', offeredTo: worker } }, session(round), dispatch['assignments.dispatch']);
    expect(posted).toMatchObject({ status: 'applied' });
    if (!('result' in posted)) throw Error('Missing dispatch');
    const { assignment: { assignmentId } } = posted.result as { assignment: { assignmentId: string } };
    expect(execute(writer, { method: 'conversation.send', target: world, protocolMajor: 1, commandId: 'ask-leader',
      params: { messageId: 'ask', body: '测试结果如何？', ask: true, recipients: [worker], causeKind: 'assignment', causeId: assignmentId } },
    session(round), send)).toMatchObject({ status: 'received' });
    const leaderRound = makeRound(worker, 'leader-1');
    expect(prepare(leaderRound)?.messageIds).toEqual(['task', 'ask']);
    open(leaderRound);
    expect(execute(writer, { method: 'assignments.claim', target: worker, protocolMajor: 1, commandId: 'claim',
      params: { assignmentId }, expectedVersion: 1 }, session(leaderRound), dispatch['assignments.claim'])).toMatchObject({ status: 'applied' });
    return () => expect(execute(writer, { method: 'assignments.deliver', target: worker, protocolMajor: 1, commandId: 'deliver',
      params: { assignmentId, messageId: 'delivery', body: '全部通过', artifacts: [], replyToMessageId: 'ask' } },
    session(leaderRound), dispatch['assignments.deliver'])).toMatchObject({ status: 'applied' });
  }
  const conversation = (role: RoleAddress) => write(tx => readWorldView(db, tx, { request: { method: 'conversation.read', target: role,
    protocolMajor: 1, commandId: 'history', params: { conversationId } }, caller: owner, trustedOwner: true }));
  return { db, writer, write, read, messages, deliveryStatus, sendMail, startPm, dispatchToWorker, workerReply, prepare, open, finish, consumeIntervention,
    card, questions, interrupt, timeline, speak, askLeader, conversation };
}

it('places the test Leader delivery between RAW speech segments and releases one question after the final report', () => {
  const raw = { ...world, roleId: 'raw' };
  const leader = { ...world, roleId: 'test-leader' };
  const engine = fixture(raw, leader);
  const round = engine.startPm();
  expect(() => engine.timeline(raw, false)).toThrow();
  const tag = engine.timeline().historyTag!;
  expect(tag).toBeTruthy();
  expect(engine.timeline(raw, true, undefined, tag)).toMatchObject({ unchanged: true, historyTag: tag, entries: [] });
  expect(() => engine.timeline(raw, false, undefined, tag)).toThrow();
  expect(engine.timeline(leader, true, undefined, tag).unchanged).toBeUndefined();
  engine.speak(round, 'first', '正在核实');
  expect(engine.timeline(raw, true, undefined, tag).historyTag).not.toBe(tag);
  expect(engine.card(round)).toMatchObject({ result: { questionState: 'held' } });
  const deliver = engine.askLeader(round);
  expect(engine.timeline().entries.map(entry => entry.kind)).toEqual(['message', 'round', 'speech', 'action', 'action']);
  expect(engine.timeline().entries.at(-1)).toMatchObject({ action: 'ask', value: { round, askStatus: 'pending' } });
  deliver();
  expect(engine.timeline().entries.at(-1)).toMatchObject({
    kind: 'message', status: 'pending', deliveryState: 'queued', value: { messageId: 'delivery' },
  });
  engine.consumeIntervention(round, 'delivery');
  engine.speak(round, 'last', '已通过，可以上线');
  expect(engine.questions()).toMatchObject({ items: [] });
  expect(engine.timeline().entries.at(-1)).toMatchObject({ kind: 'speech', value: { body: '已通过，可以上线' } });
  engine.finish(round, '正在核实\n已通过，可以上线');
  const { entries } = engine.timeline();
  expect(entries).toMatchObject([
    { kind: 'message', readRound: round, readMode: 'start', status: 'consumed', value: { messageId: 'owner-start' } },
    { kind: 'round', round, state: 'idle' },
    { kind: 'speech', value: { round, body: '正在核实' } },
    { kind: 'action', action: 'dispatch', value: { round, messageId: 'task' } },
    { kind: 'action', action: 'ask', value: { round, messageId: 'ask', askStatus: 'answered' } },
    { kind: 'message', readRound: round, readMode: 'insert', status: 'consumed', value: {
      messageId: 'delivery', threadId: 'ask', replyToMessageId: 'ask', causeKind: 'assignment', sender: { subjectId: leader.roleId } } },
    { kind: 'speech', value: { round, body: '已通过，可以上线' } },
    { kind: 'card', value: { round, itemId: 'choose', questionState: 'pending', version: 2 } },
  ]);
  const sequences = entries.map(entry => entry.commitSequence);
  expect(sequences).toEqual([...sequences].sort((left, right) => left - right));
  const segments = entries.filter(entry => entry.kind === 'speech').map(entry => entry.value!.sourceId);
  expect(new Set(segments).size).toBe(2);
  expect(engine.questions()).toMatchObject({ items: [{ questionState: 'pending', itemId: 'choose' }] });
  expect(engine.conversation(raw)).toMatchObject({ entries: [
    { kind: 'message' }, { kind: 'ownerItem' }, { kind: 'roundReply', value: { sourceId: segments[1], body: '已通过，可以上线' } },
  ] });
  expect(engine.timeline(leader).entries.at(-1)).toMatchObject({ action: 'deliver', value: { round: { role: leader } } });
});

it('orders inserted mail by actual consumption even if another segment finishes after sending', () => {
  const engine = fixture();
  const round = engine.startPm();
  engine.sendMail('supplement', pm);
  engine.speak(round, 'before', '插入前');
  engine.consumeIntervention(round, 'supplement');
  engine.speak(round, 'after', '插入后');
  expect(engine.timeline().entries.slice(-3)).toMatchObject([
    { kind: 'speech', value: { body: '插入前' } },
    { kind: 'message', readMode: 'insert', value: { messageId: 'supplement' } },
    { kind: 'speech', value: { body: '插入后' } },
  ]);
});

it('rejects unknown and cross-role timeline cursors at params.cursor', () => {
  const engine = fixture();
  const round = engine.startPm();
  const invalid = expect.objectContaining({
    error: { code: 'INVALID_ARGUMENT', location: 'params.cursor', retry: 'correctInput', correlationId: 'timeline' },
  });
  expect(() => engine.timeline(pm, true, 'unknown')).toThrow(invalid);
  expect(() => engine.timeline(worker, true, round.attemptId)).toThrow(invalid);
});

it('pages the role timeline without repeating letters or losing vendor-only replies', () => {
  const engine = fixture();
  for (let index = 0; index < 21; index++) {
    engine.sendMail('in-' + index, pm);
    const round = makeRound(pm, 'pm-' + index);
    engine.prepare(round);
    engine.open(round);
    engine.finish(round, 'out-' + index);
  }
  const latest = engine.timeline();
  expect(latest.position).toMatchObject({ complete: false, nextCursor: 'pm-1' });
  const previous = engine.timeline(pm, true, latest.position.nextCursor);
  expect(previous.position.complete).toBe(true);
  expect([...previous.entries, ...latest.entries]).toMatchObject(Array.from({ length: 21 }, (_, index) => [
    { kind: 'message', value: { messageId: 'in-' + index } },
    { kind: 'round', round: { attemptId: 'pm-' + index } },
    { kind: 'speech', value: { body: 'out-' + index } },
  ]).flat());
});

it('keeps a question out of the inbox until the interrupted round stops without an answer', () => {
  const engine = fixture();
  const activity = () => readWorldActivity(engine.db, world, { caller: owner, trustedOwner: true,
    request: { protocolMajor: 1, commandId: 'activity', method: 'activity.query', target: world,
      params: { kinds: ['inbox.held', 'inbox.opened', 'inbox.stopped'] } } }, { connectionGeneration: 1 });
  const round = engine.startPm();
  expect(engine.card(round)).toMatchObject({ status: 'applied', result: { round, questionState: 'held' } });
  expect(engine.questions()).toMatchObject({ items: [] });
  expect(activity()).toMatchObject({ events: [] });
  engine.interrupt(round);
  expect(engine.questions()).toMatchObject({ items: [{ round, status: 'resolved', questionState: 'stopped' }] });
  expect(activity()).toMatchObject({ events: [{ kind: 'inbox.stopped', data: { itemId: 'choose', source: { sourceId: 'card' } } }] });
});

it('stops held cards, withdraws legacy questions and closes assignment asks once on organization archive', () => {
  const engine = fixture();
  const raw = { ...world, roleId: 'raw' };
  const orgId = 'company';
  engine.write(tx => {
    put(tx, { domain: 'organization.role', id: raw.roleId }, { address: raw });
    put(tx, { domain: 'organization.org', id: orgId }, { organization: { archived: false, values: { displayName: '公司' } } });
    for (const role of [pm, worker]) {
      put(tx, { domain: 'organization.role', id: role.roleId }, { address: role,
        organization: { orgId, archived: false, values: { displayName: role.roleId } } });
    }
  });
  const round = engine.startPm();
  expect(engine.card(round)).toMatchObject({ result: { round, version: 1, questionState: 'held' } });
  expect(engine.card(round, raw)).toMatchObject({ result: { round, version: 1, status: 'open' } });
  engine.askLeader(round);
  const pendingCard = { domain: 'owner-inbox.pendingQuestion', id: 'choose' };
  const pendingAsk = { domain: 'conversations.pendingAsk', id: 'ask' };
  expect(engine.read(pendingCard)?.value).toMatchObject({ attemptId: round.attemptId });
  const ask = engine.read(pendingAsk)?.value;
  expect(ask).toMatchObject({ roleId: worker.roleId, assignmentId: expect.any(String) });

  const receipt = execute(engine.writer, { method: 'organization.archive', protocolMajor: 1, commandId: 'archive',
    target: world, expectedVersion: 1, params: { subject: { kind: 'org', id: orgId } } }, owner, organizationHandlers()['organization.archive']);
  if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
  expect(engine.read({ domain: 'owner-inbox.item', id: 'choose' })).toMatchObject({ version: 2,
    value: { version: 2, status: 'resolved', questionState: 'stopped', releasedSequence: receipt.commitSequence } });
  expect(engine.read({ domain: 'owner-inbox.item', id: 'legacy' })).toMatchObject({ version: 2,
    value: { version: 2, status: 'resolved', resolution: 'withdrawn', withdrawalReason: '岗位归档' } });
  expect(engine.read(pendingCard)).toBeUndefined();
  expect(engine.read({ domain: 'assignments.state', id: String(ask?.assignmentId) })?.value).toMatchObject({ status: 'withdrawn' });
  expect(engine.read(pendingAsk)).toBeUndefined();
  expect(engine.read({ domain: 'conversations.askResult', id: 'ask' })).toMatchObject({ version: 1, value: { askStatus: 'closed' } });
  const events = snapshotReader(engine.db)({ eventsAfter: receipt.commitSequence - 1 }).events;
  expect(events.filter(event => event.kind.startsWith('inbox.'))).toMatchObject([
    { kind: 'inbox.stopped', data: { itemId: 'choose', version: 2 } },
  ]);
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

it('reuses only matching authorized entries on a new watermark and falls back when the base is missed', () => {
  const f = fixture();
  const round = f.startPm();
  f.speak(round, 'big', '长内容'.repeat(1024));
  const first = f.timeline();
  f.speak(round, 'more', '新的一条');
  const delta = f.timeline(pm, true, undefined, first.historyTag);
  expect(delta.historyTag).not.toBe(first.historyTag);
  expect(delta.entryOrder).toContain(first.entries.findIndex(e => e.kind === 'speech'));
  expect(delta.entries.filter(e => e.kind === 'speech')).toHaveLength(1);
  let i = 0;
  const rebuilt = delta.entryOrder!.map(j => j === -1 ? delta.entries[i++] : first.entries[j]);
  expect(rebuilt).toEqual(f.timeline().entries);
  const missed = f.timeline(pm, true, undefined, first.historyTag);
  expect(missed.entryOrder).toBeUndefined();
  expect(missed.entries).toEqual(rebuilt);
});

it('pages large UTF-8 evidence by whole rounds and keeps oversized attempts lossless across a new commit', () => {
  const f = fixture();
  const bodies = ['先前', '中'.repeat(128 * 1024), '后'.repeat(128 * 1024), '长'.repeat(360 * 1024)];
  function add(i: number) {
    f.sendMail('in-' + i, pm);
    const round = makeRound(pm, 'pm-' + i);
    f.prepare(round);
    f.open(round);
    f.speak(round, 'segment-' + i, bodies[i]!);
    f.finish(round, 'done');
  }
  add(0); add(1); add(2);
  const head = f.timeline();
  expect(head.position.complete).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(head))).toBeLessThan(1024 * 1024);
  add(3);
  const next = f.timeline();
  expect(next.position.nextCursor).toBe('pm-3');
  expect(next.entries.find(e => e.kind === 'speech')?.value?.body).toBe(bodies[3]);
  const entries = [...head.entries];
  let cursor = head.position.nextCursor;
  const seen = new Set<string>();
  while (cursor) {
    expect(seen.has(cursor)).toBe(false);
    seen.add(cursor);
    const previous = f.timeline(pm, true, cursor);
    entries.unshift(...previous.entries);
    cursor = previous.position.nextCursor;
  }
  expect(entries.filter(e => e.kind === 'message').map(e => e.value?.messageId)).toEqual(['in-0', 'in-1', 'in-2']);
  expect(entries.filter(e => e.kind === 'speech').map(e => e.value?.body)).toEqual(bodies.slice(0, 3));
});

it('sends just the arriving letter when small rows and round metadata are unchanged', () => {
  const f = fixture();
  const round = f.startPm();
  f.speak(round, 'short', '收到');
  const first = f.timeline();
  f.sendMail('second', pm);
  const delta = f.timeline(pm, true, undefined, first.historyTag);
  expect(delta.entries).toMatchObject([{ kind: 'message', value: { messageId: 'second' } }]);
  expect(delta.entryOrder).toEqual([...first.entries.keys(), -1]);
});

it('refreshes both sides of a queued dispatch when its launch blocks and clears', () => {
  const f = fixture();
  f.dispatchToWorker();
  const ref = roundDeliveryRef('dispatch', worker);
  const queued = f.read(ref)!.value;
  const before = [pm, worker].map(role => f.timeline(role).historyTag);
  const issue = { reasonCode: 'workspaceUnavailable', reason: '工作目录不可用', retryAtMs: 123456 };
  f.write(tx => put(tx, ref, { ...queued, ...issue }));
  for (const [i, role] of [pm, worker].entries()) {
    const page = f.timeline(role, true, undefined, before[i]);
    expect(page.historyTag).not.toBe(before[i]);
    expect(page.entries).toContainEqual(expect.objectContaining({ kind: role === worker ? 'message' : 'action', ...issue }));
  }
  f.write(tx => put(tx, ref, queued));
  for (const role of [pm, worker]) {
    const page = f.timeline(role);
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).not.toHaveProperty('reasonCode');
    expect(page.entries[0]).not.toHaveProperty('retryAtMs');
  }
});
