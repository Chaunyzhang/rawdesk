import { expect, it } from 'vitest';
import { registered } from '@rawdesk/artifact-store/delivery';
import { assignmentHandlers, assignmentRevision, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, RowRef } from '@rawdesk/command-runtime/ports';
import type { RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { ArtifactVersion, AssignmentView, Worktree } from '@rawdesk/contracts/work';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { readGroupMailbox } from '@rawdesk/sqlite-store/group-read';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { put } from '../../src/execution/wake.js';
import { assignmentRevisionReader, latestAssignmentReader } from '../../src/runtime/work-snapshots.js';
import { business, ceo, world, editor, fixture, global, host, office, owner, repo } from '../support/world.js';

const reviewer = { ...world, roleId: 'reviewer' };
const scope = business('a');
const checkout = { ...repo, relativePath: 'worktrees/story' };
const noExternalService = (): never => { throw new Error('Unexpected external service'); };
const handlers = assignmentHandlers({ settingsFor: noExternalService, sessions: { revoke: noExternalService }, artifacts: { registered } });

function roleCaller(role: RoleAddress): AuthenticatedCaller {
  return { source: host, principal: 'role', subjectId: role.roleId, sourceGeneration: 1 };
}

function proof(run: (context: ReturnType<typeof setup>) => void) {
  const context = setup();
  try { run(context); }
  finally { context.db.close(); }
}

function setup() {
  const f = fixture();
  f.write(tx => {
    f.configure(tx, reviewer, scope, '审稿', 1);
    for (const role of [editor, reviewer]) {
      put(tx, { domain: 'occupancy.current', id: role.roleId }, { role, occupancyGeneration: 1, sessionId: 'seat/' + role.roleId });
    }
  });
  function command(method: keyof typeof handlers, commandId: string, target: RoleAddress,
    params: Record<string, unknown>, expectedVersion?: number, caller = owner as AuthenticatedCaller) {
    const wire: WireCommandEnvelope = { method, commandId, target, params, protocolMajor: 1,
      ...(expectedVersion !== undefined && { expectedVersion }) };
    return execute(f.writer, wire, caller, handlers[method]);
  }
  function offer(offeredTo?: RoleAddress) {
    const receipt = command('assignments.dispatch', 'offer', ceo, { ...scope, body: 'Write a story',
      conversationId: 'stories', messageId: 'offer', workspace: checkout, ...(offeredTo && { offeredTo }) });
    if ('error' in receipt) throw receipt.error;
    return (receipt.result as AssignmentView).assignment;
  }
  function view(assignmentId: string) {
    const rows = f.db.prepare('SELECT domain, id, version, value_json FROM current_rows ORDER BY commit_sequence,id').all().map(row => ({
      ref: { domain: String(row.domain), id: String(row.id) },
      row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
    }));
    return workViews({ watermark: 0, rows }, () => undefined)['assignments.read']({
      method: 'assignments.read', protocolMajor: 1, commandId: 'read', target: world, params: { assignmentId },
    });
  }
  function read({ domain, id }: RowRef) {
    const row = f.db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
    return row && JSON.parse(String(row.value_json));
  }
  function count(domain: string) {
    return f.db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=?').get(domain)?.n;
  }
  return { ...f, command, offer, view, read, count };
}

it('lets only one of two roles holding the same version claim, then reads the winning role and version', () => proof(f => {
  const original = f.offer();
  const params = { assignmentId: original.assignmentId };
  const first = f.command('assignments.claim', 'first', editor, params, 1, roleCaller(editor));
  expect(first).toMatchObject({ status: 'applied', result: { claimant: { role: editor }, claimVersion: 2 } });
  expect(f.command('assignments.claim', 'second', reviewer, params, 1, roleCaller(reviewer)))
    .toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst' } });
  expect(f.command('assignments.claim', 'first', editor, params, 1, roleCaller(editor))).toEqual(first);
  expect(f.count('assignments.claim')).toBe(1);
  expect(f.view(original.assignmentId)).toMatchObject({ assignment: original, version: 2, state: { assignee: editor, version: 2 } });
}));

it('transfers by ownership version, delivers to the original mailbox and returns rework to the current assignee', () => proof(f => {
  const assignment = f.offer(editor);
  const { assignmentId, origin } = assignment;
  const latest = latestAssignmentReader(f.db);
  expect(latest(editor.roleId)).toBe(assignmentId);
  expect(latest(reviewer.roleId)).toBeUndefined();
  expect(f.read(roundDeliveryRef('offer', editor))).toMatchObject({ state: 'queued', commandId: 'offer' });
  expect(f.command('assignments.claim', 'claim', editor, { assignmentId }, 1).status).toBe('applied');

  const transfer = { assignmentId, stateVersion: 2, actionId: 'handoff', toRole: reviewer, reason: 'Revise illustrations' };
  const moved = f.command('assignments.transfer', 'transfer', ceo, transfer);
  expect(moved).toMatchObject({ result: { fromRole: editor, toRole: reviewer, stateVersion: 3, actor: { kind: 'owner' } } });
  if ('error' in moved) throw moved.error;
  expect(f.command('assignments.transfer', 'reconcile', ceo, transfer)).toMatchObject({ result: moved.result });
  expect(f.command('assignments.transfer', 'stale-transfer', ceo, { ...transfer, actionId: 'stale' }))
    .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.stateVersion' } });
  expect(f.command('assignments.transfer', 'changed-transfer', ceo, { ...transfer, reason: 'Different' }))
    .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.actionId' } });

  const tree: Worktree = {
    worktreeId: 'story-tree', version: 1, worker: reviewer, holder: host, state: 'active', assignmentId,
    baseCommit: 'a'.repeat(40), repository: { workspace: repo, volumeId: 'disk', fileId: 'repo' },
    checkout: { workspace: checkout, volumeId: 'disk', fileId: 'checkout' },
  };
  const ref = { holder: host, artifactId: 'story', version: 1, digest: 'b'.repeat(64) };
  const artifact: ArtifactVersion = { ref, assignmentId, worktreeId: tree.worktreeId,
    commit: tree.baseCommit, contentRef: 'stories/story.md', byteLength: 10, tests: [] };
  f.write(tx => {
    put(tx, { domain: 'workspaces.worktree', id: tree.worktreeId }, tree);
    put(tx, { domain: 'artifacts.version', id: JSON.stringify([host.deviceId, host.instanceId, ref.artifactId, ref.version]) }, artifact);
  });
  const delivery = { assignmentId, claimVersion: 2, stateVersion: 3, messageId: 'draft', body: 'Draft', artifacts: [ref] };
  expect(f.command('assignments.deliver', 'stale-delivery', reviewer, { ...delivery, stateVersion: 2 }))
    .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.stateVersion' } });
  expect(f.command('assignments.deliver', 'wrong-claim', reviewer, { ...delivery, claimVersion: 3 }))
    .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.claimVersion' } });
  expect(f.command('assignments.deliver', 'delivery', reviewer, delivery)).toMatchObject({ status: 'applied',
    result: { claimVersion: 2, stateVersion: 3, mail: { ...origin, messageId: 'draft' }, artifacts: [ref] } });
  expect(f.read(roundDeliveryRef('draft', ceo))).toMatchObject({ state: 'queued' });
  expect(f.command('assignments.returnForRework', 'rework', ceo, { assignmentId, messageId: 'revise', body: 'Fix the opening' }))
    .toMatchObject({ status: 'applied', result: { role: reviewer, conversationId: origin.conversationId } });
  expect(f.read(roundDeliveryRef('revise', editor))).toBeUndefined();
  expect(f.read(roundDeliveryRef('revise', reviewer))).toMatchObject({ state: 'queued', message: { role: reviewer } });
  expect(f.read(mailWakeupRef(reviewer))).toMatchObject({ messageId: 'revise', workspace: checkout });
  expect(f.view(assignmentId)).toMatchObject({ assignment, claim: { claimant: { role: editor } },
    state: { version: 3, assignee: reviewer }, actions: [moved.result],
    worktrees: [tree], deliveries: [{ artifacts: [artifact], message: { body: 'Draft', causeId: assignmentId } }] });

  const withdrawal = { assignmentId, stateVersion: 3, actionId: 'withdraw', reason: 'No longer needed' };
  expect(f.command('assignments.withdraw', 'withdraw', ceo, withdrawal)).toMatchObject({
    result: { kind: 'withdraw', fromRole: reviewer, stateVersion: 4 },
  });
  expect(f.command('assignments.withdraw', 'withdraw-reconcile', ceo, withdrawal))
    .toMatchObject({ result: { receipt: { commandId: 'withdraw' } } });
  expect(f.view(assignmentId)).toMatchObject({ state: { status: 'withdrawn', version: 4 }, claim: { claimant: { role: editor } } });
  for (const role of [ceo, editor, reviewer]) expect(latest(role.roleId)).toBe(assignmentId);
  expect(f.command('assignments.returnForRework', 'after-withdrawal', ceo, { assignmentId, messageId: 'no-one', body: 'Fix' }).status)
    .toBe('failed');
}));

it('keeps caller-defined statuses and dispatches each configured follow-up only once', () => proof(f => {
  const { assignmentId } = f.offer(editor);
  const revisions = assignmentRevisionReader(f.db);
  const [initial] = revisions(['missing', assignmentId]);
  expect(initial!.queueVersion).toBeGreaterThan(0);
  const todo = { assignmentId, todoId: 'draft', title: 'Write', status: '第七种状态：等配图', acceptance: 'Use the supplied photos' };
  expect(f.command('assignments.putTodo', 'todo', ceo, todo, 0)).toMatchObject({ result: todo });
  const [updated] = revisions([assignmentId]);
  expect(updated!.progressVersion).toBeGreaterThan(initial!.progressVersion!);
  expect(updated!.queueVersion).toBe(initial!.queueVersion);
  const ref = roundDeliveryRef('offer', editor);
  f.write(tx => put(tx, ref, { ...f.read(ref), reasonCode: 'BUSY', reason: 'Queued' }));
  const [queued] = revisions([assignmentId]);
  expect(queued!.queueVersion).toBeGreaterThan(updated!.queueVersion!);
  expect(queued!.progressVersion).toBe(updated!.progressVersion);
  const dispatch = { ...scope, conversationId: 'stories', messageId: 'illustrate', workspace: checkout,
    offeredTo: reviewer, body: 'Add illustrations' };
  const graph = { assignmentId, edges: [
    { prerequisiteId: 'draft', dependentId: 'archive', onStatus: '图文齐备' },
    { prerequisiteId: 'draft', dependentId: 'art', onStatus: '图文齐备', dispatch },
  ] };
  expect(f.command('assignments.setGraph', 'graph', ceo, graph, 0)).toMatchObject({ status: 'applied', result: graph });
  expect(f.view(assignmentId)).toMatchObject({ todos: [todo], graph });
  expect(f.command('assignments.deliver', 'draft', editor, { assignmentId, messageId: 'draft', artifacts: [], body: 'Text' }).status)
    .toBe('applied');
  expect(f.view(assignmentId).todos).toEqual([todo]);
  expect(f.count('assignments.todoDispatch')).toBe(0);

  const update = { ...todo, status: '图文齐备' };
  const first = f.command('assignments.putTodo', 'ready', ceo, update, 1);
  expect(first).toMatchObject({ status: 'applied', result: update });
  for (let repeat = 0; repeat < 2; repeat++) {
    expect(f.command('assignments.putTodo', 'ready', ceo, update, 1)).toEqual(first);
  }
  expect(f.command('assignments.putTodo', 'reopen', ceo, todo, 2).status).toBe('applied');
  expect(f.command('assignments.putTodo', 'ready-again', ceo, update, 3).status).toBe('applied');
  expect(f.view(assignmentId).todos).toEqual([update]);
  expect(f.count('assignments.todoDispatch')).toBe(1);
  expect(f.count('assignments.assignment')).toBe(2);
  expect(f.read(roundDeliveryRef(dispatch.messageId, reviewer))).toMatchObject({ state: 'queued', commandId: 'ready' });
  const followup = f.read({ domain: 'assignments.todoDispatch', id: JSON.stringify([assignmentId, dispatch.messageId]) });
  expect(f.view(followup.assignmentId)).toMatchObject({ assignment: { origin: { role: ceo, messageId: dispatch.messageId } } });
}));

it('uses the graph author, role and implicit ownership when another role triggers the dispatch', () => proof(f => {
  const { assignmentId } = f.offer(editor);
  const setter = { ...roleCaller(ceo), session: scope };
  const updater = { ...roleCaller(editor), session: global };
  const todo = { assignmentId, todoId: 'draft', title: 'Draft', status: 'writing' };
  const dispatch = { conversationId: 'stories', messageId: 'graph-offer', workspace: office,
    offeredTo: reviewer, body: 'Add illustrations' };
  const graph = { assignmentId, edges: [{ prerequisiteId: todo.todoId, dependentId: 'art', onStatus: 'ready', dispatch }] };
  expect(f.command('assignments.putTodo', 'todo', editor, todo, 0, updater).status).toBe('applied');
  expect(f.command('assignments.setGraph', 'configure', ceo, graph, 0, setter).status).toBe('applied');
  expect(f.command('assignments.putTodo', 'ready', editor, { ...todo, status: 'ready' }, 1, updater).status).toBe('applied');

  const intent = f.read({ domain: 'assignments.todoDispatch', id: JSON.stringify([assignmentId, dispatch.messageId]) });
  expect(intent).toMatchObject({ commandId: 'ready', dispatch });
  const childId = intent.assignmentId as string;
  expect(f.view(childId)).toMatchObject({ assignment: { ...global, origin: { role: ceo, messageId: dispatch.messageId } } });
  expect(f.read({ domain: 'conversations.message', id: dispatch.messageId })).toMatchObject({
    ...global, body: dispatch.body, sender: { ...world, kind: 'role', subjectId: ceo.roleId },
  });
  const event = f.db.prepare('SELECT event_json FROM events WHERE event_id=?').get(childId);
  expect(JSON.parse(String(event?.event_json))).toMatchObject({ kind: 'assignments.dispatched', target: ceo, causeId: assignmentId });
  // #18: delivery follows the dispatch's actual two-role conversation.
  expect(f.command('assignments.deliver', 'graph-delivery', reviewer, {
    assignmentId: childId, messageId: 'artwork', body: 'Artwork is ready', artifacts: [],
  }, undefined, roleCaller(reviewer))).toMatchObject({ result: { mail: { role: ceo, conversationId: 'direct/["ceo","reviewer"]' } } });
  expect(f.read(roundDeliveryRef('artwork', ceo))).toMatchObject({ state: 'queued' });
  expect(f.read(roundDeliveryRef('artwork', editor))).toBeUndefined();
}));

it('rejects a first claim once ownership exists and returns rework to the assignee without a first claim', () => proof(f => {
  const { assignmentId } = f.offer();
  expect(f.command('assignments.transfer', 'direct-transfer', ceo, {
    assignmentId, stateVersion: 1, actionId: 'direct-transfer', toRole: reviewer, reason: 'Assign to reviewer',
  }).status).toBe('applied');
  expect(f.command('assignments.claim', 'late-first-claim', editor, { assignmentId }, 1, roleCaller(editor)))
    .toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(f.count('assignments.claim')).toBe(0);
  expect(f.command('assignments.returnForRework', 'rework-without-claim', ceo, {
    assignmentId, messageId: 'revisit', body: 'Please revisit the details',
  })).toMatchObject({ result: { role: reviewer } });
  expect(f.read(roundDeliveryRef('revisit', reviewer))).toMatchObject({ state: 'queued' });
}));

it('uses the command layer check to reject stale withdrawal and reconcile its recorded action', () => proof(f => {
  const { assignmentId } = f.offer(editor);
  expect(f.command('assignments.claim', 'claim', editor, { assignmentId }, 1).status).toBe('applied');
  const params = { assignmentId, stateVersion: 1, actionId: 'withdrawal', reason: 'Closed' };
  expect(f.command('assignments.withdraw', 'stale', ceo, params))
    .toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.stateVersion' } });
  expect(f.count('assignments.action')).toBe(0);
  expect(f.view(assignmentId)).toMatchObject({ state: { version: 2, assignee: editor } });
  const current = { ...params, stateVersion: 2 };
  const receipt = f.command('assignments.withdraw', 'current', ceo, current);
  if ('error' in receipt) throw receipt.error;
  expect(receipt.result).toMatchObject({ kind: 'withdraw', stateVersion: 3, fromRole: editor });
  expect(f.command('assignments.withdraw', 'reconcile', ceo, current)).toMatchObject({ result: receipt.result });
  expect(f.count('assignments.action')).toBe(1);
}));

it('reports a reused dispatch message ID on the todo status and leaves the whole update unchanged', () => proof(f => {
  const { assignmentId } = f.offer();
  const todo = { assignmentId, todoId: 'draft', title: 'Draft', status: 'writing' };
  const dispatch = { conversationId: 'stories', messageId: 'illustrate', workspace: office, offeredTo: reviewer, body: 'Original brief' };
  const edge = { prerequisiteId: todo.todoId, dependentId: 'art', onStatus: 'ready', dispatch };
  expect(f.command('assignments.putTodo', 'todo', ceo, todo, 0).status).toBe('applied');
  expect(f.command('assignments.setGraph', 'graph', ceo, { assignmentId, edges: [edge] }, 0).status).toBe('applied');
  const ready = { ...todo, status: 'ready' };
  expect(f.command('assignments.putTodo', 'first-ready', ceo, ready, 1).status).toBe('applied');
  expect(f.command('assignments.putTodo', 'reopen', ceo, todo, 2).status).toBe('applied');
  const changed = { ...dispatch, body: 'Updated brief' };
  expect(f.command('assignments.setGraph', 'edit-graph', ceo, { assignmentId, edges: [{ ...edge, dispatch: changed }] }, 1).status)
    .toBe('applied');
  expect(f.command('assignments.putTodo', 'collision', ceo, ready, 3))
    .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT', location: 'params.status' } });
  expect(f.view(assignmentId).todos).toEqual([todo]);
  expect(f.count('assignments.todoDispatch')).toBe(1);
  expect(f.read({ domain: 'conversations.message', id: dispatch.messageId })).toMatchObject({ body: dispatch.body });
  expect(f.command('assignments.setGraph', 'new-message', ceo,
    { assignmentId, edges: [{ ...edge, dispatch: { ...changed, messageId: 'illustrate-again' } }] }, 2).status).toBe('applied');
  expect(f.command('assignments.putTodo', 'second-ready', ceo, ready, 3).status).toBe('applied');
  expect(f.count('assignments.todoDispatch')).toBe(2);
  expect(f.read({ domain: 'conversations.message', id: 'illustrate-again' })).toMatchObject({ body: changed.body });
}));

it('fences late local deliveries after transfer and withdrawal while keeping owner and new-assignee deliveries working', () => proof(f => {
  const { assignmentId, origin } = f.offer(editor);
  expect(f.command('assignments.claim', 'claim', editor, { assignmentId }, 1, roleCaller(editor)).status).toBe('applied');
  expect(f.command('assignments.transfer', 'transfer', ceo, {
    assignmentId, stateVersion: 2, actionId: 'handoff', toRole: reviewer, reason: 'Hand off to reviewer',
  }, undefined, roleCaller(ceo)).status).toBe('applied');

  const mailbox = () => readGroupMailbox(f.db, { author: { ...world, kind: 'role', subjectId: ceo.roleId } }, { role: ceo, conversationId: origin.conversationId });
  expect(mailbox().entries.filter(entry => entry.kind === 'message').map(entry => entry.value.messageId)).toEqual(['offer']);

  expect(f.command('assignments.deliver', 'late-without-version', editor, {
    assignmentId, messageId: 'late-from-editor', body: 'Stale draft', artifacts: [],
  }, undefined, roleCaller(editor))).toMatchObject({
    status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'assignment.assignee', retry: 'reconcileFirst' },
  });
  expect(f.command('assignments.deliver', 'late-with-current-version', editor, {
    assignmentId, stateVersion: 3, messageId: 'late-with-version', body: 'Stale draft', artifacts: [],
  }, undefined, roleCaller(editor))).toMatchObject({
    status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'assignment.assignee', retry: 'reconcileFirst' },
  });
  expect(f.command('assignments.deliver', 'late-by-owner', editor, {
    assignmentId, messageId: 'late-by-owner', body: 'Owner proxy for old assignee', artifacts: [],
  }, undefined, owner)).toMatchObject({
    status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'assignment.assignee', retry: 'reconcileFirst' },
  });

  expect(f.count('assignments.delivery')).toBe(0);
  expect(f.view(assignmentId).deliveries).toEqual([]);
  for (const id of ['late-from-editor', 'late-with-version', 'late-by-owner']) {
    expect(f.read(roundDeliveryRef(id, ceo))).toBeUndefined();
  }
  expect(mailbox().entries.filter(entry => entry.kind === 'message').map(entry => entry.value.messageId)).toEqual(['offer']);

  expect(f.command('assignments.deliver', 'new-assignee', reviewer, {
    assignmentId, messageId: 'from-reviewer', body: 'Reviewer draft', artifacts: [],
  }, undefined, roleCaller(reviewer))).toMatchObject({
    status: 'applied', result: { stateVersion: 3, sender: { role: reviewer }, initiator: { kind: 'role', subjectId: reviewer.roleId } },
  });
  expect(f.command('assignments.deliver', 'owner-for-new-assignee', reviewer, {
    assignmentId, messageId: 'owner-followup', body: 'Owner followup for reviewer', artifacts: [],
  }, undefined, owner)).toMatchObject({
    status: 'applied', result: { stateVersion: 3, sender: { role: reviewer }, initiator: { kind: 'owner', subjectId: 'owner' } },
  });

  expect(f.read(roundDeliveryRef('from-reviewer', ceo))).toMatchObject({ state: 'queued' });
  expect(f.read(roundDeliveryRef('owner-followup', ceo))).toMatchObject({ state: 'queued' });
  expect(f.view(assignmentId).deliveries).toHaveLength(2);
  expect(mailbox().entries.filter(entry => entry.kind === 'message').map(entry => entry.value.messageId))
    .toEqual(['offer', 'from-reviewer', 'owner-followup']);

  expect(f.command('assignments.withdraw', 'withdraw', ceo, {
    assignmentId, stateVersion: 3, actionId: 'stop', reason: 'Cancelled',
  }, undefined, roleCaller(ceo)).status).toBe('applied');

  for (const [id, target, caller] of [
    ['after-withdraw-current', reviewer, roleCaller(reviewer)],
    ['after-withdraw-original', editor, roleCaller(editor)],
    ['after-withdraw-owner', reviewer, owner],
  ] as const) {
    expect(f.command('assignments.deliver', id, target, {
      assignmentId, messageId: id, body: 'Too late', artifacts: [],
    }, undefined, caller)).toMatchObject({
      status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'assignment.assignee', retry: 'reconcileFirst' },
    });
    expect(f.read(roundDeliveryRef(id, ceo))).toBeUndefined();
  }
  expect(f.view(assignmentId).deliveries).toHaveLength(2);
  expect(mailbox().entries.filter(entry => entry.kind === 'message').map(entry => entry.value.messageId))
    .toEqual(['offer', 'from-reviewer', 'owner-followup']);
}));

