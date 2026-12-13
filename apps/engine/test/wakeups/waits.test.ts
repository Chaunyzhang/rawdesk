import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { readWait, readWaitOccurrence, readyWaitOccurrence, recheckWait, recheckWaits, waitHandlers, type WaitServices } from '@rawdesk/command-runtime/wait-commands';
import type { MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import type { WaitCondition } from '@rawdesk/contracts/collaboration';
import { getValidator } from '@rawdesk/contracts/collaboration/validate';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { canReadMailSource, readBlindReply } from '@rawdesk/sqlite-store/group-read';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { waitOccurrenceId } from '@rawdesk/wakeups/occurrences';
import { pendingWaitScan } from '../../src/execution/wait-scan.js';
import { waitServices as writerWaitServices } from '../../src/execution/world-commands.js';
import { attemptRef, put } from '../../src/execution/wake.js';
import { business, ceo, world, editor, fixture, global, host, office, owner, studio } from '../support/world.js';

const panel = 'review';
const reviewer = { ...world, roleId: 'reviewer' };
const artist = { ...world, roleId: 'artist' };
const roleAuthor = (role: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const roleCaller = (role: RoleAddress): AuthenticatedCaller => ({ ...owner, principal: 'role', subjectId: role.roleId });
const deadline = (atMs: number): WaitCondition => ({ kind: 'deadline', atMs });
const quorum = (sources: [string, ...string[]], count: number, dedupeKey = 'sourceId'): WaitCondition =>
  ({ kind: 'quorum', sources, count, dedupeKey });
const validateCommand = getValidator();
const validateWait = getValidator('#/definitions/WaitRegistration');
const validateOccurrence = getValidator('#/definitions/WakeOccurrence');

function waitServices(db: DatabaseSync, now: () => number): WaitServices {
  const rows = db.prepare('SELECT value_json, commit_sequence FROM current_rows WHERE domain=? ORDER BY commit_sequence, id');
  return { now,
    canReadMailSource: (viewer, source) => canReadMailSource(db, viewer, source),
    *readRows(domain) {
      for (const row of rows.iterate(domain)) yield { value: JSON.parse(String(row.value_json)), commitSequence: Number(row.commit_sequence) };
    } };
}

function occurrences(db: DatabaseSync) {
  return db.prepare("SELECT id FROM current_rows WHERE domain='wakeups.occurrence' ORDER BY id").all().map(row => row.id);
}

function outbox(db: DatabaseSync, kind: string) {
  return db.prepare('SELECT payload_json FROM outbox WHERE kind=?').all(kind).map(row => JSON.parse(String(row.payload_json)));
}

function setup(indexed = false) {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.write(tx => {
    f.configure(tx, reviewer, business('a'), 'Review', 1);
    f.configure(tx, artist, business('a'), 'Illustrate', 1);
  });
  let now = 100;
  const services = (indexed ? writerWaitServices : waitServices)(f.db, () => now);
  if (indexed) services.readRows = () => { throw Error('Typed assignment wait scanned an entire domain'); };
  const waits = waitHandlers(services);
  const groups = groupHandlers({ readBlindReply: (...args) => readBlindReply(f.db, ...args), trustedOwner: caller => caller === owner,
    now: () => now });
  const groupWire = (commandId: string, params: Record<string, unknown>) =>
    ({ commandId, method: 'conversation.send', params, protocolMajor: 1, target: world });
  function openPanel(collector?: RoleAddress) {
    expect(execute(f.writer, { commandId: 'open-panel', method: 'conversation.open', protocolMajor: 1, target: world,
      params: { conversationId: panel, members: [ceo, editor, reviewer, artist].map(roleAuthor),
        ...(collector && { collector: roleAuthor(collector) }) } }, owner, groups['conversation.open']).status).toBe('applied');
  }
  function postReply(messageId: string, role: RoleAddress, causeId?: string) {
    return execute(f.writer, groupWire(messageId, { kind: 'post', conversationId: panel, messageId, body: messageId,
      ...(causeId && { causeKind: 'message', causeId }) }), roleCaller(role), groups['conversation.send']);
  }
  function blind(replyId: string, role: RoleAddress) {
    return execute(f.writer, groupWire(replyId, { kind: 'blindReply', conversationId: panel, replyId, body: 'blind text' }),
      roleCaller(role), groups['conversation.send']);
  }
  function start(role = ceo) {
    const [scope, workspace] = role === ceo ? [global, office] as const : [business('a'), studio] as const;
    expect(f.post(scope, 'start/' + role.roleId, workspace, role).status).toBe('received');
    const current = f.open(role, scope, workspace);
    f.accept(current.frame);
    return current;
  }
  function register(waitId: string, condition: WaitCondition, role = ceo, caller = roleCaller(role), conversationId: string | null = panel) {
    const wire = { method: 'wakeups.wait', protocolMajor: 1, commandId: 'register/' + waitId, target: role,
      params: { waitId, condition, ...(conversationId !== null && { conversationId }), scope: role === ceo ? global : business('a') } };
    expect(validateCommand(wire)).toBe(true);
    const receipt = execute(f.writer, wire, caller, waits['wakeups.wait']);
    if (!('error' in receipt)) expect(validateWait(receipt.result)).toBe(true);
    return receipt;
  }
  function work(method: 'assignments.deliver' | 'assignments.putTodo', commandId: string, params: Record<string, unknown>, expectedVersion: number) {
    return execute(f.writer, { method, commandId, protocolMajor: 1, target: editor, params, expectedVersion }, roleCaller(editor), f.assignments[method]);
  }
  const recheck = (waitId: string) => f.write(tx => recheckWait(tx, services, waitId, 'scan/' + waitId));
  const read = (waitId: string) => f.write(tx => readWait(tx, waitId));
  return { ...f, openPanel, postReply, blind, start, register, read, recheck, groupWire, groups, services, work,
    setTime: (time: number) => { now = time; } };
}

it('registers against earlier replies, deduplicates sources and observes a new reply in its writer transaction', () => {
  const f = setup();
  f.openPanel();
  f.start();
  expect(f.postReply('question', ceo).status).toBe('received');
  const first = f.postReply('first', editor, 'question');
  expect(first.status).toBe('received');
  expect(f.postReply('duplicate-author', editor, 'question').status).toBe('received');
  const condition = quorum(['editor', 'reviewer'], 2);
  const registered = f.register('collect', condition);
  expect(registered).toMatchObject({ status: 'applied', result: { waitId: 'collect', status: 'pending',
    seenSources: ['editor'], missingSources: ['reviewer'] } });
  expect(f.read('collect')!.seenThrough).toBeGreaterThanOrEqual('error' in first ? Infinity : first.commitSequence);
  expect(f.register('collect', condition)).toEqual(registered);
  expect(f.register('collect', deadline(110))).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'commandId' } });

  f.write(tx => {
    const reply = f.groups['conversation.send'].decide(tx, f.groupWire('second', { kind: 'post', conversationId: panel,
      messageId: 'second', body: 'reply' }), roleCaller(reviewer));
    if (!('changes' in reply)) throw reply.error;
    tx.apply(reply.changes);
    expect(recheckWait(tx, f.services, 'collect', 'second'))
      .toMatchObject({ status: 'satisfied', seenThrough: tx.commitSequence, seenSources: ['editor', 'reviewer'],
        missingSources: [], occurrenceId: waitOccurrenceId('collect') });
  });
  expect(f.recheck('collect')).toEqual(f.read('collect'));
  expect(occurrences(f.db)).toEqual([waitOccurrenceId('collect')]);
  expect(outbox(f.db, 'wakeups.dispatch')).toEqual([{ occurrenceId: waitOccurrenceId('collect') }]);
});

