import { execFile, spawn } from 'node:child_process';
import { mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { macOSLayout } from '@rawdesk/contracts/base';
import { socketDirectory } from '@rawdesk/device-transport/local';
import { reapFixtureProcesses } from './fixture-processes.js';
import { expect, it } from 'vitest';

const exec = promisify(execFile);
const proofs = [
  ['guardian-reconnect-proof.mjs', ''], ['pressure-proof.mjs', ''], ['teardown-proof.mjs', ''],
  ['recycle-split-proof.mjs', ''], ['guardian-reconnect-proof.mjs', '--exit-with-retained-trees'], ['sampling-failure-proof.mjs', ''],
  ['pressure-watchdog-proof.mjs', ''],
] as const;
// Stage-2 shipped on macOS. These proofs compile the Darwin sampler and DYLD shim.
const macTest = it.runIf(process.platform === 'darwin');

macTest('verifies shared-host continuity through recycle-proof.mjs ', async () => {
  await runProof('recycle-proof.mjs', '');
}, 0);

macTest.each(proofs)('verifies shared-host continuity through %s %s', async (proof, crash) => {
  await runProof(proof, crash, 120000);
}, 135000);

macTest('fills one hot tree to 1 GiB and archives its complete finite tail after resuming', async () => {
  await runProof('replay-gib-proof.mjs', '', 480000);
}, 495000);

async function runProof(proof: string, crash: string, timeout?: number) {
  const directory = await mkdtemp(join(tmpdir(), 'rd-recycle-'));
  const fixtures = fileURLToPath(new URL('.', import.meta.url));
  try {
    const shim = join(directory, 'boot-probe.dylib');
    await exec('/usr/bin/xcrun', ['clang', '-dynamiclib', join(fixtures, 'boot-probe.c'), '-o', shim]);
    const logPath = join(directory, 'proof.log');
    const log = await open(logPath, 'wx');
    try {
      // Surviving descendants inherit a file, so they cannot hold the parent
      // in execFile's stdout/stderr pipes after the proof process exits.
      const supervised = proof === 'pressure-watchdog-proof.mjs' || proof === 'replay-gib-proof.mjs';
      const child = spawn(process.execPath, ['--require', join(fixtures, 'kernel-fixture.cjs'), join(fixtures, proof), ...(crash ? [crash] : [])], {
        env: { PATH: process.env.PATH, TMPDIR: tmpdir(), RAWDESK_TEST_BOOT_PROBE: shim, RAWDESK_TEST_PRESSURE_PARENT: directory },
        stdio: timeout === undefined ? ['ignore', log.fd, log.fd, 'ipc'] : ['ignore', log.fd, log.fd],
        timeout, killSignal: supervised ? 'SIGTERM' : 'SIGKILL',
      });
      const idle = timeout === undefined ? setTimeout(() => child.kill('SIGKILL'), 120_000) : undefined;
      child.on('message', message => { if (message === 'recycle-progress') idle?.refresh(); });
      const [code, signal] = await once(child, 'exit').finally(() => clearTimeout(idle));
      const output = await readFile(logPath, 'utf8');
      expect([code, signal], output).toEqual([crash ? 17 : 0, null]);
      expect(output).not.toMatch(/Original tree recycle Error|Closing approval .*HOST_OFFLINE|Vendor connection closed|ENOENT[^\n]*timing-/);
    } finally { await log.close(); }
  } finally {
    // The proof can exit before running its own finally.
    const entries = (path: string) => readdir(path).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const names = await entries(directory);
    const homes = names.filter(name => name.startsWith('rd-pressure-')).map(name => join(directory, name));
    for (const matrix of names.filter(name => name.startsWith('rd-matrix-'))) {
      const root = join(directory, matrix);
      for (const name of await entries(root)) if (name.startsWith('rd-pressure-')) homes.push(join(root, name));
    }
    for (const home of homes) {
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
}