it('allows repeated deliveries on an un-transferred claimed assignment before and after rework and preserves role proxy delivery', () => proof(f => {
  const { assignmentId, origin } = f.offer(editor);
  expect(f.command('assignments.claim', 'claim', editor, { assignmentId }, 1, roleCaller(editor)).status).toBe('applied');
  expect(f.command('assignments.deliver', 'first-delivery', editor, {
    assignmentId, messageId: 'first-draft', body: 'First draft', artifacts: [],
  }, undefined, roleCaller(editor))).toMatchObject({ status: 'applied', result: { stateVersion: 2 } });
  expect(f.command('assignments.returnForRework', 'rework', ceo, {
    assignmentId, messageId: 'rework-note', body: 'Tighten the ending',
  }, undefined, roleCaller(ceo))).toMatchObject({ status: 'applied', result: { role: editor } });
  expect(f.command('assignments.deliver', 'second-delivery', editor, {
    assignmentId, messageId: 'second-draft', body: 'Second draft', artifacts: [],
  }, undefined, roleCaller(editor))).toMatchObject({ status: 'applied', result: { stateVersion: 2 } });
  expect(f.command('assignments.deliver', 'proxy-delivery', editor, {
    assignmentId, messageId: 'proxy-draft', body: 'Filed on behalf of editor', artifacts: [],
  }, undefined, roleCaller(ceo))).toMatchObject({
    status: 'applied', result: { stateVersion: 2, sender: { role: editor }, initiator: { kind: 'role', subjectId: ceo.roleId } },
  });

  expect(f.view(assignmentId).deliveries).toHaveLength(3);
  const mailbox = readGroupMailbox(f.db, { author: { ...world, kind: 'role', subjectId: ceo.roleId } }, { role: ceo, conversationId: origin.conversationId });
  expect(mailbox.entries.filter(entry => entry.kind === 'message').map(entry => entry.value.messageId))
    .toEqual(['offer', 'first-draft', 'rework-note', 'second-draft', 'proxy-draft']);
}));