it('selects ordinary owner mail or replies to a named question without counting the question or outgoing notes', () => {
  const f = setup();
  f.openPanel();
  f.start();
  const condition = quorum(['question'], 2, 'authorId');
  expect(f.postReply('topic', ceo).status).toBe('received');
  expect(f.postReply('question', reviewer, 'topic').status).toBe('received');
  expect(f.register('answers', condition)).toMatchObject({ result: { status: 'pending', seenSources: [], missingSources: ['question'] } });
  expect(f.postReply('own-note', ceo, 'question').status).toBe('received');
  expect(f.postReply('first-answer', editor, 'question').status).toBe('received');
  expect(f.recheck('answers')).toMatchObject({ status: 'pending', seenSources: ['question'] });
  expect(f.postReply('second-answer', artist, 'question').status).toBe('received');
  expect(f.recheck('answers')).toMatchObject({ status: 'satisfied', occurrenceId: waitOccurrenceId('answers') });

  expect(f.register('owner-reply', quorum(['owner'], 1), ceo, roleCaller(ceo), 'desk/ceo'))
    .toMatchObject({ result: { status: 'satisfied', seenSources: ['owner'] } });
  expect(occurrences(f.db)).toEqual([waitOccurrenceId('answers'), waitOccurrenceId('owner-reply')]);
});

