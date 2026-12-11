import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createWorkspaceFiles, createPathGuard } from '../../src/files/conditional.js';
import { identity } from '../../src/files/guard.js';

it('reports unknown after publication when the opened parent has moved, then reconciles the original action', async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-fxc-write-')));
  const data = join(dir, 'instance'), work = join(dir, 'work'), moved = join(dir, 'moved');
  const holder = { deviceId: 'desk', instanceId: 'editing' };
  let files: ReturnType<typeof createWorkspaceFiles> | undefined;
  try {
    mkdirSync(work);
    const parent = identity(statSync(work, { bigint: true }));
    files = createWorkspaceFiles({ instanceRoot: data, holder, testSkipSync: true,
      resolve: async workspace => ({ realPath: work, identity: { workspace, ...parent } }),
      platform: { async syncDirectory() {}, async exchangeFile() { throw Error('unexpected exchange'); } },
      async publish({ stage, name }) {
        renameSync(stage, join(work, name));
        renameSync(work, moved);
        return 'published';
      },
    });
    const receipt = await files.write('write', { location: { holder, rootId: 'root', relativePath: 'draft' }, parent,
      writeMode: 'create', bytesBase64: Buffer.from('published').toString('base64') });
    expect(receipt).toEqual({ commandId: 'write', state: 'unknown', reason: 'PUBLICATION_UNCONFIRMED' });
    expect(readFileSync(join(moved, 'draft'), 'utf8')).toBe('published');
    renameSync(moved, work);
    expect(await files.query('write')).toMatchObject({ commandId: 'write', state: 'written' });
  } finally { files?.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('distinguishes a dangling directory link from an unused entry', () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-fxc-link-')));
  try {
    const guard = createPathGuard(join(dir, 'instance'));
    symlinkSync(join(dir, 'absent'), join(dir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => guard.open(join(dir, 'alias'))).toThrow(expect.objectContaining({ code: 'ACCESS_DENIED' }));
    expect(() => guard.open(join(dir, 'missing'))).toThrow(expect.objectContaining({ code: 'ENOENT' }));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
