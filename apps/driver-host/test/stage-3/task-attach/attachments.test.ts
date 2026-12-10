import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanupTreeAttachments, inlineImageLimit, inlineImageMaxCount, prepareAttachments, safeName } from '../../../src/attachments.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('pixels')]);
const pdf = Buffer.from('%PDF-1.7 report');
const localInstance = { deviceId: 'mac', instanceId: 'i' };
const defaultOpts = { expected: { instance: localInstance, worldId: 'studio' }, sessionId: 'sess-1' };
const attachment = (bytes: Buffer, name: string, mediaType: string, worldId = 'studio', holder = localInstance) => ({
  name, mediaType, byteLength: bytes.length,
  asset: { scope: { scope: 'world', worldId }, version: { holder, artifactId: 'attachment/' + sha(bytes), version: 1, digest: sha(bytes) } },
});

function instance(...files: Buffer[]) {
  const root = mkdtempSync(join(tmpdir(), 'rd host attach '));
  roots.push(root);
  const kept = join(root, 'worlds', 'world-studio', 'artifacts', 'attachments');
  mkdirSync(kept, { recursive: true });
  for (const file of files) writeFileSync(join(kept, sha(file)), file);
  const tree = join(root, 'trees', 'launch');
  mkdirSync(tree, { recursive: true });
  return { root, checkpoint: join(tree, 'driver.json'), tree };
}

it('leaves inputs without attachments untouched', async () => {
  const { checkpoint } = instance();
  expect(await prepareAttachments(checkpoint, [{ messageId: 'm', body: 'hi' }, { kind: 'occurrence' }], 'base64', defaultOpts)).toBeUndefined();
});

it('gives every kept attachment a leased read-only copy, shows images inline when requested, reuses after digest check, and cleans on exit', async () => {
  const { checkpoint, tree } = instance(png, pdf);
  const input = { messageId: 'm', body: '看', attachments: [attachment(png, 'shot.png', 'image/png'), attachment(pdf, '../报告.pdf', 'application/pdf')] };
  const prepared = await prepareAttachments(checkpoint, [{ kind: 'occurrence' }, input], 'base64', defaultOpts);
  const shown = (prepared!.inputs[1] as { attachments: Record<string, unknown>[] }).attachments;
  const shotCopy = String(shown[0]!.path);
  const pdfCopy = String(shown[1]!.path);
  expect(shotCopy.endsWith('/shot.png') || shotCopy.endsWith('\\shot.png')).toBe(true);
  expect(pdfCopy.endsWith('/__报告.pdf') || pdfCopy.endsWith('\\__报告.pdf')).toBe(true);
  expect(prepared).toEqual({
    images: [{ mediaType: 'image/png', path: shotCopy, data: png.toString('base64') }],
    inputs: [{ kind: 'occurrence' }, {
      messageId: 'm', body: '看',
      attachments: [
        { name: 'shot.png', mediaType: 'image/png', byteLength: png.length, path: shotCopy, shownAsImage: true },
        { name: '../报告.pdf', mediaType: 'application/pdf', byteLength: pdf.length, path: pdfCopy },
      ],
    }],
  });
  expect(readFileSync(pdfCopy).equals(pdf)).toBe(true);
  expect(statSync(pdfCopy).mode & 0o777).toBe(0o400);

  // The next round reuses the same copy after checking digest; 'none' keeps images path-only.
  const again = await prepareAttachments(checkpoint, [input], 'none', defaultOpts);
  expect(again?.images).toEqual([]);
  expect(again?.inputs[0]).toMatchObject({ attachments: [{ path: shotCopy }, { path: pdfCopy }] });
  expect((again?.inputs[0] as { attachments: object[] }).attachments[0]).not.toHaveProperty('shownAsImage');

  // If the cached copy was tampered (same size, wrong bytes), reuse rejects it by digest and restores valid content.
  chmodSync(shotCopy, 0o600);
  writeFileSync(shotCopy, Buffer.alloc(png.length, 9));
  chmodSync(shotCopy, 0o400);
  const repaired = await prepareAttachments(checkpoint, [input], 'base64', defaultOpts);
  const repairedShot = String((repaired!.inputs[0] as { attachments: Record<string, unknown>[] }).attachments[0]!.path);
  expect(readFileSync(repairedShot).equals(png)).toBe(true);

  // Tree/session cleanup removes all read-only copies and lease metadata.
  await cleanupTreeAttachments(checkpoint);
  expect(existsSync(join(tree, 'attachments'))).toBe(false);
});

