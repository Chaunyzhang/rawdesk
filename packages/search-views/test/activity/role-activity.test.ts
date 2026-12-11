import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, it, onTestFinished } from 'vitest';
import type { ExclusivePosition, InstanceAddress, Message, MessageAuthor, RecipientReceipt, RoleAddress } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import type { HandoffStatus, RoundRef } from '@rawdesk/contracts/round';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { readGroupDeliveryStatus } from '@rawdesk/sqlite-store/group-read';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import {
  activitySnapshot, mergeRoleSnapshots, readActivityUpdates, readRoleActivity, readRoleChat,
  readRoleInterrupt, readRoundToolRows,
} from '../../src/role-activity.js';

const world = { worldId: 'studio', deviceId: 'mac', instanceId: 'test' };
const role = (roleId: string) => ({ ...world, roleId });
const lead = role('lead'), worker = role('worker'), reviewer = role('reviewer');
const author = (role: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const boss: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const viewer = { author: boss, trustedOwner: true };
const outsider = { author: author(reviewer) };
const tree = { launchId: 'tree-launch', treeId: 'tree', treeGeneration: 1 };
const session = { driverLaunchId: 'driver-process', tree, vendorInstanceId: 'vendor-process' };
const workspace = { ownerDeviceId: 'mac', rootId: 'office', relativePath: 'worker' };
const conversationId = 'owner/lead';
const first: RoundRef = { role: worker, attemptId: 'attempt-a', sessionId: 'session', occupancyGeneration: 1, roundId: 'round-a' };
const second: RoundRef = { ...first, attemptId: 'attempt-b', roundId: 'round-b' };
const vendor = (round: RoundRef) => ({ round, vendorSessionId: 'native-session', vendorConnectionGeneration: 2, vendorRoundId: round.roundId });
const recordId = (sourceId: string, holder: InstanceAddress = world) => JSON.stringify([holder.deviceId, holder.instanceId, sourceId]);
const change = (domain: string, id: string, value: Record<string, unknown>, version = 1) =>
  ({ ref: { domain, id }, expectedVersion: version - 1, next: { value, version } });
const event = (kind: string, target: RoleAddress, id: string, data: Record<string, unknown> = {}) =>
  ({ kind, target, eventId: id, commandId: 'command-' + id, data });

interface RoleActivityPoolSlot {
  directory: string;
  db: DatabaseSync;
  reader: DatabaseSync;
  rawPrepare: DatabaseSync['prepare'];
  rawExec: DatabaseSync['exec'];
  resetSql: string;
}

const activityPool: RoleActivityPoolSlot[] = [];
const activePoolSlots = new Set<RoleActivityPoolSlot>();
const activityPoolRoots = new Set<string>();

function destroyPoolSlot(slot: RoleActivityPoolSlot): void {
  activePoolSlots.delete(slot);
  try { if (slot.reader.isOpen) slot.reader.close(); } catch {}
  try { if (slot.db.isOpen) slot.db.close(); } catch {}
  activityPoolRoots.delete(slot.directory);
  try { rmSync(slot.directory, { recursive: true, force: true }); } catch {}
}

afterAll(() => {
  for (const slot of activityPool.splice(0)) destroyPoolSlot(slot);
  for (const slot of [...activePoolSlots]) destroyPoolSlot(slot);
  for (const dir of [...activityPoolRoots]) {
    activityPoolRoots.delete(dir);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function fixture(run: (f: ReturnType<typeof setup>) => void) {
  let slot: RoleActivityPoolSlot | undefined;
  while (activityPool.length > 0 && !slot) {
    const c = activityPool.pop()!;
    if (!c.db.isOpen || !c.reader.isOpen || c.db.prepare !== c.rawPrepare || c.db.exec !== c.rawExec) {
      try { if (c.reader.isOpen) c.reader.close(); } catch {}
      try { if (c.db.isOpen) c.db.close(); } catch {}
      rmSync(c.directory, { recursive: true, force: true });
      continue;
    }
    try {
      if (c.db.isTransaction) c.rawExec.call(c.db, 'ROLLBACK');
      c.rawExec.call(c.db, c.resetSql);
      slot = c;
    } catch {
      try { if (c.reader.isOpen) c.reader.close(); } catch {}
      try { if (c.db.isOpen) c.db.close(); } catch {}
      rmSync(c.directory, { recursive: true, force: true });
    }
  }
  if (!slot) {
    const directory = mkdtempSync(join(tmpdir(), 'rawdesk-role-activity-'));
    activityPoolRoots.add(directory);
    const path = join(directory, 'world.sqlite');
    const db = openWorldDatabase({ path, world, testSkipSync: true });
    const rawPrepare = db.prepare, rawExec = db.exec;
    const tables = (rawPrepare.call(db,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all() as { name: string }[]).map(r => r.name);
    const resetSql = 'BEGIN IMMEDIATE;\n' + tables.map(t => `DELETE FROM "${t}";`).join('\n') +
      '\nUPDATE world_state SET commit_sequence=0 WHERE singleton=1;\nCOMMIT;';
    const reader = new DatabaseSync(path, { readOnly: true });
    slot = { directory, db, reader, rawPrepare, rawExec, resetSql };
    activePoolSlots.add(slot);
  }
  try {
    run(setup(slot.db, slot.reader, true));
  } finally {
    if (slot.db.isOpen && slot.reader.isOpen && slot.db.prepare === slot.rawPrepare && slot.db.exec === slot.rawExec) {
      activityPool.push(slot);
    } else {
      try { if (slot.reader.isOpen) slot.reader.close(); } catch {}
      try { if (slot.db.isOpen) slot.db.close(); } catch {}
      rmSync(slot.directory, { recursive: true, force: true });
    }
  }
}

function setup(db: DatabaseSync, reader: DatabaseSync, seedOrg = true) {
  const writer = worldTransactions(db, world);
  const caller = { source: world, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  type Tx = Parameters<Parameters<typeof writer.commit>[2]>[0];
  function commit(commandId: string, apply: (tx: Tx) => void) {
    const receipt = writer.commit({ target: world, commandId, method: 'fixture', protocolMajor: 1, params: {} }, caller, tx => {
      apply(tx);
      return { status: 'applied', commandId, result: {}, commitSequence: tx.commitSequence };
    });
    expect(receipt.status).toBe('applied');
    return watermark(db);
  }
  if (seedOrg) {
    commit('organization', tx => tx.apply({ rows: [
      change('organization.world', world.worldId, { roleIds: ['lead', 'worker', 'reviewer'] }),
      ...[lead, worker, reviewer].map(role => change('organization.role', role.roleId, { displayName: role.roleId })),
      change('organization.worker', worker.roleId, { role: worker, scope: 'node', worldId: world.worldId, scopeId: 'film', version: 1, archived: false }),
      change('workspaces.worktree', 'checkout', { worktreeId: 'checkout', worker, state: 'active', version: 1,
        holder: world, repository: { workspace }, checkout: { workspace, volumeId: 'volume', fileId: 'directory' } }),
    ] }));
  }

  const read = (roleId?: string, requestId = 'cli', who: Parameters<typeof readRoleActivity>[1] = viewer,
    cursor?: string) => readRoleActivity(reader, who, { scope: { world,
      ...(roleId !== undefined && { roleId }) }, snapshotId: requestId, connectionGeneration: 1,
    ...(cursor !== undefined && { cursor }) });
  const subscribe = (roleId: string | undefined, after: ExclusivePosition, requestId = 'sub',
    who: Parameters<typeof readActivityUpdates>[1] = viewer) => readActivityUpdates(reader, who, {
    scope: { world, ...(roleId !== undefined && { roleId }) }, snapshotId: requestId, connectionGeneration: 1, after });

  function start(round: RoundRef, version: number, report: 'numbered' | 'unnumbered' | 'attemptOnly' = 'numbered',
    execution: InstanceAddress = world) {
    const { role, sessionId, occupancyGeneration, attemptId } = round;
    const binding = { round, execution, accountRef: 'account' };
    return commit(attemptId, tx => tx.apply({ rows: [
      change('occupancy.current', role.roleId, { role, sessionId, occupancyGeneration, attemptId, execution, accountRef: 'account' }, version),
      change('occupancy.attempt', attemptId, { binding, state: 'inRound', tree }),
      ...(report === 'attemptOnly' ? [] : [
        change('execution.hostSession', attemptId, session),
        change('execution.vendorRound', attemptId, report === 'numbered' ? vendor(round) : {
          round, vendorSessionId: 'native-session', vendorConnectionGeneration: 2,
        }),
      ]),
    ] }));
  }
  return { db, reader, commit, read, subscribe, start };
}

type Transaction = Parameters<Parameters<ReturnType<typeof setup>['commit']>[1]>[0];

function letter(tx: Transaction, messageId: string, sender: RoleAddress, recipient: RoleAddress, causeId: string,
  delivery?: string, causeKind: Message['causeKind'] = 'assignment', oldRecordId?: string) {
  const mail: Message = { messageId, sender: author(sender), conversationId, recipients: [recipient], memberVersion: 1,
    scope: 'node', worldId: sender.worldId, scopeId: 'film',
    body: 'work: ' + messageId, commandId: 'command-' + messageId, causeKind, causeId, commitSequence: tx.commitSequence,
    ...(oldRecordId && { recordId: oldRecordId }) };
  const receipt: RecipientReceipt = { messageId, recipient, memberVersion: 1, commitSequence: tx.commitSequence, status: 'pending' };
  tx.apply({ rows: [change('conversations.message', messageId, mail), change('conversations.delivery',
    JSON.stringify([messageId, recipient.roleId]), receipt)],
    events: [{ ...event(delivery ? 'assignments.delivered' : 'conversation.sent', recipient, messageId,
      { messageId, ...(delivery && { assignmentId: causeId, deliveryId: delivery }) }), causeId }] });
}

function seedAssignment(tx: Transaction, assignmentId: string) {
  const messageId = 'dispatch-' + assignmentId;
  letter(tx, messageId, lead, worker, assignmentId);
  tx.apply({ rows: [change('assignments.assignment', assignmentId, { assignmentId, dispatchCommandId: 'command-' + messageId,
    origin: { role: lead, conversationId, messageId }, offeredTo: worker, workspace, scope: 'node', worldId: lead.worldId, scopeId: 'film' })] });
}

function seedDelivery(tx: Transaction, assignmentId: string, messageId: string, oldRecordId?: string) {
  const deliveryId = 'delivery-' + messageId;
  letter(tx, messageId, worker, lead, assignmentId, deliveryId, 'assignment', oldRecordId);
  tx.apply({ rows: [change('assignments.delivery', deliveryId, { deliveryId, assignmentId, commandId: 'command-' + messageId,
    sender: { role: worker }, initiator: author(worker), mail: { role: lead, conversationId, messageId }, artifacts: [] })] });
}

it('merges partial snapshots using the latest known role state and blocking calls', () => fixture(f => {
  f.start(first, 1);
  const started = f.read();
  f.commit('worker-running-tool', tx => tx.apply({ rows: [
    change('occupancy.liveResource', 'tool', { resource: { kind: 'tool', requestId: 'tool-request', state: 'live',
      sourceRef: 'tool-start', target: vendor(first) } }),
  ] }));
  const current = f.read();
  const partial = { ...current, position: { ...current.position, complete: false },
    roles: current.roles.filter(({ role }) => role.roleId !== worker.roleId) };
  const merged = mergeRoleSnapshots(started, partial);
  expect(merged.roles.find(({ role }) => role.roleId === worker.roleId)?.state).toBe('inRound');
  expect(mergeRoleSnapshots(merged, started)).toBe(merged);
  expect(mergeRoleSnapshots(merged, current).roles.find(({ role }) => role.roleId === worker.roleId))
    .toMatchObject({ blockingCalls: [{ requestId: 'tool-request', target: vendor(first) }] });
}));

it('tracks pending original sources through role closure and subscription updates', () => fixture(f => {
  f.start(first, 1);
  const pendingPosition = f.commit('pending-tool', tx => tx.apply({ rows: [
    change('memory.roundSource', 'pending-tool', {
      holder: world, sourceId: 'pending-tool', round: first, scope: 'world', worldId: world.worldId,
      commandId: 'cmd-pending-tool', causeId: 'origin', settingsVersion: 'v1',
    }),
  ] }));
  f.commit('worker-running-tool', tx => tx.apply({ rows: [
    change('occupancy.liveResource', 'tool', { resource: { kind: 'tool', requestId: 'tool-request', state: 'live',
      sourceRef: 'tool-start', target: vendor(first) } }),
  ] }));
  const current = f.read();
  const closedSequence = f.commit('archive-worker', tx => tx.apply({ rows: [
    change('organization.worker', 'worker', { role: worker, parent: lead, version: 2, archived: true }, 2),
    change('occupancy.current', 'worker', { role: worker, occupancyGeneration: 1, attemptId: first.attemptId }, 2),
  ], events: [event('occupancy.closed', worker, 'closed')] }));
  const closed = f.read('worker');
  const desktop = f.read('worker', 'desktop');
  const update = f.subscribe('worker', current.resumeAfter!, 'subscription');
  expect(closed.roles[0]).toMatchObject({ state: 'archived', chat: { role: worker, conversationId: 'owner/worker' },
    resources: [{ resource: { requestId: 'tool-request' } }], blockingCalls: [] });
  expect(closed.events.map(({ kind }) => kind)).toEqual(['occupancy.closed']);
  expect(desktop.position.watermark).toBe(closedSequence);
  expect(desktop.roles).toEqual(closed.roles);
  expect(update.caughtUp).toBe(true);
  expect(update.through).toEqual({ commitSequence: closedSequence, atCommitEnd: true });
  expect(update.events.at(-1)?.data).toMatchObject({ originalsThrough: pendingPosition - 1, position: { watermark: closedSequence } });
  expect(update.events.map(({ commitSequence }) => commitSequence)).toEqual([closedSequence, closedSequence]);
  expect(getValidator('#/definitions/ActivityUpdate')(update)).toBe(true);
  expect(getValidator('#/definitions/ActivitySnapshot')(activitySnapshot(closed))).toBe(true);
  expect(watermark(f.db)).toBe(closedSequence);
}));

it('keeps a late tool result and interrupt on their original attempt, with stable row IDs under replay', () => fixture(f => {
  f.start(first, 1);
  const writeTool = (round: RoundRef, id: string, kind: string, toolCallId?: string, parentToolCallId?: string) =>
    f.commit(id, tx => tx.apply({ rows: [change('execution.finalEvidence', id, { round, sourceId: id, holder: world,
      activity: { kind, toolCallId, parentToolCallId }, sourceSequence: tx.commitSequence })] }));
  writeTool(first, 'result-first', 'toolResult', 'same');
  const waiting = readRoundToolRows(f.reader, viewer, first);
  expect(waiting.rows[0]?.pairedRowId).toBeUndefined();
  f.commit('original-interrupt', tx => tx.apply({ rows: [change('occupancy.interrupt', first.attemptId, {
    round: first, commandId: 'stop-original', cancelState: 'sent',
  }), change('occupancy.attempt', first.attemptId, { binding: { round: first, execution: world, accountRef: 'account' },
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
  const binding = { round: first, execution: world, accountRef: 'account' };
  const scope = { world, roleId: worker.roleId };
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
      origin: { role: lead, conversationId, messageId: 'dispatch' }, offeredTo: worker, workspace, scope: 'node', worldId: world.worldId, scopeId: 'film' })] });
    for (const id of ['visible', 'hidden']) {
      letter(tx, id, worker, lead, 'job', 'delivery-' + id);
      tx.apply({ rows: [change('assignments.delivery', 'delivery-' + id, { deliveryId: 'delivery-' + id,
        assignmentId: 'job', commandId: 'command-' + id, sender: { role: worker }, initiator: author(worker),
        mail: { role: lead, conversationId, messageId: id }, artifacts: [] })] });
    }
    tx.apply({ rows: [
      change('conversations.blindReply', 'blind', { conversationId, replyId: 'blind-one', memberVersion: 1,
        body: 'before reveal', author: author(worker), collector: author(lead),
        sourceRefs: [{ holder: world, recordId: recordId('delivery-hidden'), sourceId: 'delivery-hidden' }],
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
  const work = readRoleActivity(f.reader, outsider, { scope: { world, assignmentId: 'job' },
    snapshotId: 'by-work', connectionGeneration: 1 });
  expect(work.roles.map(({ role }) => role.roleId)).toEqual(['lead', 'worker']);

  f.commit('intervention-evidence', tx => tx.apply({ rows: [change('conversations.roundDelivery', JSON.stringify(['visible', 'lead']),
    { message: { role: lead, conversationId, messageId: 'visible' }, commandId: 'command-visible', state: 'vendorAccepted' })] }));
  const reopen = readRoleChat(f.reader, outsider, firstDelivery!.chat);
  expect(reopen.entries.find(entry => entry.kind === 'message' && entry.value.messageId === firstDelivery?.chat.messageId)?.value.recordId)
    .toBe(recordId('delivery-visible'));
  expect(reopen.entries.map(entry => entry.value.messageId)).not.toContain('hidden');
  const history = readGroupDeliveryStatus(f.reader, outsider, lead, { conversationId });
  expect(history.messages).toEqual([expect.objectContaining({ message: firstDelivery?.mail, state: 'vendorAccepted' })]);
  const byCommand = readGroupDeliveryStatus(f.reader, outsider, lead, { commandId: 'command-visible' });
  expect(byCommand.messages).toEqual(history.messages);
  f.commit('consume', tx => tx.apply({ rows: [
    change('conversations.delivery', JSON.stringify(['visible', 'lead']), { messageId: 'visible', recipient: lead, memberVersion: 1,
      status: 'consumed', commitSequence: tx.commitSequence }, 2),
  ] }));
  expect(f.read('lead', 'cli', outsider).roles[0]?.unreadDeliveries).toEqual({ count: 0, items: [] });
}));

it('pages committed activity by original sequence and breaks same-commit ties without renumbering', () => fixture(f => {
  f.commit('one-batch', tx => tx.apply({ events: Array.from({ length: 102 }, (_, i) =>
    event('occupancy.fixture', worker, String(i).padStart(3, '0'))) }));
  const first = f.read('worker');
  expect(first.events).toHaveLength(100);
  expect(first.position.complete).toBe(false);
  f.commit('newer-commit', tx => tx.apply({ events: [event('occupancy.fixture', worker, 'newer')] }));
  const earlier = f.read('worker', 'page', viewer, first.position.nextCursor);
  expect(earlier.events.map(({ eventId }) => eventId)).toEqual(['000', '001']);
  expect(earlier.position.watermark).toBe(first.position.watermark);
  expect(() => f.read('lead', 'wrong-scope', viewer, first.position.nextCursor)).toThrow('params.cursor');
}));

it.each([
  ['when the vendor round has no turn ID', 'unnumbered'],
  ['before hostSession and vendorRound are recorded', 'attemptOnly'],
] as const)('pairs Claude and agy style tools %s', (_, report) => fixture(f => {
  f.start(first, 1, report);
  f.commit('tool-activity', tx => {
    const observation = (id: string, activity: Record<string, unknown>) =>
      change('execution.finalEvidence', id, { sourceId: id, holder: world, round: first, activity });
    tx.apply({ rows: [
      observation('bash-result', { kind: 'toolResult', toolCallId: 'bash', taskId: 'spawned-task' }),
      observation('bash-call', { kind: 'command', toolCallId: 'bash', toolName: 'Bash' }),
      observation('agent-call', { kind: 'subagent', toolCallId: 'agent', toolName: 'Agent' }),
      observation('agent-result', { kind: 'toolResult', toolCallId: 'agent', taskId: 'spawned-agent' }),
      observation('agent-start', { kind: 'subagent', toolCallId: 'agent', taskId: 'spawned-agent' }),
      observation('child-other', { kind: 'toolResult', toolCallId: 'bash', parentToolCallId: 'nested-child' }),
      observation('agy-call', { kind: 'toolCall', toolCallId: 'acp', toolName: 'read' }),
      observation('agy-result', { kind: 'toolResult', toolCallId: 'acp' }),
    ] });
  });
  const { rows } = readRoundToolRows(f.reader, viewer, first);
  const byId = new Map(rows.map(row => [row.observation.source.sourceId, row]));
  expect(rows).toHaveLength(7);
  for (const tool of ['bash', 'agent', 'agy']) {
    expect(byId.get(tool + '-call')?.pairedRowId).toBe(byId.get(tool + '-result')?.rowId);
    expect(byId.get(tool + '-result')?.pairedRowId).toBe(byId.get(tool + '-call')?.rowId);
  }
  expect(byId.get('child-other')?.pairedRowId).toBeUndefined();
}));

it('preserves the role version and adds the world version to query and subscription events', () => fixture(f => {
  const before = f.read('worker').resumeAfter!;
  f.commit('change-role', tx => tx.apply({ rows: [change('organization.role', worker.roleId, { displayName: 'Updated' }, 2)] }));
  const snapshot = activitySnapshot(f.read('worker'));
  const events = f.subscribe('worker', before, 'subscription').events;
  for (const event of [snapshot.events.at(-1), events.at(-1)]) {
    expect(event).toMatchObject({ kind: 'activity.roleSnapshot',
      data: { organizationVersion: 2, worldOrganizationVersion: 1, displayName: 'Updated' } });
    expect(getValidator('#/definitions/ActivityEvent')(event)).toBe(true);
  }
}));

it('uses the collected canonical record for mail, activity and tool rows, and otherwise preserves source references', () => fixture(f => {
  f.start(first, 1);
  const remote = { deviceId: 'remote', instanceId: 'execution' };
  f.commit('source-records', tx => {
    seedAssignment(tx, 'job');
    seedDelivery(tx, 'job', 'collected', recordId('old-mail-id'));
    for (const id of ['saved-tool', 'pending-tool']) tx.apply({ rows: [change('execution.finalEvidence', id,
      { sourceId: id, round: first, holder: remote, activity: { kind: 'toolCall', toolCallId: id } })] });
    tx.apply({ rows: [
      change('memory.original', recordId('saved-tool', remote), { recordId: recordId('saved-tool', remote),
        holder: remote, sourceId: 'saved-tool', role: worker }),
    ] });
  });
  const faulty = worldTransactions(f.db, world, undefined, {
    onMemoryStage() { throw Error('Inject memory_pub SAVEPOINT fault'); },
  });
  expect(faulty.commit({ target: world, commandId: 'pending-delivery', method: 'fixture', protocolMajor: 1, params: {} },
    { source: world, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, tx => {
      seedDelivery(tx, 'job', 'collecting', recordId('another-mail-id'));
      return { status: 'applied', commandId: 'pending-delivery', result: {}, commitSequence: tx.commitSequence };
    }).status).toBe('applied');
  const chat = readRoleChat(f.reader, outsider, { role: lead, conversationId });
  const byMessage = new Map(chat.entries.filter(row => row.kind === 'message').map(row => [row.value.messageId, row]));
  const collected = recordId('delivery-collected');
  expect(byMessage.get('collected')).toMatchObject({ value: { recordId: collected } });
  expect(byMessage.get('collecting')).toBeUndefined();
  const events = new Map(f.read('lead', 'events', outsider).events.map(row => [row.eventId, row.data.source]));
  expect(events.get('collected')).toEqual({
    holder: { deviceId: world.deviceId, instanceId: world.instanceId }, sourceId: 'delivery-collected', recordId: collected,
  });
  expect(events.get('collecting')).toEqual({
    holder: { deviceId: world.deviceId, instanceId: world.instanceId }, sourceId: 'delivery-collecting',
  });
  expect(readRoundToolRows(f.reader, outsider, first).rows.map(row => row.observation.source)).toEqual([
    { holder: remote, sourceId: 'pending-tool' },
    { holder: remote, sourceId: 'saved-tool', recordId: recordId('saved-tool', remote) },
  ]);
}));

function seedBlindAndCorrections(f: ReturnType<typeof setup>) {
  f.start(first, 1);
  const local = { holder: world, sourceId: 'local-action', round: first };
  const remote = { holder: { deviceId: 'remote', instanceId: 'execution' }, sourceId: 'remote-action', round: first };
  f.commit('blind-and-corrections', tx => {
    for (const src of [local, remote]) tx.apply({ rows: [
      change('execution.finalEvidence', src.sourceId, { ...src, kind: 'action', occurredAtMs: 100, body: src.sourceId,
        scope: 'node', worldId: world.worldId, scopeId: 'film', commandId: 'cmd-' + src.sourceId, causeId: 'origin', settingsVersion: 'v1' }),
      change('memory.roundSource', src.sourceId, { ...src, scope: 'node', worldId: world.worldId, scopeId: 'film',
        commandId: 'cmd-' + src.sourceId, causeId: 'origin', settingsVersion: 'v1' }),
    ] });
    tx.apply({ rows: [change('conversations.blindReply', 'sealed', { conversationId, replyId: 'sealed', memberVersion: 1,
      body: 'sealed reply', author: author(worker), collector: author(lead), sourceRefs: [local, remote],
      receipt: { commandId: 'sealed', commitSequence: tx.commitSequence } })] });
    letter(tx, 'private-correction', worker, lead, 'local-action', undefined, 'action');
    letter(tx, 'remote-correction', worker, lead, 'remote-action', undefined, 'correction');
    letter(tx, 'public-letter', worker, lead, 'public-cause', undefined, 'message');
    const message = { role: lead, conversationId, messageId: 'private-correction' };
    // The correction targets the execution role and is stored under its own mail ID.
    const toWorker = { ...message, role: worker, messageId: 'to-worker' };
    letter(tx, 'to-worker', lead, worker, 'local-action', undefined, 'action');
    tx.apply({ rows: [
      change('conversations.correction', 'to-worker', { originalAction: local, message: toWorker, commandId: 'command-to-worker' }),
      change('approvals.action', 'approval-action', { binding: { actionId: 'approval-action', mailbox: { role: lead,
        conversationId, messageId: 'public-letter' }, originalAction: remote, execution: remote.holder,
        request: { kind: 'vendor', target: vendor(first), vendorRequestId: 'remote-request' } } }),
    ], events: [
      { ...event('approvals.approved', lead, 'approval-vote'), causeId: 'approval-action' },
      event('approvals.correction', worker, 'nested-correction', { message: toWorker, originalAction: local }),
      event('approvals.correction', lead, 'action-reference', { message: { role: lead, conversationId, messageId: 'public-letter' },
        originalAction: remote }),
    ] });
  });
}

it('redacts blind source blockers and corrections from unauthorized viewers', () => fixture(f => {
  seedBlindAndCorrections(f);
  // Neither the unrelated transport receipt nor the absence of a provider row
  // proves a right to the message / managed action addressed by the blocker.
  const blockers: HandoffStatus['blockers'] = [
    { kind: 'queuedInput', requestId: 'to-worker', target: vendor(first), sourceRef: 'enqueue-receipt', state: 'unconfirmed' },
    { kind: 'approval', requestId: 'approval-action', target: vendor(first), sourceRef: 'card-receipt', state: 'live' },
  ];
  const blocking = (who: Parameters<typeof readRoleActivity>[1]) => readRoleActivity(f.reader, who, {
    scope: { world, roleId: worker.roleId }, connectionGeneration: 1, snapshotId: 'private-blockers',
    readHandoff: () => ({ state: 'blocked', target: vendor(first), session, positions: [], blockers }),
  }).roles[0]?.blockingCalls;
  expect(blocking(outsider)).toEqual([]);
  expect(blocking(viewer)).toEqual(blockers);
  expect(readGroupDeliveryStatus(f.reader, outsider, worker, { conversationId }).corrections).toEqual([]);
  expect(readGroupDeliveryStatus(f.reader, viewer, worker, { conversationId }).corrections.map(row => row.message.messageId)).toEqual(['to-worker']);
}));

it('hides blind-caused chat messages and events from unauthorized viewers while preserving ordinary mail', () => fixture(f => {
  seedBlindAndCorrections(f);
  const openChat = (role: RoleAddress, who: Parameters<typeof readRoleChat>[1]) =>
    readRoleChat(f.reader, who, { role, conversationId });
  expect(openChat(lead, outsider).entries.map(row => row.value.messageId)).toContain('public-letter');
  expect(openChat(lead, outsider).entries.map(row => row.value.messageId)).not.toContain('private-correction');
  expect(openChat(lead, outsider).entries.map(row => row.value.messageId)).not.toContain('remote-correction');
  expect(openChat(lead, outsider).entries.map(row => row.value.messageId)).not.toContain('to-worker');
  const eventIds = f.read(undefined, 'events', outsider).events.map(row => row.eventId);
  expect(eventIds).toContain('public-letter');
  for (const id of ['private-correction', 'remote-correction', 'to-worker', 'approval-vote', 'nested-correction', 'action-reference'])
    expect(eventIds).not.toContain(id);
  expect(f.read().events.map(row => row.eventId)).toEqual(expect.arrayContaining(['approval-vote', 'nested-correction', 'action-reference']));
}));

function seedOriginalRequests(f: ReturnType<typeof setup>) {
  f.start(first, 1);
  const oldTarget = vendor(first);
  const approval = { kind: 'approval' as const, requestId: 'permission', sourceRef: 'permission-original', target: oldTarget, state: 'live' as const };
  const form = { vendorRequestId: 'form', sourceRef: 'form-source', target: oldTarget,
    fields: [{ kind: 'secret', fieldId: 'secret', label: 'private-label', options: [{ label: 'hidden', optionId: 'secret-option' }] },
      { kind: 'text', fieldId: 'question', label: 'Question' }] };
  const requestKey = (id: string) => JSON.stringify([first.attemptId, id]);
  f.commit('original-requests', tx => tx.apply({ rows: [
    change('execution.mailIntent', first.attemptId, { round: first, intentId: 'open-original', causeId: 'origin',
      commandId: 'open-command', conversationId, messageIds: [], credentials: [['hidden-account', 1]] }),
    change('execution.openInput', first.attemptId, { vendorRequestId: 'open-vendor' }),
    change('execution.providerRequest', requestKey('permission'), { attemptId: first.attemptId, actionId: 'permission-original', toolCallId: 'tool' }),
    change('execution.providerRequest', requestKey('permission-only'), { attemptId: first.attemptId, actionId: 'second-original', toolCallId: 'second-tool' }),
    change('execution.providerRequest', requestKey('form'), { attemptId: first.attemptId, form }),
    change('execution.reconciliation', JSON.stringify([first.attemptId, 'open-original', null]), {
      decision: { round: first, originalRequestId: 'open-original', state: 'abandoned' },
      externalEffect: { state: 'unknown', sourceRef: 'original-finding' },
    }),
    change('occupancy.liveResource', 'permission-resource', { resource: approval }),
    change('conversations.blindReply', 'sealed-provider', { conversationId, replyId: 'sealed-provider', memberVersion: 1,
      body: 'sealed provider source', author: author(worker), collector: author(lead),
      sourceRefs: [{ holder: world, sourceId: 'form-source' }], receipt: { commandId: 'sealed-provider', commitSequence: tx.commitSequence } }),
  ] }));
  const handoff: HandoffStatus = { target: oldTarget, state: 'released', session, blockers: [], positions: [] };
  const inspect = (report = handoff, who: Parameters<typeof readRoleActivity>[1] = viewer) =>
    readRoleActivity(f.reader, who, { scope: { world, roleId: worker.roleId }, snapshotId: 'original-requests',
      connectionGeneration: 1, readHandoff: () => report }).roles[0];
  return { oldTarget, approval, form, requestKey, handoff, inspect };
}

it('projects open requests, provider requests, reconciliations, and blind redactions on an active role', () => fixture(f => {
  const { approval, handoff, inspect } = seedOriginalRequests(f);
  const active = inspect();
  expect(active).toMatchObject({ state: 'inRound', openRequest: { intentId: 'open-original', vendorRequestId: 'open-vendor' },
    providerRequests: expect.arrayContaining([
      expect.objectContaining({ vendorRequestId: 'permission', actionId: 'permission-original', toolCallId: 'tool' }),
      expect.objectContaining({ vendorRequestId: 'form', form: { sourceRef: 'form-source', fields: [
        { kind: 'secret', fieldId: 'secret', label: 'secret' }, { kind: 'text', fieldId: 'question', label: 'Question' },
      ] } }),
    ]),
    reconciliations: [{ decision: { round: first, state: 'abandoned' }, externalEffect: { state: 'unknown' } }],
  });
  expect(active?.blockingCalls.map(call => call.requestId)).toEqual(['permission', 'form', 'permission-only']);
  expect(JSON.stringify(active)).not.toContain('hidden-account');
  const untrusted = inspect({ ...handoff, blockers: [{ ...approval, requestId: 'form', sourceRef: 'opaque' }] }, outsider);
  expect(untrusted?.providerRequests?.map(request => request.vendorRequestId)).toEqual(['permission', 'permission-only']);
  expect(untrusted?.blockingCalls.map(call => call.requestId)).toEqual(['permission', 'permission-only']);
}));

it('requires closed requests, no blockers, and verified release before reporting idleReleased', () => fixture(f => {
  const { oldTarget, approval, form, requestKey, handoff, inspect } = seedOriginalRequests(f);
  const binding = { round: first, execution: world, accountRef: 'account' };
  f.commit('round-terminal', tx => tx.apply({ rows: [
    change('occupancy.attempt', first.attemptId, { binding, state: 'idle', tree, terminalSourceId: 'terminal' }, 2),
  ] }));
  expect(inspect()?.state).toBe('idle');
  const closed = { outcome: 'acknowledged', sourceRef: 'vendor-closed' };
  f.commit('requests-closed', tx => tx.apply({ rows: [
    change('execution.providerRequest', requestKey('form'), { attemptId: first.attemptId, form, closed }, 2),
    change('execution.providerRequest', requestKey('permission'), { attemptId: first.attemptId, actionId: 'permission-original', closed }, 2),
    change('execution.providerRequest', requestKey('permission-only'), { attemptId: first.attemptId, actionId: 'second-original', closed }, 2),
    change('occupancy.liveResource', 'permission-resource', { resource: approval, end: { kind: 'terminal', sourceRef: 'vendor-closed' } }, 2),
  ] }));
  expect(inspect({ ...handoff, blockers: [approval] })?.state).toBe('idle');
  expect(inspect({ ...handoff, target: { ...oldTarget, vendorConnectionGeneration: 9 } })?.state).toBe('idle');
  expect(inspect()?.state).toBe('idleReleased');
  f.commit('unconfirmed-attempt', tx => tx.apply({ rows: [
    change('occupancy.attempt', first.attemptId, { binding, state: 'terminated', tree }, 3),
  ] }));
  expect(inspect()?.state).toBe('terminated');
}));

it('preserves unknown event payloads and only matches organization revision objects', () => fixture(f => {
  const before = f.read().resumeAfter!;
  const revisions = ['not JSON', 3, null, { subject: { kind: 'role', id: worker.roleId } }];
  f.commit('mixed-event-types', tx => tx.apply({ events: [
    event('new.unsupported', worker, 'unknown', { revisions: 'opaque text' }),
    event('new.unsupported', lead, 'unrelated', { revisions: 'more opaque text' }),
    event('organization.changed', lead, 'mixed', { revisions }),
  ] }));
  const query = activitySnapshot(f.read('worker'));
  const update = f.subscribe('worker', before, 'sub').events;
  for (const events of [query.events, update]) {
    expect(events.map(event => event.eventId)).toEqual(expect.arrayContaining(['unknown', 'mixed']));
    expect(events.map(event => event.eventId)).not.toContain('unrelated');
    expect(events.find(event => event.eventId === 'unknown')?.data).toEqual({ revisions: 'opaque text' });
    expect(events.find(event => event.eventId === 'mixed')?.data).toEqual({ revisions });
  }
  expect(getValidator('#/definitions/ActivitySnapshot')(query)).toBe(true);
}));

it('reads interrupts through the public attempt ID and command alias without mixing roles', () => fixture(f => {
  f.start(first, 1);
  const receipt = { round: first, commandId: 'original', cancelState: 'sent' };
  f.commit('interrupt-lookups', tx => tx.apply({ rows: [
    change('occupancy.interrupt', first.attemptId, receipt),
    change('occupancy.interruptCommand', JSON.stringify([worker.roleId, 'alias']), { attemptId: first.attemptId }),
    change('occupancy.interruptCommand', JSON.stringify([lead.roleId, 'other-alias']), { attemptId: first.attemptId }),
  ] }));
  expect(readRoleInterrupt(f.reader, outsider, worker, { attemptId: first.attemptId }).receipt).toEqual(receipt);
  expect(readRoleInterrupt(f.reader, outsider, worker, { commandId: 'alias' }).receipt).toEqual(receipt);
  expect(readRoleInterrupt(f.reader, outsider, lead, { attemptId: first.attemptId }).receipt).toBeUndefined();
  expect(readRoleInterrupt(f.reader, outsider, lead, { commandId: 'other-alias' }).receipt).toBeUndefined();
}));

it('shows original subagent ancestry and stop evidence without exposing the private execution frame', () => fixture(f => {
  f.start(first, 1);
  const target = vendor(first);
  const parent = { kind: 'child', native: { taskId: 'parent', taskGeneration: 3 } };
  const child = { taskId: 'native-child', taskGeneration: 2 };
  const resource = { kind: 'subagent', target, subagentId: 'child', requestId: child.taskId, sourceRef: 'start', state: 'live' };
  f.commit('children', tx => tx.apply({ rows: [
    change('occupancy.subagent', 'child', { subagentId: 'child', child, parent, target, startSourceRef: 'start' }),
    change('occupancy.subagent', 'unknown', { subagentId: 'unknown', child: { ...child, taskId: 'unknown-native' },
      parent: { kind: 'unknown' }, target }),
    change('occupancy.liveResource', 'child-resource', { resource }),
    change('occupancy.liveResource', 'unknown-resource', { resource: { ...resource, subagentId: 'unknown', requestId: 'unknown-native' } }),
    change('occupancy.subagentStop', 'child', { childId: 'child', requestId: 'stop-child',
      send: { state: 'vendorAccepted', sourceRef: 'sent' }, vendorReply: { outcome: 'acknowledged', sourceRef: 'ack' },
      frame: { privateData: 'do not return' } }),
  ] }));
  const started = f.read('worker').roles[0];
  expect(started?.children).toContainEqual(expect.objectContaining({ subagentId: 'unknown', parent: { kind: 'unknown' } }));
  expect(started?.children).toContainEqual(expect.objectContaining({ subagentId: 'child', parent, target,
    stop: { requestId: 'stop-child', state: 'requested', send: { state: 'vendorAccepted', sourceRef: 'sent' },
      vendorReply: { outcome: 'acknowledged', sourceRef: 'ack' } },
  }));
  expect(JSON.stringify(started)).not.toContain('privateData');
  f.commit('child-stopped', tx => tx.apply({ rows: [change('occupancy.liveResource', 'child-resource', { resource,
    end: { kind: 'terminal', sourceRef: 'child-terminal', outcome: 'stopped' } }, 2)] }));
  expect(f.read('worker').roles[0]?.children.find(child => child.subagentId === 'child')?.stop?.state).toBe('stopped');
}));

it('reads an unoccupied role’s account in its registered execution scope', () => fixture(f => {
  const executionScope = { scope: 'node', worldId: world.worldId, scopeId: 'news' };
  f.commit('bind-idle-account', tx => tx.apply({ rows: [
    change('organization.role', lead.roleId, { organization: { archived: false,
      values: { displayName: 'Lead', executionScope } } }, 2),
    change('occupancy.accountBinding', JSON.stringify([lead.roleId, 'node', 'news']), { role: lead, scope: executionScope,
      selection: { accountRef: 'selected-account' }, version: 1, occupancyGeneration: 0 }),
    change('occupancy.accountBinding', JSON.stringify([lead.roleId, 'world', null]), { role: lead,
      scope: { scope: 'world', worldId: world.worldId }, selection: { accountRef: 'other-account' }, version: 1, occupancyGeneration: 0 }),
    change('occupancy.accountStatus', 'selected-account', { state: 'loginRequired' }),
    change('occupancy.accountStatus', 'other-account', { state: 'available' }),
  ] }));
  expect(f.read('lead').roles[0]).toMatchObject({ state: 'loginRequired', accountState: 'loginRequired' });
}));

it('sorts interleaved unread deliveries by original commit and deduplicates repeated event IDs', () => fixture(f => {
  f.commit('two-assignments', tx => { seedAssignment(tx, 'a'); seedAssignment(tx, 'b'); });
  f.commit('first-delivery', tx => seedDelivery(tx, 'b', 'first'));
  f.commit('interleaved-deliveries', tx => { seedDelivery(tx, 'a', 'z'); seedDelivery(tx, 'b', 'a'); });
  f.commit('touch-assignments-in-reverse-order', tx => {
    for (const id of ['a', 'b']) {
      const original = tx.readRow({ domain: 'assignments.assignment', id })!;
      tx.apply({ rows: [change('assignments.assignment', id, original.value, original.version + 1)] });
    }
  });
  const complete = f.read('lead');
  expect(complete.roles[0]?.unreadDeliveries.items.map(item => item.deliveryId)).toEqual(['delivery-first', 'delivery-a', 'delivery-z']);
  const next = { ...complete, position: { ...complete.position, watermark: complete.position.watermark + 1, complete: false },
    events: [...complete.events].reverse() };
  expect(mergeRoleSnapshots(complete, next).events).toEqual(complete.events);
}));

it.each([
  { name: 'vendor accepted', answer: 'vendorAccepted', outcome: undefined, settled: true, beforeTerminal: undefined },
  { name: 'timed out', answer: undefined, outcome: 'timedOut', settled: false, beforeTerminal: 'unconfirmed' },
  { name: 'disconnected after an accepted answer', answer: 'vendorAccepted', outcome: 'disconnected',
    settled: false, beforeTerminal: 'unconfirmed' },
  { name: 'answer possibly sent', answer: 'possiblySent', outcome: undefined, settled: false, beforeTerminal: 'unconfirmed' },
  { name: 'answer not sent', answer: 'notSent', outcome: undefined, settled: false, beforeTerminal: 'live' },
] as const)('projects provider settlement and round release after $name', ({ answer, outcome, settled, beforeTerminal }) => fixture(f => {
  f.start(first, 1);
  const requestId = 'request';
  const target = vendor(first);
  f.commit('provider-reply', tx => tx.apply({ rows: [change('execution.providerRequest',
    JSON.stringify([first.attemptId, requestId]), { attemptId: first.attemptId,
      form: { vendorRequestId: requestId, target, sourceRef: 'form-opened', fields: [] },
      ...(answer && { answer: { receipt: { state: answer, sourceRef: 'answer-sent' } } }),
      ...(outcome && { closed: { outcome, sourceRef: 'vendor-outcome' } }),
    })] }));
  const running = f.read('worker').roles[0];
  expect(running?.providerRequests?.[0]?.vendorRequestId).toBe(requestId);
  expect(running?.blockingCalls.map(({ state }) => state)).toEqual(beforeTerminal ? [beforeTerminal] : []);
  f.commit('ended', tx => tx.apply({ rows: [change('occupancy.attempt', first.attemptId, {
    binding: { round: first, execution: world, accountRef: 'account' }, tree, state: 'idle', terminalSourceId: 'ended',
  }, 2)] }));
  const final = readRoleActivity(f.reader, viewer, { scope: { world, roleId: worker.roleId }, snapshotId: 'round-release',
    connectionGeneration: 1, readHandoff: () => ({ target, session, state: 'released', positions: [], blockers: [] }),
  }).roles[0];
  expect(final?.state).toBe(settled ? 'idleReleased' : 'idle');
  expect(final?.blockingCalls.map(({ state, requestId }) => ({ state, requestId }))).toEqual(settled ? [] :
    [{ requestId, state: 'unconfirmed' }]);
}));

it('applies blind source visibility to child resources and previous-round blockers using original report references', () => fixture(f => {
  const remote = { deviceId: 'execution-host', instanceId: 'execution-instance' };
  f.start(first, 1, 'numbered', remote);
  const hiddenSources: { holder: InstanceAddress; sourceId: string }[] = [];
  function childReport(tx: Transaction, round: RoundRef, subagentId: string, originalRef: string,
    event: 'start' | 'output', hidden: boolean) {
    const child = { taskId: subagentId, taskGeneration: 1 };
    const sourceId = JSON.stringify([round.attemptId, 'action', originalRef, null, 'driver.subagent', JSON.stringify(child), event]);
    const source = { holder: remote, sourceId };
    tx.apply({ rows: [
      change('execution.finalEvidence', sourceId, { ...source, round, originalRef, kind: 'action',
        activity: { kind: 'subagent', taskId: subagentId } }),
      change('memory.roundSource', sourceId, { ...source, round, originalRef }),
    ] });
    if (hidden) hiddenSources.push(source);
  }
  function seedChild(tx: Transaction, round: RoundRef, subagentId: string, sourceRef: string, startSourceRef?: string) {
    const target = vendor(round);
    const child = { taskId: subagentId, taskGeneration: 1 };
    tx.apply({ rows: [
      change('occupancy.subagent', subagentId, { subagentId, target, child, parent: { kind: 'round' },
        ...(startSourceRef && { startSourceRef }) }),
      change('occupancy.liveResource', subagentId, { resource: { kind: 'subagent', requestId: subagentId, subagentId,
        sourceRef, state: 'live', target } }),
    ] });
  }
  const oldApproval = { kind: 'approval' as const, sourceRef: 'permission-row-ref', requestId: 'old-permission',
    state: 'live' as const, target: vendor(first) };
  const oldForm = { ...oldApproval, sourceRef: 'handoff-form-ref', requestId: 'old-form' };
  f.commit('blind-child-and-request-evidence', tx => {
    childReport(tx, first, 'sealed-start', 'raw-child-start', 'start', true);
    childReport(tx, first, 'sealed-start', 'public-progress', 'output', false);
    seedChild(tx, first, 'sealed-start', 'public-progress', 'raw-child-start');
    childReport(tx, first, 'sealed-without-start', 'reused-raw-output', 'output', true);
    seedChild(tx, first, 'sealed-without-start', 'reused-raw-output');
    const actionId = JSON.stringify([first.attemptId, 'action', 'permission-original', 'tool']);
    const action = { holder: remote, sourceId: actionId };
    const formSourceId = JSON.stringify([first.attemptId, 'action', 'form-original', null, 'driver.formPending', oldForm.requestId]);
    const formSource = { holder: remote, sourceId: formSourceId };
    hiddenSources.push(action, formSource);
    tx.apply({ rows: [
      change('memory.roundSource', actionId, { ...action, round: first, originalRef: 'permission-original' }),
      change('execution.finalEvidence', formSourceId, { ...formSource, round: first, originalRef: 'form-original', kind: 'action' }),
      change('memory.roundSource', formSourceId, { ...formSource, round: first, originalRef: 'form-original' }),
      change('occupancy.liveResource', 'old-permission-resource', { resource: oldApproval }),
      change('execution.providerRequest', JSON.stringify([first.attemptId, oldApproval.requestId]), { attemptId: first.attemptId, actionId }),
      change('execution.providerRequest', JSON.stringify([first.attemptId, oldForm.requestId]), {
        attemptId: first.attemptId, form: { target: vendor(first), sourceRef: 'form-original', fields: [] },
      }),
      change('conversations.blindReply', 'sealed-original-evidence', { conversationId, replyId: 'sealed-original-evidence',
        memberVersion: 1, body: 'sealed observations', author: author(worker), collector: author(lead),
        sourceRefs: hiddenSources, receipt: { commandId: 'sealed-original-evidence', commitSequence: tx.commitSequence } }),
      change('occupancy.attempt', first.attemptId, { binding: { round: first, execution: remote, accountRef: 'account' }, state: 'idle',
        tree, terminalSourceId: 'first-ended' }, 2),
    ] });
  });
  f.commit('provider-request-for-private-child', tx => tx.apply({ rows: [
    change('execution.providerRequest', JSON.stringify([first.attemptId, 'child-callback']), { attemptId: first.attemptId,
      child: { taskId: 'sealed-start', taskGeneration: 1 }, closed: { outcome: 'acknowledged', sourceRef: 'answered' } }),
  ] }));
  const requests = (who: typeof outsider) => readRoleActivity(f.reader, who, { scope: { world, roleId: worker.roleId },
    snapshotId: 'child-request', connectionGeneration: 1 }).roles[0]?.providerRequests?.map(request => request.vendorRequestId);
  expect(requests(outsider)).not.toContain('child-callback');
  expect(requests(viewer)).toContain('child-callback');
  f.start(second, 2, 'numbered', remote);
  f.commit('second-round-reuses-raw-ref', tx => {
    childReport(tx, second, 'ordinary-child', 'reused-raw-output', 'output', false);
    seedChild(tx, second, 'ordinary-child', 'reused-raw-output');
  });

  const read = (who: Parameters<typeof readRoleActivity>[1]) =>
    readRoleActivity(f.reader, who, { scope: { world, roleId: worker.roleId }, snapshotId: 'blind-child-status',
      connectionGeneration: 1, readHandoff: () => ({ target: vendor(second), session, state: 'blocked', positions: [],
        blockers: [oldForm] }),
    }).roles[0];
  const privateView = read(outsider);
  expect(privateView?.resources.map(({ resource }) => resource.requestId)).toEqual(['ordinary-child']);
  expect(privateView?.children.map(child => child.subagentId)).toEqual(['ordinary-child']);
  expect(privateView?.blockingCalls.map(call => call.requestId)).toEqual(['ordinary-child']);
  const trusted = read(viewer);
  expect(trusted?.resources.map(({ resource }) => resource.requestId)).toEqual(
    ['old-permission', 'sealed-start', 'sealed-without-start', 'ordinary-child']);
  expect(trusted?.children.map(child => child.subagentId)).toEqual(['sealed-start', 'sealed-without-start', 'ordinary-child']);
  expect(trusted?.blockingCalls.map(call => call.requestId)).toEqual(
    ['old-permission', 'sealed-start', 'sealed-without-start', 'ordinary-child', 'old-form']);
}));

function seedBurstHistory(f: ReturnType<typeof setup>) {
  const baseline = activitySnapshot(f.read());
  // Commit 1: 150 activity events + 3 role changes in one transaction.
  const s1 = f.commit('burst-150', tx => {
    tx.apply({
      rows: [
        change('organization.role', lead.roleId, { displayName: 'Lead 2' }, 2),
        change('organization.role', reviewer.roleId, { displayName: 'Reviewer 2' }, 2),
        change('organization.role', worker.roleId, { displayName: 'Worker 2' }, 2),
      ],
      events: Array.from({ length: 150 }, (_, i) =>
        event('fixture.step', i % 2 === 0 ? worker : lead, `s1-${String(i).padStart(3, '0')}`, { i })),
    });
  });

  // Commit 2: another 100 events + 1 role change so history has 250 events across 2 commits.
  const s2 = f.commit('burst-100', tx => {
    tx.apply({
      rows: [change('organization.role', reviewer.roleId, { displayName: 'Reviewer 3' }, 3)],
      events: Array.from({ length: 100 }, (_, i) =>
        event('fixture.step', lead, `s2-${String(i).padStart(3, '0')}`, { i })),
    });
  });
  return { baseline, s1, s2 };
}

it('anchors ActivitySnapshot resumeAfter and pages more than 200 events at a fixed watermark across concurrent writes', () => fixture(f => {
  const { baseline, s2 } = seedBurstHistory(f);
  expect(baseline.resumeAfter).toEqual({ commitSequence: baseline.position.watermark, atCommitEnd: true });
  expect(baseline.committedThrough).toBe(baseline.position.watermark);
  expect(getValidator('#/definitions/ActivitySnapshot')(baseline)).toBe(true);

  const p1 = activitySnapshot(f.read());
  expect(p1.position.watermark).toBe(s2);
  expect(p1.resumeAfter).toEqual({ commitSequence: s2, atCommitEnd: true });
  expect(p1.committedThrough).toBe(s2);
  expect(p1.events.filter(e => e.kind !== 'activity.roleSnapshot')).toHaveLength(100);
  expect(p1.events.filter(e => e.kind === 'activity.roleSnapshot').map(e => (e.target as RoleAddress).roleId))
    .toEqual(['lead', 'reviewer', 'worker']);

  // New write during paging must NOT shift watermark or re-emit snapshots/resumeAfter on cursor pages.
  f.commit('during-paging', tx => tx.apply({
    events: [event('fixture.step', worker, 's3-0', {})],
  }));
  const p2 = activitySnapshot(f.read(undefined, 'page-2', viewer, p1.position.nextCursor));
  const p3 = activitySnapshot(f.read(undefined, 'page-3', viewer, p2.position.nextCursor));
  expect(p2.position.watermark).toBe(s2);
  expect(p3.position.watermark).toBe(s2);
  expect(p2.resumeAfter).toBeUndefined();
  expect(p3.resumeAfter).toBeUndefined();
  expect(p2.originalsThrough).toBeUndefined();
  expect(p2.events.some(e => e.kind === 'activity.roleSnapshot')).toBe(false);
  expect(p3.events.some(e => e.kind === 'activity.roleSnapshot')).toBe(false);
  expect(p2.events).toHaveLength(100);
  expect(p3.events).toHaveLength(50);
  expect(p3.position.nextCursor).toBeUndefined();
  const pagedIds = [...p3.events, ...p2.events, ...p1.events.filter(e => e.kind !== 'activity.roleSnapshot')].map(e => e.eventId);
  expect(new Set(pagedIds).size).toBe(250);
}));

it('streams 100-item bounded ActivityUpdate batches across commits, preserves scoped ordinals, and rejects invalid cursors', () => fixture(f => {
  const { baseline, s1 } = seedBurstHistory(f);
  const s3 = f.commit('during-paging', tx => tx.apply({
    events: [event('fixture.step', worker, 's3-0', {})],
  }));

  const b1 = f.subscribe(undefined, baseline.resumeAfter!, 'sub-1');
  expect(b1.caughtUp).toBe(false);
  expect(b1.events).toHaveLength(100);
  expect(b1.through).toEqual({ commitSequence: s1, ordinal: b1.events.at(-1)!.ordinal });
  expect(getValidator('#/definitions/ActivityUpdate')(b1)).toBe(true);

  const b2 = f.subscribe(undefined, b1.through, 'sub-2');
  expect(b2.caughtUp).toBe(false);
  expect(b2.events).toHaveLength(100);
  expect(b2.events.filter(e => e.commitSequence === s1 && e.kind === 'activity.roleSnapshot').map(e => (e.target as RoleAddress).roleId))
    .toEqual(['lead', 'reviewer', 'worker']);

  const b3 = f.subscribe(undefined, b2.through, 'sub-3');
  expect(b3.caughtUp).toBe(true);
  expect(b3.through).toEqual({ commitSequence: s3, atCommitEnd: true });
  expect(b3.events.map(e => e.kind).slice(-2)).toEqual(['activity.roleSnapshot', 'fixture.step']);

  const globalReviewerS1 = b2.events.find(e => e.commitSequence === s1 && e.kind === 'activity.roleSnapshot' &&
    (e.target as RoleAddress).roleId === 'reviewer')!;
  const scopedBatch = f.subscribe('reviewer', baseline.resumeAfter!, 'sub-scoped');
  const scopedReviewerS1 = scopedBatch.events.find(e => e.commitSequence === s1 && e.kind === 'activity.roleSnapshot')!;
  expect(scopedReviewerS1.ordinal).toBe(globalReviewerS1.ordinal);

  const quiet = f.subscribe(undefined, b3.through, 'sub-quiet');
  expect(quiet).toEqual({ events: [], from: b3.through, through: b3.through, caughtUp: true });
  expect(() => f.subscribe(undefined, { commitSequence: 1, ordinal: 1, atCommitEnd: true } as ExclusivePosition))
    .toThrow('params.after');
}));

it('keeps readRoleActivity SQL statement count constant across role counts with interrupts and unread deliveries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-t29-counts-'));
  try {
    const dbPath = join(dir, 'world.sqlite');
    const db = openWorldDatabase({ path: dbPath, world, testSkipSync: true });
    try {
      const writer = worldTransactions(db, world);
      const caller = { source: world, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
      const roleList = Array.from({ length: 20 }, (_, i) => `r-${String(i).padStart(2, '0')}`);
      writer.commit({ target: world, commandId: 'seed-20', method: 'fixture', protocolMajor: 1, params: {} }, caller, tx => {
        tx.apply({
          rows: [
            change('organization.world', world.worldId, { roleIds: roleList }),
            ...roleList.map(id => change('organization.role', id, { displayName: id })),
            ...roleList.map(id => {
              const r = role(id);
              const rnd = { role: r, attemptId: `att-${id}`, sessionId: `s-${id}`, occupancyGeneration: 1, roundId: `rnd-${id}` };
              return [
                change('occupancy.current', id, { role: r, sessionId: `s-${id}`, occupancyGeneration: 1, attemptId: `att-${id}`, execution: world }),
                change('occupancy.attempt', `att-${id}`, { binding: { round: rnd, execution: world }, state: 'inRound', tree }),
                change('execution.vendorRound', `att-${id}`, vendor(rnd)),
                change('occupancy.interrupt', `att-${id}`, { round: rnd, commandId: `int-${id}`, cancelState: 'sent' }),
                change('assignments.assignment', `assn-${id}`, {
                  assignmentId: `assn-${id}`, dispatchCommandId: `disp-${id}`, workspace, scope: 'world', worldId: world.worldId,
                  origin: { role: r, conversationId: `owner/${id}`, messageId: `msg-${id}` }, offeredTo: r,
                }),
                change('conversations.message', `msg-${id}`, {
                  messageId: `msg-${id}`, conversationId: `owner/${id}`, sender: boss, recipients: [r],
                  memberVersion: 1, scope: 'world', worldId: world.worldId, body: `b-${id}`, commandId: `disp-${id}`, commitSequence: tx.commitSequence,
                }),
                change('conversations.delivery', JSON.stringify([`msg-${id}`, id]), {
                  messageId: `msg-${id}`, recipient: r, memberVersion: 1, commitSequence: tx.commitSequence, status: 'pending',
                }),
                change('assignments.delivery', `deliv-${id}`, {
                  deliveryId: `deliv-${id}`, assignmentId: `assn-${id}`, commandId: `dcmd-${id}`,
                  sender: { role: r }, initiator: author(r), mail: { role: r, conversationId: `owner/${id}`, messageId: `msg-${id}` }, artifacts: [],
                }),
              ];
            }).flat(),
          ],
        });
        return { status: 'applied', commandId: 'seed-20', result: {}, commitSequence: tx.commitSequence };
      });

      const isVisibilityProbe = (sql: string) =>
        sql.includes('memory_blind') || sql.includes('memory_pending_blind_replies') ||
        sql.includes('memory_message_map') || sql.includes('memory_pending_sources WHERE') ||
        sql.includes('conversations.revealDelivery') || sql.includes("domain='execution.finalEvidence'") ||
        sql.includes('device_id, instance_id, world_id FROM world_state') ||
        sql.includes('WHERE domain=? AND id=?') || sql.includes("domain='assignments.assignment' AND id=?") ||
        sql.includes("domain='memory.original' AND id=?");
      const countReadRoleActivity = (roleId?: string) => {
        const reader = new DatabaseSync(dbPath, { readOnly: true });
        let prepared = 0;
        let readerExecuted = 0;
        let deliveryBatchQueries = 0;
        let singleInterruptLookups = 0;
        let singleDeliveryLookups = 0;
        const origPrepare = reader.prepare.bind(reader);
        reader.prepare = ((sql: string) => {
          if (!isVisibilityProbe(sql)) prepared++;
          const stmt = origPrepare(sql);
          const wrap = <T extends (...args: never[]) => unknown>(fn: T) => ((...args: Parameters<T>) => {
            if (sql.includes("domain='conversations.delivery'") && sql.includes('json_each')) deliveryBatchQueries++;
            if (sql.includes('WHERE domain=? AND id=?') && args[0] === 'occupancy.interrupt') singleInterruptLookups++;
            if (sql.includes('WHERE domain=? AND id=?') && args[0] === 'conversations.delivery') singleDeliveryLookups++;
            if (!isVisibilityProbe(sql)) readerExecuted++;
            return fn(...args);
          }) as T;
          stmt.get = wrap(stmt.get.bind(stmt));
          stmt.all = wrap(stmt.all.bind(stmt));
          stmt.iterate = wrap(stmt.iterate.bind(stmt));
          return stmt;
        }) as typeof reader.prepare;
        try {
          const snap = readRoleActivity(reader, viewer, { scope: { world, ...(roleId !== undefined && { roleId }) }, snapshotId: 's', connectionGeneration: 1 });
          expect(snap.roles).toHaveLength(roleId ? 1 : 20);
          for (const r of snap.roles) {
            expect(r.interrupt?.cancelState).toBe('sent');
            expect(r.unreadDeliveries.count).toBe(1);
          }
          return { prepared, readerExecuted, deliveryBatchQueries, singleInterruptLookups, singleDeliveryLookups };
        } finally {
          reader.close();
        }
      };

      const singleCount = countReadRoleActivity(roleList[0]!);
      const all20Count = countReadRoleActivity(undefined);
      // Global adds only 1 roleIds() SELECT over organization.role compared to scoped read; zero N+1 for interrupts or deliveries!
      expect(all20Count.prepared - singleCount.prepared).toBeLessThanOrEqual(1);
      expect(all20Count.readerExecuted - singleCount.readerExecuted).toBeLessThanOrEqual(1);
      expect(all20Count.deliveryBatchQueries).toBe(1);
      expect(all20Count.singleInterruptLookups).toBe(0);
      expect(all20Count.singleDeliveryLookups).toBe(0);

      // Without per-role assignment provenance items, total unfiltered readRoleActivity SQL executions differ by <= 1 (roleIds() only).
      fixture(fPure => {
        fPure.commit('pure-20-int', tx => {
          tx.apply({
            rows: [
              change('organization.world', world.worldId, { roleIds: ['lead', 'worker', 'reviewer', ...roleList] }, 2),
              ...roleList.map(id => change('organization.role', id, { displayName: id })),
              ...roleList.flatMap(id => {
                const r = role(id);
                const rnd = { role: r, attemptId: `p-att-${id}`, sessionId: `p-s-${id}`, occupancyGeneration: 1, roundId: `p-rnd-${id}` };
                return [
                  change('occupancy.current', id, { role: r, sessionId: `p-s-${id}`, occupancyGeneration: 1, attemptId: `p-att-${id}`, execution: world }),
                  change('occupancy.attempt', `p-att-${id}`, { binding: { round: rnd, execution: world }, state: 'inRound', tree }),
                  change('execution.vendorRound', `p-att-${id}`, vendor(rnd)),
                  change('occupancy.interrupt', `p-att-${id}`, { round: rnd, commandId: `p-int-${id}`, cancelState: 'sent' }),
                ];
              }),
            ],
          });
        });
        const pureCount = (roleId?: string) => {
          const rdb = new DatabaseSync(fPure.db.location()!, { readOnly: true });
          let executed = 0;
          const orig = rdb.prepare.bind(rdb);
          rdb.prepare = ((sql: string) => {
            const stmt = orig(sql);
            const wrap = <T extends (...args: never[]) => unknown>(fn: T) => ((...args: Parameters<T>) => {
              executed++;
              return fn(...args);
            }) as T;
            stmt.get = wrap(stmt.get.bind(stmt));
            stmt.all = wrap(stmt.all.bind(stmt));
            stmt.iterate = wrap(stmt.iterate.bind(stmt));
            return stmt;
          }) as typeof rdb.prepare;
          try {
            const snap = readRoleActivity(rdb, viewer, { scope: { world, ...(roleId !== undefined && { roleId }) }, snapshotId: 's', connectionGeneration: 1 });
            expect(snap.roles).toHaveLength(roleId ? 1 : 23);
            const probed = snap.roles.filter(r => r.role.roleId.startsWith('r-'));
            expect(probed).toHaveLength(roleId ? 1 : 20);
            expect(probed.every(r => r.interrupt?.cancelState === 'sent')).toBe(true);
            return executed;
          } finally { rdb.close(); }
        };
        expect(pureCount(undefined) - pureCount(roleList[0]!)).toBeLessThanOrEqual(1);
      });
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('resumes readActivityUpdates mid-commit even when later commits overwrite mutable role rows', () => fixture(f => {
  const basePos = f.read().resumeAfter!;
  // 99 events + 3 role updates => 102 items in commit s1; batch 1 stops at lead (ordinal 99).
  const s1 = f.commit('s1-mid-commit', tx => {
    tx.apply({
      rows: [
        change('organization.role', lead.roleId, { displayName: 'Lead s1' }, 2),
        change('organization.role', reviewer.roleId, { displayName: 'Reviewer s1' }, 2),
        change('organization.role', worker.roleId, { displayName: 'Worker s1' }, 2),
      ],
      events: Array.from({ length: 99 }, (_, i) => event('fixture.tick', worker, `tick-${String(i).padStart(2, '0')}`, { i })),
    });
  });
  const b1 = f.subscribe(undefined, basePos, 'sub-mid-1');
  expect(b1.caughtUp).toBe(false);
  expect(b1.through).toEqual({ commitSequence: s1, ordinal: 99 });

  // S2 overwrites the exact same 3 organization.role keys before Batch 2 resumes!
  const s2 = f.commit('s2-overwrite', tx => {
    tx.apply({
      rows: [
        change('organization.role', lead.roleId, { displayName: 'Lead s2' }, 3),
        change('organization.role', reviewer.roleId, { displayName: 'Reviewer s2' }, 3),
        change('organization.role', worker.roleId, { displayName: 'Worker s2' }, 3),
      ],
    });
  });

  const b2 = f.subscribe(undefined, b1.through, 'sub-mid-2');
  expect(b2.caughtUp).toBe(true);
  expect(b2.events.filter(e => e.commitSequence === s1).map(e => (e.target as RoleAddress).roleId)).toEqual(['reviewer', 'worker']);
  expect(b2.events.filter(e => e.commitSequence === s2).map(e => (e.target as RoleAddress).roleId)).toEqual(['lead', 'reviewer', 'worker']);
}));

it('retains requests, blockers, and redacted history snapshots after mail rows are deleted', () => fixture(f => {
  // Deleted ordinary mail + zero-recipient notice retain requests, blockers, todos, and history through readRoleActivity/readActivityUpdates.
  f.start(first, 1);
  const wRound = first;
  const noticeMsg: Message = {
    messageId: 'notice-del', sender: author(worker), conversationId: 'owner/' + worker.roleId, recipients: [],
    memberVersion: 1, scope: 'world', worldId: world.worldId, body: 'zero recipient approval notice',
    commandId: 'cmd-notice-del', causeKind: 'action', causeId: 'act-del', commitSequence: 1,
  };
  f.commit('del-snapshot', tx => {
    seedAssignment(tx, 'job-del-view');
    tx.apply({
      rows: [
        change('execution.mailIntent', wRound.attemptId, {
          round: wRound, intentId: 'intent-del', commandId: 'cmd-intent-del', conversationId: 'owner/' + worker.roleId,
          causeId: 'act-del', messageIds: [noticeMsg.messageId],
        }),
        change('execution.openInput', wRound.attemptId, { vendorRequestId: 'open-del' }),
        change('approvals.action', 'act-del', {
          binding: {
            actionId: 'act-del', execution: world, request: { kind: 'session', connectionId: 'c-del', requestId: 'r-del' },
            mailbox: { role: worker, conversationId: 'owner/' + worker.roleId, messageId: noticeMsg.messageId },
            originalAction: { holder: world, sourceId: 'src-act-del', round: wRound, sourceRef: 'src-act-del' },
          },
        }),
        change('execution.providerRequest', JSON.stringify([wRound.attemptId, 'req-del']), { attemptId: wRound.attemptId, actionId: 'act-del' }),
        change('occupancy.liveResource', 'res-del', { resource: { kind: 'approval', requestId: 'req-del', sourceRef: 'src-act-del', state: 'live', target: vendor(wRound) } }),
        change('conversations.membership', 'blind-del', { kind: 'blind', collector: author(worker), members: [author(worker), author(lead)], memberVersion: 1 }),
        change('conversations.blindReply', 'blind-r-del', {
          conversationId: 'blind-del', replyId: 'blind-r-del', memberVersion: 1, body: 'hidden',
          author: author(lead), collector: author(worker), sourceRefs: [{ holder: world, sourceId: 'src-act-del' }],
          receipt: { commandId: 'cmd-br-del', commitSequence: tx.commitSequence },
        }),
        change('conversations.message', noticeMsg.messageId, { ...noticeMsg, commitSequence: tx.commitSequence }),
      ],
      events: [{ ...event('conversation.sent', worker, 'ev-notice-del', { messageId: noticeMsg.messageId }), causeId: 'act-del' }],
    });
  });
  const sClear = f.commit('clear-deleted-mail', tx => tx.apply({
    deletes: [
      { ref: { domain: 'conversations.message', id: 'dispatch-job-del-view' }, expectedVersion: 1 },
      { ref: { domain: 'conversations.delivery', id: JSON.stringify(['dispatch-job-del-view', worker.roleId]) }, expectedVersion: 1 },
      { ref: { domain: 'conversations.message', id: 'notice-del' }, expectedVersion: 1 },
    ],
  }));

  const snapWorker = activitySnapshot(f.read('worker'));
  expect(snapWorker.committedThrough).toBe(sClear);
  expect(snapWorker.originalsThrough).toBe(sClear);
  const workerRoleSnap = snapWorker.events.find(e => e.kind === 'activity.roleSnapshot')?.data as ReturnType<typeof f.read>['roles'][number];
  expect(workerRoleSnap.blockingCalls.map(b => b.requestId)).toContain('req-del');
  expect(workerRoleSnap.openRequest).toMatchObject({ intentId: 'intent-del', messageIds: [noticeMsg.messageId] });
  expect(workerRoleSnap.providerRequests?.map(p => p.vendorRequestId)).toContain('req-del');
  expect(snapWorker.events.find(e => e.eventId === 'ev-notice-del')?.data.source).toMatchObject({ sourceId: noticeMsg.messageId });

  const snapOutsider = activitySnapshot(f.read('worker', 'out', outsider));
  expect(snapOutsider.events.some(e => e.eventId === 'ev-notice-del')).toBe(false);
  const outWorkerSnap = snapOutsider.events.find(e => e.kind === 'activity.roleSnapshot')?.data as ReturnType<typeof f.read>['roles'][number];
  expect(outWorkerSnap.openRequest).toBeUndefined();
  expect(outWorkerSnap.blockingCalls.map(b => b.requestId)).not.toContain('req-del');
}));
