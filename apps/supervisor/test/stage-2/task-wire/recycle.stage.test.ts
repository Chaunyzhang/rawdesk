import { spawn } from 'node:child_process';
import { copyFileSync } from 'node:fs';
import { mkdtemp, open, readFile, readdir, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { macOSLayout } from '@rawdesk/contracts/base';
import { socketDirectory } from '@rawdesk/device-transport/local';
import { expect, it } from 'vitest';
import { cachedProgram } from '../../stage-3/slice-7/approval-programs.js';
import { reapFixtureProcesses } from './fixture-processes.js';

const repo = resolve(fileURLToPath(new URL('../../../../..', import.meta.url)));
const macTest = it.runIf(process.platform === 'darwin');

const proofs = [
  ['hands off active trees and child stop across shared-host recycle', 'recycle-proof.mjs', ''],
  ['splits overloaded shared hosts across generations', 'recycle-split-proof.mjs', ''],
  ['reattaches retained trees to a restarted guardian', 'guardian-reconnect-proof.mjs', ''],
  ['reaps retained trees after guardian exits unexpectedly', 'guardian-reconnect-proof.mjs', '--exit-with-retained-trees'],
] as const;

macTest.concurrent.each(proofs)('%s', async (_label, proof, crash) => {
  await runProof(proof, crash);
}, 30_000);

async function runProof(proof: string, crash: string) {
  const directory = await mkdtemp(join(tmpdir(), 'rd-recycle-'));
  const fixtures = fileURLToPath(new URL('.', import.meta.url));
  try {
    const shim = join(directory, 'boot-probe.dylib');
    copyFileSync(cachedProgram(repo, 'boot-probe.dylib'), shim);
    const identityProgram = cachedProgram(repo, 'process-identity');
    const logPath = join(directory, 'proof.log');
    const log = await open(logPath, 'wx');
    try {
      const child = spawn(process.execPath, ['--require', join(fixtures, 'kernel-fixture.cjs'), join(fixtures, proof), ...(crash ? [crash] : [])], {
        env: { PATH: process.env.PATH, TMPDIR: tmpdir(), RAWDESK_TEST_BOOT_PROBE: shim,
          RAWDESK_TEST_PROCESS_IDENTITY: identityProgram, RAWDESK_TEST_PRESSURE_PARENT: directory },
        stdio: ['ignore', log.fd, log.fd, 'ipc'],
        timeout: 29_000, killSignal: 'SIGKILL',
      });
      const [code, signal] = await once(child, 'exit');
      const output = await readFile(logPath, 'utf8');
      expect([code, signal], output).toEqual([crash ? 17 : 0, null]);
      expect(output).not.toMatch(/Original tree recycle Error|Closing approval .*HOST_OFFLINE|Vendor connection closed|ENOENT[^\n]*timing-/);
    } finally { await log.close(); }
  } finally {
    const entries = (path: string) => readdir(path).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
    const names = await entries(directory);
    const homes = names.filter(name => name.startsWith('rd-pressure-')).map(name => join(directory, name));
    for (const matrix of names.filter(name => name.startsWith('rd-matrix-'))) {
      const root = join(directory, matrix);
      for (const name of await entries(root)) if (name.startsWith('rd-pressure-')) homes.push(join(directory, matrix, name));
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
