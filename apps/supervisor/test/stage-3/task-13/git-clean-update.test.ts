import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { manifest } from '../../../src/workspace-transport.js';

it('pins clean-update contents to the bytes of each transfer occurrence', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-update-'));
  try {
    const file = join(root, 'draft.txt');
    const holder = { deviceId: 'source', instanceId: 'b' };
    writeFileSync(file, 'first revision\n');
    const first = await manifest(file, 'first', 0, holder, 'world');
    writeFileSync(file, 'second revision\n');
    const second = await manifest(file, 'second', 0, holder, 'world');
    expect(first.asset.version.digest).toBe('0c089aa307af6440595a1de886000ed0d3ddaf398aa4ee2331af3a94c0ca2c10');
    expect(second.asset.version.digest).toBe('efb3539512cde51a50afa53ba67d29102829c744a5506119674e4e31f3737ee6');
    expect(first.uploadId).not.toBe(second.uploadId);
    expect(await manifest(file, 'second', 0, holder, 'world')).toEqual(second);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
