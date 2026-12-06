import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import { remoteAssignmentKey } from '@rawdesk/command-runtime/peer-inbox';
import { peerOutboxKey } from '@rawdesk/contracts/devices';
import { put } from '../../../src/execution/wake.js';
import { companyPeerMail } from '../../../src/execution/peer-receive.js';
import { peerAssignment } from '../../../src/execution/peer-mail-read.js';
import { conversationViewer } from '../../../src/runtime/company-views.js';
import { letters } from '../task-18/letters.js';
import { A, B, editor, pairPorts, proofCompany } from '../task-18/fixture.js';

it('reads the local return and the tree filed under the qualified original without a same-name collision', async () => {
  const root = mkdtempSync(join(tmpdir(), 'fxa-assignment-'));
  const a = proofCompany(root, A), b = proofCompany(root, B);
  const peer = ({ companyId, ...address }: typeof A) => ({ mode: 'company' as const, address, companyId, fingerprint: 'a'.repeat(64) });
  const offline = () => { throw Error('No network used'); };
  const first = letters(a, peer(B), offline), second = letters(b, peer(A), offline);
  try {
    pairPorts(a, [peer(B)]); pairPorts(b, [peer(A)]);
    const original = await first.assignTo(B);
    const link = { source: A, target: B, sourceGeneration: 1, connectionGeneration: 1 };
    const left = companyPeerMail(a.db, A, a.writer, a.commit), right = companyPeerMail(b.db, B, b.writer, b.commit);
    const envelope = left.prepare(link, peerOutboxKey({ ...link, commandId: 'peer-assignment' }))!;
    await right.receive(link, envelope);
    b.commit('test.occupant', tx => put(tx, { domain: 'occupancy.current', id: 'editor' }, { occupancyGeneration: 1, sessionId: 'editor-session' }));
    const returned = await second.handlers.get('assignments.deliver')!({ protocolMajor: 1, commandId: 'return', method: 'assignments.deliver', target: editor(B),
      params: { original, delivery: { assignmentId: original.assignmentId, body: '改好了', messageId: 'done', artifacts: [] } } }, b.owner);
    if ('error' in returned) throw Error(JSON.stringify(returned.error));
    expect(returned.status).toBe('received');
    b.commit('test.tree', tx => {
      for (const [id, assignmentId] of [['linked', remoteAssignmentKey(original)], ['collision', original.assignmentId]] as const)
        put(tx, { domain: 'workspaces.worktree', id }, { worktreeId: id, assignmentId, state: 'active', version: 1,
          worker: editor(B), holder: b.owner.source, baseCommit: '1'.repeat(40),
          checkout: { workspace: b.workspace, volumeId: 'db', fileId: id }, repository: { workspace: b.workspace, volumeId: 'db', fileId: 'repo' } });
    });
    const read = (viewer: ReturnType<typeof conversationViewer>) => peerAssignment(b.db, viewer, { protocolMajor: 1, commandId: 'read',
      method: 'assignments.read', target: editor(B), params: { original } }, B);
    const viewer = { author: { ...B, kind: 'role' as const, subjectId: 'editor' }, trustedOwner: false };
    const view = read(viewer);
    expect(view.received?.deliveries).toMatchObject([{ delivery: { commandId: 'return' }, message: { body: '改好了' } }]);
    expect(view.received?.worktrees.map(tree => tree.worktreeId)).toEqual(['linked']);
    b.commit('test.blindReturn', tx => {
      const author = { ...B, kind: 'role' as const, subjectId: 'reviewer' };
      const collector = { ...author, subjectId: 'collector' };
      put(tx, { domain: 'conversations.membership', id: 'blind' }, { kind: 'blind', collector, members: [author, collector] });
      const filed = fileBlindReply(tx, { kind: 'blindReply', conversationId: 'blind', replyId: 'hidden', body: 'sealed',
        sourceRefs: [{ holder: b.owner.source, sourceId: 'done' }] }, author, 'blind');
      if ('error' in filed) throw filed.error;
      tx.apply(filed.changes);
    });
    expect(read(viewer).received?.deliveries).toEqual([]);
  } finally { first.close(); second.close(); await a.close(); await b.close(); rmSync(root, { recursive: true, force: true }); }
});
