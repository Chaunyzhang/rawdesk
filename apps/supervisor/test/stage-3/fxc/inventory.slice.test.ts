import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { withInventoryLock } from '../../../src/inventory.js';

it('takes the inventory lock using the selected version’s native proxy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-fxc-lock-'));
  try {
    const run = () => withInventoryLock(join(root, 'inventory'), async () => 'acquired', root);
    await expect(run()).rejects.toMatchObject({ code: 'ENOENT', path: nativeProgram(root) });
    await mkdir(join(root, 'bin'));
    await copyFile(nativeProgram(), nativeProgram(root));
    await expect(run()).resolves.toBe('acquired');
  } finally { await rm(root, { recursive: true, force: true }); }
});
