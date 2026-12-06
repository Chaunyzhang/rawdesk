import * as fs from 'node:fs';
import { lstat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { restoreLinkMode } from '../../../src/runtime/first-install.js';
import { withRoot } from '../task-6/fixture.js';

it('copies legacy payloads on a host without link chmod support', async () => {
  await expect(restoreLinkMode('no OS call is supported', 0o600, {})).resolves.toBeUndefined();
});

it.runIf(typeof fs.lchmod === 'function')('restores the link execute bits in a legacy signed Mac payload', async () => {
  await withRoot(async root => {
    const link = join(root, 'link'), target = join(root, 'data');
    await writeFile(target, 'payload', { mode: 0o644 });
    await symlink('data', link);
    const mode = (await lstat(link)).mode & 0o111 ? 0o600 : 0o700;
    await restoreLinkMode(link, mode);
    expect((await lstat(link)).mode & 0o777).toBe(mode);
    expect((await lstat(target)).mode & 0o111).toBe(0);
  });
});
