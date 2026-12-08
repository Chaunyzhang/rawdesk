import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { executeApprovalOwnerChange } from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { OriginalRecord, OriginalRelation } from '@rawdesk/contracts/original';
import { readOriginalGraph, type GraphAccess } from '@rawdesk/search-views/original-links';
import { canReadMailSource } from '@rawdesk/sqlite-store/source-visibility';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { prepareHandoffMaterial } from '../../../src/execution/handoff-material.js';
import { interventionMailHandler } from '../../../src/execution/intervene.js';
import { applyPendingCollection, readPendingChanges, resolvePendingChange } from '../../../src/memory/consume-final.js';
import { mailEvidence } from '../../../src/memory/mail-evidence.js';
import { mailHandlers } from '../../../src/server.js';
import { ceo, editor, host, owner, repo, world } from '../../stage-2/task-4/fixture.js';
import { decide, header, requested, running, scope, signedDecision } from '../../stage-2/task-11/fixture.js';

// 甲 = ceo hands work to 乙 = editor. The owner corrects 乙. Only 甲's original matter gains
// a direct link to the owner's text; nobody else receives mail or a wake.
const presets = fileURLToPath(new URL('../../../../../presets/', import.meta.url));
const send = interventionMailHandler(mailHandlers(presets, world)('conversation.send'));
type Running = ReturnType<typeof running>;

function handedOver() {
  let assignmentId = '';
  const f = running(true, g => {
    const offer = g.offer(scope, 'job', repo, editor, ceo);
    assignmentId = (offer as unknown as { result: { assignment: { assignmentId: string } } }).result.assignment.assignmentId;
    return undefined;
  });
  expect(f.intent.causeId).toBe('job');
  f.report({ kind: 'driver.activity', target: f.target, header: header('speech'), sourceRef: 'raw/speech',
    activity: { kind: 'speech' }, body: '标题改成英文' });
  const actionId = JSON.stringify([f.round.attemptId, 'action', 'raw/speech', null]);
  return { f, assignmentId, actionId, job: originalId({ holder: host, sourceId: assignmentId }) };
}

function correction(f: Running, writer: Running['writer'], causeId: string, messageId = 'fix', body = '标题保持中文',
  causeKind: 'correction' | 'assignment' = 'correction') {
  return execute(writer, { commandId: messageId, protocolMajor: 1, method: 'conversation.send', target: world,
    params: { ...scope, conversationId: 'owner/editor', recipients: [editor], messageId, body, causeKind, causeId } }, owner, send);
}

function edges(f: Running, from: string) {
  return (f.db.prepare(`SELECT value_json FROM current_rows WHERE domain='memory.relation'
    AND json_extract(value_json, '$.fromRecordId')=? ORDER BY id`).all(from) as { value_json: string }[])
    .map(row => JSON.parse(row.value_json) as OriginalRelation).map(({ kind, toRecordId }) => ({ kind, toRecordId }));
}

// The same checks memory.graph applies on the read worker for an authenticated role.
function roleGraph(f: Running, role: RoleAddress, recordId: string) {
  const viewer = { author: { ...world, kind: 'role' as const, subjectId: role.roleId }, trustedOwner: false };
  const read = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='memory.original' AND id=?");
  const record = (id: string) => { const row = read.get(id); return row && JSON.parse(String(row.value_json)) as OriginalRecord; };
  const visible = (r: OriginalRecord) => canReadMailSource(f.db, viewer, { ...r, recordId: originalId(r) });
  const access: GraphAccess = { canRead: visible,
    canFollow: edge => [edge.fromRecordId, edge.toRecordId].every(id => { const r = record(id); return !!r && visible(r); }) };
  return readOriginalGraph(f.db, { protocolMajor: 1, method: 'memory.graph', commandId: 'graph', target: world,
    params: { recordId, direction: 'incoming', relations: ['supplements'] } }, access, 1);
}

