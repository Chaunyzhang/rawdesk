import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { deliveryStore } from '../../../src/execution/broker.js';
import { put } from '../../../src/execution/wake.js';
import { worldMutations } from '../../../src/execution/world-commands.js';
import { mailHandlers } from '../../../src/runtime/mail-routes.js';
import { ceo, world, editor, fixture, global, host, owner, repo, business } from '../task-4/fixture.js';

it('lets a world seat read business delivery bytes and respects blind source visibility', async () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const root = mkdtempSync(join(tmpdir(), 'ov2-artifact-'));
  try {
    const dir = join(root, 'worlds', 'world-' + world.worldId, 'artifacts');
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'content'), 'result');
    const token = { role: ceo, ...global, tokenDigest: 'session', revoked: false, execution: host, occupancyGeneration: 1, sessionId: 's',
      tree: { treeId: 't', launchId: 't', treeGeneration: 1 } };
    const editorToken = { role: editor, ...business('a'), tokenDigest: 'editor-session', revoked: false, execution: host,
      occupancyGeneration: 1, sessionId: 'editor-s', tree: { treeId: 'et', launchId: 'et', treeGeneration: 1 } };
    f.write(tx => {
      put(tx, { domain: 'session.token', id: token.tokenDigest }, token);
      put(tx, { domain: 'session.token', id: editorToken.tokenDigest }, editorToken);
    });
    const offered = execute(f.writer, {
      commandId: 'offer', protocolMajor: 1, method: 'assignments.dispatch', target: editor,
      params: { ...business('a'), conversationId: 'offers', offeredTo: ceo, messageId: 'offer', body: 'offer', workspace: repo },
    }, sessionCaller(editorToken), f.assignments['assignments.dispatch']);
    if ('error' in offered) throw offered.error;
    const assignmentId = (offered.result as { assignment: { assignmentId: string } }).assignment.assignmentId;
    const ref = { holder: host, artifactId: 'file', version: 1, digest: 'f'.repeat(64) };
    f.write(tx => {
      put(tx, { domain: 'artifacts.version', id: JSON.stringify([host.deviceId, host.instanceId, ref.artifactId, 1]) },
        { ref, assignmentId, contentRef: 'content', byteLength: 6 });
    });
    const options = { instance: host, endpoint: { instanceRoot: root } } as never;
    const store = deliveryStore(options, world.worldId, async query => snapshotReader(f.db)(query));
    const read = () => store.read({ method: 'artifacts.read', protocolMajor: 1, commandId: 'read', target: world, params: { ref } }, sessionCaller(token));
    expect(await read()).toMatchObject({ bytesBase64: Buffer.from('result').toString('base64') });
    const commands = worldMutations(f.db, mailHandlers(world), caller => caller.principal === 'owner');
    const editorParty = { ...world, kind: 'role' as const, subjectId: editor.roleId };
    const opened = execute(f.writer, {
      commandId: 'open-review', protocolMajor: 1, method: 'conversation.open', target: world,
      params: { conversationId: 'review', members: [editorParty], collector: editorParty },
    }, owner, commands['conversation.open']);
    if ('error' in opened) throw opened.error;
    const blind = execute(f.writer, {
      commandId: 'post', protocolMajor: 1, method: 'conversation.send', target: world,
      params: { kind: 'blindReply', conversationId: 'review', replyId: 'blind', body: 'private',
        sourceRefs: [{ holder: host, sourceId: assignmentId }] },
    }, sessionCaller(editorToken), commands['conversation.send']);
    if ('error' in blind) throw blind.error;
    await expect(read()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
