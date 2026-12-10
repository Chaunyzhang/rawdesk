import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { PeerArtifactChunk, ScopedArtifactRef } from '@rawdesk/contracts/work';
import { listenLocal, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { inlineImageLimit, inlineImageMaxCount, prepareAttachments } from '../../../src/attachments.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('pixels')]);
const pdf = Buffer.from('%PDF-1.7 report');
const localInstance = { deviceId: 'mac', instanceId: 'i' };
const attachment = (bytes: Buffer, name: string, mediaType: string, worldId = 'studio', holder = localInstance) => ({
  name, mediaType, byteLength: bytes.length,
  asset: { scope: { scope: 'world', worldId }, version: { holder, artifactId: 'attachment/' + sha(bytes), version: 1, digest: sha(bytes) } },
});

async function instance(...files: Buffer[]) {
  const tempBase = mkdtempSync(join(tmpdir(), 'rd-host-att-'));
  cleanups.push(() => { rmSync(tempBase, { recursive: true, force: true }); });
  const root = join(tempBase, localInstance.instanceId);
  const worldArtifacts = join(root, 'worlds', 'world-studio', 'artifacts');
  const kept = join(worldArtifacts, 'attachments');
  const leasesDir = join(worldArtifacts, 'leases');
  mkdirSync(kept, { recursive: true });
  mkdirSync(leasesDir, { recursive: true });
  for (const file of files) writeFileSync(join(kept, sha(file)), file);
  const tree = join(root, 'trees', 'launch');
  mkdirSync(tree, { recursive: true });

  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({
    instance: localInstance, key: randomBytes(32).toString('hex'),
  }));
  const endpoint: LocalEndpoint = { instanceId: localInstance.instanceId, instanceRoot: root };
  const launch = 'eng-att-' + randomUUID();
  const calls: Array<{ secret: string; asset: ScopedArtifactRef; mode?: string }> = [];
  let responder: (asset: ScopedArtifactRef, secret: string) => Promise<Pick<PeerArtifactChunk, 'readOnlyCopy' | 'pathUnavailableReason'>> =
    async asset => {
      const leaseId = randomUUID();
      const leaseSubdir = join(leasesDir, leaseId);
      mkdirSync(leaseSubdir, { recursive: true, mode: 0o700 });
      const copyPath = join(leaseSubdir, asset.version.digest.slice(0, 8) + '.dat');
      copyFileSync(join(kept, asset.version.digest), copyPath);
      chmodSync(copyPath, 0o400);
      return { readOnlyCopy: { path: copyPath, leaseId, expiresAtMs: Date.now() + 5 * 60_000 } };
    };

  const supervisor = await listenLocal(endpoint, 'supervisor', async function* () {
    yield { ...localInstance, engineLaunchId: launch };
  });
  const engine = await listenLocal(endpoint, launch, async function* ({ request }) {
    expect(request.method).toBe('session.query');
    const command = request.params.command as { method: string; params: { asset: ScopedArtifactRef; mode?: string } };
    expect(command.method).toBe('artifacts.read');
    const secret = String(request.params.secret);
    calls.push({ secret, asset: command.params.asset, ...(command.params.mode !== undefined && { mode: command.params.mode }) });
    yield await responder(command.params.asset, secret);
  });
  cleanups.push(async () => {
    await engine.close();
    await supervisor.close();
  });

  const opts = {
    expected: { instance: localInstance, worldId: 'studio' },
    sessionId: 'sess-1',
    environment: { RAWDESK_SESSION_TOKEN: 'sec-1', RAWDESK_INSTANCE: localInstance.instanceId, RAWDESK_INSTANCE_ROOT: root },
  };
  return {
    root, kept, leasesDir, checkpoint: join(tree, 'driver.json'), tree, opts, calls,
    setResponder: (fn: typeof responder) => { responder = fn; },
  };
}

it('leaves inputs without attachments untouched even without session credentials', async () => {
  const { checkpoint, opts } = await instance();
  expect(await prepareAttachments(checkpoint, [{ messageId: 'm', body: 'hi' }, { kind: 'occurrence' }], 'base64',
    { expected: opts.expected })).toBeUndefined();
});