function mailTo(f: Running, role: RoleAddress, messageId: string) {
  return f.db.prepare(`SELECT domain FROM current_rows WHERE domain IN ('conversations.delivery','conversations.roundDelivery')
    AND id=?`).all(JSON.stringify([messageId, role.roleId])).length;
}

it('links the owner correction of 乙 to 甲’s original assignment, readable and carried by 甲, without mailing 甲', () => {
  const { f, actionId, job } = handedOver();
  const wakeBefore = f.row('wakeups.mail', ceo.roleId);
  expect(correction(f, f.writer, actionId).status).toBe('received');
  expect(f.row('conversations.correction', 'fix')).toMatchObject({ originalAction: { sourceId: actionId } });
  const fix = originalId({ holder: host, sourceId: 'fix' });
  expect(edges(f, fix)).toEqual([
    { kind: 'corrects', toRecordId: originalId({ holder: host, sourceId: actionId }) },
    { kind: 'supplements', toRecordId: job },
  ]);
  // Direct entry only; no copy of the body, no delivery and no wake for 甲.
  expect(mailTo(f, ceo, 'fix')).toBe(0);
  expect(mailTo(f, editor, 'fix')).toBe(2);
  expect(f.row('wakeups.mail', ceo.roleId)).toEqual(wakeBefore);

  const graph = roleGraph(f, ceo, job);
  expect(graph.status).toBe('ok');
  expect(graph.items.map(item => [item.kind, item.body])).toEqual([['assignment', 'job'], ['correction', '标题保持中文']]);

  const material = f.write(tx => prepareHandoffMaterial(f.db, tx, {
    mode: 'carry', handoffId: 'ceo-handoff', role: ceo, sourceWatermark: watermark(f.db),
    selection: { scope, workspace: repo },
    target: { configurationDigest: 'cfg', contextTokens: 8000, outputReserveTokens: 512, estimateMarginTokens: 256, toolDescriptions: 'none' },
    canReadArtifact: () => true,
  }));
  expect(JSON.stringify(material)).toContain('标题保持中文');
});

// A writer whose memory publication fails once, leaving the source pending, and the replay
// that later publishes every pending source from committed rows.
function failingOnce(f: Running) {
  let fail = true;
  const writer = worldTransactions(f.db, world, undefined, {
    onMemoryStage(stage) { if (fail && stage.stage === 'original') throw new Error('simulated disk failure'); },
  });
  return { writer, replay(category: string) {
    fail = false;
    const pending = readPendingChanges(f.db);
    expect(pending.map(row => row.category)).toContain(category);
    const unexpected = () => { throw new Error('Unexpected pending source'); };
    const entries = pending.map(change => resolvePendingChange(f.db, change, { mail: mailEvidence(f.db, world.worldId),
      round: unexpected, owner: () => ({ ...world, kind: 'owner', subjectId: 'owner' }), approval: unexpected, event: () => [] }));
    expect(f.write(tx => applyPendingCollection(f.db, world, tx, entries)).failed).toEqual([]);
  } };
}

it('writes the same matter link when the correction is first published by pending replay', () => {
  const { f, actionId, job } = handedOver();
  const once = failingOnce(f);
  expect(correction(f, once.writer, actionId).status).toBe('received');
  const fix = originalId({ holder: host, sourceId: 'fix' });
  expect(f.row('memory.original', fix)).toBeUndefined();
  once.replay('correction');
  expect(edges(f, fix)).toEqual([
    { kind: 'corrects', toRecordId: originalId({ holder: host, sourceId: actionId }) },
    { kind: 'supplements', toRecordId: job },
  ]);
  expect(roleGraph(f, ceo, job).items.map(item => item.body)).toContain('标题保持中文');
});

