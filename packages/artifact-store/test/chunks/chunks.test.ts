import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChunkProgress } from '@rawdesk/contracts/devices';
import type { ChunkManifest, ChunkRef } from '@rawdesk/contracts/work';
import { expect, test } from 'vitest';
import { type ChunkChannel, sendMissingChunks } from '@rawdesk/artifact-store/chunk-client';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';

const parts = [Buffer.from('abcd'), Buffer.from('efgh'), Buffer.from('ij')];
const bytes = Buffer.from('abcdefghij');
const sha256 = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');
const manifest: ChunkManifest = {
  uploadId: 'upload-1',
  asset: {
    scope: { scope: 'node', worldId: 'world-a', scopeId: 'studio' },
    version: { holder: { deviceId: 'device-a', instanceId: 'test-a' }, artifactId: 'report',
      version: 3, digest: sha256(bytes) },
  },
  byteLength: 10,
  chunks: [
    { offset: 0, length: 4, digest: sha256(parts[0]!) },
    { offset: 4, length: 4, digest: sha256(parts[1]!) },
    { offset: 8, length: 2, digest: sha256(parts[2]!) },
  ],
};
const { chunks, ...transfer } = manifest;
const fixtureBlock = async ({ offset, length }: ChunkRef) => bytes.subarray(offset, offset + length);

async function fixture(run: (source: string, destination: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'rd-s3-10-'));
  try {
    const a = join(root, 'a');
    const b = join(root, 'b');
    await mkdir(a);
    await mkdir(b);
    const file = join(a, 'report');
    await writeFile(file, bytes);
    await run(file, b);
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('reopens the original upload and transfers only the durable gap', async () => {
  await fixture(async (source, destination) => {
    let disk = createChunkReceiver(destination);
    await disk.open(manifest);
    // The short final block arrives first and is resent.
    const final = { transfer, chunk: chunks[2]! };
    await disk.write(final, parts[2]!);
    expect(await disk.write(final, parts[2]!)).toMatchObject({ received: [chunks[2]] });
    await expect(disk.write({ transfer, chunk: chunks[1]! }, Buffer.from('err!')))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', retry: 'correctInput',
        progress: { received: [chunks[2]], missing: chunks.slice(0, 2) } });
    expect(await disk.finish(transfer)).toMatchObject({ ready: false, missing: chunks.slice(0, 2) });
    expect(await disk.published(transfer)).toBeUndefined();

    const sent: number[] = [];
    const reads: number[] = [];
    const channel = (): ChunkChannel => ({
      ...disk,
      async write(header, payload, signal) {
        sent.push(header.chunk.offset);
        return disk.write(header, payload, signal);
      },
    });
    const input = await open(source, 'r');
    try {
      const read: Parameters<typeof sendMissingChunks>[2] = async chunk => {
        reads.push(chunk.offset);
        const payload = Buffer.alloc(chunk.length);
        const result = await input.read(payload, 0, payload.length, chunk.offset);
        return payload.subarray(0, result.bytesRead);
      };
      const connected = channel();
      const interrupted: ChunkChannel = {
        ...connected,
        async write(header, payload, signal) {
          if (sent.length === 1) throw new Error('Disconnected');
          return connected.write(header, payload, signal);
        },
      };
      await expect(sendMissingChunks(interrupted, manifest, read)).rejects.toMatchObject({
        cause: { message: 'Disconnected' },
        lastConfirmed: { received: [chunks[0], chunks[2]], missing: [chunks[1]], ready: false },
      });
      expect(sent).toEqual([0]);

      disk = createChunkReceiver(destination);
      await expect(disk.open({ ...manifest,
        asset: { ...manifest.asset, version: { ...manifest.asset.version, digest: '1'.repeat(64) } } }))
        .rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
      expect(await disk.status(transfer)).toMatchObject({
        received: [chunks[0], chunks[2]], missing: [chunks[1]], ready: false,
      });
      sent.length = 0;
      reads.length = 0;
      expect(await sendMissingChunks(channel(), manifest, read)).toEqual({
        uploadId: transfer.uploadId, asset: transfer.asset, received: chunks, missing: [], ready: true,
        readableAs: transfer.asset,
      });
      expect(sent).toEqual([4]);
      expect(reads).toEqual([4]);
      const published = await disk.published(transfer);
      expect(published).toMatchObject({ asset: transfer.asset, byteLength: 10 });
      expect(await readFile(join(destination, published!.contentRef))).toEqual(bytes);
      const reopened = createChunkReceiver(destination);
      expect(await reopened.published(transfer)).toEqual(published);
      expect(await reopened.status(transfer)).toMatchObject({ ready: true, received: chunks, missing: [] });
      expect(await readFile(source)).toEqual(bytes);
    } finally { await input.close(); }
  });
});

const noSync = { syncDirectory: async () => {}, syncFile: async () => {} };