it('requires RAWDESK_SESSION_TOKEN for local attachments and rejects without fallback when missing', async () => {
  const { checkpoint, opts, calls } = await instance(png);
  const input = { messageId: 'm', attachments: [attachment(png, 'shot.png', 'image/png')] };
  await expect(prepareAttachments(checkpoint, [input], 'base64', { expected: opts.expected }))
    .rejects.toThrow(/noVendorSession/);
  expect(calls).toHaveLength(0);
});

it('leases read-only paths directly via connectLocal session.query -> artifacts.read(mode: path) without creating tree copies', async () => {
  const { checkpoint, leasesDir, opts, calls } = await instance(png, pdf);
  const input = { messageId: 'm', body: '看', attachments: [attachment(png, 'shot.png', 'image/png'), attachment(pdf, 'report.pdf', 'application/pdf')] };
  const prepared = await prepareAttachments(checkpoint, [{ kind: 'occurrence' }, input], 'base64', opts);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatchObject({ secret: 'sec-1', mode: 'path' });
  const shown = (prepared!.inputs[1] as { attachments: Record<string, unknown>[] }).attachments;
  const shotPath = String(shown[0]!.path);
  const pdfPath = String(shown[1]!.path);
  expect(shotPath.startsWith(leasesDir)).toBe(true);
  expect(pdfPath.startsWith(leasesDir)).toBe(true);
  expect(prepared).toEqual({
    images: [{ mediaType: 'image/png', path: shotPath, data: png.toString('base64') }],
    inputs: [{ kind: 'occurrence' }, {
      messageId: 'm', body: '看',
      attachments: [
        { name: 'shot.png', mediaType: 'image/png', byteLength: png.length, path: shotPath, shownAsImage: true },
        { name: 'report.pdf', mediaType: 'application/pdf', byteLength: pdf.length, path: pdfPath },
      ],
    }],
  });
  expect(readFileSync(pdfPath).equals(pdf)).toBe(true);
  expect(statSync(pdfPath).mode & 0o777).toBe(0o400);

  // When vendor does not accept images ('none'), keeps leased paths without shownAsImage or images.
  const none = await prepareAttachments(checkpoint, [input], 'none', opts);
  expect(none?.images).toEqual([]);
  expect((none?.inputs[0] as { attachments: object[] }).attachments[0]).not.toHaveProperty('shownAsImage');
});

it('handles remote refs / sessionOnAnotherInstance as notLocal, but throws on tampered kept/leased files, world mismatch, or unavailable lease', async () => {
  const { root, kept, checkpoint, opts, setResponder, calls } = await instance(png);
  const remote = attachment(pdf, 'r.pdf', 'application/pdf', 'studio', { deviceId: 'pc', instanceId: 'remote' });
  const missingLocal = attachment(pdf, 'missing.pdf', 'application/pdf');
  const prepared = await prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [remote, missingLocal] }], 'base64', opts);
  expect(calls).toHaveLength(0);
  expect(prepared!.inputs[0]).toMatchObject({
    attachments: [
      { name: 'r.pdf', asset: remote.asset, note: expect.stringContaining('artifacts_read') },
      { name: 'missing.pdf', asset: missingLocal.asset, note: expect.stringContaining('artifacts_read') },
    ],
  });

  // Cross-world attachment is refused instead of reading another world directory or falling back.
  const otherWorldDir = join(root, 'worlds', 'world-other', 'artifacts', 'attachments');
  mkdirSync(otherWorldDir, { recursive: true });
  writeFileSync(join(otherWorldDir, sha(png)), png);
  await expect(prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [attachment(png, 'cross.png', 'image/png', 'other')] }], 'base64', opts))
    .rejects.toThrow(/world mismatch/i);

  // Kept file size mismatch & sha256 digest mismatch throw directly.
  await expect(prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [{ ...attachment(png, 'a.png', 'image/png'), byteLength: png.length - 1 }] }], 'base64', opts))
    .rejects.toThrow(/size mismatch/i);
  writeFileSync(join(kept, sha(png)), Buffer.concat([Buffer.from('X'), png.subarray(1)]));
  await expect(prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [attachment(png, 'a.png', 'image/png')] }], 'base64', opts))
    .rejects.toThrow(/digest mismatch/i);
  writeFileSync(join(kept, sha(png)), png);

  // sessionOnAnotherInstance preserves notLocal note; noVendorSession/copyUnavailable throw.
  setResponder(async () => ({ pathUnavailableReason: 'sessionOnAnotherInstance' }));
  const remoteSession = await prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [attachment(png, 'a.png', 'image/png')] }], 'base64', opts);
  expect(remoteSession!.inputs[0]).toMatchObject({ attachments: [{ note: expect.stringContaining('artifacts_read') }] });

  for (const reason of ['noVendorSession', 'copyUnavailable'] as const) {
    setResponder(async () => ({ pathUnavailableReason: reason }));
    await expect(prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [attachment(png, 'a.png', 'image/png')] }], 'base64', opts))
      .rejects.toThrow(reason);
  }

  // Tampered leased copy (same length, bad bytes) throws digest mismatch instead of reading corrupt content.
  const badLease = join(root, 'bad-lease.png');
  writeFileSync(badLease, Buffer.alloc(png.length, 9));
  setResponder(async () => ({ readOnlyCopy: { path: badLease, leaseId: 'bad', expiresAtMs: Date.now() + 60_000 } }));
  await expect(prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [attachment(png, 'a.png', 'image/png')] }], 'base64', opts))
    .rejects.toThrow(/digest mismatch/i);
});