it('links an owner rejection reason to the letter that started the rejected round', () => {
  const f = running();
  requested(f);
  const { decision } = decide(f, 'reject');
  const rejection = originalId({ holder: host, sourceId: decision.decisionId });
  // The fixture's original action was started by the owner's own letter: the owner is the assigning party here.
  expect(edges(f, rejection)).toEqual([
    { kind: 'corrects', toRecordId: originalId(f.action.binding.originalAction) },
    { kind: 'supplements', toRecordId: originalId({ holder: host, sourceId: 'start' }) },
  ]);
});

it('writes the same rejection links when the rejection is first published by pending replay', () => {
  const f = running();
  requested(f);
  const once = failingOnce(f);
  const { signed, control, lookup } = signedDecision(f, 'reject');
  const decided = executeApprovalOwnerChange(once.writer, signed, owner, control, lookup, () => 1000);
  if ('error' in decided) throw Error(JSON.stringify(decided.error));
  const rejection = originalId({ holder: host, sourceId: decided.result.decisionId });
  expect(f.row('memory.original', rejection)).toBeUndefined();
  once.replay('rejection');
  expect(edges(f, rejection)).toEqual([
    { kind: 'corrects', toRecordId: originalId(f.action.binding.originalAction) },
    { kind: 'supplements', toRecordId: originalId({ holder: host, sourceId: 'start' }) },
  ]);
});

it('links an owner letter about an assignment to that assignment only, and an owner rework return keeps its single reply', () => {
  const { f, assignmentId, job } = handedOver();
  const wakeBefore = f.row('wakeups.mail', ceo.roleId);
  expect(correction(f, f.writer, assignmentId, 'note', '这单先别交', 'assignment').status).toBe('received');
  expect(edges(f, originalId({ holder: host, sourceId: 'note' }))).toEqual([{ kind: 'supplements', toRecordId: job }]);
  expect(mailTo(f, ceo, 'note')).toBe(0);
  expect(f.row('wakeups.mail', ceo.roleId)).toEqual(wakeBefore);
  // A role's own letter naming the assignment is ordinary history, not an owner intervention.
  const role: AuthenticatedCaller = { ...owner, principal: 'role', subjectId: editor.roleId };
  execute(f.writer, { commandId: 'ask', protocolMajor: 1, method: 'conversation.send', target: world,
    params: { ...scope, recipients: [ceo], messageId: 'ask', body: '要不要英文标题', causeKind: 'assignment', causeId: assignmentId } }, role, send);
  expect(edges(f, originalId({ holder: host, sourceId: 'ask' }))).toEqual([]);
  // 乙 takes the work; the owner then returns it on 甲's behalf. The return already replies to the assignment; no second edge.
  expect(execute(f.writer, { commandId: 'take', protocolMajor: 1, method: 'assignments.claim', target: editor, expectedVersion: 1,
    params: { assignmentId } }, role, f.assignments['assignments.claim'])).toMatchObject({ status: 'applied' });
  const version = f.db.prepare(`SELECT version FROM current_rows WHERE domain='assignments.assignment' AND id=?`).get(assignmentId)!.version;
  const back = execute(f.writer, { commandId: 'back', protocolMajor: 1, method: 'assignments.returnForRework', target: ceo,
    expectedVersion: Number(version), params: { assignmentId, messageId: 'back', body: '再改一版' } }, owner, f.assignments['assignments.returnForRework']);
  expect(back, JSON.stringify(back)).toMatchObject({ status: 'applied' });
  expect(edges(f, originalId({ holder: host, sourceId: 'back' }))).toEqual([{ kind: 'reply', toRecordId: job }]);
});

it('writes the same assignment link when an owner letter about it is first published by pending replay', () => {
  const { f, assignmentId, job } = handedOver();
  const once = failingOnce(f);
  expect(correction(f, once.writer, assignmentId, 'note', '这单先别交', 'assignment').status).toBe('received');
  const note = originalId({ holder: host, sourceId: 'note' });
  expect(f.row('memory.original', note)).toBeUndefined();
  once.replay('message');
  expect(edges(f, note)).toEqual([{ kind: 'supplements', toRecordId: job }]);
});