it('returns a directed delivery before claim and lets only its issuer accept the latest revision', () => proof(f => {
  const { assignmentId } = f.offer(editor);
  const deliver = (id: string) => f.command('assignments.deliver', id, editor,
    { assignmentId, messageId: id, body: id, artifacts: [] }, undefined, roleCaller(editor));
  expect(deliver('draft').status).toBe('applied');
  const review = (role: RoleAddress, id: string, command: string) => f.command('assignments.putTodo', command, role,
    { assignmentId, todoId: 'accept:' + id, title: '验收', status: 'accepted', acceptance: '复算通过' }, 0, roleCaller(role));
  const draft = f.view(assignmentId).deliveries[0]!.delivery.deliveryId;
  const revisions = assignmentRevisionReader(f.db);
  const revision = () => {
    const expected = f.write(tx => assignmentRevision(tx, assignmentId));
    expect(revisions([assignmentId])).toEqual([{ ...expected, queueVersion: expect.any(Number), progressVersion: expect.any(Number) }]);
    return expected;
  };
  expect(revision()).toEqual({ assignmentId, version: 2, stateVersion: 0 });
  expect(f.view(assignmentId).lastDelivery).toEqual({ deliveryId: draft, assignmentVersion: 2, stateVersion: 0, review: 'pending' });
  expect(review(editor, draft, 'self').status).toBe('failed');
  expect(f.command('assignments.returnForRework', 'redo', ceo, { assignmentId, messageId: 'again', body: 'revise' }))
    .toMatchObject({ status: 'applied', result: { role: editor } });
  expect(revision()).toEqual({ assignmentId, version: 3, stateVersion: 0 });
  expect(f.view(assignmentId)).toMatchObject({
    lastDelivery: { deliveryId: draft, assignmentVersion: 2, stateVersion: 0, review: 'returned' },
    lastRework: { deliveryId: draft, assignmentVersion: 3, messageId: 'again' },
  });
  expect(review(ceo, draft, 'stale').status).toBe('failed');
  expect(deliver('final').status).toBe('applied');
  const final = f.view(assignmentId).deliveries[1]!.delivery.deliveryId;
  expect(f.view(assignmentId)).toMatchObject({
    lastDelivery: { deliveryId: final, assignmentVersion: 4, stateVersion: 0 },
    lastRework: { deliveryId: draft, assignmentVersion: 3, messageId: 'again' },
  });
  expect(revision()).toEqual({ assignmentId, version: 4, stateVersion: 0 });
  const accepted = review(ceo, final, 'accept');
  expect(f.view(assignmentId).lastDelivery?.review).toBe('accepted');
  expect(revision()).toEqual({ assignmentId, version: 4, stateVersion: 0, acceptedDeliveryId: final });
  expect(accepted.status).toBe('applied');
  expect(review(ceo, final, 'accept')).toEqual(accepted);
  expect(f.view(assignmentId).todos).toMatchObject([{ status: 'accepted', todoId: 'accept:' + final, source: { role: ceo } }]);
  expect(f.command('assignments.returnForRework', 'redo-again', ceo,
    { assignmentId, messageId: 'again2', body: 'review again' }).status).toBe('applied');
  expect(f.view(assignmentId).lastDelivery?.review).toBe('returned');
  expect(revision()).not.toHaveProperty('acceptedDeliveryId');
  expect(deliver('v3').status).toBe('applied');
  expect(f.view(assignmentId).lastDelivery?.review).toBe('pending');
  expect(f.view(assignmentId).todos).toMatchObject([{ todoId: 'accept:' + final, status: 'accepted' }]);
  expect(revision()).not.toHaveProperty('acceptedDeliveryId');
}));

