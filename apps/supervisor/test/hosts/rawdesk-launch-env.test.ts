import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { managedCliPathFromSearchPath } from '@rawdesk/process-platform/managed-cli';
import { holderLaunchMessages } from '../../src/host-messages.js';
import * as startTreeMod from '../../src/start-tree.js';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

it('sets PATH with managed wrapper dir first and injects RAWDESK_CLI in launch environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-sup-launch-'));
  tempDirs.push(dir);
  const workDir = join(dir, 'work');
  const treeBin = join(dir, 'trees/l1/bin');
  const sockDir = join(dir, 'sock');
  await mkdir(workDir, { recursive: true });
  await mkdir(treeBin, { recursive: true });
  await mkdir(sockDir, { recursive: true });

  const startSpy = vi.spyOn(startTreeMod, 'startTree').mockImplementation(() => ({
    pid: 99999,
    kill: () => true,
  } as never));

  const wrapperPath = `${treeBin}:/usr/bin:/bin`;
  const handlers = holderLaunchMessages({
    local: { deviceId: 'mac', instanceId: 'i1' },
    instanceRoot: dir,
    stopping: () => false,
  });

  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    connected: true,
    send: () => {},
    disconnect() {},
  });

  const session = {
    current: {
      child,
      header: { protocolMajor: 1, sender: { deviceId: 'mac', instanceId: 'i1' }, receiver: { deviceId: 'mac', instanceId: 'i1' }, engineLaunchId: 'eng', connectionGeneration: 1, requestId: 'r1' },
      seat: { role: { deviceId: 'mac', instanceId: 'i1', worldId: 'w1', roleId: 'pm' }, occupancyGeneration: 1 },
      tree: { launchId: 'l1', treeId: 't1', treeGeneration: 1 },
      registration: { deviceId: 'mac', instanceId: 'i1', engineLaunchId: 'eng' },
      generation: 1,
      verified: false,
      open: {
        header: { protocolMajor: 1, sender: { deviceId: 'mac', instanceId: 'i1' }, receiver: { deviceId: 'mac', instanceId: 'i1' }, engineLaunchId: 'eng', connectionGeneration: 1, requestId: 'r1' },
        tree: { launchId: 'l1', treeId: 't1', treeGeneration: 1 },
        permit: { binding: { round: { role: { deviceId: 'mac', instanceId: 'i1', worldId: 'w1', roleId: 'pm' }, occupancyGeneration: 1 } } },
      },
      environment: {},
      credentialNames: {},
    } as never,
    previous: undefined,
    original: {
      challenge: { kind: 'tree.challenge', header: { protocolMajor: 1, sender: { deviceId: 'mac', instanceId: 'i1' }, receiver: { deviceId: 'mac', instanceId: 'i1' }, engineLaunchId: 'eng', connectionGeneration: 1, requestId: 'r1' }, tree: { launchId: 'l1', treeId: 't1', treeGeneration: 1 }, challenge: 'ch' },
      workspace: { cwd: workDir, workspaceIdentity: { workspace: { ownerDeviceId: 'mac', rootId: 'w', relativePath: '.' }, volumeId: 'v', fileId: 'f' } },
      config: {},
      wrapperPath,
      enginePid: process.pid,
    } as never,
    versionRoot: dir,
    dir: sockDir,
    send: () => {},
  };

  void handlers.launch(session as never, {
    method: 'launch',
    id: 'launch-1',
    params: {
      cwd: workDir,
      command: '/usr/bin/true',
      args: [],
      env: { RAWDESK_SESSION_TOKEN: 'secret-1', RAWDESK_INSTANCE: 'i1' },
    },
  });
  await new Promise(r => setImmediate(r));

  const env = (session.current as { environment: Record<string, string> }).environment;
  expect(env.PATH).toBe(wrapperPath);
  expect(env.RAWDESK_CLI).toBe(managedCliPathFromSearchPath(wrapperPath));
  expect(env.RAWDESK_SESSION_TOKEN).toBe('secret-1');
  expect(env.RAWDESK_INSTANCE).toBe('i1');
  expect(startSpy).toHaveBeenCalledTimes(1);
  const launched = JSON.parse(startSpy.mock.calls[0]![2].environment.RAWDESK_TREE_LAUNCH!) as { env: Record<string, string> };
  expect(launched.env.PATH).toBe(wrapperPath);
  expect(launched.env.RAWDESK_CLI).toBe(managedCliPathFromSearchPath(wrapperPath));
});
