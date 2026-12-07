import { fork } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { desktopEnrollmentBytes } from '@rawdesk/contracts/owner';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { testEnvironment } from '../../../../../packages/system-integrations/test/test-environment.mjs';

function point(key: KeyObject) {
  const { x, y } = key.export({ format: 'jwk' });
  return Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
}

it('saves through the public engine and company writer and reads back the removal at its new version', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-i13-engine-'));
  const instance = { deviceId: 'test-device', instanceId: basename(root) };
  const endpoint = { instanceRoot: root, instanceId: instance.instanceId };
  const launch = 'i13-settings', target = { ...instance, companyId: 'studio' };
  const directory = join(root, 'companies/company-studio');
  mkdirSync(directory, { recursive: true });
  openCompanyDatabase({ company: target, path: join(directory, 'company.sqlite') }).close();
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const child = fork(new URL('../../../target/src/main.js', import.meta.url), ['--instance=' + instance.instanceId],
    { cwd: root, execArgv: [], env: testEnvironment(), stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const closed = once(child, 'close');
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', data => { stderr += data; });
  try {
    const started = once(child, 'message');
    child.send({ instance, endpoint, launch, buildId: basename(root), previous: [],
      presets: fileURLToPath(new URL('../../../../../presets', import.meta.url)),
      build: { buildId: 'i13', artifactDigest: '1'.repeat(64) } });
    await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited before registration'); })]);
    const client = engineAt(endpoint, launch);
    const command = (method: string, params: Record<string, unknown>) => ({ commandId: randomUUID(), protocolMajor: 1, target, method, params });
    const notify = { method: 'notifications.configure', expectedVersion: 0, before: { enabled: false, sound: false },
      params: { enabled: true, sound: false } };
    expect(await client.command(command('owner.applySettings', { changes: [notify] }))).toMatchObject({ result: { versions: [1] } });
    const owner = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const ownerPoint = point(owner.publicKey), credential = randomBytes(32);
    const controlId = 'control-' + createHash('sha256').update(ownerPoint).digest('hex');
    writeFileSync(join(root, 'owner-control.json'), JSON.stringify({ controlId, publicKey: ownerPoint.toString('base64') }));
    const digest = createHash('sha256').update(credential).digest('hex');
    const endorsement = sign('sha256', Buffer.from(desktopEnrollmentBytes(controlId, digest)), owner.privateKey).toString('base64');
    const desktop = { credential: credential.toString('hex'), endorsement };
    const scope = { kind: 'company', scopeId: 'studio', currency: 'USD' };
    const set = { ...command('budget.setLimit', { limit: { scope, limit: 1000000 } }), expectedVersion: 0 };
    expect(await client.command({ ...set, params: { ...set.params, desktop } })).toMatchObject({ result: { version: 1 } });
    const clear = command('owner.applySettings', { changes: [{ method: 'budget.setLimit', expectedVersion: 1,
      before: { limit: { scope, limit: 1000000 } }, params: { limit: { scope, limit: null } } }] });
    expect(await client.command({ ...clear, params: { ...clear.params, desktop } })).toMatchObject({ result: { versions: [2] } });
    const snapshot = await client.query(command('budget.read', { scope: 'company', companyId: 'studio' }));
    expect(snapshot.company).toMatchObject({ limitVersion: 2 });
    expect(snapshot.company).not.toHaveProperty('limit');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await closed;
    rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
