import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { macOSLayout } from '@rawdesk/contracts/base';
import { socketDirectory } from '@rawdesk/device-transport/local';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';

it('records a rollback through the supervisor runtime-control worker and the live engine writer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rollback-control-'));
  const instance = { deviceId: 'test', instanceId: basename(root) };
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const company = { ...instance, companyId: 'studio' };
  const file = macOSLayout.companyDatabase(root, company.companyId);
  const key = randomUUID();
  const build = { buildId: 'healthy', artifactDigest: 'a'.repeat(64) };
  const launch = randomUUID();
  mkdirSync(dirname(file), { recursive: true });
  const db = openCompanyDatabase({ company, path: file });
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const main = new URL('../../target/src/main.js', import.meta.url);
  const child = fork(main, ['--instance=' + instance.instanceId], { cwd: root, execArgv: [],
    env: { PATH: process.env.PATH, TMPDIR: tmpdir(), RAWDESK_EXECUTION_LINK: key }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  const control = new Worker(main, { execArgv: [], workerData: { runtimeControl: true, endpoint, key, toolPath: process.env.PATH } });
  try {
    const ready = once(child, 'message');
    child.send({ instance, endpoint, launch, build, buildId: basename(root), previous: [],
      presets: fileURLToPath(new URL('../../../../presets', import.meta.url)) });
    await ready;
    const writer = { company, build, engineLaunchId: launch, writerEpoch: 1 };
    const commandId = 'late-rollback';
    const source = { commandId, key: JSON.stringify([instance.deviceId, 'owner', 'owner', 1, commandId]) };
    const updateId = 'previous-update';
    for (const id of [1, 2]) {
      const reply = once(control, 'message');
      control.postMessage({ id, action: 'recordRollback', value: { writer, updateId, source } });
      const [response] = await reply;
      expect(response.error).toBeUndefined();
    }
    const rows = db.prepare("SELECT event_json FROM events WHERE event_json ->> '$.commandId'=?").all(commandId);
    expect(rows.map(r => JSON.parse(String(r.event_json)))).toEqual([expect.objectContaining({ kind: 'runtime.rollbackRequested', causeId: updateId })]);
  } finally {
    await control.terminate();
    child.kill();
    await exited;
    db.close();
    rmSync(socketDirectory(endpoint), { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
