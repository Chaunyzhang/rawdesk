import { expect, it } from 'vitest';
import { workDirectory } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { organizationRevisionReaders } from '@rawdesk/command-runtime/organization-commands';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import type { Message } from '@rawdesk/contracts/base';
import type { AssignmentView, SessionToken, Worktree } from '@rawdesk/contracts/work';
import { queuedDelivery, recordDelivery } from '@rawdesk/conversations/delivery';
import { takeInterventionMail } from '../../src/execution/intervene.js';
import { dispatchWorkspace, nextMailSelection, put, roleWorkspace } from '../../src/execution/wake.js';
import { business, ceo, world, editor, fixture, global, host, office, owner, repo, shop, studio } from '../support/world.js';

const scope = business('a');
const checkout = { ...repo, relativePath: 'worktrees/w1' };

it('delivers legacy desktop and rootless scoped chat into a running Worker and retains its checkout for the next wake', () => {
  const f = fixture();
  try {
    f.write(tx => put(tx, { domain: 'organization.worker', id: editor.roleId }, { role: editor, initiatorRole: ceo, commandId: 'spawn', archived: false,
      version: 1, baseRoleId: 'editor', scope: 'node', worldId: world.worldId, scopeId: 'a', displayName: '编辑' }));
    expect(f.offer(scope, 'dispatch', checkout).status).toBe('applied');
    const first = f.open(editor, scope, checkout);
    f.accept(first.frame);
    expect(f.post(undefined, 'desktop', studio, editor).status).toBe('received');
    expect(f.post(scope, 'rootless', undefined, editor).status).toBe('received');
    f.write(tx => {
      const message = (id: string) => tx.readRow({ domain: 'conversations.message', id })!.value;
      expect(message('desktop')).toMatchObject(global);
      expect(message('desktop').workspace).toEqual(studio);
      expect(message('rootless')).not.toHaveProperty('workspace');
      expect(takeInterventionMail(f.db, tx, first.round, 'inRound')?.messageIds).toEqual(['rootless']);
    });
    f.finish(first.frame);
    const deferred = f.open(editor, scope, studio);
    expect(deferred.frame.inputs.map(m => 'messageId' in m ? m.messageId : m.occurrenceId)).toEqual(['desktop']);
    f.accept(deferred.frame);
    f.finish(deferred.frame);
    expect(f.post(scope, 'later', undefined, editor).status).toBe('received');
    expect(f.write(tx => roleWorkspace(f.db, tx, editor, scope))).toEqual(checkout);
    const again = f.open(editor, scope, checkout);
    f.accept(again.frame);
    f.post(scope, 'change', studio, editor);
    expect(f.write(tx => takeInterventionMail(f.db, tx, again.round, 'inRound'))).toBeUndefined();
    f.finish(again.frame);
    expect(f.open(editor, scope, studio).frame.inputs.map(m => 'messageId' in m ? m.messageId : m.occurrenceId)).toEqual(['change']);
  } finally { f.db.close(); }
});

it('delivers work to the origin in its own root and returns rework to the claimant in the frozen checkout', () => {
  const f = fixture();
  try {
    const offer = f.offer(scope, 'offer', checkout);
    if ('error' in offer) throw offer.error;
    const assignmentId = (offer.result as AssignmentView).assignment.assignmentId;
    const worker = f.open(editor, scope, checkout);
    const claim = execute(f.writer, { protocolMajor: 1, commandId: 'claim', target: editor, expectedVersion: 1,
      method: 'assignments.claim', params: { assignmentId } }, owner, f.assignments['assignments.claim']);
    expect(claim.status).toBe('applied');
    f.finish(worker.frame);
    const deliver = execute(f.writer, { protocolMajor: 1, commandId: 'deliver', target: editor, method: 'assignments.deliver',
      params: { assignmentId, claimVersion: 2, messageId: 'delivery', body: 'done', artifacts: [] } }, owner, f.assignments['assignments.deliver']);
    expect(deliver.status).toBe('applied');
    f.write(tx => {
      const delivery = tx.readRow({ domain: 'conversations.message', id: 'delivery' })!.value as Message;
      expect(dispatchWorkspace(tx, ceo, { ...delivery, workspace: checkout })).toBeUndefined();
      expect(nextMailSelection(f.db, tx, ceo)).toEqual({ scope: global, workspace: office });
    });
    const origin = f.open(ceo, global, office);
    expect(origin.frame.inputs.map(input => 'messageId' in input ? input.messageId : input.occurrenceId)).toEqual(['delivery']);
    f.accept(origin.frame);
    const followup = execute(f.writer, { protocolMajor: 1, commandId: 'more', target: editor, method: 'assignments.deliver',
      params: { assignmentId, claimVersion: 2, messageId: 'more-delivery', body: 'more', artifacts: [] } }, owner, f.assignments['assignments.deliver']);
    expect(followup.status).toBe('applied');
    f.write(tx => {
      const mail = tx.readRow({ domain: 'conversations.message', id: 'more-delivery' })!.value as Message;
      tx.apply(recordDelivery(tx, queuedDelivery(mail, ceo)));
      expect(takeInterventionMail(f.db, tx, origin.round, 'inRound')?.messageIds).toEqual(['more-delivery']);
    });
    const rework = execute(f.writer, { protocolMajor: 1, commandId: 'redo', target: ceo, method: 'assignments.returnForRework',
      params: { assignmentId, messageId: 'rework', body: 'revise' } }, owner, f.assignments['assignments.returnForRework']);
    expect(rework.status).toBe('applied');
    expect(f.open(editor, scope, checkout).frame.inputs.map(input => 'messageId' in input ? input.messageId : input.occurrenceId)).toEqual(['rework']);
  } finally { f.db.close(); }
});

