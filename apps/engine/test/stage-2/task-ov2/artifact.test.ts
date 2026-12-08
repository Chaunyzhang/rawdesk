import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { originalId } from '@rawdesk/memory/originals';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { deliveryStore } from '../../../src/execution/broker.js';
import { put } from '../../../src/execution/wake.js';
import { ceo, world, editor, fixture, global, host, repo, business } from '../task-4/fixture.js';

it('F-15 lets a world seat read business delivery bytes and respects blind source visibility', async () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const root = mkdtempSync(join(tmpdir(), 'ov2-artifact-'));
  try {
    const dir = join(root, 'worlds', 'world-' + world.worldId, 'artifacts');
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'content'), 'result');
    f.offer(business('a'), 'offer', repo);
    const assignmentId = String(f.db.prepare("SELECT id FROM current_rows WHERE domain='assignments.assignment'").get()!.id);
    const ref = { holder: host, artifactId: 'file', version: 1, digest: 'f'.repeat(64) };
    const token = { role: ceo, ...global, tokenDigest: 'session', revoked: false, execution: host, occupancyGeneration: 1, sessionId: 's',
      tree: { treeId: 't', launchId: 't', treeGeneration: 1 } };
    f.write(tx => {
      put(tx, { domain: 'artifacts.version', id: JSON.stringify([host.deviceId, host.instanceId, ref.artifactId, 1]) },
        { ref, assignmentId, contentRef: 'content', byteLength: 6 });
      put(tx, { domain: 'session.token', id: token.tokenDigest }, token);
    });
    const options = { instance: host, endpoint: { instanceRoot: root } } as never;
    const store = deliveryStore(options, world.worldId, async query => snapshotReader(f.db)(query));
    const read = () => store.read({ method: 'artifacts.read', protocolMajor: 1, commandId: 'read', target: world, params: { ref } }, sessionCaller(token));
    expect(await read()).toMatchObject({ bytesBase64: Buffer.from('result').toString('base64') });
    const party = JSON.stringify({ ...world, kind: 'role', subjectId: editor.roleId });
    const recordId = originalId({ holder: host, sourceId: JSON.stringify(['review', 'blind']) });
    f.db.prepare(`INSERT INTO memory_blind_originals(conversation_id,reply_id,record_id,holder_device_id,holder_instance_id,world_id,scope,scope_id,member_version,author_json,collector_json,body,source_refs_json,command_id,occurred_at_ms,created_commit_sequence,created_ordinal,published_commit_sequence,published_ordinal)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run('review', 'blind', recordId, host.deviceId, host.instanceId, world.worldId, 'world', null, 1, party, party, 'private', JSON.stringify([{ holder: host, sourceId: assignmentId }]), 'post', 100, 10, 0, 10, 0);
    f.db.prepare(`INSERT INTO memory_blind_source_refs(conversation_id,reply_id,holder_device_id,holder_instance_id,source_id,record_id,author_json,collector_json)
      VALUES(?,?,?,?,?,?,?,?)`)
      .run('review', 'blind', host.deviceId, host.instanceId, assignmentId, originalId({ holder: host, sourceId: assignmentId }), party, party);
    await expect(read()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
