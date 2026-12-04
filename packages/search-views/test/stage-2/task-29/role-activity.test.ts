import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { Message, MessageAuthor, RecipientReceipt, RoleAddress } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import type { RoundRef } from '@rawdesk/contracts/round';
import { openCompanyDatabase, watermark } from '@rawdesk/sqlite-store/company-db';
import { readGroupDeliveryStatus } from '@rawdesk/sqlite-store/group-read';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import {
  activitySnapshot, activityUpdates, mergeRoleSnapshots, readRoleActivity, readRoleChat,
  readRoleInterrupt, readRoundToolRows,
} from '../../../src/role-activity.js';

const company = { companyId: 'studio', deviceId: 'mac', instanceId: 'test' };
const role = (roleId: string) => ({ ...company, roleId });
const lead = role('lead'), worker = role('worker'), reviewer = role('reviewer');
const author = (role: RoleAddress): MessageAuthor => ({ ...company, kind: 'role', subjectId: role.roleId });
const boss: MessageAuthor = { ...company, kind: 'owner', subjectId: 'owner' };
const viewer = { author: boss, trustedOwner: true };
const outsider = { author: author(reviewer) };
const tree = { launchId: 'tree-launch', treeId: 'tree', treeGeneration: 1 };
const session = { driverLaunchId: 'driver-process', tree, vendorInstanceId: 'vendor-process' };
const workspace = { ownerDeviceId: 'mac', rootId: 'office', relativePath: 'worker' };
const conversationId = 'owner/lead';
const first: RoundRef = { role: worker, attemptId: 'attempt-a', sessionId: 'session', occupancyGeneration: 1, roundId: 'round-a' };
const second: RoundRef = { ...first, attemptId: 'attempt-b', roundId: 'round-b' };
const vendor = (round: RoundRef) => ({ round, vendorSessionId: 'native-session', vendorConnectionGeneration: 2, vendorRoundId: round.roundId });
const recordId = (sourceId: string) => JSON.stringify([company.deviceId, company.instanceId, sourceId]);
const change = (domain: string, id: string, value: Record<string, unknown>, version = 1) =>
  ({ ref: { domain, id }, expectedVersion: version - 1, next: { value, version } });
const event = (kind: string, target: RoleAddress, id: string, data: Record<string, unknown> = {}) =>
  ({ kind, target, eventId: id, commandId: 'command-' + id, data });

