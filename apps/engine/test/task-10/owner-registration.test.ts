import { fork } from 'node:child_process';
import { createECDH, createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { expect, it, onTestFinished } from 'vitest';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const point = createECDH('prime256v1').generateKeys();
const launch = 'owner-registration';

function startWithControl(controlId: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'owner-registration-'));
  const instance = { deviceId: 'test', instanceId: basename(root) };
  const endpoint = { instanceRoot: root, instanceId: instance.instanceId };
  const company = { ...instance, companyId: 'sample' };
  const directory = join(root, 'companies/company-sample');
  mkdirSync(directory, { recursive: true });
  openCompanyDatabase({ company, path: join(directory, 'company.sqlite') }).close();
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
    presets: fileURLToPath(new URL('../../../../presets', import.meta.url)),
    build: { buildId: 'test-build', artifactDigest: '1'.repeat(64) } });
  return { company, endpoint, instance, registration };
}

it.each([
  ['key agent ID', 'control-' + createHash('sha256').update(point).digest('hex')],
  ['UUID', randomUUID()],
  ['one NUL byte', '\0'],
  ['128 bytes spanning all ASCII values', String.fromCharCode(...Array.from({ length: 128 }, (_, i) => i))],
])('preserves the registered control ID in the writer challenge (%s)', async (_label, controlId) => {
  const { company, endpoint, instance, registration } = startWithControl(controlId);
  await expect(registration).resolves.toEqual({ ...instance, engineLaunchId: launch });
  const receipt = await engineAt(endpoint, launch).command({ method: 'owner.challenge', protocolMajor: 1,
    commandId: randomUUID(), target: company, params: { operation: 'privacy.setGrant',
      operationDigest: 'a'.repeat(64), targetId: 'sample/ref', targetVersion: 0 } });
  expect(receipt).toMatchObject({ status: 'applied', result: { controlId } });
});

it.each([
  ['empty string', ''], ['129 bytes', 'a'.repeat(129)], ['non-ASCII character', '\u0080'], ['non-string', 42],
])('refuses the control ID at engine startup (%s)', async (_label, controlId) => {
  await expect(startWithControl(controlId).registration).rejects.toThrow('ACCESS_DENIED');
});