it('keeps remote or ENOENT references as notLocal, but throws on tampered kept files, world mismatches, and copy errors', async () => {
  const { root, checkpoint } = instance(png);
  const remote = attachment(pdf, 'r.pdf', 'application/pdf', 'studio', { deviceId: 'pc', instanceId: 'remote' });
  const missingLocal = attachment(pdf, 'missing.pdf', 'application/pdf');
  const prepared = await prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [remote, missingLocal] }], 'base64', defaultOpts);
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
  const crossWorld = attachment(png, 'cross.png', 'image/png', 'other');
  await expect(prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [crossWorld] }], 'base64', defaultOpts))
    .rejects.toThrow(/world mismatch/i);

  // Size mismatch throws.
  await expect(prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [{ ...attachment(png, 'a.png', 'image/png'), byteLength: png.length - 1 }] }], 'base64', defaultOpts))
    .rejects.toThrow(/size mismatch/i);

  // Tampered kept file throws (same length, bad sha256 digest -> no silent fallback).
  const badBytes = Buffer.concat([Buffer.from('X'), png.subarray(1)]);
  writeFileSync(join(root, 'worlds', 'world-studio', 'artifacts', 'attachments', sha(png)), badBytes);
  await expect(prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [attachment(png, 'a.png', 'image/png')] }], 'base64', defaultOpts))
    .rejects.toThrow(/digest mismatch/i);
});

it('checks inline image limits by base64 length (<= 5 MiB), max 20 images per round, and re-verifies file headers', async () => {
  // 3_932_160 raw bytes encode to exactly 5_242_880 (5 MiB) base64 chars; 3_932_161 encodes to 5_242_884 (> 5 MiB).
  const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
  const maxRaw = Buffer.concat([pngHeader, Buffer.alloc(3_932_160 - pngHeader.length, 1)]);
  const overBase64Raw = Buffer.concat([pngHeader, Buffer.alloc(3_932_161 - pngHeader.length, 2)]);
  const disguised = Buffer.from('plain text masquerading as png');
  const { checkpoint } = instance(maxRaw, overBase64Raw, disguised);

  const exact = attachment(maxRaw, 'exact.png', 'image/png');
  const over = attachment(overBase64Raw, 'over.png', 'image/png');
  const spoofed = attachment(disguised, 'spoof.png', 'image/png');
  const res = await prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [exact, over, spoofed] }], 'base64', defaultOpts);
  expect(res!.images).toHaveLength(1);
  expect(res!.images[0]!.data!.length).toBe(inlineImageLimit);
  expect(res!.inputs[0]).toMatchObject({
    attachments: [
      { name: 'exact.png', shownAsImage: true },
      { name: 'over.png', path: expect.any(String) },
      { name: 'spoof.png', path: expect.any(String) },
    ],
  });
  const out = (res!.inputs[0] as { attachments: Record<string, unknown>[] }).attachments;
  expect(out[1]).not.toHaveProperty('shownAsImage');
  expect(out[2]).not.toHaveProperty('shownAsImage');

  // 21 valid inline images across inputs: only the first 20 are inlined, 21st stays path-only.
  const imgs = Array.from({ length: inlineImageMaxCount + 1 }, (_, idx) => {
    const buf = Buffer.concat([pngHeader, Buffer.from(`img-${idx}`)]);
    return { buf, att: attachment(buf, `i${idx}.png`, 'image/png') };
  });
  const inst20 = instance(...imgs.map(x => x.buf));
  const capped = await prepareAttachments(inst20.checkpoint, [
    { messageId: 'm1', attachments: imgs.slice(0, 12).map(x => x.att) },
    { messageId: 'm2', attachments: imgs.slice(12).map(x => x.att) },
  ], 'base64', defaultOpts);
  expect(capped!.images).toHaveLength(inlineImageMaxCount);
  const flat = capped!.inputs.flatMap(i => (i as { attachments: Record<string, unknown>[] }).attachments);
  expect(flat.slice(0, inlineImageMaxCount).every(a => a.shownAsImage === true)).toBe(true);
  expect(flat[inlineImageMaxCount]).not.toHaveProperty('shownAsImage');
});

