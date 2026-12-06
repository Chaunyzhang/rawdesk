import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { ChunkSendError, sendMissingChunks, type ChunkChannel } from '@rawdesk/artifact-store/chunk-client';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import { platformLayout, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { ChunkManifest } from '@rawdesk/contracts/work';
import type { ChunkProgress, ChunkTransferRef, ChunkWriteHeader, PeerHello } from '@rawdesk/contracts/devices';
import { controlClockMs } from '@rawdesk/diagnostics/control-timing';
import { localFailure } from '@rawdesk/device-transport/local';
import { isDeepStrictEqual } from 'node:util';
import { companyKeys, dial, endpoint } from '../task-11/link.js';

const a = { deviceId: 'host', instanceId: 'host', companyId: 'studio' };
const b = { deviceId: 'low', instanceId: 'low', companyId: 'press' };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

it('resumes one attachment from the confirmed block and reads the complete retained bytes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-s3-22-attachment-'));
  const left = companyKeys(a), right = companyKeys(b);
  const smoke = process.env.RAWDESK_S3_SAMPLE === 'small';
  const length = smoke ? 64 * 1024 : 1024 * 1024;
  const count = smoke ? 4 : 1024;
  const block = (index: number) => {
    const bytes = Buffer.alloc(length, 0x4d);
    bytes.writeUInt32LE(index);
    return bytes;
  };
  const senderHash = createHash('sha256');
  const chunks = Array.from({ length: count }, (_, index) => {
    const bytes = block(index);
    senderHash.update(bytes);
    return { offset: index * length, length, digest: sha(bytes) };
  });
  const digest = senderHash.digest('hex');
  const asset = { version: { holder: left.peer.address, artifactId: 'attachment', version: 1, digest },
    scope: { scope: 'company' as const, companyId: a.companyId } };
  const transfer = { asset, byteLength: count * length, uploadId: 'original-upload' };
  const manifest: ChunkManifest = { ...transfer, chunks };
  const signal = AbortSignal.timeout(smoke ? 12_000 : 9 * 60_000);
  let source: Awaited<ReturnType<typeof endpoint>> | undefined, receiver: typeof source;
  const writes: number[] = [];
  let connectionGeneration = 2;
  try {
    receiver = await endpoint(root, right, left.peer, async (_writer, method, args) => {
      if (method !== 'peerArtifact') throw Error('Unexpected company operation');
      const { hello, wire } = args as { hello: PeerHello; wire: WireCommandEnvelope };
      const payload = wire.params.payload;
      const reference = wire.method === 'artifacts.chunk.write' ? (payload as ChunkWriteHeader).transfer : payload as ChunkTransferRef;
      if (wire.commandId !== 'original-send' || hello.connectionGeneration !== connectionGeneration ||
          hello.source.companyId !== a.companyId || hello.target.companyId !== b.companyId ||
          !isDeepStrictEqual(reference.asset, asset) || reference.uploadId !== transfer.uploadId ||
          reference.byteLength !== transfer.byteLength) throw localFailure('ACCESS_DENIED');
    });
    source = await endpoint(root, left, right.peer, async () => { throw Error('Unexpected return operation'); },
      { dial: dial(receiver.node) });
    const connect = () => source!.node.connect('wss://stage3-test.invalid', right.peer, connectionGeneration);
    await connect();
    async function send(method: string, payload: unknown, bytes = Buffer.alloc(0)) {
      const wire = { protocolMajor: 1, commandId: 'original-send', method: 'artifacts.chunk.' + method,
        target: b, params: { payload } };
      return await source!.pairing.requestOnChunks(right.peer, connectionGeneration, wire, bytes, signal) as ChunkProgress;
    }
    const cut = smoke ? 2 : count / 2;
    const channel: ChunkChannel = {
      open: payload => send('open', payload), status: payload => send('status', payload),
      finish: payload => send('finish', payload), cancel: payload => send('cancel', payload),
      async write(header, bytes) {
        const progress = await send('write', header, Buffer.from(bytes));
        writes.push(header.chunk.offset);
        if (writes.length === cut) source!.node.disconnect(right.peer);
        return progress;
      },
    };
    const started = controlClockMs();
    const read = ({ offset }: { offset: number }) => Promise.resolve(block(offset / length));
    await expect(sendMissingChunks(channel, manifest, read, signal)).rejects.toMatchObject({
      name: expect.any(String), cause: { error: { code: 'HOST_OFFLINE' } },
    } satisfies Partial<ChunkSendError>);
    expect(writes).toEqual(chunks.slice(0, cut).map(chunk => chunk.offset));
    connectionGeneration++;
    await connect();
    const before = await channel.status(transfer);
    expect(before.received).toHaveLength(cut);
    expect(before.missing).toEqual(chunks.slice(cut));
    const ready = await sendMissingChunks(channel, manifest, read, signal);
    expect(ready).toMatchObject({ ready: true, uploadId: transfer.uploadId, missing: [] });
    expect(writes).toEqual(chunks.map(chunk => chunk.offset));

    const disk = join(dirname(platformLayout().companyDatabase(join(root, b.instanceId), b.companyId)), 'artifacts', 'chunks');
    const saved = await createChunkReceiver(disk).published(transfer);
    expect(saved?.byteLength).toBe(transfer.byteLength);
    if (!saved) throw Error('Receiver did not publish the attachment');
    const receiverHash = createHash('sha256');
    for await (const bytes of createReadStream(join(disk, saved.contentRef), { signal })) receiverHash.update(bytes);
    const received = receiverHash.digest('hex');
    expect(received).toBe(digest);
    console.log(JSON.stringify({ phase: 'attachment', instanceMode: 'two-test-roots', bytes: transfer.byteLength,
      resentBytes: (writes.length - chunks.length) * length, resumedBytes: before.missing.length * length,
      sourceDigest: digest, targetDigest: received, localElapsedMs: controlClockMs() - started, deliberateDisconnects: 1 }));
  } finally {
    try { await Promise.allSettled([source?.pairing.close(), receiver?.pairing.close()]); }
    finally { await rm(root, { recursive: true, force: true }); }
  }
}, process.env.RAWDESK_S3_SAMPLE === 'small' ? 15_000 : 10 * 60_000);
