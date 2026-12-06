import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { platformLayout } from '@rawdesk/contracts/base';
import { socketDirectory } from '@rawdesk/device-transport/local';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';

it('records a rollback through the supervisor runtime-control worker and the live engine writer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rollback-control-'));
  const instance = { deviceId: 'test', instanceId: basename(root) };
  const endpoint = { instanceId: instance.instanceId, instanceRoot: root };
  const company = { ...instance, companyId: 'studio' };
  const file = platformLayout().companyDatabase(root, company.companyId);
  const key = randomUUID();
  const build = { buildId: 'healthy', artifactDigest: 'a'.repeat(64) };
  const launch = randomUUID();
  mkdirSync(dirname(file), { recursive: true });
  const db = openCompanyDatabase({ company, path: file, testSkipFullfsync: true });
  writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
  const engine = dirname(findPackageJSON('./', import.meta.url)!);
  const main = join(engine, 'target/src/main.js');
  const child = fork(main, ['--instance=' + instance.instanceId], { cwd: root, execArgv: [],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { SystemRoot: process.env.SystemRoot, LOCALAPPDATA: root, USERPROFILE: root,
      HOME: root, TMPDIR: tmpdir(), TEMP: tmpdir(), TMP: tmpdir(), PATH: process.env.PATH, RAWDESK_EXECUTION_LINK: key } });
  const exited = once(child, 'exit');
  const unexpectedExit = exited.then(([code, signal]) => { throw Error('Engine exited during rollback proof: ' + (signal ?? code)); });
  let control: Worker | undefined;
  try {
    const ready = Promise.race([once(child, 'message'), unexpectedExit]);
    child.send({ instance, endpoint, launch, build, buildId: basename(root), previous: [],
      presets: resolve(engine, '../../presets') });
    await ready;
    control = new Worker(main, { execArgv: [], workerData: { runtimeControl: true, endpoint, key, toolPath: process.env.PATH } });
    const controlExit = once(control, 'exit').then(([code]) => { throw Error('Runtime control exited during rollback proof: ' + code); });
    const writer = { company, build, engineLaunchId: launch, writerEpoch: 1 };
    const commandId = 'late-rollback';
    const source = { commandId, key: JSON.stringify([instance.deviceId, 'owner', 'owner', 1, commandId]) };
    const updateId = 'previous-update';
    for (const id of [1, 2]) {
      const reply = Promise.race([once(control, 'message'), unexpectedExit, controlExit]);
      control.postMessage({ id, action: 'recordRollback', value: { writer, updateId, source } });
      const [response] = await reply;
      expect(response.error).toBeUndefined();
    }
    const rows = db.prepare("SELECT event_json FROM events WHERE event_json ->> '$.commandId'=?").all(commandId);
    expect(rows.map(r => JSON.parse(String(r.event_json)))).toEqual([expect.objectContaining({ kind: 'runtime.rollbackRequested', causeId: updateId })]);
  } finally {
    try {
      await control?.terminate();
      child.kill();
      await exited;
    } finally {
      db.close();
      rmSync(socketDirectory(endpoint), { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 10_000);