it('keeps the first recorded reason when replies and deadlines compete', () => {
  const f = setup();
  f.openPanel();
  const { round } = f.start();
  const condition: WaitCondition = { kind: 'anyOf', conditions: [quorum(['editor'], 1), deadline(110)] };
  expect(f.register('timeout', condition)).toMatchObject({ result: { waitId: 'timeout', status: 'pending', nextDueAtMs: 110 } });
  expect(f.register('reply', condition)).toMatchObject({ result: { status: 'pending' } });
  expect(outbox(f.db, 'wakeups.finishRound')).toEqual([{ waitId: 'timeout', round }]);
  f.setTime(110);
  expect(f.recheck('timeout')).toMatchObject({ status: 'expired', occurrenceId: waitOccurrenceId('timeout') });
  expect(f.postReply('question', ceo).status).toBe('received');
  expect(f.postReply('answer', editor, 'question').status).toBe('received');
  expect(f.recheck('reply')).toMatchObject({ status: 'satisfied', occurrenceId: waitOccurrenceId('reply') });
  expect(f.recheck('timeout')).toMatchObject({ status: 'expired', seenSources: [] });
  const readOccurrence = (id: string) => f.write(tx => readWaitOccurrence(tx, waitOccurrenceId(id)));
  const expired = readOccurrence('timeout');
  const satisfied = readOccurrence('reply');
  expect(validateOccurrence(expired)).toBe(true);
  expect(validateOccurrence(satisfied)).toBe(true);
  expect(expired).toMatchObject({ dueAtMs: 110, reason: 'Waiting deadline reached (110 ms UTC)', status: 'pending' });
  expect(satisfied).toMatchObject({ reason: 'Waiting condition satisfied', status: 'pending' });
  expect(occurrences(f.db)).toEqual([waitOccurrenceId('reply'), waitOccurrenceId('timeout')]);
});

it('uses the waiting role’s blind visibility and treats a revealed copy as the same reply', () => {
  const f = setup();
  f.openPanel(ceo);
  f.start();
  f.start(editor);
  expect(f.blind('hidden', reviewer).status).toBe('received');
  expect(f.blind('other', artist).status).toBe('received');
  const collector = quorum(['reviewer', 'artist'], 2);
  expect(f.register('collector', collector)).toMatchObject({ result: { status: 'satisfied', seenSources: ['reviewer', 'artist'] } });
  const selected = quorum(['reviewer', 'artist'], 2, 'replyId');
  expect(f.register('reader', selected, editor, owner)).toMatchObject({ result: { status: 'pending', seenSources: [],
    missingSources: ['reviewer', 'artist'] } });
  function reveal(replyId: string, recipients: RoleAddress[]) {
    expect(execute(f.writer, f.groupWire('reveal/' + replyId, { kind: 'reveal', conversationId: panel, replyId, memberVersion: 1,
      messageId: 'public/' + replyId, recipients }), roleCaller(ceo), f.groups['conversation.send']).status).toBe('applied');
  }
  reveal('hidden', [ceo, editor]);
  expect(f.register('no-double-count', quorum(['reviewer'], 2, 'replyId'))).toMatchObject({ result: { status: 'pending' } });
  expect(f.recheck('reader')).toMatchObject({ status: 'pending', seenSources: ['reviewer'] });
  reveal('other', [editor]);
  expect(f.recheck('reader')).toMatchObject({ status: 'satisfied', seenSources: ['reviewer', 'artist'] });

  f.start(reviewer);
  const offered = f.offer(business('a'), 'blind-todo-offer', studio);
  if ('error' in offered) throw offered.error;
  const { assignmentId } = (offered.result as AssignmentView).assignment;
  const source = { conversationId: panel, role: editor, messageId: 'public/other' };
  expect(f.work('assignments.putTodo', 'blind-todo', { assignmentId, todoId: 'blind-todo', title: 'Review', status: 'ready', source }, 0)
    .status).toBe('applied');
  const todoCondition = quorum(['blind-todo'], 1);
  expect(f.register('todo-visible', todoCondition, editor)).toMatchObject({ result: { status: 'satisfied', seenSources: ['blind-todo'] } });
  expect(f.register('todo-hidden', todoCondition, reviewer)).toMatchObject({ result: { status: 'pending', seenSources: [] } });
  expect(occurrences(f.db)).toEqual([waitOccurrenceId('collector'), waitOccurrenceId('reader'), waitOccurrenceId('todo-visible')]);
});