it('selects the world office and active worktrees in the pending business and leaves the queue untouched', () => {
  const f = fixture();
  const linkedCheckout = { ...repo, rootId: 'linked-checkout' };
  try {
    expect(f.write(tx => nextMailSelection(f.db, tx, ceo))).toBeUndefined();
    const tree = (id: string, repository: typeof repo, workspace: typeof repo) => f.write(tx => put(tx, { domain: 'workspaces.worktree', id },
      { worktreeId: id, version: 1, worker: editor, holder: host, state: 'active', baseCommit: 'a'.repeat(40),
        repository: { workspace: repository, volumeId: 'vol', fileId: 'repo-' + id },
        checkout: { workspace, volumeId: 'vol', fileId: 'tree-' + id } } satisfies Worktree));
    tree('a', repo, linkedCheckout);
    tree('b', shop, { ...shop, relativePath: 'worktrees/b' });
    f.post(global, 'world', undefined, ceo);
    f.post(scope, 'business', undefined, editor);
    f.write(tx => {
      const marker = { domain: 'wakeups.mail', id: editor.roleId };
      const prior = tx.readRow(marker);
      expect(nextMailSelection(f.db, tx, ceo)).toEqual({ scope: global, workspace: office });
      expect(nextMailSelection(f.db, tx, editor)).toEqual({ scope, workspace: linkedCheckout });
      expect(tx.readRow(marker)).toEqual(prior);
    });
    expect(f.open(ceo, global, office).intent.scope).toEqual(global);
    expect(f.open(editor, scope, linkedCheckout).frame.workspace).toEqual(linkedCheckout);
  } finally { f.db.close(); }
});

it('distinguishes delivery from rework when the same seat dispatched and claimed the job', () => {
  const f = fixture();
  try {
    const offer = f.offer(scope, 'self-offer', checkout, editor, editor);
    if ('error' in offer) throw offer.error;
    const { assignmentId } = (offer.result as AssignmentView).assignment;
    const first = f.open(editor, scope, checkout);
    expect(execute(f.writer, { protocolMajor: 1, commandId: 'self-claim', method: 'assignments.claim', target: editor,
      expectedVersion: 1, params: { assignmentId } }, owner, f.assignments['assignments.claim']).status).toBe('applied');
    f.finish(first.frame);
    expect(execute(f.writer, { protocolMajor: 1, commandId: 'self-deliver', method: 'assignments.deliver', target: editor,
      params: { assignmentId, claimVersion: 2, messageId: 'delivery', body: 'done', artifacts: [] } }, owner, f.assignments['assignments.deliver']).status).toBe('applied');
    f.write(tx => {
      const delivery = tx.readRow({ domain: 'conversations.message', id: 'delivery' })!.value as Message;
      expect(dispatchWorkspace(tx, editor, { ...delivery, workspace: checkout }, f.db)).toBeUndefined();
    });
    const received = f.open(editor, scope, studio);
    f.finish(received.frame);
    expect(execute(f.writer, { protocolMajor: 1, commandId: 'self-return', method: 'assignments.returnForRework', target: editor,
      params: { assignmentId, messageId: 'rework', body: 'revise' } }, owner, f.assignments['assignments.returnForRework']).status).toBe('applied');
    expect(f.open(editor, scope, checkout).frame.inputs.map(i => 'messageId' in i ? i.messageId : i.occurrenceId)).toEqual(['rework']);
  } finally { f.db.close(); }
});

it('uses the versioned office, accepts a world-only caller and honors a cleared office', () => {
  const f = fixture();
  const currentOffice = { ...office, rootId: 'new-office' };
  try {
    const changeOffice = (enabled: boolean) => f.write(tx => put(tx, { domain: 'organization.world', id: world.worldId },
      { roleIds: [ceo.roleId, editor.roleId], office, organization: { archived: false, values: { executionScope: global,
        relations: [], ...(enabled && { office: currentOffice }) } } }));
    changeOffice(true);
    expect(f.offer(undefined, 'office-offer', currentOffice)).toMatchObject({ status: 'applied', result: { assignment: global } });
    expect(f.write(tx => workDirectory(tx, global, ceo).workspace)).toEqual(currentOffice);
    f.write(tx => {
      const token: SessionToken = { ...global, role: ceo, tokenDigest: 'a'.repeat(64), revoked: false,
        sessionId: 'session', occupancyGeneration: 1, execution: host, tree: { treeId: 't', launchId: 'l', treeGeneration: 1 } };
      const list = organizationRevisionReaders['revisions.list'](tx, { protocolMajor: 1, commandId: 'revisions', method: 'revisions.list',
        target: world, params: { subject: { kind: 'world', id: world.worldId } } }, sessionCaller(token), tx.commitSequence, 1);
      expect(list.revisions).toEqual([]);
    });
    changeOffice(false);
    expect(() => f.write(tx => workDirectory(tx, global, ceo))).toThrow('params.workspace');
    expect(f.offer(undefined, 'cleared-office', office)).toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
  } finally { f.db.close(); }
});
