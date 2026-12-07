import { mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, RowRef, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { RoundRef } from '@rawdesk/contracts/driver';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { startCompanyReader } from '@rawdesk/sqlite-store/read-worker';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { confirmTree, consumeOpenPermit, takeOpen } from '../../src/execution/dispatch.js';
import { ingestInterventionReport, interventionAssembly, interventionMailHandler, takeInterventionMail } from '../../src/execution/intervene.js';
import { deliveryRef, prepareMailWake, put, roleWorkspace } from '../../src/execution/wake.js';
import { mailHandlers } from '../../src/server.js';

const local = { deviceId: 'desk', instanceId: 'test' };
const company = { ...local, companyId: 'studio' };
const pm = { ...company, roleId: 'pm' };
const worker = { ...company, roleId: 'worker' };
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
  const directory = mkdtempSync(join(tmpdir(), 's4fix-'));
  const options = { company, path: join(directory, 'company.sqlite') };
  const db = openCompanyDatabase(options);
  const writer = companyTransactions(db, company);
  const reader = startCompanyReader(options);
  onTestFinished(async () => {
    await reader.close();
    db.close();
    rmSync(directory, { recursive: true });
  });
  const budget = createBudgetPort(() => undefined);
  function write<T>(run: (tx: WriteTransaction) => T): T {
    let result: T;
    writer.commit({ method: 'execution.test', commandId: 'internal', protocolMajor: 1, target: company, params: {} }, owner, tx => {
      result = run(tx);
      return { commandId: 'internal', status: 'applied', commitSequence: tx.commitSequence, result: {} };
    });
    return result!;
  }
  const read = (ref: RowRef) => write(tx => tx.readRow(ref));
  async function messages(role: RoleAddress, conversationId?: string) {
    const snapshot = await reader.request({ mailbox: { roleId: role.roleId, after: 0, ...(conversationId && { conversationId }) } });
    return snapshot.rows.filter(row => row.ref.domain === 'conversations.message').map(row => row.row.value);
  }
  async function deliveryStatus(role: RoleAddress, conversationId: string) {
    const signal = new AbortController().signal;
    const stream = interventionAssembly.readers!['conversation.deliveryStatus']!({
      method: 'conversation.deliveryStatus', target: role, protocolMajor: 1, commandId: 'delivery-status',
      params: { conversationId },
    }, { caller: owner, signal, company: () => ({ changed: signal, read: query => reader.request(query ?? {}) }) });
    for await (const result of stream) return result;
  }
  const send = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../presets', import.meta.url)), company)('conversation.send'));
  function sendMail(messageId: string, recipient: RoleAddress, caller = owner, conversation = conversationId) {
    const receipt = execute(writer, { method: 'conversation.send', target: company,
      protocolMajor: 1, commandId: 'send/' + messageId, params: { messageId, conversationId: conversation, workspace,
        body: messageId, recipients: [recipient], mentions: [recipient] } }, caller, send);
    expect(receipt.status).toBe('received');
  }
  const treeFor = (round: RoundRef) => ({ treeId: round.role.roleId, launchId: round.role.roleId, treeGeneration: 1 });
  function prepare(round: RoundRef) {
    return write(tx => prepareMailWake(db, tx, budget, { round, tree: treeFor(round), workspace: roleWorkspace(db, tx, round.role, 'biz'), credentialRefs: [],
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
        messageIds: [frame.inputs[0].messageId, ...frame.inputs.slice(1).map(input => input.messageId)],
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
    put(tx, { domain: 'organization.company', id: company.companyId }, { businessId: 'biz' });
    put(tx, { domain: 'organization.business', id: 'biz' }, { workspace });
    for (const role of [pm, worker]) {
      put(tx, { domain: 'organization.role', id: role.roleId }, { address: role });
      tx.apply(assignOccupant(tx, role, { execution: local, sessionId: role.roleId, driverVersion: 'sdk', settingsVersion: 'settings',
        grantVersion: 0, relationVersion: 1, ruleVersion: 1, accountConfigVersion: 'cfg', accountRef: 'account',
        businessId: 'biz', model: 'model', accountWindowIds: [] }, 0));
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
  return { read, messages, deliveryStatus, sendMail, startPm, workerReply, prepare, open, finish, consumeIntervention };
}

it('folds the terminal reply into an explicit wake without changing its cause or waking the Worker back', async () => {
  const f = fixture();
  const ownerReply = f.finish(f.startPm(), '已收到老板的要求。');
  expect(await f.messages(pm, conversationId)).toContainEqual(expect.objectContaining({ messageId: ownerReply, conversationId,
    body: '已收到老板的要求。', causeId: 'owner-start', sender: { ...company, kind: 'role', subjectId: 'pm' } }));
  const pmWake = f.read(mailWakeupRef(pm));
  const { messageId: workerReply, conversationId: workerChat } = f.workerReply();
  expect(workerChat).not.toBe(conversationId);
  expect(f.read(mailWakeupRef(pm))).toEqual(pmWake);
  const next = makeRound(pm, 'pm-2');
  expect(f.prepare(next)).toBeUndefined();
  const terminal = expect.objectContaining({ messageId: workerReply, conversationId: workerChat,
    body: '派单已处理。', causeId: 'dispatch' });
  expect(await f.messages(pm)).toContainEqual(terminal);
  expect(await f.messages(pm, workerChat)).toContainEqual(terminal);
  expect(await f.messages(pm, conversationId)).not.toContainEqual(expect.objectContaining({ messageId: workerReply }));
  const receipt = deliveryRef(workerReply, pm.roleId);
  expect(f.read(receipt)?.value.status).toBe('pending');
  expect(await f.deliveryStatus(pm, workerChat)).toMatchObject({ messages: [] });
  expect(await f.deliveryStatus(pm, conversationId)).toMatchObject({
    messages: [{ state: 'consumed', message: { messageId: 'owner-start' } }],
  });

  f.sendMail('explicit-message', pm, asRole(worker), workerChat);
  expect(f.read(mailWakeupRef(pm))?.value).toMatchObject({ status: 'pending', messageId: 'explicit-message' });
  const source = { conversationId: workerChat, causeId: 'explicit-message', commandId: 'send/explicit-message' };
  expect(f.prepare(next)).toMatchObject({ ...source, messageIds: [workerReply, 'explicit-message'] });
  f.open(next);
  expect(f.read(receipt)?.value.status).toBe('consumed');
  const workerWake = f.read(mailWakeupRef(worker));
  const pmReply = f.finish(next, '老板，您要选哪个方案？');
  expect(f.read(mailWakeupRef(worker))).toEqual(workerWake);
  expect(f.prepare(makeRound(worker, 'worker-2'))).toBeUndefined();
  expect(f.read(deliveryRef(pmReply, worker.roleId))?.value.status).toBe('pending');
  expect(await f.messages(pm, workerChat)).toContainEqual(expect.objectContaining({ ...source, messageId: pmReply,
    body: '老板，您要选哪个方案？' }));
});

it('keeps a later owner round and its final reply attached to the new owner message', async () => {
  const f = fixture();
  f.finish(f.startPm(), '已派单。');
  const { messageId: workerReply } = f.workerReply();
  f.sendMail('owner-choice', pm);
  const next = makeRound(pm, 'pm-2');
  const source = { conversationId, causeId: 'owner-choice', commandId: 'send/owner-choice' };
  expect(f.prepare(next)).toMatchObject({ ...source, messageIds: [workerReply, 'owner-choice'] });
  f.open(next);
  const final = f.finish(next, '老板，已按您的选择继续。');
  expect(await f.messages(pm, conversationId)).toContainEqual(expect.objectContaining({ ...source, messageId: final,
    body: '老板，已按您的选择继续。', recipients: [] }));
  expect(f.read(deliveryRef(final, worker.roleId))).toBeUndefined();
});

it('advances the cursor through a terminal reply that was committed after its wake once both are consumed', () => {
  const f = fixture();
  const running = f.startPm();
  f.sendMail('owner-next', pm);
  const wakeSequence = Number(f.read(messageRef('owner-next'))!.value.commitSequence);
  const { messageId: workerReply } = f.workerReply();
  const replySequence = f.read(messageRef(workerReply))!.value.commitSequence;
  expect(replySequence).toBeGreaterThan(wakeSequence);
  expect(f.read(mailWakeupRef(pm))?.value.throughSequence).toBe(wakeSequence);
  f.finish(running, '已派单。');

  const next = makeRound(pm, 'pm-2');
  expect(f.prepare(next)).toMatchObject({ conversationId, causeId: 'owner-next', commandId: 'send/owner-next',
    messageIds: ['owner-next', workerReply] });
  f.open(next);
  expect(f.read(deliveryRef(workerReply, pm.roleId))?.value.status).toBe('consumed');
  expect(f.read({ domain: 'conversations.consumePosition', id: pm.roleId })?.value.throughSequence).toBe(replySequence);
});

it('keeps the cursor before an earlier pending terminal reply when a later live intervention is consumed', () => {
  const f = fixture();
  const running = f.startPm();
  const lastConsumed = f.read(messageRef('owner-start'))!.value.commitSequence;
  const { messageId: workerReply } = f.workerReply();
  f.sendMail('owner-intervene', pm);
  f.consumeIntervention(running, 'owner-intervene');
  expect(f.read(deliveryRef('owner-intervene', pm.roleId))?.value.status).toBe('consumed');
  expect(f.read({ domain: 'conversations.consumePosition', id: pm.roleId })?.value.throughSequence).toBe(lastConsumed);
  f.finish(running, '已处理插话。');
  expect(f.read(mailWakeupRef(pm))?.value).toMatchObject({ status: 'idle', messageId: 'owner-intervene' });
  expect(f.prepare(makeRound(pm, 'pm-2'))).toBeUndefined();
  expect(f.read(deliveryRef(workerReply, pm.roleId))?.value.status).toBe('pending');
});

it('consumes an older terminal reply once on a wake in another conversation and replies to the trigger', () => {
  const f = fixture();
  f.finish(f.startPm(), '已派单。');
  const { messageId: workerReply } = f.workerReply();
  f.sendMail('owner-other', pm, owner, 'conv-other');
  const other = makeRound(pm, 'pm-2');
  expect(f.prepare(other)).toMatchObject({ conversationId: 'conv-other', causeId: 'owner-other',
    commandId: 'send/owner-other', messageIds: [workerReply, 'owner-other'] });
  f.open(other);
  const final = f.finish(other, '已在另一对话回复。');
  expect(f.read(messageRef(final))?.value).toMatchObject({ conversationId: 'conv-other', causeId: 'owner-other' });
  const throughSequence = f.read(messageRef('owner-other'))!.value.commitSequence;
  expect(f.read({ domain: 'conversations.consumePosition', id: pm.roleId })?.value.throughSequence).toBe(throughSequence);
  expect(f.read(deliveryRef(workerReply, pm.roleId))?.value.status).toBe('consumed');
  const back = makeRound(pm, 'pm-3');
  expect(f.prepare(back)).toBeUndefined();
  f.sendMail('owner-return', pm);
  expect(f.prepare(back)).toMatchObject({ conversationId, causeId: 'owner-return',
    commandId: 'send/owner-return', messageIds: ['owner-return'] });
  f.open(back);
  expect(f.read(deliveryRef(workerReply, pm.roleId))?.value.status).toBe('consumed');
});
