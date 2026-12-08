import { expect, it } from 'vitest';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const repo = fileURLToPath(new URL('../../../../', import.meta.url));
const driverFixture = await import(new URL('../../../../apps/driver-host/test/stage-2/task-7/fixtures.ts', import.meta.url).href);
it('shared host forwards the durable negative evidence from its adapter', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-g13-host-'));
  const { open, tree } = driverFixture.setup('G13', '1');
  const child = fork(join(here, 'host-boundary.mjs'), [], {
    env: { RAWDESK_G13_REPO: repo, RAWDESK_INSTANCE_ID: open.header.receiver.instanceId, TMPDIR: dir },
    execArgv: ['--experimental-test-module-mocks'], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  const exit = once(child, 'exit');
  const messages: unknown[] = [];
  let stderr = '';
  child.stderr!.on('data', chunk => { stderr += chunk; });
  const result = new Promise<{ method: string; params?: unknown }>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', (code, signal) => reject(Error('Child exited ' + JSON.stringify({ code, signal, stderr }))));
    child.on('message', (packet: { observed?: unknown; message?: { method: string; params?: unknown } }) => {
      if (packet.observed) messages.push(packet.observed);
      if (packet.message) resolve(packet.message);
    });
  });
  try {
    const checkpoint = join(dir, 'driver.json');
    child.send({ treeId: tree.launchId, message: { method: 'open', open, checkpoint,
      config: { driverVersion: '1', account: { registration: { driverId: 'agy', execution: open.header.receiver } } } } });
    const packet = await result;
    const { admission } = JSON.parse(await readFile(checkpoint, 'utf8'));
    expect(messages).toMatchObject([{ permitUses: 1, externalPromptWrites: 0, result: { state: 'notSent', sourceRef: open.header.requestId },
      reports: [1, 2].map(connectionGeneration => ({ kind: 'driver.openRejected', permitId: open.permit.permitId,
        attemptId: open.permit.binding.round.attemptId, dispatch: 'notSent', header: { requestId: open.header.requestId, connectionGeneration } })) }]);
    expect(admission.receipt.state).toBe('notSent');
    expect(packet.method).toBe('openRejected');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exit;
    let reaped;
    try { process.kill(child.pid!, 0); reaped = false; } catch (error) { reaped = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
    expect(reaped).toBe(true);
    await rm(dir, { recursive: true, force: true });
  }
});

