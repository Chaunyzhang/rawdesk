import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import { revokeSessionTokens } from '@rawdesk/command-runtime/session-caller';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { ChunkManifest } from '@rawdesk/contracts/work';
import { operations as deviceOperations } from '@rawdesk/contracts/devices/operations';
import { localFailure } from '@rawdesk/device-transport/local';
import { artifactLeaseCommits } from '../../../src/execution/peer-artifacts.js';
import { A, B, editor } from '../task-9/fixture.js';
import { hash, office, peer, wire } from './office.js';

it('uses the devices artifact contracts in the installed CLI catalog', async () => {
  const { catalog } = await import(new URL('../../../../cli/target/src/tool.js', import.meta.url).href);
  for (const method of ['artifacts.read', 'artifacts.register'] as const) expect(catalog[method]).toEqual(deviceOperations[method]);
});

it('files the letter before its bytes and enforces current read and copy authority', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-attachment-'));
  const sites = new Map<string, ReturnType<typeof office>>();
  const controlMethods = { 'devices.receiveMail': 1, 'devices.acknowledgeMail': 1 };
  function open(local: CompanyAddress, remote: CompanyAddress) {
    const site = office(root, local, peer(remote), {
      async control() { return { peer: peer(remote), trustVersion: 1, connectionGeneration: 1, sourceGeneration: 1, commandVersions: controlMethods }; },
      async send(target, generation, w) {
        if (target.companyId !== remote.companyId || generation !== 1) throw localFailure('WRITE_CONFLICT');
        return sites.get(remote.companyId)!.mail.incoming({ method: w.method, hello: { source: peer(local), target: peer(remote),
          protocolMajors: [1], sourceGeneration: 1, connectionGeneration: generation, channel: 'control' }, payload: w.params.payload });
      }, async chunk() { throw new Error('Old endpoint has no chunk methods'); },
    });
    sites.set(local.companyId, site);
    return site;
  }
  try {
    const a = open(A, B), b = open(B, A);
    const bytes = Buffer.alloc(300_055, 0x51);
    bytes.write('last-range', bytes.length - 10);
    // This is the empty Git v2 index (the header followed by its SHA-1).
    // The slice also compares an actual staged file with git ls-files --stage.
    const index = join(a.sourceRoot, '.git', 'index');
    mkdirSync(join(a.sourceRoot, '.git'), { recursive: true });
    const emptyIndex = Buffer.from('44495243000000020000000039d890139ee5356c7ef572216cebcd27aa41f9df', 'hex');
    writeFileSync(index, emptyIndex);
    writeFileSync(join(a.sourceRoot, 'material.bin'), bytes);
    const asset = await a.source(bytes);
    const old = await a.call(wire('artifacts.read', A, { ref: asset.version, offset: bytes.length - 10 }));
    expect(Buffer.from(old.bytesBase64, 'base64').toString()).toBe('last-range');
    for (const target of [{ ...A, deviceId: 'another-device' }, { ...A, instanceId: 'another-instance' }]) {
      await expect(a.call(wire('artifacts.read', target, { asset, length: 1 }, 'wrong-holder')))
        .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH', correlationId: 'wrong-holder' } });
    }
    const dispatch = { workspace: a.workspace, conversationId: 'remote', messageId: 'brief', body: 'material', offeredTo: editor(B) };
    await expect(a.call(wire('assignments.dispatch', a.role, { dispatch, attachments: [join(a.sourceRoot, 'material.bin')] })))
      .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    const request = wire('assignments.dispatch', a.role, { dispatch, attachments: [asset] }, 'send-brief');
    const { remoteOriginal: original } = await a.call(request);
    await a.mail.kick();
    expect((await a.call(request)).remoteOriginal).toEqual(original);
    const assignment = (s: typeof a) => s.call(wire('assignments.read', s.role, { original }));
    expect(await assignment(b)).not.toHaveProperty('attachments');
    expect(await assignment(a)).not.toHaveProperty('attachments');
    await a.call(wire('conversation.send', A, { destination: B, message: { conversationId: 'other', messageId: 'later',
      body: 'other letter', workspace: a.workspace, recipients: [b.role] } }, 'later'));
    await a.mail.kick();
    expect(b.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='devices.peerInbox'").get()?.n).toBe(2);
    const getLetter = () => JSON.parse(String(b.db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerLetter' AND json_array_length(value_json,'$.manifests')=1").get()!.value_json));
    const manifest: ChunkManifest = getLetter().manifests[0];
    const { chunks, ...ref } = manifest;
    const dir = join(b.options.endpoint.instanceRoot, 'companies', 'company-' + B.companyId, 'artifacts', 'chunks');
    mkdirSync(dir, { recursive: true });
    const receiver = createChunkReceiver(dir);
    const read = (offset = 0, caller = b.owner as Parameters<typeof b.call>[1], mode = 'stream', length = 4) =>
      b.call(wire('artifacts.read', B, { asset, offset, length, mode }), caller);
    const register = (caller = b.owner as Parameters<typeof b.call>[1], target = b.role) =>
      b.call(wire('artifacts.register', target, { transfer: manifest }), caller);
    await receiver.open(manifest);
    await expect(receiver.write({ transfer: ref, chunk: chunks[0]! }, Buffer.from('bad'))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await receiver.write({ transfer: ref, chunk: chunks[0]! }, bytes.subarray(0, chunks[0]!.length));
    await expect(register()).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    await expect(read()).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(getLetter().attachments[0].state).toBe('pending');
    await receiver.write({ transfer: ref, chunk: chunks[1]! }, bytes.subarray(chunks[1]!.offset));
    await receiver.finish(ref);
    const published = join(dir, (await receiver.published(ref))!.contentRef);
    writeFileSync(published, Buffer.alloc(bytes.length));
    await expect(register()).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(getLetter().attachments[0].state).toBe('pending');
    writeFileSync(published, bytes);
    const seat = b.session();
    await expect(register(seat, { ...b.role, roleId: 'unrelated' })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    await register(seat);
    await b.mail.kick();
    expect(getLetter().attachments[0]).toMatchObject({ state: 'ready', readyReceipt: { commitSequence: expect.any(Number) } });
    expect(await assignment(a)).toMatchObject({ attachments: [asset] });
    expect(await assignment(b)).toMatchObject({ attachments: [asset] });
    expect(b.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='artifacts.version'").get()?.n).toBe(0);
    await expect(b.call(wire('artifacts.register', b.role, { transfer: { ...manifest, asset: { ...asset,
      version: { ...asset.version, digest: hash('other contents') } } } }), seat)).rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    const returned = Buffer.from('revised attachment');
    const second = await b.source(returned);
    await b.call(wire('assignments.deliver', b.role, { original, delivery: { assignmentId: original.assignmentId,
      messageId: 'revision', artifacts: [], body: 'revision' }, attachments: [second] }, 'return'), seat);
    await b.mail.kick();
    expect(await assignment(a)).toMatchObject({ attachments: [asset] });
    const returnedLetter = a.db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerLetter' AND json_array_length(value_json,'$.manifests')=1").get()!;
    const received: ChunkManifest = JSON.parse(String(returnedLetter.value_json)).manifests[0];
    const { chunks: blocks, ...returnedRef } = received;
    const receivedDir = join(a.options.endpoint.instanceRoot, 'companies', 'company-' + A.companyId, 'artifacts', 'chunks');
    mkdirSync(receivedDir, { recursive: true });
    const receiverA = createChunkReceiver(receivedDir);
    await receiverA.open(received);
    await receiverA.write({ transfer: returnedRef, chunk: blocks[0]! }, returned);
    await receiverA.finish(returnedRef);
    await a.call(wire('artifacts.register', a.role, { transfer: received }));
    await a.mail.kick();
    for (const site of [a, b]) expect((await assignment(site)).attachments).toEqual(expect.arrayContaining([asset, second]));
    expect(readFileSync(index)).toEqual(emptyIndex);
    expect(readFileSync(join(a.sourceRoot, 'material.bin'))).toEqual(bytes);
    b.artifacts.changed({ state: 'offline', peer: peer(A), trustVersion: 1, connectionGeneration: 1 });
    const start = bytes.length - 10;
    expect(await read(start)).toMatchObject({ offset: start, byteLength: bytes.length, nextOffset: start + 4,
      bytesBase64: Buffer.from('last').toString('base64'), digest: hash('last'), complete: false });
    expect(await read(bytes.length - 2)).toMatchObject({ bytesBase64: Buffer.from('ge').toString('base64'), complete: true,
      nextOffset: bytes.length, digest: hash('ge') });
    expect(await read(bytes.length)).toMatchObject({ complete: true, digest: hash(''), bytesBase64: '' });
    expect(await read(0, b.owner, 'path')).toMatchObject({ pathUnavailableReason: 'noVendorSession' });
    const executor = { deviceId: 'executor', instanceId: 'agent' };
    b.commit('fixture.executor', tx => tx.apply({ rows: [{ ref: { domain: 'devices.trust', id: JSON.stringify([executor.deviceId, executor.instanceId]) },
      expectedVersion: 0, next: { version: 1, value: { paired: true, connectionGeneration: 1, decisionId: 'executor',
        peer: { mode: 'executor', address: executor, fingerprint: hash('executor'), allowedCompanies: [B] } } } }] }));
    const remote = b.session(executor);
    expect(await read(0, remote, 'path')).toMatchObject({ pathUnavailableReason: 'sessionOnAnotherInstance' });
    const { readOnlyCopy: copy } = await read(0, seat, 'path');
    expect(copy.expiresAtMs).toBeGreaterThan(Date.now());
    expect(readFileSync(copy.path)).toEqual(bytes);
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
    expect(await read(start, seat)).toMatchObject({ bytesBase64: Buffer.from('last').toString('base64') });
    b.revoke(seat.session.tokenDigest);
    expect(existsSync(copy.path)).toBe(false);
    await expect(register(seat)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    await expect(read(start, seat)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const expiring = (await read(0, b.session(), 'path')).readOnlyCopy;
      vi.advanceTimersByTime(expiring.expiresAtMs - Date.now());
      expect(existsSync(expiring.path)).toBe(false);
    } finally { vi.useRealTimers(); }
    const { readOnlyCopy: next } = await read(0, b.session(), 'path');
    b.trust(false, 1);
    expect(existsSync(next.path)).toBe(false);
    for (const offset of [0, start]) await expect(read(offset)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  } finally { try { await Promise.all([...sites.values()].map(s => s.close())); } finally { rmSync(root, { recursive: true, force: true }); } }
}, 4900);