it('accepts references only from the exact delivery and does not carry them into a later text-only submission', () => proof(f => {
  const { assignmentId } = f.offer(editor);
  const asset = { version: { holder: host, artifactId: 'csv', digest: 'a'.repeat(64), version: 1 }, scope };
  function submit(messageId: string) {
    expect(f.command('assignments.deliver', messageId, editor,
      { assignmentId, messageId, body: 'review', artifacts: [] }, undefined, roleCaller(editor)).status).toBe('applied');
    return f.view(assignmentId).lastDelivery!.deliveryId;
  }
  function accept(deliveryId: string, commandId: string, version = asset.version) {
    return f.command('assignments.putTodo', commandId, ceo, { assignmentId, todoId: 'accept:' + deliveryId,
      title: 'Review', status: 'accepted', acceptance: 'Verified bytes', artifacts: [version] }, 0, roleCaller(ceo));
  }
  const first = submit('with-file');
  f.write(tx => put(tx, { domain: 'artifacts.deliveryReceipt', id: first }, { assignmentId, deliveryId: first, attachments: [asset] }));
  expect(accept(first, 'bad-digest', { ...asset.version, digest: 'b'.repeat(64) })).toMatchObject({
    status: 'failed', error: { location: 'params.artifacts' },
  });
  expect(accept(first, 'valid').status).toBe('applied');
  const second = submit('no-files');
  expect(accept(second, 'invalid-carry')).toMatchObject({ status: 'failed', error: { location: 'params.artifacts' } });
  expect(f.view(assignmentId).lastDelivery?.review).toBe('pending');
}));

