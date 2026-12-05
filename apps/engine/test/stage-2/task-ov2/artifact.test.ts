import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { deliveryStore } from '../../../src/execution/broker.js';
import { put } from '../../../src/execution/wake.js';
import { ceo, company, editor, fixture, global, host, repo, business } from '../task-4/fixture.js';

it('F-15 lets a company seat read business delivery bytes and respects blind source visibility', async () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const root = mkdtempSync(join(tmpdir(), 'ov2-artifact-'));
  try {
    const dir = join(root, 'companies', 'company-' + company.companyId, 'artifacts');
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
    const store = deliveryStore(options, company.companyId, async query => snapshotReader(f.db)(query));
    const read = () => store.read({ method: 'artifacts.read', protocolMajor: 1, commandId: 'read', target: company, params: { ref } }, sessionCaller(token));
    expect(await read()).toMatchObject({ bytesBase64: Buffer.from('result').toString('base64') });
    const party = JSON.stringify({ ...company, kind: 'role', subjectId: editor.roleId });
    f.db.prepare('INSERT INTO conversations_blind_reply(conversation_id,reply_id,author_json,collector_json,member_version,body,source_refs_json,command_id,commit_sequence) VALUES(?,?,?,?,?,?,?,?,?)')
      .run('review', 'blind', party, party, 1, 'private', JSON.stringify([{ holder: host, sourceId: assignmentId }]), 'post', 10);
    await expect(read()).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