test('never publishes a failed whole-file verification and can reclaim that job', async () => {
  await fixture(async (_source, destination) => {
    const wrongAsset = { ...manifest.asset, version: { ...manifest.asset.version, digest: '2'.repeat(64) } };
    const wrongTransfer = { ...transfer, asset: wrongAsset };
    const receiver = createChunkReceiver(destination, noSync);
    await receiver.open({ ...manifest, asset: wrongAsset });
    for (const [index, chunk] of chunks.entries()) {
      await receiver.write({ transfer: wrongTransfer, chunk }, parts[index]!);
    }
    const [directory] = await readdir(destination);
    const temporary = join(destination, directory!, wrongAsset.version.digest + '.tmp');
    await writeFile(temporary, 'interrupted assembly');
    await expect(receiver.finish(wrongTransfer)).rejects.toMatchObject({
      code: 'WRITE_CONFLICT', retry: 'reconcileFirst', location: 'transfer.digest',
      progress: { received: chunks, missing: [], ready: false },
    });
    expect(await receiver.published(wrongTransfer)).toBeUndefined();
    await writeFile(temporary, 'interrupted assembly');
    expect(await receiver.discard(wrongTransfer)).toMatchObject({ received: [], missing: chunks, ready: false });
    await expect(readFile(temporary)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(createChunkReceiver(destination, noSync).open(manifest)).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
  });
});

test('returns the last durable progress on abort and preserves it through cancel and reopen', async () => {
  await fixture(async (_source, destination) => {
    const receiver = createChunkReceiver(destination, noSync);
    await expect(receiver.status(transfer)).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    await expect(receiver.finish({ ...transfer, byteLength: -1 })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const abort = new AbortController();
    const channel: ChunkChannel = {
      ...receiver,
      async write(header, payload, signal) {
        const progress = await receiver.write(header, payload, signal);
        abort.abort();
        return progress;
      },
    };
    const retained = { received: [chunks[0]], missing: chunks.slice(1), ready: false };
    await expect(sendMissingChunks(channel, manifest, fixtureBlock, abort.signal))
      .rejects.toMatchObject({ cause: { name: 'AbortError' }, lastConfirmed: retained });
    expect(await receiver.cancel(transfer)).toMatchObject(retained);
    expect(await createChunkReceiver(destination, noSync).status(transfer)).toMatchObject(retained);
  });
});

test('a pending finish returns the receiver’s actual missing blocks as a failure', async () => {
  await fixture(async (_source, destination) => {
    const receiver = createChunkReceiver(destination, noSync);
    const channel: ChunkChannel = {
      ...receiver,
      async finish(ref, signal) {
        await receiver.discard(ref);
        return receiver.finish(ref, signal);
      },
    };
    await expect(sendMissingChunks(channel, manifest, fixtureBlock)).rejects.toMatchObject({
      lastConfirmed: { received: [], missing: chunks, ready: false },
    });
  });
});

test('uses the receiver’s newer progress when a write fails', async () => {
  await fixture(async (_source, destination) => {
    const receiver = createChunkReceiver(destination, noSync);
    const channel: ChunkChannel = {
      ...receiver,
      async write(header, payload, signal) {
        if (header.chunk.offset === 4) {
          await receiver.discard(header.transfer);
          return receiver.write(header, Buffer.from('err!'), signal);
        }
        return receiver.write(header, payload, signal);
      },
    };
    await expect(sendMissingChunks(channel, manifest, fixtureBlock)).rejects.toMatchObject({
      cause: { code: 'INVALID_ARGUMENT' },
      lastConfirmed: { received: [], missing: chunks, ready: false },
    });
  });
});

test('validates ready evidence, including the digest of the readable version', async () => {
  await fixture(async (_source, destination) => {
    const receiver = createChunkReceiver(destination, noSync);
    const finished = await sendMissingChunks(receiver, manifest, fixtureBlock);
    const readableAs = finished.readableAs!;
    const wrongDigest = { ...readableAs, version: { ...readableAs.version, digest: '9'.repeat(64) } };
    for (const invalid of [
      { ...finished, readableAs: {} as ChunkProgress['readableAs'] },
      { ...finished, readableAs: wrongDigest },
      { ...finished, ready: false },
    ]) {
      const channel: ChunkChannel = { ...receiver, async open() { return invalid as ChunkProgress; } };
      await expect(sendMissingChunks(channel, manifest, fixtureBlock)).rejects.toMatchObject({
        lastConfirmed: undefined,
      });
    }
    const local = { ...readableAs, version: { ...readableAs.version,
      holder: { deviceId: 'device-b', instanceId: 'test-b' } } };
    const channel: ChunkChannel = { ...receiver, async open() { return { ...finished, readableAs: local }; } };
    expect((await sendMissingChunks(channel, manifest, fixtureBlock)).readableAs).toEqual(local);
  });
});
