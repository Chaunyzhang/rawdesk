import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { it } from 'vitest';

const exec = promisify(execFile);
it('recycles two live public mailbox sessions at independent safe points and delivers the original decision', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rd-recycle-'));
  const fixtures = resolve('apps/supervisor/test/stage-2/task-wire');
  try {
    const shim = join(directory, 'boot-probe.dylib');
    await exec('/usr/bin/xcrun', ['clang', '-dynamiclib', join(fixtures, 'boot-probe.c'), '-o', shim]);
    await exec(process.execPath, ['--require', join(fixtures, 'kernel-fixture.cjs'), join(fixtures, 'recycle-proof.mjs')],
      { env: { PATH: process.env.PATH, TMPDIR: tmpdir(), RAWDESK_TEST_BOOT_PROBE: shim }, timeout: 120000 });
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 135000);