it('combines world-wide delivery and todo facts without counting the original dispatch or duplicating delivery mail', () => {
  const f = setup();
  f.start();
  f.start(editor);
  f.start(reviewer);
  const offered = f.offer(business('a'), 'offer', studio);
  if ('error' in offered) throw offered.error;
  const { assignmentId } = (offered.result as AssignmentView).assignment;
  const targetStatus = JSON.stringify([assignmentId, 'review', 'accepted by editor']);
  const condition: WaitCondition = { kind: 'allOf', conditions: [quorum([assignmentId], 1), quorum([targetStatus], 1, 'status')] };
  expect(f.register('work', condition, reviewer, roleCaller(reviewer), null)).toMatchObject({ result: { status: 'pending', seenSources: [] } });
  // #18: waits for dispatch and delivery follow the original assignment's actual conversation.
  const chat = (offered.result as AssignmentView).assignment.origin.conversationId;
  expect(f.register('offered', quorum([assignmentId], 1), editor, roleCaller(editor), chat))
    .toMatchObject({ result: { status: 'pending', seenSources: [] } });
  expect(f.work('assignments.deliver', 'delivery', { assignmentId, messageId: 'delivery', body: 'ready', artifacts: [] }, 1).status)
    .toBe('applied');
  expect(f.register('dedupe-delivery', quorum([assignmentId], 2, 'replyId'), ceo, roleCaller(ceo), chat))
    .toMatchObject({ result: { status: 'pending', seenSources: [assignmentId] } });
  expect(f.post(business('a'), 'todo-source', studio, editor).status).toBe('received');
  const todo = { assignmentId, todoId: 'review', title: 'Review', source: { conversationId: 'desk/editor', role: editor, messageId: 'todo-source' } };
  expect(f.work('assignments.putTodo', 'todo', { ...todo, status: 'draft' }, 0).status).toBe('applied');
  const delivery = f.recheck('work');
  expect(delivery).toMatchObject({ status: 'pending', seenSources: [assignmentId] });
  expect(f.work('assignments.putTodo', 'accept', { ...todo, status: 'accepted by editor' }, 1).status).toBe('applied');
  expect(f.recheck('work')).toMatchObject({ status: 'satisfied', seenSources: [assignmentId, targetStatus] });
  expect(f.read('work')!.seenThrough).toBeGreaterThan(delivery!.seenThrough);
  expect(occurrences(f.db)).toEqual([waitOccurrenceId('work')]);
});

it('rejects an attempt waiting for reconciliation or an unsent start without recording a wait or finish intent', () => {
  const f = setup();
  const { round } = f.start();
  const ref = attemptRef(round.attemptId);
  const { tree: _tree, ...original } = f.write(tx => tx.readRow(ref)!.value);
  f.write(tx => put(tx, ref, { ...original, state: 'starting', inputState: 'intentRecorded' }));
  expect(f.register('unsent', deadline(110), ceo, owner)).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'occupancy.attempt' } });
  f.write(tx => put(tx, ref, { ...original, tree: _tree, state: 'needsReconciliation' }));
  expect(f.register('reconcile', deadline(110))).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'occupancy.attempt' } });
  expect(f.read('unsent')).toBeUndefined();
  expect(f.read('reconcile')).toBeUndefined();
  expect(outbox(f.db, 'wakeups.finishRound')).toEqual([]);
});