it('rejects a third party before claim without changing the offer, leaving open calls and direct hand-ins usable', () => proof(f => {
  const { assignmentId } = f.offer(editor);
  const params = { assignmentId, messageId: 'wrong-party', body: 'not my assignment', artifacts: [] };
  const before = f.view(assignmentId);
  const denied = f.command('assignments.deliver', 'wrong-party', reviewer, params, undefined, roleCaller(reviewer));
  expect(denied).toMatchObject({ status: 'failed', error: { location: 'assignment.assignee', code: 'WRITE_CONFLICT' } });
  expect(f.view(assignmentId)).toEqual(before);
  expect(f.read(roundDeliveryRef('wrong-party', ceo))).toBeUndefined();
  expect(f.command('assignments.deliver', 'valid', editor, { ...params, messageId: 'valid' }, undefined, roleCaller(editor)))
    .toMatchObject({ status: 'applied' });
}));

it('keeps preclaim collaboration on unaddressed work', () => proof(f => {
  const { assignmentId } = f.offer();
  expect(f.command('assignments.deliver', 'open', reviewer, { assignmentId, messageId: 'help', body: 'help', artifacts: [] },
    undefined, roleCaller(reviewer))).toMatchObject({ status: 'applied' });
  expect(f.view(assignmentId).claim).toBeUndefined();
}));
