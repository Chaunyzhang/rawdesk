import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { expect, it, onTestFinished } from 'vitest';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import { revokeSessionTokens, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { canonicalJson } from '@rawdesk/contracts/base';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { peerArtifactAccess } from '../../src/execution/peer-artifacts.js';
import { put } from '../../src/execution/wake.js';
import { sessionReadContext } from '../../src/runtime/readers.js';
import { deliveryCommands, editor, fixture, host, openedLocal, scope, world, worldReaders } from '../support/remote-route.js';
import { business, global, repo } from '../support/world.js';

const conflict = { error: { code: 'WRITE_CONFLICT', location: 'params.ref' }, hint: expect.stringContaining('params.asset') };
async function setup() {
  const f = fixture(), root = mkdtempSync(join(tmpdir(), 'rd-delivered-ref-'));
  onTestFinished(() => { f.db.close(); rmSync(root, { recursive: true, force: true }); });
  const { assignmentId, caller } = openedLocal(f);
  const bytes = Buffer.from('example.csv'), digest = createHash('sha256').update(bytes).digest('hex');
  const executionFile = { location: { holder: host, rootId: repo.rootId, relativePath: 'example.csv' }, digest };
  const artifactId = createHash('sha256').update(canonicalJson([scope, assignmentId, host, executionFile])).digest('hex');
  const ref = { holder: host, artifactId, version: 1, digest }, asset = { scope, version: ref };
  const contentRef = `chunks/upload-${digest}/${digest}`;
  const path = join(root, 'worlds', 'world-' + world.worldId, 'artifacts', contentRef);
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes);
  const { options, run } = deliveryCommands(f, root, async () => ({ asset, contentRef, byteLength: bytes.length }));
  const request = { protocolMajor: 1, target: editor };
  expect(await run({ ...request, method: 'artifacts.register', commandId: 'register', params: { assignmentId, executionFile } }, caller))
    .toMatchObject({ status: 'applied', result: asset });
  const deliver = async () => expect(await run({ ...request, method: 'assignments.deliver', commandId: 'deliver',
    params: { assignmentId, messageId: 'delivery', body: 'done', artifacts: [], attachments: [asset] } }, caller)).toMatchObject({ status: 'applied' });
  const snapshot = snapshotReader(f.db);
  const context = sessionReadContext(world, async query => snapshot(query));
  const finalReader: Parameters<typeof worldReaders>[2]['finalReader'] = () => ({ async close() {}, request: async query => {
    if (query.kind !== 'peerArtifact') throw Error('Unexpected read');
    return peerArtifactAccess(f.db, world, query.asset, query.caller);
  } });
  const reader = worldReaders(options, {} as never, { finalReader } as Parameters<typeof worldReaders>[2])['artifacts.read']!;
  async function read(params: Record<string, unknown>, viewer = caller) {
    for await (const data of reader({ protocolMajor: 1, commandId: 'read', method: 'artifacts.read', target: world, params },
      { ...context, caller: viewer })) return data;
  }
  return { f, read, caller, ref, asset, deliver, assignmentId, contentRef, path };
}

it('reads the exact delivered version through the scoped range reader and rechecks authorization on continuation', async () => {
  const { f, read, caller, ref, asset, deliver } = await setup();
  await expect(read({ ref })).rejects.toMatchObject(conflict);
  await deliver();
  const range = { offset: 1, length: 3 };
  const data = await read({ ref, ...range });
  expect(data).toEqual(await read({ asset, ...range }));
  expect(data).toMatchObject({ asset, nextOffset: 4, bytesBase64: Buffer.from('xam').toString('base64') });
  for (const other of [{ ...ref, digest: '0'.repeat(64) }, { ...ref, version: 2 }, { ...ref, artifactId: 'other' }])
    await expect(read({ ref: other })).rejects.toMatchObject(conflict);
  await expect(read({ ref: { ...ref, holder: { ...host, deviceId: 'other' } } })).rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  for (const other of [global, business('b')]) {
    const { scopeId: _, ...base } = caller.session;
    const session = { ...base, ...other, tokenDigest: other.scope };
    f.write(tx => put(tx, { domain: 'session.token', id: session.tokenDigest }, session));
    const result = read({ ref, ...range }, sessionCaller(session));
    if (other.scope === 'world') expect(await result).toEqual(data);
    else await expect(result).rejects.toMatchObject(conflict);
  }
  f.write(tx => tx.apply(revokeSessionTokens(tx, [caller.session.tokenDigest])));
  await expect(read({ ref, offset: 4 })).rejects.toMatchObject(conflict);
});

it('does not resolve a version from a hidden assignment', async () => {
  const { f, read, ref, deliver, assignmentId } = await setup();
  await deliver();
  const author = { ...world, kind: 'role' as const, subjectId: 'author' }, collector = { ...author, subjectId: 'collector' };
  f.write(tx => {
    put(tx, { domain: 'conversations.membership', id: 'private' }, { kind: 'blind', collector, members: [author, collector] });
    const result = fileBlindReply(tx, { kind: 'blindReply', conversationId: 'private', replyId: 'blind', body: 'hidden',
      sourceRefs: [{ holder: host, sourceId: assignmentId }] }, author, 'private');
    if ('error' in result) throw result.error;
    tx.apply(result.changes);
  });
  await expect(read({ ref })).rejects.toMatchObject(conflict);
});

it('keeps a worktree version authoritative even on digest mismatch', async () => {
  const { f, read, ref, deliver, assignmentId, contentRef } = await setup();
  await deliver();
  const tree = { ...ref, digest: 'a'.repeat(64) };
  f.write(tx => put(tx, { domain: 'artifacts.version', id: JSON.stringify([host.deviceId, host.instanceId, tree.artifactId, 1]) },
    { ref: tree, assignmentId, contentRef, byteLength: 11 }));
  await expect(read({ ref })).rejects.toMatchObject(conflict);
  expect(await read({ ref: tree })).toMatchObject({ artifact: { ref: tree } });
});

it('rejects a matching registered prefix when the archived file has extra bytes', async () => {
  const { read, asset, path, deliver } = await setup();
  await deliver();
  writeFileSync(path, 'example.csv\n');
  await expect(read({ asset })).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'transfer' } });
});