it('keeps wakeup pending across database reopen and waits for terminal and safe-boundary evidence', () => {
  const f = setup();
  const { frame, round } = f.start();
  expect(f.register('durable', deadline(110))).toMatchObject({ result: { status: 'pending', waitId: 'durable' } });
  expect(f.register('stale-session', deadline(110), ceo, { ...roleCaller(ceo), sourceGeneration: 0 }))
    .toMatchObject({ error: { code: 'ACCESS_DENIED', location: 'session' } });
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-wait-'));
  const path = join(dir, 'world.sqlite');
  const id = waitOccurrenceId('durable');
  try {
    f.db.prepare('VACUUM INTO ?').run(path);
    const db = openWorldDatabase({ path, world, testSkipSync: true });
    try {
      const persisted = waitServices(db, () => 110);
      const writer = worldTransactions(db, world);
      writer.commit({ method: 'wakeups.testScan', commandId: 'restart-scan', target: world, protocolMajor: 1, params: {} }, owner, tx => {
        expect(readWait(tx, 'durable')).toEqual(f.read('durable'));
        expect(recheckWait(tx, persisted, 'durable', 'restart-scan')).toMatchObject({ status: 'expired', occurrenceId: id });
        expect(readyWaitOccurrence(tx, id, () => true)).toBeUndefined();
        expect(tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })?.value).toMatchObject({ state: 'inRound' });
        return { commandId: 'restart-scan', commitSequence: tx.commitSequence, status: 'applied', result: {} };
      });
    } finally { db.close(); }

    const dbAgain = openWorldDatabase({ path, world, testSkipSync: true });
    try {
      const writer = worldTransactions(dbAgain, world);
      const persisted = waitServices(dbAgain, () => 150);
      writer.commit({ method: 'wakeups.testScan', commandId: 'second-scan', target: world, protocolMajor: 1, params: {} }, owner, tx => {
        expect(recheckWait(tx, persisted, 'durable', 'second-scan')).toMatchObject({ status: 'expired', occurrenceId: id });
        expect(readWaitOccurrence(tx, id)).toMatchObject({ receipt: { commandId: 'restart-scan' }, status: 'pending' });
        return { commandId: 'second-scan', commitSequence: tx.commitSequence, status: 'applied', result: {} };
      });
      expect(occurrences(dbAgain)).toEqual([id]);
      expect(outbox(dbAgain, 'wakeups.dispatch')).toEqual([{ occurrenceId: id }]);
    } finally { dbAgain.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }

  f.setTime(110);
  f.recheck('durable');
  f.finish(frame);
  expect(f.write(tx => readyWaitOccurrence(tx, id, () => false))).toBeUndefined();
  expect(f.write(tx => readyWaitOccurrence(tx, id, source => source.attemptId === round.attemptId)))
    .toMatchObject({ occurrenceId: id, status: 'pending' });
});

function workWaits() {
  const f = setup(true);
  f.start();
  f.start(editor);
  function offer(id: string) {
    const receipt = f.offer(business('a'), id, studio);
    if ('error' in receipt) throw receipt.error;
    return (receipt.result as AssignmentView).assignment;
  }
  function deliver(assignmentId: string, messageId: string, version = 1) {
    const receipt = f.work('assignments.deliver', messageId, { assignmentId, messageId, body: 'draft', artifacts: [] }, version);
    if ('error' in receipt) throw receipt.error;
    return { sequence: receipt.commitSequence, deliveryId: String(receipt.result.deliveryId) };
  }
  function review(method: 'assignments.returnForRework' | 'assignments.putTodo' | 'assignments.withdraw', commandId: string,
    params: Record<string, unknown>) {
    const receipt = execute(f.writer, { method, commandId, protocolMajor: 1, target: ceo, params,
      ...(method === 'assignments.putTodo' && { expectedVersion: 0 }) }, roleCaller(ceo), f.assignments[method]);
    if ('error' in receipt) throw receipt.error;
    return receipt.commitSequence;
  }
  const register = (id: string, condition: WaitCondition) => f.register(id, condition, ceo, roleCaller(ceo), null);
  return { ...f, register, offer, deliver, review };
}

