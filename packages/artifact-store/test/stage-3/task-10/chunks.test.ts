import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChunkManifest } from '@rawdesk/contracts/work';
import { expect, test } from 'vitest';
import { type ChunkChannel, sendMissingChunks } from '@rawdesk/artifact-store/chunk-client';
import { type ChunkUpload, createChunkReceiver } from '@rawdesk/artifact-store/chunks';

const parts = [Buffer.from('abcd'), Buffer.from('efgh'), Buffer.from('ij')];
const bytes = Buffer.from('abcdefghij');
const sha256 = (content: Uint8Array) => createHash('sha256').update(content).digest('hex');
const manifest: ChunkManifest = {
  uploadId: 'upload-1',
  asset: {
    scope: { scope: 'business', companyId: 'company-a', businessId: 'studio' },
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
    let receiver: ChunkUpload | undefined = await disk.open(manifest);
    // The short final block arrives first and is resent.
    const final = { transfer, chunk: chunks[2]! };
    await receiver.write(final, parts[2]!);
    await receiver.write(final, parts[2]!);
    await expect(receiver.write({ transfer, chunk: chunks[1]! }, Buffer.from('err!')))
      .rejects.toMatchObject({ code: 'INVALID_ARGUMENT', progress: { received: [chunks[2]], missing: chunks.slice(0, 2) } });
    expect(await receiver.finish(transfer)).toMatchObject({ ready: false, missing: chunks.slice(0, 2) });
    expect(await receiver.published()).toBeUndefined();

    const sent: number[] = [];
    const reads: number[] = [];
    const channel: ChunkChannel = {
      async open(request) {
        receiver = await disk.open(request);
        return receiver.progress();
      },
      async write(header, payload, signal) {
        if (!receiver) throw new Error('Disconnected');
        sent.push(header.chunk.offset);
        await receiver.write(header, payload, signal);
      },
      async finish(ref, signal) { return receiver!.finish(ref, signal); },
    };
    const input = await open(source, 'r');
    try {
      const read: Parameters<typeof sendMissingChunks>[2] = async chunk => {
        reads.push(chunk.offset);
        const payload = Buffer.alloc(chunk.length);
        const result = await input.read(payload, 0, payload.length, chunk.offset);
        return payload.subarray(0, result.bytesRead);
      };
      const lostConnection: ChunkChannel = {
        ...channel,
        async write(header, payload, signal) {
          if (sent.length === 1) receiver = undefined;
          await channel.write(header, payload, signal);
        },
      };
      await expect(sendMissingChunks(lostConnection, manifest, read)).rejects.toMatchObject({
        cause: { message: 'Disconnected' },
        lastConfirmed: { received: [chunks[0], chunks[2]], missing: [chunks[1]], ready: false },
      });
      expect(sent).toEqual([0]);

      disk = createChunkReceiver(destination);
      await expect(disk.open({ ...manifest,
        asset: { ...manifest.asset, version: { ...manifest.asset.version, digest: '1'.repeat(64) } } }))
        .rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
      receiver = await disk.open(manifest);
      expect(await receiver.progress()).toMatchObject({
        received: [chunks[0], chunks[2]], missing: [chunks[1]], ready: false,
      });
      sent.length = 0;
      reads.length = 0;
      expect(await sendMissingChunks(channel, manifest, read)).toEqual({
        uploadId: transfer.uploadId, asset: transfer.asset, received: chunks, missing: [], ready: true,
        readableAs: transfer.asset,
      });
      expect(sent).toEqual([4]);
      expect(reads).toEqual([4]);
      const published = await receiver.published();
      expect(published).toMatchObject({ asset: transfer.asset, byteLength: 10 });
      expect(await readFile(join(destination, published!.contentRef))).toEqual(bytes);
      const reopened = await createChunkReceiver(destination).open(manifest);
      expect(await reopened.published()).toEqual(published);
      expect(await reopened.progress()).toMatchObject({ ready: true, received: chunks, missing: [] });
      expect(await readFile(source)).toEqual(bytes);
    } finally { await input.close(); }
  });
});

test('never publishes a failed whole-file verification and can reclaim that job', async () => {
  await fixture(async (_source, destination) => {
    const wrongAsset = { ...manifest.asset, version: { ...manifest.asset.version, digest: '2'.repeat(64) } };
    const wrongTransfer = { ...transfer, asset: wrongAsset };
    const receiver = await createChunkReceiver(destination).open({ ...manifest, asset: wrongAsset });
    for (const [index, chunk] of chunks.entries()) {
      await receiver.write({ transfer: wrongTransfer, chunk }, parts[index]!);
    }
    await expect(receiver.finish(wrongTransfer)).rejects.toMatchObject({
      code: 'WRITE_CONFLICT', progress: { received: chunks, missing: [], ready: false },
    });
    expect(await receiver.published()).toBeUndefined();
    expect(await receiver.discard()).toMatchObject({ received: [], missing: chunks, ready: false });
    await expect(createChunkReceiver(destination).open(manifest)).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
  });
});
