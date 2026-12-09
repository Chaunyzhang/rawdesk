import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { inlineImageLimit, prepareAttachments } from '../../../src/attachments.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('pixels')]);
const pdf = Buffer.from('%PDF-1.7 report');
const attachment = (bytes: Buffer, name: string, mediaType: string, worldId = 'studio') => ({ name, mediaType, byteLength: bytes.length,
  asset: { scope: { scope: 'world', worldId }, version: { holder: { deviceId: 'mac', instanceId: 'i' }, artifactId: 'attachment/' + sha(bytes), version: 1, digest: sha(bytes) } } });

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
  expect(await prepareAttachments(checkpoint, [{ messageId: 'm', body: 'hi' }, { kind: 'occurrence' }], true)).toBeUndefined();
});

it('gives every kept attachment a read-only copy beside the tree and shows images inline when the vendor takes them', async () => {
  const { checkpoint, tree } = instance(png, pdf);
  const input = { messageId: 'm', body: '看', attachments: [attachment(png, 'shot.png', 'image/png'), attachment(pdf, '../报告.pdf', 'application/pdf')] };
  const prepared = await prepareAttachments(checkpoint, [{ kind: 'occurrence' }, input], true);
  const shotCopy = join(tree, 'attachments', sha(png), 'shot.png');
  const pdfCopy = join(tree, 'attachments', sha(pdf), '__报告.pdf');
  expect(prepared).toEqual({ images: [{ mediaType: 'image/png', data: png.toString('base64') }], inputs: [{ kind: 'occurrence' }, { messageId: 'm', body: '看', attachments: [
    { name: 'shot.png', mediaType: 'image/png', byteLength: png.length, path: shotCopy, shownAsImage: true },
    { name: '../报告.pdf', mediaType: 'application/pdf', byteLength: pdf.length, path: pdfCopy }] }] });
  expect(readFileSync(pdfCopy).equals(pdf)).toBe(true);
  expect(statSync(pdfCopy).mode & 0o777).toBe(0o400);
  // The next round reuses the copy; a vendor without image prompts reads the image by path.
  const again = await prepareAttachments(checkpoint, [input], false);
  expect(again?.images).toEqual([]);
  expect(again?.inputs[0]).toMatchObject({ attachments: [{ path: shotCopy }, { path: pdfCopy }] });
  expect((again?.inputs[0] as { attachments: object[] }).attachments[0]).not.toHaveProperty('shownAsImage');
});

it('keeps only the reference for content held elsewhere, altered here, or too large to show', async () => {
  const big = Buffer.concat([png, Buffer.alloc(inlineImageLimit)]);
  const { root, checkpoint } = instance(big);
  writeFileSync(join(root, 'worlds', 'world-studio', 'artifacts', 'attachments', sha(png)), Buffer.from('tampered'));
  const remote = attachment(pdf, 'r.pdf', 'application/pdf', 'other');
  const prepared = await prepareAttachments(checkpoint, [{ messageId: 'm', attachments: [remote, attachment(png, 'a.png', 'image/png'), attachment(big, 'big.png', 'image/png')] }], true);
  const shown = (prepared!.inputs[0] as { attachments: Record<string, unknown>[] }).attachments;
  expect(shown[0]).toEqual({ name: 'r.pdf', mediaType: 'application/pdf', byteLength: pdf.length, asset: remote.asset, note: expect.stringContaining('artifacts_read') });
  expect(shown[1]).toMatchObject({ name: 'a.png', note: expect.any(String) });
  expect(shown[2]).toMatchObject({ name: 'big.png', path: expect.any(String) });
  expect(shown[2]).not.toHaveProperty('shownAsImage');
  expect(prepared!.images).toEqual([]);
});