it('waits strictly past the rework baseline and reconciles only the changed assignment or due deadline', () => {
  const f = workWaits();
  const a = f.offer('first').assignmentId, b = f.offer('second').assignmentId;
  const draft = f.deliver(a, 'draft');
  const first: WaitCondition = { kind: 'delivery', assignmentId: a, afterCommitSequence: draft.sequence };
  expect(f.register('later', first)).toMatchObject({ result: { status: 'pending' } });
  const baseline = f.review('assignments.returnForRework', 'redo', { assignmentId: a, messageId: 'redo', body: 'revise' });
  expect(f.register('revision', { kind: 'anyOf', conditions: [{ ...first, afterCommitSequence: baseline }, deadline(110)] }))
    .toMatchObject({ result: { status: 'pending', nextDueAtMs: 110 } });
  expect(f.register('other', { kind: 'delivery', assignmentId: b })).toMatchObject({ result: { status: 'pending' } });
  expect(f.register('timeout', deadline(105))).toMatchObject({ result: { status: 'pending' } });
  const scan = pendingWaitScan(f.db);
  function checked(time: number) {
    const found: string[] = [];
    f.setTime(time);
    scan(time, ids => f.write(tx => {
      for (const id of ids) {
        found.push(id);
        recheckWait(tx, f.services, id, 'check');
      }
    }));
    return found.sort();
  }
  expect(checked(100)).toEqual(['later', 'other', 'revision', 'timeout']);
  expect(checked(101)).toEqual([]);
  expect(f.post(global, 'unrelated', office).status).toBe('received');
  expect(checked(102)).toEqual([]);
  f.deliver(b, 'other-delivery');
  expect(() => scan(103, () => { throw Error('rollback'); })).toThrow('rollback');
  expect(checked(103)).toEqual(['other']);
  expect(f.read('other')).toMatchObject({ status: 'satisfied' });
  expect(checked(105)).toEqual(['timeout']);
  expect(f.read('revision')).toMatchObject({ status: 'pending' });
  const next = f.deliver(a, 'revised', 3);
  expect(checked(106)).toEqual(['later', 'revision']);
  expect(f.read('revision')).toMatchObject({ status: 'satisfied', seenThrough: next.sequence });
  expect(checked(110)).toEqual([]);
  expect(outbox(f.db, 'wakeups.dispatch')).toHaveLength(4);
});

it('matches current acceptance before or after subscription, rejects a stale pin and ends on withdrawal', () => {
  const f = workWaits();
  const { assignmentId } = f.offer('child');
  const { deliveryId, sequence } = f.deliver(assignmentId, 'filed');
  const condition: WaitCondition = { kind: 'acceptance', assignmentId, deliveryId, afterCommitSequence: sequence };
  expect(f.register('before', condition)).toMatchObject({ result: { status: 'pending' } });
  const accepted = f.review('assignments.putTodo', 'accepted', { assignmentId, todoId: 'accept:' + deliveryId,
    status: 'accepted', title: '核对', acceptance: '通过' });
  expect(f.register('after', condition)).toMatchObject({ result: { status: 'satisfied' } });
  pendingWaitScan(f.db)(101, ids => {
    expect([...ids]).toEqual(['before']);
    expect(f.recheck('before')).toMatchObject({ status: 'satisfied', seenThrough: accepted });
  });
  expect(f.register('newer', { kind: 'acceptance', assignmentId, afterCommitSequence: accepted }))
    .toMatchObject({ result: { status: 'pending' } });
  f.review('assignments.returnForRework', 'redo', { assignmentId, messageId: 'again', body: 'revise' });
  expect(f.register('stale', condition)).toMatchObject({ status: 'failed' });
  expect(f.register('unknown', { kind: 'anyOf', conditions: [{ kind: 'acceptance', assignmentId: 'missing' }, deadline(140)] }))
    .toMatchObject({ status: 'failed', error: { code: 'ACCESS_DENIED' } });
  expect(f.register('unreviewed', { kind: 'acceptance', assignmentId })).toMatchObject({ result: { status: 'pending' } });
  f.review('assignments.withdraw', 'cancel', { assignmentId, stateVersion: 3, actionId: 'cancel', reason: 'Closed' });
  expect(f.recheck('unreviewed')).toMatchObject({ status: 'expired' });
  expect(f.recheck('newer')).toMatchObject({ status: 'expired' });
  expect(outbox(f.db, 'wakeups.dispatch')).toHaveLength(2);
});

it('shares quorum reads within the same audience and checks committed blind replies without an ordinary mail', () => {
  const f = setup();
  f.openPanel(ceo);
  f.start();
  f.start(editor);
  const condition = quorum([reviewer.roleId], 1);
  f.register('one', condition);
  f.register('two', condition);
  f.register('other-role', condition, editor);
  const scan = pendingWaitScan(f.db);
  function run() {
    let mailboxReads = 0;
    scan(100, ids => f.write(tx => {
      const read = tx.readRoleMailFacts!;
      tx.readRoleMailFacts = (...args) => { mailboxReads++; return read(...args); };
      recheckWaits(tx, f.services, ids, 'round');
    }));
    return mailboxReads;
  }
  expect(run()).toBe(2);
  expect(run()).toBe(0);
  expect(f.blind('opinion', reviewer).status).toBe('received');
  expect(run()).toBe(2);
  expect(f.read('one')?.status).toBe('satisfied');
  expect(f.read('two')?.status).toBe('satisfied');
  expect(f.read('other-role')?.status).toBe('pending');
  expect(run()).toBe(0);
});
