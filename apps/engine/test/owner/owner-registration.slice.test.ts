import { fork } from 'node:child_process';
import { createECDH, createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { expect, it, onTestFinished } from 'vitest';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const point = createECDH('prime256v1').generateKeys();
const launch = 'owner-registration';

it('registers the owner control ID at engine startup and preserves it in the writer challenge', async () => {
  const controlId = 'control-' + createHash('sha256').update(point).digest('hex');
  const root = mkdtempSync(join(tmpdir(), 'owner-registration-'));
  const instance = { deviceId: 'test', instanceId: basename(root) };
  const endpoint = { instanceRoot: root, instanceId: instance.instanceId };
  const world = { ...instance, worldId: 'sample' };
  const directory = join(root, 'worlds/world-sample');
  mkdirSync(directory, { recursive: true });
  openWorldDatabase({ world, path: join(directory, 'world.sqlite') }).close();
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  writeFileSync(join(root, 'owner-control.json'), JSON.stringify({ controlId, publicKey: point.toString('base64') }));

  const child = fork(new URL('../../target/src/main.js', import.meta.url), ['--instance=' + instance.instanceId], {
    cwd: root, execArgv: [], env: testEnvironment(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const registration = Promise.race([
    once(child, 'message').then(([value]) => value),
    closed.then(() => { throw new Error(stderr || 'Engine exited before registration'); }),
  ]);
  child.send({ instance, endpoint, launch, buildId: basename(root), previous: [],
    build: { buildId: 'test-build', artifactDigest: '1'.repeat(64) } });

  await expect(registration).resolves.toEqual({ ...instance, engineLaunchId: launch });
  const receipt = await engineAt(endpoint, launch).command({ method: 'owner.challenge', protocolMajor: 1,
    commandId: randomUUID(), target: world, params: { operation: 'privacy.setGrant',
      operationDigest: 'a'.repeat(64), targetId: 'sample/ref', targetVersion: 0 } });
  expect(receipt).toMatchObject({ status: 'applied', result: { controlId } });
});