function fixture(run: (f: ReturnType<typeof setup>) => void) {
  const directory = mkdtempSync(join(tmpdir(), 'rawdesk-role-activity-'));
  try {
    const path = join(directory, 'company.sqlite');
    const db = openCompanyDatabase({ path, company });
    try {
      const reader = new DatabaseSync(path, { readOnly: true });
      try { run(setup(db, reader)); } finally { reader.close(); }
    } finally { db.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

function setup(db: DatabaseSync, reader: DatabaseSync) {
  const writer = companyTransactions(db, company);
  const caller = { source: company, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  type Tx = Parameters<Parameters<typeof writer.commit>[2]>[0];
  function commit(commandId: string, apply: (tx: Tx) => void) {
    const receipt = writer.commit({ target: company, commandId, method: 'fixture', protocolMajor: 1, params: {} }, caller, tx => {
      apply(tx);
      return { status: 'applied', commandId, result: {}, commitSequence: tx.commitSequence };
    });
    expect(receipt.status).toBe('applied');
    return watermark(db);
  }
  commit('organization', tx => tx.apply({ rows: [
    change('organization.company', company.companyId, { roleIds: ['lead', 'worker', 'reviewer'] }),
    ...[lead, worker, reviewer].map(role => change('organization.role', role.roleId, { displayName: role.roleId })),
    change('organization.worker', worker.roleId, { role: worker, parent: lead, businessId: 'film', version: 1, archived: false }),
    change('workspaces.worktree', 'checkout', { worktreeId: 'checkout', worker, state: 'active', version: 1,
      holder: company, repository: { workspace }, checkout: { workspace, volumeId: 'volume', fileId: 'directory' } }),
  ] }));

  const read = (roleId?: string, requestId = 'cli', who: Parameters<typeof readRoleActivity>[1] = viewer,
    afterSequence?: number, cursor?: string) => readRoleActivity(reader, who, { scope: { company,
      ...(roleId !== undefined && { roleId }) }, snapshotId: requestId, connectionGeneration: 1,
    ...(afterSequence !== undefined && { afterSequence }), ...(cursor !== undefined && { cursor }) });

  function start(round: RoundRef, version: number) {
    const { role, sessionId, occupancyGeneration, attemptId } = round;
    const binding = { round, execution: company, accountRef: 'account' };
    return commit(attemptId, tx => tx.apply({ rows: [
      change('occupancy.current', role.roleId, { role, sessionId, occupancyGeneration, attemptId, execution: company, accountRef: 'account' }, version),
      change('occupancy.attempt', attemptId, { binding, state: 'inRound', tree }),
      change('execution.hostSession', attemptId, session),
      change('execution.vendorRound', attemptId, vendor(round)),
    ] }));
  }
  return { db, reader, commit, read, start };
}

function letter(tx: Parameters<Parameters<ReturnType<typeof setup>['commit']>[1]>[0],
  messageId: string, sender: RoleAddress, recipient: RoleAddress, causeId: string, delivery?: string) {
  const mail: Message<'wire'> = { messageId, sender: author(sender), conversationId, recipients: [recipient], memberVersion: 1,
    body: 'work: ' + messageId, commandId: 'command-' + messageId, causeKind: 'assignment', causeId, commitSequence: tx.commitSequence };
  const receipt: RecipientReceipt = { messageId, recipient, memberVersion: 1, commitSequence: tx.commitSequence, status: 'pending' };
  tx.apply({ rows: [change('conversations.message', messageId, mail), change('conversations.delivery',
    JSON.stringify([messageId, recipient.roleId]), receipt)],
    events: [event(delivery ? 'assignments.delivered' : 'conversation.sent', recipient, messageId,
      { messageId, ...(delivery && { assignmentId: causeId, deliveryId: delivery }) })] });
}

it('keeps role identities and live resources through incomplete or late snapshots, and uses explicit closure evidence', () => fixture(f => {
  f.start(first, 1);
  const started = f.read();
  const firstPosition = started.position.watermark;
  f.commit('worker-running-tool', tx => tx.apply({ rows: [
    change('occupancy.liveResource', 'tool', { resource: { kind: 'tool', requestId: 'tool-request', state: 'live',
      sourceRef: 'tool-start', target: vendor(first) } }),
    change('conversations.consumePosition', worker.roleId, { throughSequence: firstPosition }),
    change('memory.collection', 'final', { throughSequence: firstPosition - 1 }),
  ] }));
  const current = f.read();
  const partial = { ...current, position: { ...current.position, complete: false },
    roles: current.roles.filter(({ role }) => role.roleId !== worker.roleId) };
  const merged = mergeRoleSnapshots(started, partial);
  expect(merged.roles.find(({ role }) => role.roleId === worker.roleId)?.state).toBe('inRound');
  expect(mergeRoleSnapshots(merged, started)).toBe(merged);
  expect(mergeRoleSnapshots(merged, current).roles.find(({ role }) => role.roleId === worker.roleId))
    .toMatchObject({ blockingCalls: [{ requestId: 'tool-request', target: vendor(first) }],
      unreadDeliveries: { processedThrough: firstPosition } });

  const closedSequence = f.commit('archive-worker', tx => tx.apply({ rows: [
    change('organization.worker', 'worker', { role: worker, parent: lead, version: 2, archived: true }, 2),
    change('occupancy.current', 'worker', { role: worker, occupancyGeneration: 1, attemptId: first.attemptId }, 2),
  ], events: [event('occupancy.closed', worker, 'closed')] }));
  const closed = f.read('worker');
  const desktop = f.read('worker', 'desktop');
  const update = f.read('worker', 'subscription', viewer, current.position.watermark);
  expect(closed.roles[0]).toMatchObject({ state: 'archived', chat: { role: worker, conversationId: 'owner/worker' },
    resources: [{ resource: { requestId: 'tool-request' } }] });
  expect(closed.events.map(({ kind }) => kind)).toEqual(['occupancy.closed']);
  expect(desktop.position.watermark).toBe(closedSequence);
  expect(desktop.roles).toEqual(closed.roles);
  expect(update.position.watermark).toBe(closedSequence);
  expect(update.originalsThrough).toBe(firstPosition - 1);
  expect(activityUpdates(update, current.position.watermark).map(({ commitSequence }) => commitSequence))
    .toEqual([closedSequence, closedSequence]);
  expect(getValidator('#/definitions/ActivitySnapshot')(activitySnapshot(closed))).toBe(true);
  expect(f.db.prepare("SELECT value_json ->> '$.state' AS state FROM current_rows WHERE domain='workspaces.worktree'")
    .get()?.state).toBe('active');
  expect(watermark(f.db)).toBe(closedSequence);
}));

it('keeps a late tool result and interrupt on their original attempt, with stable row IDs under replay', () => fixture(f => {
  f.start(first, 1);
  const writeTool = (round: RoundRef, id: string, kind: string, toolCallId?: string, parentToolCallId?: string) =>
    f.commit(id, tx => tx.apply({ rows: [change('execution.finalEvidence', id, { round, sourceId: id, holder: company,
      activity: { kind, toolCallId, parentToolCallId }, sourceSequence: tx.commitSequence })] }));
  writeTool(first, 'result-first', 'toolResult', 'same');
  const waiting = readRoundToolRows(f.reader, viewer, first);
  expect(waiting.rows[0]?.pairedRowId).toBeUndefined();
  f.commit('original-interrupt', tx => tx.apply({ rows: [change('occupancy.interrupt', first.attemptId, {
    round: first, commandId: 'stop-original', cancelState: 'sent',
  }), change('occupancy.attempt', first.attemptId, { binding: { round: first, execution: company, accountRef: 'account' },
    state: 'idle', tree, terminalSourceId: 'original-terminal' }, 2)] }));
  f.start(second, 2);
  writeTool(second, 'new-round', 'toolCall', 'same');
  writeTool(first, 'late-call', 'toolCall', 'same');
  writeTool(first, 'child-result', 'toolResult', 'same', 'child');
  writeTool(first, 'no-number', 'toolResult');
  const complete = readRoundToolRows(f.reader, viewer, first);
  const [result, call, child, unnumbered] = complete.rows;
  expect(result?.rowId).toBe(waiting.rows[0]?.rowId);
  expect(result?.pairedRowId).toBe(call?.rowId);
  expect(call?.pairedRowId).toBe(result?.rowId);
  expect(child?.pairedRowId).toBeUndefined();
  expect(unnumbered?.pairedRowId).toBeUndefined();
  expect(readRoundToolRows(f.reader, viewer, first)).toEqual(complete);
  expect(readRoundToolRows(f.reader, viewer, second).rows).toHaveLength(1);
  expect(readRoleInterrupt(f.reader, viewer, first).receipt?.commandId).toBe('stop-original');
  expect(readRoleInterrupt(f.reader, viewer, second).receipt).toBeUndefined();
  writeTool(first, 'reused-number', 'toolCall', 'same');
  const ambiguous = readRoundToolRows(f.reader, viewer, first);
  expect(ambiguous.rows.slice(0, complete.rows.length).map(row => row.rowId)).toEqual(complete.rows.map(row => row.rowId));
  expect(ambiguous.rows.every(row => row.pairedRowId === undefined)).toBe(true);
}));

it('reports waiting, release, relogin and reconciliation from their own committed evidence', () => fixture(f => {
  f.start(first, 1);
  const binding = { round: first, execution: company, accountRef: 'account' };
  const scope = { company, roleId: worker.roleId };
  const read = (readHandoff?: Parameters<typeof readRoleActivity>[2]['readHandoff']) => readRoleActivity(f.reader, viewer, {
    scope, snapshotId: 'state', connectionGeneration: 1, ...(readHandoff && { readHandoff }),
  }).roles[0];
  f.commit('round-finished-and-tree-exited', tx => tx.apply({ rows: [
    change('occupancy.attempt', first.attemptId, { binding, state: 'idle', tree, terminalSourceId: 'ended' }, 2),
    change('occupancy.resourceTreeExit', JSON.stringify([first.sessionId, tree.treeId, tree.treeGeneration, tree.launchId]), { sourceRef: 'exited' }),
  ] }));
  expect(read()).toMatchObject({ state: 'idle', verifiedExit: { sourceRef: 'exited' } });
  expect(read(() => ({ target: vendor(first), state: 'released', session, blockers: [], positions: [] }))?.state).toBe('idleReleased');
  f.commit('wait', tx => tx.apply({ rows: [change('wakeups.wait', 'wait', {
    role: worker, round: first, waitId: 'wait', status: 'pending', seenThrough: tx.commitSequence - 1,
    nextDueAtMs: 123, condition: { kind: 'deadline', atMs: 123 }, seenSources: [], missingSources: [],
  })] }));
  expect(read()).toMatchObject({ state: 'waitingCondition', waits: [{ waitId: 'wait', nextDueAtMs: 123 }] });
  f.commit('login-lost', tx => tx.apply({ rows: [change('occupancy.accountStatus', 'account', { state: 'loginRequired' })] }));
  expect(read()?.state).toBe('loginRequired');
  f.commit('reconcile', tx => tx.apply({ rows: [change('occupancy.attempt', first.attemptId, {
    binding, state: 'needsReconciliation', tree,
  }, 3)] }));
  expect(read()?.state).toBe('needsReconciliation');
}));

it('filters exact blind sources before collecting unread counts and preserves the original chat address', () => fixture(f => {
  f.commit('work-and-private-sources', tx => {
    letter(tx, 'dispatch', lead, worker, 'job');
    tx.apply({ rows: [change('assignments.assignment', 'job', { assignmentId: 'job', dispatchCommandId: 'command-dispatch',
      origin: { role: lead, conversationId, messageId: 'dispatch' }, offeredTo: worker, workspace, businessId: 'film' })] });
    for (const id of ['visible', 'hidden']) {
      letter(tx, id, worker, lead, 'job', 'delivery-' + id);
      tx.apply({ rows: [change('assignments.delivery', 'delivery-' + id, { deliveryId: 'delivery-' + id,
        assignmentId: 'job', commandId: 'command-' + id, sender: { role: worker }, initiator: author(worker),
        mail: { role: lead, conversationId, messageId: id }, artifacts: [] })] });
    }
    tx.apply({ rows: [
      change('memory.original', recordId('delivery-visible'), { holder: company, sourceId: 'delivery-visible',
        recordId: recordId('delivery-visible'), role: lead }),
      change('conversations.blindReply', 'blind', { conversationId, replyId: 'blind-one', memberVersion: 1,
        body: 'before reveal', author: author(worker), collector: author(lead),
        sourceRefs: [{ holder: company, recordId: recordId('delivery-hidden'), sourceId: 'delivery-hidden' }],
        receipt: { commandId: 'blind', commitSequence: tx.commitSequence } }),
    ] });
  });

  const privateView = f.read('lead', 'role', outsider);
  const [board] = privateView.roles;
  expect(board?.unreadDeliveries.count).toBe(1);
  const firstDelivery = board?.unreadDeliveries.items[0];
  expect(firstDelivery).toMatchObject({ deliveryId: 'delivery-visible', chat: { role: lead, conversationId, messageId: 'visible' },
    source: { recordId: recordId('delivery-visible'), sourceId: 'delivery-visible' } });
  expect(JSON.stringify(privateView)).not.toContain('delivery-hidden');
  expect(f.read('lead', 'trusted', viewer).roles[0]?.unreadDeliveries.count).toBe(2);
  expect(f.read('lead', 'collector', { author: author(lead) }).roles[0]?.unreadDeliveries.count).toBe(2);
  expect(f.read('lead', 'plain-owner', { author: boss }).roles[0]?.unreadDeliveries.count).toBe(1);
  const work = readRoleActivity(f.reader, outsider, { scope: { company, assignmentId: 'job' },
    snapshotId: 'by-work', connectionGeneration: 1 });
  expect(work.roles.map(({ role }) => role.roleId)).toEqual(['lead', 'worker']);

  f.commit('intervention-evidence', tx => tx.apply({ rows: [change('conversations.roundDelivery', JSON.stringify(['visible', 'lead']),
    { message: { role: lead, conversationId, messageId: 'visible' }, commandId: 'command-visible', state: 'vendorAccepted' })] }));
  const reopen = readRoleChat(f.reader, outsider, firstDelivery!.chat, readGroupDeliveryStatus);
  expect(reopen.messages.find(({ mail }) => mail.messageId === firstDelivery?.chat.messageId)?.source)
    .toMatchObject({ sourceId: 'delivery-visible' });
  expect(reopen.messages.map(({ mail }) => mail.messageId)).not.toContain('hidden');
  expect(reopen.history.messages).toEqual([expect.objectContaining({ message: firstDelivery?.mail, state: 'vendorAccepted' })]);
  const byCommand = readRoleChat(f.reader, outsider, firstDelivery!.chat, readGroupDeliveryStatus, { commandId: 'command-visible' });
  expect(byCommand.history.messages).toEqual(reopen.history.messages);
  f.commit('consume', tx => tx.apply({ rows: [
    change('conversations.delivery', JSON.stringify(['visible', 'lead']), { messageId: 'visible', recipient: lead, memberVersion: 1,
      status: 'consumed', commitSequence: tx.commitSequence }, 2),
    change('conversations.consumePosition', lead.roleId, { throughSequence: firstDelivery?.sourceSequence }),
  ] }));
  expect(f.read('lead', 'cli', outsider).roles[0]?.unreadDeliveries).toMatchObject({
    count: 0, processedThrough: firstDelivery?.sourceSequence,
  });
}));

it('pages committed activity by original sequence and breaks same-commit ties without renumbering', () => fixture(f => {
  f.commit('one-batch', tx => tx.apply({ events: Array.from({ length: 102 }, (_, i) =>
    event('occupancy.fixture', worker, String(i).padStart(3, '0'))) }));
  const first = f.read('worker');
  expect(first.events).toHaveLength(100);
  expect(first.position.complete).toBe(false);
  f.commit('newer-commit', tx => tx.apply({ events: [event('occupancy.fixture', worker, 'newer')] }));
  const earlier = f.read('worker', 'page', viewer, undefined, first.position.nextCursor);
  expect(earlier.events.map(({ eventId }) => eventId)).toEqual(['000', '001']);
  expect(earlier.position.watermark).toBe(first.position.watermark);
  expect(() => f.read('lead', 'wrong-scope', viewer, undefined, first.position.nextCursor)).toThrow('params.cursor');
}));
