import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { ChunkManifest } from '@rawdesk/contracts/work';
import { operations as deviceOperations } from '@rawdesk/contracts/devices/operations';
import { localFailure } from '@rawdesk/device-transport/local';
import { artifactLeaseCommits } from '../../src/execution/peer-artifacts.js';
import { A, B, editor } from '../support/attachments-world.js';
import { hash, office, peer, wire } from '../support/office.js';

const controlMethods = { 'devices.receiveMail': 1, 'devices.acknowledgeMail': 1 };
// 256 KiB chunk boundary plus 6 tail bytes so 'last-range' spans chunk 0 -> chunk 1.
const crossChunkBytes = () => {
  const bytes = Buffer.alloc(256 * 1024 + 6, 0x51);
  bytes.write('last-range', bytes.length - 10);
  return bytes;
};
// This is the empty Git v2 index (the header followed by its SHA-1).
// The slice also compares an actual staged file with git ls-files --stage.
const emptyIndex = Buffer.from('44495243000000020000000039d890139ee5356c7ef572216cebcd27aa41f9df', 'hex');

function createOfficePair() {
  const root = mkdtempSync(join(tmpdir(), 'rd-attachment-'));
  const sites = new Map<string, ReturnType<typeof office>>();
  const open = (local: WorldAddress, remote: WorldAddress) => {
    const site = office(root, local, peer(remote), {
      async control() { return { peer: peer(remote), trustVersion: 1, connectionGeneration: 1, sourceGeneration: 1, commandVersions: controlMethods }; },
      async send(target, generation, w) {
        if (target.worldId !== remote.worldId || generation !== 1) throw localFailure('WRITE_CONFLICT');
        return sites.get(remote.worldId)!.mail.incoming({
          method: w.method,
          hello: { source: peer(local), target: peer(remote), protocolMajors: [1], sourceGeneration: 1, connectionGeneration: generation, channel: 'control' },
          payload: w.params.payload,
        });
      },
      async chunk() { throw new Error('Old endpoint has no chunk methods'); },
    });
    sites.set(local.worldId, site);
    return site;
  };
  const a = open(A, B);
  const b = open(B, A);
  const dirB = join(b.options.endpoint.instanceRoot, 'worlds', 'world-' + B.worldId, 'artifacts', 'chunks');
  const dirA = join(a.options.endpoint.instanceRoot, 'worlds', 'world-' + A.worldId, 'artifacts', 'chunks');
  mkdirSync(dirB, { recursive: true });
  mkdirSync(dirA, { recursive: true });
  return {
    root, a, b, dirA, dirB,
    async close() {
      try { await Promise.all([...sites.values()].map(s => s.close())); }
      finally { rmSync(root, { recursive: true, force: true }); }
    },
  };
}

const assignment = (s: ReturnType<typeof office>, original: unknown) =>
  s.call(wire('assignments.read', s.role, { original }));
const readB = (b: ReturnType<typeof office>, asset: unknown, offset = 0, caller: AuthenticatedCaller = b.owner, mode = 'stream', length = 4) =>
  b.call(wire('artifacts.read', B, { asset, offset, length, mode }), caller);
const registerB = (b: ReturnType<typeof office>, transfer: ChunkManifest, caller: AuthenticatedCaller = b.owner, target = b.role) =>
  b.call(wire('artifacts.register', target, { transfer }), caller);