it('checks inline image limits by base64 length (<= 5 MiB), max 20 images per batch, and re-verifies file headers', async () => {
  const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
  const maxRaw = Buffer.concat([pngHeader, Buffer.alloc(3_932_160 - pngHeader.length, 1)]);
  const overBase64Raw = Buffer.concat([pngHeader, Buffer.alloc(3_932_161 - pngHeader.length, 2)]);
  const disguised = Buffer.from('plain text masquerading as png');
  const { checkpoint, opts } = await instance(maxRaw, overBase64Raw, disguised);

  const exact = attachment(maxRaw, 'exact.png', 'image/png');
  const over = attachment(overBase64Raw, 'over.png', 'image/png');
  const spoofed = attachment(disguised, 'spoof.png', 'image/png');
  const res = await prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [exact, over, spoofed] }], 'base64', opts);
  expect(res!.images).toHaveLength(1);
  expect(res!.images[0]!.data!.length).toBe(inlineImageLimit);
  const out = (res!.inputs[0] as { attachments: Record<string, unknown>[] }).attachments;
  expect(out[0]).toMatchObject({ name: 'exact.png', shownAsImage: true });
  expect(out[1]).not.toHaveProperty('shownAsImage');
  expect(out[2]).not.toHaveProperty('shownAsImage');

  // 21 valid inline images in one vendor request batch: first 20 inline, 21st stays path-only.
  const imgs = Array.from({ length: inlineImageMaxCount + 1 }, (_, idx) => {
    const buf = Buffer.concat([pngHeader, Buffer.from(`img-${idx}`)]);
    return { buf, att: attachment(buf, `i${idx}.png`, 'image/png') };
  });
  const inst20 = await instance(...imgs.map(x => x.buf));
  const capped = await prepareAttachments(inst20.checkpoint, [
    { messageId: 'm1', attachments: imgs.slice(0, 12).map(x => x.att) },
    { messageId: 'm2', attachments: imgs.slice(12).map(x => x.att) },
  ], 'base64', inst20.opts);
  expect(capped!.images).toHaveLength(inlineImageMaxCount);
  const flat = capped!.inputs.flatMap(i => (i as { attachments: Record<string, unknown>[] }).attachments);
  expect(flat.slice(0, inlineImageMaxCount).every(a => a.shownAsImage === true)).toBe(true);
  expect(flat[inlineImageMaxCount]).not.toHaveProperty('shownAsImage');
});

it('supports path-only Codex images without base64 data', async () => {
  const { checkpoint, opts } = await instance(png, pdf);
  const prepared = await prepareAttachments(checkpoint, [{
    messageId: 'm', attachments: [attachment(png, 'shot.png', 'image/png'), attachment(pdf, 'report.pdf', 'application/pdf')],
  }], 'path', opts);
  const shotPath = String((prepared!.inputs[0] as { attachments: { path: string }[] }).attachments[0]!.path);
  expect(prepared!.images).toEqual([{ mediaType: 'image/png', path: shotPath }]);
  expect(prepared!.images[0]).not.toHaveProperty('data');
});
