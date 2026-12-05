import { execFile, spawn } from 'node:child_process';
import { mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { macOSLayout } from '@rawdesk/contracts/base';
import { socketDirectory } from '@rawdesk/device-transport/local';
import { reapFixtureProcesses } from './fixture-processes.js';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
it.each([
  ['recycle-proof.mjs', ''], ['guardian-reconnect-proof.mjs', ''], ['pressure-proof.mjs', ''], ['teardown-proof.mjs', ''],
  ['recycle-split-proof.mjs', ''], ['guardian-reconnect-proof.mjs', '--exit-with-retained-trees'], ['sampling-failure-proof.mjs', ''],
])('verifies shared-host continuity through %s %s', async (proof, crash) => {
  const directory = await mkdtemp(join(tmpdir(), 'rd-recycle-'));
  const fixtures = resolve('apps/supervisor/test/stage-2/task-wire');
  try {
    const shim = join(directory, 'boot-probe.dylib');
    await exec('/usr/bin/xcrun', ['clang', '-dynamiclib', join(fixtures, 'boot-probe.c'), '-o', shim]);
    const logPath = join(directory, 'proof.log');
    const log = await open(logPath, 'wx');
    try {
      // Surviving descendants inherit a file, so they cannot hold the parent
      // in execFile's stdout/stderr pipes after the proof process exits.
      const child = spawn(process.execPath, ['--require', join(fixtures, 'kernel-fixture.cjs'), join(fixtures, proof), ...(crash ? [crash] : [])], {
        env: { PATH: process.env.PATH, TMPDIR: tmpdir(), RAWDESK_TEST_BOOT_PROBE: shim, RAWDESK_TEST_PRESSURE_PARENT: directory },
        stdio: ['ignore', log.fd, log.fd], timeout: 120000, killSignal: 'SIGKILL',
      });
      const [code, signal] = await once(child, 'exit');
      const output = await readFile(logPath, 'utf8');
      expect([code, signal], output).toEqual([crash ? 17 : 0, null]);
      expect(output).not.toMatch(/Original tree recycle Error|Closing approval .*HOST_OFFLINE|Vendor connection closed|ENOENT[^\n]*timing-/);
    } finally { await log.close(); }
  } finally {
    // The proof can exit before running its own finally.
    for (const name of (await readdir(directory)).filter(name => name.startsWith('rd-pressure-'))) {
      const home = join(directory, name);
      const instances = join(home, macOSLayout.instancesFromHome);
      const ids = await readdir(instances).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
      for (const instanceId of ids) {
        const root = join(instances, instanceId);
        await reapFixtureProcesses(root);
        await rm(socketDirectory({ instanceRoot: root, instanceId }), { recursive: true, force: true });
      }
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 135000);
