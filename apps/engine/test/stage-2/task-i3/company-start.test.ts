import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { engineAt, socketDirectory } from '@rawdesk/device-transport/local';
import { expect, test } from 'vitest';

test('creates a company in a cold writer and reads it from a cold reader', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rd-i3-'));
  const instance = { deviceId: 'fixture-device', instanceId: 'fixture' };
  const endpoint = { instanceId: instance.instanceId, instanceRoot: join(directory, instance.instanceId) };
  const launch = randomUUID();
  let engine: ReturnType<typeof fork> | undefined;
  let socketDir: string | undefined;
  try {
    mkdirSync(endpoint.instanceRoot);
    writeFileSync(join(endpoint.instanceRoot, 'local-identity.json'), JSON.stringify({ instance, key: 'fixture-key' }));
    socketDir = socketDirectory(endpoint);
    engine = fork(new URL('../../../target/src/main.js', import.meta.url), ['--instance=' + instance.instanceId], {
      cwd: endpoint.instanceRoot,
      env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: directory, USERPROFILE: directory, PATH: process.env.PATH, HOME: directory,
        TEMP: tmpdir(), TMP: tmpdir() },
      execArgv: [],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    const registration = once(engine, 'message', { signal: AbortSignal.timeout(10_000) });
    engine.send({ instance, endpoint, launch, presets: fileURLToPath(new URL('../../../../../presets', import.meta.url)), previous: [],
      buildId: instance.instanceId, build: { buildId: 'fixture', artifactDigest: '1'.repeat(64) } });
    expect((await registration)[0]).toMatchObject({ ...instance, engineLaunchId: launch });

    const client = engineAt(endpoint, launch);
    const start = performance.now();
    const receipt = await client.command({
      protocolMajor: 1, commandId: randomUUID(), method: 'organization.create', target: instance,
      params: { presetId: 'default', workspace: { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' } },
    });
    const written = performance.now();
    const roster = await client.query({
      protocolMajor: 1, commandId: randomUUID(), method: 'organization.read', target: instance, params: {},
    });
    const read = performance.now();

    expect(receipt.status).toBe('applied');
    expect(roster.companies).toHaveLength(1);
    expect(roster.companies[0]).toMatchObject({ company: receipt.result!.company, roles: expect.arrayContaining([
      expect.objectContaining({ address: expect.objectContaining({ roleId: 'ceo' }) }),
    ]) });
    console.info(`organization.create ${(written - start).toFixed(1)} ms, first organization.read ${(read - written).toFixed(1)} ms`);
  } finally {
    if (engine?.pid && engine.exitCode === null && engine.signalCode === null) {
      const exited = once(engine, 'exit');
      engine.kill('SIGKILL');
      await exited;
    }
    if (socketDir) rmSync(socketDir, { recursive: true, force: true });
    rmSync(directory, { recursive: true, force: true });
  }
}, 20_000);