it('supports path-only Codex images without base64 data and validates safeName for Windows rules', async () => {
  const { checkpoint } = instance(png, pdf);
  const prepared = await prepareAttachments(checkpoint, [{
    messageId: 'm', attachments: [attachment(png, 'shot.png', 'image/png'), attachment(pdf, 'CON.pdf', 'application/pdf')],
  }], 'path', defaultOpts);
  expect(prepared!.images).toEqual([{ mediaType: 'image/png', path: expect.stringMatching(/shot\.png$/) }]);
  expect(prepared!.images[0]).not.toHaveProperty('data');
  expect((prepared!.inputs[0] as { attachments: { path: string }[] }).attachments[1]!.path).toMatch(/_CON\.pdf$/);

  expect(safeName('a:b*c?d"e<f>g|h.png')).toBe('a_b_c_d_e_f_g_h.png');
  expect(safeName('trail.txt.. ')).toBe('trail.txt');
  expect(safeName('CON')).toBe('_CON');
  expect(safeName('nul.png')).toBe('_nul.png');
  expect(safeName('Com1.tar.gz')).toBe('_Com1.tar.gz');
  expect(safeName('lpt9')).toBe('_lpt9');
  expect(safeName('COM0.txt')).toBe('COM0.txt');
  expect(safeName('   ')).toBe('attachment');
});

it('reuses engine path leases, expires old leases, and handles pathUnavailableReason properly', async () => {
  const { root, checkpoint, tree } = instance(png);
  const engineLeasesDir = join(root, 'worlds', 'world-studio', 'artifacts', 'leases');
  mkdirSync(engineLeasesDir, { recursive: true });
  const engineCopy = join(engineLeasesDir, 'lease-123');
  writeFileSync(engineCopy, png, { mode: 0o400 });
  writeFileSync(engineCopy + '.json', JSON.stringify({ expiresAtMs: 2_000, token: 'tok', peers: [] }));

  let nowMs = 1_000;
  const requestLease = vi.fn(async () => ({
    readOnlyCopy: { path: engineCopy, leaseId: 'lease-123', expiresAtMs: 2_000 },
  }));
  const input = { messageId: 'm', attachments: [attachment(png, 'shot.png', 'image/png')] };
  const first = await prepareAttachments(checkpoint, [input], 'base64', { ...defaultOpts, requestLease, now: () => nowMs });
  expect(requestLease).toHaveBeenCalledTimes(1);
  const firstPath = String((first!.inputs[0] as { attachments: { path: string }[] }).attachments[0]!.path);
  expect(readFileSync(firstPath).equals(png)).toBe(true);

  // Within expiry window, same session reuses lease without calling requestLease again.
  nowMs = 1_500;
  await prepareAttachments(checkpoint, [input], 'base64', { ...defaultOpts, requestLease, now: () => nowMs });
  expect(requestLease).toHaveBeenCalledTimes(1);

  // Once expired, lease is evicted and re-requested cleanly.
  nowMs = 2_500;
  const requestLease2 = vi.fn(async () => ({
    readOnlyCopy: { path: engineCopy, leaseId: 'lease-456', expiresAtMs: 5_000 },
  }));
  await prepareAttachments(checkpoint, [input], 'base64', { ...defaultOpts, requestLease: requestLease2, now: () => nowMs });
  expect(requestLease2).toHaveBeenCalledTimes(1);
  expect(existsSync(join(tree, 'attachments', 'lease-123'))).toBe(false);
  expect(existsSync(join(tree, 'attachments', 'lease-456', 'shot.png'))).toBe(true);

  // Cleanup on session end / tree exit removes both tree copies and linked engine lease files.
  await cleanupTreeAttachments(checkpoint);
  expect(existsSync(join(tree, 'attachments'))).toBe(false);
  expect(existsSync(engineCopy)).toBe(false);
  expect(existsSync(engineCopy + '.json')).toBe(false);

  // pathUnavailableReason handling: sessionOnAnotherInstance -> note; noVendorSession/copyUnavailable -> throw.
  const remoteSession = await prepareAttachments(checkpoint, [input], 'base64', {
    ...defaultOpts, requestLease: async () => ({ pathUnavailableReason: 'sessionOnAnotherInstance' }),
  });
  expect(remoteSession!.inputs[0]).toMatchObject({ attachments: [{ note: expect.stringContaining('artifacts_read') }] });
  for (const reason of ['noVendorSession', 'copyUnavailable'] as const) {
    await expect(prepareAttachments(checkpoint, [input], 'base64', {
      ...defaultOpts, requestLease: async () => ({ pathUnavailableReason: reason }),
    })).rejects.toThrow(reason);
  }
  expect(readdirSync(root).length).toBeGreaterThan(0);
});
