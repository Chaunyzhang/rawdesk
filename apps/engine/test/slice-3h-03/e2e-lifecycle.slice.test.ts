import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFailed } from 'vitest';
import type { CreatedOrganization, WorkspaceRef } from '@rawdesk/contracts/base';
import type { PluginListResult, PluginToolList } from '@rawdesk/contracts/organization';
import { engineAt, localInstanceRoot, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { BUILTIN_RAW_ROLE_ID } from '@rawdesk/organization/world';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = resolve(here, '../../../..');
const engineEntry = join(repoRoot, 'apps/engine/target/src/main.js');

const cleanups: Array<() => Promise<void> | void> = [];
function makeTmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
afterEach(async () => {
  while (cleanups.length) {
    try {
      await cleanups.pop()!();
    } catch {
      // Best-effort cleanup of temp roots and engine children.
    }
  }
});

async function bootEngine(
  home: string,
  root: string,
  instance: { deviceId: string; instanceId: string },
  endpoint: LocalEndpoint,
  launch: string,
  extra: { pluginsDir?: string; previous?: unknown[] } = {},
) {
  const child: ChildProcess = fork(engineEntry, ['--instance=' + instance.instanceId], {
    cwd: root,
    execArgv: [],
    env: testEnvironment({ HOME: home, XDG_DATA_HOME: home, USERPROFILE: home, LOCALAPPDATA: home, APPDATA: home, RAWDESK_INSTANCE_ROOT: root, RAWDESK_EXECUTION_LINK: '3h03-link-' + launch }),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stopped = false;
  const closed = once(child, 'close').then(() => { stopped = true; });
  cleanups.push(async () => {
    if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await closed;
  });
  let stderr = '';
  child.stderr!.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  onTestFailed(() => { if (stderr) console.error(`Engine stderr (${launch}):\n${stderr}`); });
  const started = once(child, 'message');
  child.send({
    instance,
    endpoint,
    launch,
    buildId: basename(root),
    previous: extra.previous ?? [],
    ...(extra.pluginsDir !== undefined && { pluginsDir: extra.pluginsDir }),
    build: { buildId: '3h03', artifactDigest: '1'.repeat(64) },
  });
  await Promise.race([started, closed.then(() => { throw Error(stderr || 'Engine exited before registration'); })]);
  return {
    client: engineAt(endpoint, launch),
    async stop() {
      if (!stopped && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    },
  };
}

describe('Engine empty-plugin world lifecycle across restart', () => {
  it('boots without plugins/ dir, creates a RAW-only world, preserves it across restart, and rejects unknown param presetId', async () => {
    const home = makeTmp('rd-3h03-e1-');
    const instanceId = 'e1-' + basename(home);
    const root = localInstanceRoot(home, instanceId);
    mkdirSync(root, { recursive: true });
    const instance = { deviceId: 'mac-e1', instanceId };
    const endpoint = { instanceRoot: root, instanceId };
    writeFileSync(join(root, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const workspace: WorkspaceRef = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };

    const missingPlugins = join(home, 'absent-plugins');
    const eng1 = await bootEngine(home, root, instance, endpoint, 'e1-launch-1', { pluginsDir: missingPlugins });
    const c1 = eng1.client;

    const plugins = await c1.query({
      protocolMajor: 1, commandId: 'q-p', method: 'plugins.list', target: instance, params: {},
    }) as PluginListResult;
    expect(plugins.plugins).toEqual([]);

    const tools = await c1.query({
      protocolMajor: 1, commandId: 'q-t', method: 'tools.list', target: instance, params: {},
    }) as PluginToolList;
    expect(tools.tools).toEqual([]);

    await expect(c1.command({
      protocolMajor: 1, commandId: 'bad-preset', method: 'organization.create', target: instance,
      params: { presetId: 'default', workspace },
    } as never)).rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });

    const created = await c1.command({
      protocolMajor: 1, commandId: 'mk-world', method: 'organization.create', target: instance, params: { workspace },
    });
    expect(created.status).toBe('applied');

    const rosterBefore = await c1.query({
      protocolMajor: 1, commandId: 'r1', method: 'organization.read', target: instance, params: {},
    }) as { worlds: CreatedOrganization[] };
    expect(rosterBefore.worlds).toHaveLength(1);
    const w = rosterBefore.worlds[0]!.world;
    expect(rosterBefore.worlds[0]!.structure?.orgs).toEqual([]);
    expect(rosterBefore.worlds[0]!.roles.map(r => r.address.roleId)).toEqual([BUILTIN_RAW_ROLE_ID]);

    await eng1.stop();

    const eng2 = await bootEngine(home, root, instance, endpoint, 'e1-launch-2', {
      pluginsDir: missingPlugins,
      previous: [{ world: w, build: { buildId: '3h03', artifactDigest: '1'.repeat(64) }, engineLaunchId: 'e1-launch-1', writerEpoch: 1 }],
    });
    const rosterAfter = await eng2.client.query({
      protocolMajor: 1, commandId: 'r2', method: 'organization.read', target: instance, params: {},
    }) as { worlds: CreatedOrganization[] };
    expect(rosterAfter.worlds[0]!.roles.map(r => r.address.roleId)).toEqual([BUILTIN_RAW_ROLE_ID]);
    await eng2.stop();
  }, 15_000);
});