const letterByMessage = (site: ReturnType<typeof office>, messageId: string): { manifests: ChunkManifest[]; attachments: Array<{ state: string; readyReceipt?: unknown }> } =>
  JSON.parse(String(site.db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerLetter' AND json_extract(value_json,'$.messageId')=?").get(messageId)!.value_json));

it('uses the devices artifact contracts in the installed CLI catalog', async () => {
  const { catalog } = await import(new URL('../../../cli/target/src/tool.js', import.meta.url).href);
  for (const method of ['artifacts.read', 'artifacts.register'] as const) expect(catalog[method]).toEqual(deviceOperations[method]);
});

describe('peer attachment filing, reading, and copy authority', () => {
  let pair: ReturnType<typeof createOfficePair>;
  let a: ReturnType<typeof office>;
  let b: ReturnType<typeof office>;
  let indexPath: string;
  let seq = 0;
  let sharedBytes: Buffer;
  let shared: { asset: Awaited<ReturnType<typeof a.source>>; manifest: ChunkManifest };

  async function dispatchAndRegisterOnB(
    targetPair: ReturnType<typeof createOfficePair>,
    bytes: Buffer,
    caller: AuthenticatedCaller = targetPair.b.owner,
  ) {
    const id = ++seq;
    const messageId = `brief-${id}`;
    const asset = await targetPair.a.source(bytes, `material-${id}.bin`);
    const dispatch = { workspace: targetPair.a.workspace, conversationId: `remote-${id}`, messageId, body: 'material', offeredTo: editor(B) };
    const { remoteOriginal: original } = await targetPair.a.call(wire('assignments.dispatch', targetPair.a.role, { dispatch, attachments: [asset] }));
    await targetPair.a.mail.kick();
    const manifest = letterByMessage(targetPair.b, messageId).manifests[0]!;
    const { chunks, ...ref } = manifest;
    const receiver = createChunkReceiver(targetPair.dirB, { syncDirectory: async () => {}, syncFile: async () => {} });
    await receiver.open(manifest);
    let offset = 0;
    for (const chunk of chunks) {
      await receiver.write({ transfer: ref, chunk }, bytes.subarray(offset, offset + chunk.length));
      offset += chunk.length;
    }
    await receiver.finish(ref);
    await registerB(targetPair.b, manifest, caller);
    await targetPair.b.mail.kick();
    return { asset, original, manifest, messageId };
  }

  beforeAll(async () => {
    pair = createOfficePair();
    ({ a, b } = pair);
    indexPath = join(a.sourceRoot, '.git', 'index');
    mkdirSync(join(a.sourceRoot, '.git'), { recursive: true });
    writeFileSync(indexPath, emptyIndex);
    sharedBytes = crossChunkBytes();
    shared = await dispatchAndRegisterOnB(pair, sharedBytes);
  });

  afterAll(async () => {
    if (pair) await pair.close();
  });

  it('reads local registered bytes and rejects holder mismatches and raw path attachments', async () => {
    const bytes = Buffer.from('local-material-last-range');
    const sourceFile = join(a.sourceRoot, 'material.bin');
    const asset = await a.source(bytes, 'material.bin');
    const old = await a.call(wire('artifacts.read', A, { ref: asset.version, offset: bytes.length - 10 }));
    expect(Buffer.from(old.bytesBase64, 'base64').toString()).toBe('last-range');
    for (const target of [{ ...A, deviceId: 'another-device' }, { ...A, instanceId: 'another-instance' }]) {
      await expect(a.call(wire('artifacts.read', target, { asset, length: 1 }, 'wrong-holder')))
        .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH', correlationId: 'wrong-holder' } });
    }
    const dispatch = { workspace: a.workspace, conversationId: 'raw-path', messageId: 'raw-brief', body: 'material', offeredTo: editor(B) };
    await expect(a.call(wire('assignments.dispatch', a.role, { dispatch, attachments: [sourceFile] })))
      .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(readFileSync(indexPath).equals(emptyIndex)).toBe(true);
    expect(readFileSync(sourceFile).equals(bytes)).toBe(true);
  });

  it('files the letter before multi-chunk bytes arrive and activates access only after verified registration', async () => {
    const bytes = crossChunkBytes();
    const asset = await a.source(bytes, 'multi-chunk.bin');
    const dispatch = { workspace: a.workspace, conversationId: 'remote-multi', messageId: 'brief-multi', body: 'material', offeredTo: editor(B) };
    const request = wire('assignments.dispatch', a.role, { dispatch, attachments: [asset] }, 'send-brief');
    const inboxBefore = Number(b.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='devices.peerInbox'").get()?.n ?? 0);
    const { remoteOriginal: original } = await a.call(request);
    await a.mail.kick();
    expect((await a.call(request)).remoteOriginal).toEqual(original);

    const [bBefore, aBefore] = await Promise.all([assignment(b, original), assignment(a, original)]);
    expect(bBefore).not.toHaveProperty('attachments');
    expect(aBefore).not.toHaveProperty('attachments');

    await a.call(wire('conversation.send', A, { destination: B, message: { conversationId: 'other', messageId: 'later',
      body: 'other letter', workspace: a.workspace, recipients: [b.role] } }, 'later'));
    await a.mail.kick();
    expect(b.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='devices.peerInbox'").get()?.n).toBe(inboxBefore + 2);

    const manifest = letterByMessage(b, 'brief-multi').manifests[0]!;
    const { chunks, ...ref } = manifest;
    expect(chunks).toHaveLength(2);
    const receiver = createChunkReceiver(pair.dirB, { syncDirectory: async () => {}, syncFile: async () => {} });
    await receiver.open(manifest);
    await expect(receiver.write({ transfer: ref, chunk: chunks[0]! }, Buffer.from('bad'))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await receiver.write({ transfer: ref, chunk: chunks[0]! }, bytes.subarray(0, chunks[0]!.length));
    await expect(registerB(b, manifest)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    await expect(readB(b, asset)).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(letterByMessage(b, 'brief-multi').attachments[0]!.state).toBe('pending');

    await receiver.write({ transfer: ref, chunk: chunks[1]! }, bytes.subarray(chunks[1]!.offset));
    await receiver.finish(ref);
    const published = join(pair.dirB, (await receiver.published(ref))!.contentRef);
    writeFileSync(published, Buffer.alloc(bytes.length));
    await expect(registerB(b, manifest)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(letterByMessage(b, 'brief-multi').attachments[0]!.state).toBe('pending');
    writeFileSync(published, bytes);

    const seat = b.session();
    await expect(registerB(b, manifest, seat, { ...b.role, roleId: 'unrelated' })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    const localVersionsBefore = Number(b.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='artifacts.version'").get()?.n ?? 0);
    await registerB(b, manifest, seat);
    await b.mail.kick();
    expect(letterByMessage(b, 'brief-multi').attachments[0]).toMatchObject({ state: 'ready', readyReceipt: { commitSequence: expect.any(Number) } });
    expect(await assignment(a, original)).toMatchObject({ attachments: [asset] });
    expect(await assignment(b, original)).toMatchObject({ attachments: [asset] });
    expect(b.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='artifacts.version'").get()?.n).toBe(localVersionsBefore);
    expect(b.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='artifacts.version' AND json_extract(id,'$[0]')=?").get(A.deviceId)?.n).toBe(0);
    await expect(registerB(b, { ...manifest, asset: { ...asset, version: { ...asset.version, digest: hash('other contents') } } }, seat))
      .rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(readFileSync(indexPath).equals(emptyIndex)).toBe(true);
    expect(readFileSync(join(a.sourceRoot, 'multi-chunk.bin')).equals(bytes)).toBe(true);
  });

  it('propagates returned delivery attachments once the original sender registers them', async () => {
    const seat = b.session();
    const { asset: first, original } = await dispatchAndRegisterOnB(pair, Buffer.from('initial attachment'), seat);
    const returned = Buffer.from('revised attachment');
    const second = await b.source(returned);
    await b.call(wire('assignments.deliver', b.role, { original, delivery: { assignmentId: original.assignmentId,
      messageId: 'revision', artifacts: [], body: 'revision' }, attachments: [second] }, 'return'), seat);
    await b.mail.kick();
    expect(await assignment(a, original)).toMatchObject({ attachments: [first] });

    const received = letterByMessage(a, 'revision').manifests[0]!;
    const { chunks: blocks, ...returnedRef } = received;
    const receiverA = createChunkReceiver(pair.dirA, { syncDirectory: async () => {}, syncFile: async () => {} });
    await receiverA.open(received);
    await receiverA.write({ transfer: returnedRef, chunk: blocks[0]! }, returned);
    await receiverA.finish(returnedRef);
    await a.call(wire('artifacts.register', a.role, { transfer: received }));
    await a.mail.kick();
    for (const site of [a, b]) expect((await assignment(site, original)).attachments).toEqual(expect.arrayContaining([first, second]));
    expect(readFileSync(indexPath).equals(emptyIndex)).toBe(true);
  });

  it('streams cross-chunk byte ranges while the source peer is offline and reports unavailable path reasons', async () => {
    b.artifacts.changed({ state: 'offline', peer: peer(A), trustVersion: 1, connectionGeneration: 1 });
    const start = sharedBytes.length - 10;
    expect(await readB(b, shared.asset, start)).toMatchObject({ offset: start, byteLength: sharedBytes.length, nextOffset: start + 4,
      bytesBase64: Buffer.from('last').toString('base64'), digest: hash('last'), complete: false });
    expect(await readB(b, shared.asset, sharedBytes.length - 2)).toMatchObject({ bytesBase64: Buffer.from('ge').toString('base64'), complete: true,
      nextOffset: sharedBytes.length, digest: hash('ge') });
    expect(await readB(b, shared.asset, sharedBytes.length)).toMatchObject({ complete: true, digest: hash(''), bytesBase64: '' });
    expect(await readB(b, shared.asset, 0, b.owner, 'path')).toMatchObject({ pathUnavailableReason: 'noVendorSession' });

    const executor = { deviceId: 'executor', instanceId: 'agent' };
    b.commit('fixture.executor', tx => tx.apply({ rows: [{ ref: { domain: 'devices.trust', id: JSON.stringify([executor.deviceId, executor.instanceId]) },
      expectedVersion: 0, next: { version: 1, value: { paired: true, connectionGeneration: 1, decisionId: 'executor',
        peer: { mode: 'executor', address: executor, fingerprint: hash('executor'), allowedWorlds: [B] } } } }] }));
    const remote = b.session(executor);
    expect(await readB(b, shared.asset, 0, remote, 'path')).toMatchObject({ pathUnavailableReason: 'sessionOnAnotherInstance' });
  });

  it('issues read-only copy leases that survive rolled-back revokes and clean up on revoke or expiry', async () => {
    const seat = b.session();
    const start = sharedBytes.length - 10;

    const { readOnlyCopy: copy } = await readB(b, shared.asset, 0, seat, 'path');
    expect(copy.expiresAtMs).toBeGreaterThan(Date.now());
    expect(readFileSync(copy.path).equals(sharedBytes)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(copy.path).mode & 0o222).toBe(0);

    const rejected = wire('fixture.revoke', B, {});
    const leases = artifactLeaseCommits(b.writer, b.options, B, b.artifacts.unpaired);
    const receipt = leases.commit(rejected, b.owner, tx => {
      b.db.exec('SAVEPOINT revoke');
      tx.apply(revokeSessionTokens(tx, [seat.session.tokenDigest]));
      b.db.exec('ROLLBACK TO revoke; RELEASE revoke');
      return { commandId: rejected.commandId, status: 'failed', ...localFailure('WRITE_CONFLICT', rejected.commandId) };
    });
    expect(receipt.status).toBe('failed');
    expect(existsSync(copy.path)).toBe(true);
    expect(await readB(b, shared.asset, start, seat)).toMatchObject({ bytesBase64: Buffer.from('last').toString('base64') });

    b.revoke(seat.session.tokenDigest);
    expect(existsSync(copy.path)).toBe(false);
    await expect(registerB(b, shared.manifest, seat)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    await expect(readB(b, shared.asset, start, seat)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });

    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const expiring = (await readB(b, shared.asset, 0, b.session(), 'path')).readOnlyCopy;
      vi.advanceTimersByTime(expiring.expiresAtMs - Date.now());
      expect(existsSync(expiring.path)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('removes active copy leases and denies reads once the source peer is unpaired', async () => {
    const isolated = createOfficePair();
    try {
      const bytes = Buffer.from('unpair-copy-last-range');
      const { asset } = await dispatchAndRegisterOnB(isolated, bytes);
      const start = bytes.length - 10;
      const { readOnlyCopy: next } = await readB(isolated.b, asset, 0, isolated.b.session(), 'path');
      isolated.b.trust(false, 1);
      expect(existsSync(next.path)).toBe(false);
      for (const offset of [0, start]) await expect(readB(isolated.b, asset, offset)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    } finally { await isolated.close(); }
  });
});
